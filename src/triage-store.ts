import { randomUUID } from 'node:crypto';
import { createClient, type Client, type InStatement, type Row, type Value } from '@libsql/client';

export type TriageKind = 'todo' | 'reminder' | 'important';
export type TriageStatus = 'open' | 'done' | 'dismissed';

export interface TriageItem {
  id: string;
  kind: TriageKind;
  title: string;
  detail?: string;
  dueAt?: string;
  status: TriageStatus;
  sourceRowIds: string[];
  dedupeKey: string;
  createdAt: string;
  updatedAt: string;
  lastSeenAt: string;
}

/** Fields a caller supplies when creating or re-sighting an item. */
export interface TriageItemInput {
  kind: TriageKind;
  title: string;
  detail?: string;
  dueAt?: string;
  sourceRowIds: string[];
  /** Test seam: derive the timestamps from this instead of the clock. */
  now?: Date;
}

/**
 * Fields a caller may change on an existing item; omitted fields keep their stored value.
 *
 * `detail` and `dueAt` accept `null` to clear the stored value; `undefined` keeps it.
 */
export interface TriageItemPatch {
  kind?: TriageKind;
  title?: string;
  detail?: string | null;
  dueAt?: string | null;
  sourceRowIds?: string[];
}

export interface TriageStore {
  /** Create the table and indexes if missing. Idempotent. */
  init(): Promise<void>;
  /** Dedupe on `dedupe_key`; returns the stored row (existing id and `created_at` when it existed). */
  upsert(item: TriageItemInput): Promise<TriageItem>;
  list(opts?: { kind?: TriageKind; status?: TriageStatus; limit?: number }): Promise<TriageItem[]>;
  /** The stored row for `id`, or `null` when there is no such item. */
  get(id: string): Promise<TriageItem | null>;
  /** Applies `patch` in place and returns the stored row; unknown ids resolve to `null`. */
  update(id: string, patch: TriageItemPatch): Promise<TriageItem | null>;
  /** Bumps `updated_at`; unknown ids are a silent no-op. */
  setStatus(id: string, status: TriageStatus): Promise<void>;
  /** Deletes the item; returns false when there was no such item. */
  remove(id: string): Promise<boolean>;
  close(): Promise<void>;
}

const SCHEMA: string[] = [
  `CREATE TABLE IF NOT EXISTS triage_items (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    detail TEXT,
    due_at TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    source_row_ids TEXT NOT NULL,
    dedupe_key TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
  )`,
  'CREATE UNIQUE INDEX IF NOT EXISTS triage_items_dedupe ON triage_items (dedupe_key)',
  'CREATE INDEX IF NOT EXISTS triage_items_status ON triage_items (status, due_at)',
];

const SELECT_COLUMNS =
  'id, kind, title, detail, due_at, status, source_row_ids, dedupe_key, created_at, updated_at, last_seen_at';

function isBusyError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, extendedCode, message } = error as { code?: unknown; extendedCode?: unknown; message?: unknown };
  return (
    code === 'SQLITE_BUSY' ||
    (typeof extendedCode === 'string' && extendedCode.startsWith('SQLITE_BUSY')) ||
    (typeof message === 'string' && message.includes('SQLITE_BUSY'))
  );
}

function isUniqueConstraintError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, extendedCode, message } = error as { code?: unknown; extendedCode?: unknown; message?: unknown };
  return (
    code === 'SQLITE_CONSTRAINT_UNIQUE' ||
    (typeof extendedCode === 'string' && extendedCode.startsWith('SQLITE_CONSTRAINT')) ||
    (typeof message === 'string' && message.includes('UNIQUE constraint failed'))
  );
}

/** SQLite treats a negative LIMIT as "no limit": allow that only for Infinity, clamp the rest to >= 0. */
function toLimit(limit: number): number {
  if (limit === Number.POSITIVE_INFINITY) return -1;
  return Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
}

function asString(value: Value | undefined): string {
  return value === null || value === undefined ? '' : String(value);
}

function asNullableString(value: Value | undefined): string | null {
  return value === null || value === undefined ? null : String(value);
}

function dedupeKey(kind: TriageKind, title: string): string {
  return `${kind}:${title.trim().toLowerCase()}`;
}

function parseSourceRowIds(value: Value | undefined): string[] {
  try {
    const parsed: unknown = JSON.parse(asString(value));
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function toTriageItem(row: Row): TriageItem {
  return {
    id: asString(row.id),
    kind: asString(row.kind) as TriageKind,
    title: asString(row.title),
    detail: asNullableString(row.detail) ?? undefined,
    dueAt: asNullableString(row.due_at) ?? undefined,
    status: asString(row.status) as TriageStatus,
    sourceRowIds: parseSourceRowIds(row.source_row_ids),
    dedupeKey: asString(row.dedupe_key),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
    lastSeenAt: asString(row.last_seen_at),
  };
}

/** Existing ids in order first, then the new ones that are not already there. */
function unionIds(existing: string[], incoming: string[]): string[] {
  const seen = new Set(existing);
  const merged = [...existing];
  for (const id of incoming) {
    if (seen.has(id)) continue;
    seen.add(id);
    merged.push(id);
  }
  return merged;
}

/** libsql-backed triage items. Owns its client; the file is shared with the feed database. */
export class SqliteTriageStore implements TriageStore {
  constructor(private readonly client: Client) {}

  async init(): Promise<void> {
    await this.write(SCHEMA);
  }

  async upsert(item: TriageItemInput): Promise<TriageItem> {
    return this.withBusyRetry(() => this.upsertOnce(item));
  }

  async list(
    opts: { kind?: TriageKind; status?: TriageStatus; limit?: number } = {},
  ): Promise<TriageItem[]> {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (opts.kind !== undefined) {
      where.push('kind = ?');
      args.push(opts.kind);
    }
    if (opts.status !== undefined) {
      where.push('status = ?');
      args.push(opts.status);
    }
    const filter = where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`;
    const limit = opts.limit === undefined ? '' : ' LIMIT ?';
    if (opts.limit !== undefined) args.push(toLimit(opts.limit));
    const result = await this.read({
      sql: `SELECT ${SELECT_COLUMNS} FROM triage_items${filter} ORDER BY created_at DESC, id ASC${limit}`,
      args,
    });
    return result.rows.map(toTriageItem);
  }

  async get(id: string): Promise<TriageItem | null> {
    const result = await this.read({
      sql: `SELECT ${SELECT_COLUMNS} FROM triage_items WHERE id = ?`,
      args: [id],
    });
    const row = result.rows[0];
    return row ? toTriageItem(row) : null;
  }

  async update(id: string, patch: TriageItemPatch): Promise<TriageItem | null> {
    return this.withBusyRetry(() => this.updateOnce(id, patch));
  }

  async setStatus(id: string, status: TriageStatus): Promise<void> {
    await this.withBusyRetry(() =>
      this.client.execute({
        sql: 'UPDATE triage_items SET status = ?, updated_at = ? WHERE id = ?',
        args: [status, new Date().toISOString(), id],
      }),
    );
  }

  async remove(id: string): Promise<boolean> {
    return this.withBusyRetry(async () => {
      const result = await this.client.execute({
        sql: 'DELETE FROM triage_items WHERE id = ?',
        args: [id],
      });
      return result.rowsAffected > 0;
    });
  }

  async close(): Promise<void> {
    if (!this.client.closed) this.client.close();
  }

  private async upsertOnce(item: TriageItemInput): Promise<TriageItem> {
    const now = (item.now ?? new Date()).toISOString();
    const key = dedupeKey(item.kind, item.title);
    const tx = await this.client.transaction('write');
    try {
      const existing = await tx.execute({
        sql: `SELECT ${SELECT_COLUMNS} FROM triage_items WHERE dedupe_key = ?`,
        args: [key],
      });
      const row = existing.rows[0];
      let id: string;
      if (row) {
        id = asString(row.id);
        const merged = unionIds(parseSourceRowIds(row.source_row_ids), item.sourceRowIds);
        await tx.execute({
          sql: `UPDATE triage_items SET
                  source_row_ids = ?,
                  updated_at = ?,
                  last_seen_at = ?,
                  detail = CASE WHEN detail IS NULL OR detail = '' THEN ? ELSE detail END,
                  due_at = CASE WHEN due_at IS NULL OR due_at = '' THEN ? ELSE due_at END
                WHERE id = ?`,
          args: [JSON.stringify(merged), now, now, item.detail ?? null, item.dueAt ?? null, id],
        });
      } else {
        id = randomUUID();
        await tx.execute({
          sql: `INSERT INTO triage_items
                  (id, kind, title, detail, due_at, status, source_row_ids, dedupe_key, created_at, updated_at, last_seen_at)
                VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?)`,
          args: [
            id,
            item.kind,
            item.title,
            item.detail ?? null,
            item.dueAt ?? null,
            JSON.stringify(unionIds([], item.sourceRowIds)),
            key,
            now,
            now,
            now,
          ],
        });
      }
      const stored = await tx.execute({
        sql: `SELECT ${SELECT_COLUMNS} FROM triage_items WHERE id = ?`,
        args: [id],
      });
      await tx.commit();
      const storedRow = stored.rows[0];
      if (!storedRow) throw new Error(`Triage item ${id} not found after upsert`);
      return toTriageItem(storedRow);
    } catch (error) {
      await tx.rollback();
      throw error;
    }
  }

  /** Read and write in one write transaction so the merge and timestamps see a stable row. */
  private async updateOnce(id: string, patch: TriageItemPatch): Promise<TriageItem | null> {
    const tx = await this.client.transaction('write');
    try {
      const existing = await tx.execute({
        sql: `SELECT ${SELECT_COLUMNS} FROM triage_items WHERE id = ?`,
        args: [id],
      });
      const row = existing.rows[0];
      if (!row) {
        await tx.rollback();
        return null;
      }

      const current = toTriageItem(row);
      const kind = patch.kind ?? current.kind;
      const title = patch.title ?? current.title;
      const detail = patch.detail !== undefined ? patch.detail : current.detail;
      const dueAt = patch.dueAt !== undefined ? patch.dueAt : current.dueAt;
      const sourceRowIds =
        patch.sourceRowIds !== undefined
          ? unionIds(current.sourceRowIds, patch.sourceRowIds)
          : current.sourceRowIds;
      const key = patch.kind !== undefined || patch.title !== undefined ? dedupeKey(kind, title) : current.dedupeKey;
      const now = new Date().toISOString();

      try {
        await tx.execute({
          sql: `UPDATE triage_items SET
                  kind = ?, title = ?, detail = ?, due_at = ?, source_row_ids = ?,
                  dedupe_key = ?, updated_at = ?, last_seen_at = ?
                WHERE id = ?`,
          args: [kind, title, detail ?? null, dueAt ?? null, JSON.stringify(sourceRowIds), key, now, now, id],
        });
      } catch (error) {
        if (isUniqueConstraintError(error)) throw new Error(`Triage item ${key} already exists`);
        throw error;
      }

      const stored = await tx.execute({
        sql: `SELECT ${SELECT_COLUMNS} FROM triage_items WHERE id = ?`,
        args: [id],
      });
      await tx.commit();
      const storedRow = stored.rows[0];
      if (!storedRow) throw new Error(`Triage item ${id} not found after update`);
      return toTriageItem(storedRow);
    } catch (error) {
      await tx.rollback();
      throw error;
    }
  }

  private write(stmts: InStatement[]) {
    return this.withBusyRetry(() => this.client.batch(stmts, 'write'));
  }

  private read(stmt: InStatement) {
    return this.withBusyRetry(() => this.client.execute(stmt));
  }

  /** Same rule as the feed storage: reconnect after SQLITE_BUSY, then retry once. */
  private async withBusyRetry<T>(op: () => Promise<T>): Promise<T> {
    try {
      return await op();
    } catch (error) {
      if (!isBusyError(error)) throw error;
      await this.client.reconnect();
    }
    try {
      return await op();
    } catch (error) {
      if (isBusyError(error)) await this.client.reconnect();
      throw error;
    }
  }
}

/** One client per store; the URL is the same file the feed uses. */
export function createSqliteTriageStore(url: string): SqliteTriageStore {
  return new SqliteTriageStore(createClient({ url, timeout: 5000, concurrency: 1 }));
}
