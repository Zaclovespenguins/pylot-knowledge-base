import { randomUUID } from 'node:crypto';
import { createClient, type Client, type InStatement, type Row, type Value } from '@libsql/client';
import { z } from 'zod';
import type {
  ConnectorState,
  FeedEvent,
  FeedRow,
  FeedStorage,
  IngestResult,
  ToolLogEntry,
  ToolLogRow,
} from './types.js';

const SCHEMA: string[] = [
  `CREATE TABLE IF NOT EXISTS feed (
    id TEXT PRIMARY KEY,
    i_timestamp TEXT NOT NULL,
    is_processed INTEGER NOT NULL DEFAULT 0,
    is_triaged INTEGER NOT NULL DEFAULT 0,
    triage_attempts INTEGER NOT NULL DEFAULT 0,
    sourceid TEXT NOT NULL,
    timestamp TEXT NOT NULL,
    source TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    UNIQUE (source, sourceid)
  )`,
  'CREATE INDEX IF NOT EXISTS feed_is_processed ON feed (is_processed)',
  'CREATE INDEX IF NOT EXISTS feed_is_triaged ON feed (is_triaged)',
  `CREATE TABLE IF NOT EXISTS memory_tool_log (
    id TEXT PRIMARY KEY,
    tool TEXT NOT NULL,
    arguments TEXT NOT NULL,
    output TEXT NOT NULL,
    run_id TEXT,
    created_at TEXT NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS memory_tool_log_run_id ON memory_tool_log (run_id)',
  `CREATE TABLE IF NOT EXISTS connector_state (
    connector TEXT PRIMARY KEY,
    cursor TEXT,
    last_run TEXT,
    last_error TEXT
  )`,
];

const FEED_COLUMNS =
  'id, i_timestamp, is_processed, is_triaged, triage_attempts, sourceid, timestamp, source, title, body';

/** Event keys that never go into `body`, so the body cannot shadow a column. */
const NON_BODY_KEYS = new Set([
  'source',
  'sourceid',
  'timestamp',
  'title',
  'id',
  'i_timestamp',
  'is_processed',
  'is_triaged',
  'triage_attempts',
]);

const nonEmptyString = z.string().regex(/\S/, 'must be a non-empty string');

const feedEventColumnsSchema = z.object({
  source: nonEmptyString,
  sourceid: nonEmptyString,
  timestamp: nonEmptyString,
  title: nonEmptyString,
});

function isBusyError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, extendedCode, message } = error as { code?: unknown; extendedCode?: unknown; message?: unknown };
  return (
    code === 'SQLITE_BUSY' ||
    (typeof extendedCode === 'string' && extendedCode.startsWith('SQLITE_BUSY')) ||
    (typeof message === 'string' && message.includes('SQLITE_BUSY'))
  );
}

function nowIso(): string {
  return new Date().toISOString();
}

/** SQLite treats a negative LIMIT as "no limit": allow that only for Infinity, clamp the rest to >= 0. */
function toLimit(limit: number): number {
  if (limit === Number.POSITIVE_INFINITY) return -1;
  return Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
}

function serialize(value: unknown): string {
  // JSON.stringify returns undefined for undefined, functions, and symbols.
  return JSON.stringify(value) ?? 'null';
}

function asString(value: Value | undefined): string {
  return value === null || value === undefined ? '' : String(value);
}

function asNullableString(value: Value | undefined): string | null {
  return value === null || value === undefined ? null : String(value);
}

function asFlag(value: Value | undefined): 0 | 1 {
  return Number(value) === 1 ? 1 : 0;
}

function toFeedRow(row: Row): FeedRow {
  return {
    id: asString(row.id),
    i_timestamp: asString(row.i_timestamp),
    is_processed: asFlag(row.is_processed),
    is_triaged: asFlag(row.is_triaged),
    triage_attempts: Number(row.triage_attempts) || 0,
    sourceid: asString(row.sourceid),
    timestamp: asString(row.timestamp),
    source: asString(row.source),
    title: asString(row.title),
    body: asString(row.body),
  };
}

function toToolLogRow(row: Row): ToolLogRow {
  return {
    id: asString(row.id),
    tool: asString(row.tool),
    arguments: asString(row.arguments),
    output: asString(row.output),
    run_id: asNullableString(row.run_id),
    created_at: asString(row.created_at),
  };
}

function toConnectorState(row: Row): ConnectorState {
  return {
    connector: asString(row.connector),
    cursor: asNullableString(row.cursor),
    last_run: asNullableString(row.last_run),
    last_error: asNullableString(row.last_error),
  };
}

function parseEventColumns(event: FeedEvent): z.infer<typeof feedEventColumnsSchema> {
  const parsed = feedEventColumnsSchema.safeParse(event);
  if (!parsed.success) {
    throw new Error(`Invalid feed event: ${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

function buildBody(event: FeedEvent): string {
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(event)) {
    if (!NON_BODY_KEYS.has(key)) rest[key] = value;
  }
  return JSON.stringify(rest);
}

/** libsql-backed feed storage. Owns one client; every call reconnects and retries once on SQLITE_BUSY. */
export class SqliteFeedStorage implements FeedStorage {
  constructor(private readonly client: Client) {}

  async init(): Promise<void> {
    await this.write(SCHEMA);
    await this.migrateFeedColumns();
  }

  async ingestEvent(event: FeedEvent): Promise<IngestResult> {
    const { source, sourceid, timestamp, title } = parseEventColumns(event);
    const [insert, lookup] = await this.write([
      {
        sql: `INSERT OR IGNORE INTO feed (id, i_timestamp, sourceid, timestamp, source, title, body)
              VALUES (?, ?, ?, ?, ?, ?, ?)`,
        args: [randomUUID(), nowIso(), sourceid, timestamp, source, title, buildBody(event)],
      },
      // Same transaction, so this returns the new id or the id of the row that caused the ignore.
      { sql: 'SELECT id FROM feed WHERE source = ? AND sourceid = ?', args: [source, sourceid] },
    ]);
    const id = lookup.rows[0]?.id;
    if (id === null || id === undefined) {
      throw new Error(`Feed row for ${source}/${sourceid} not found after insert`);
    }
    return { inserted: insert.rowsAffected === 1, id: String(id) };
  }

  async getUnprocessed(limit: number, opts: { source?: string; newestFirst?: boolean } = {}): Promise<FeedRow[]> {
    const direction = opts.newestFirst ? 'DESC' : 'ASC';
    const sourceFilter = opts.source === undefined ? '' : ' AND source = ?';
    const args = opts.source === undefined ? [toLimit(limit)] : [opts.source, toLimit(limit)];
    const result = await this.read({
      sql: `SELECT ${FEED_COLUMNS} FROM feed WHERE is_processed = 0${sourceFilter}
            ORDER BY i_timestamp ${direction}, timestamp ${direction}, id ${direction} LIMIT ?`,
      args,
    });
    return result.rows.map(toFeedRow);
  }

  async getUntriaged(limit: number): Promise<FeedRow[]> {
    const result = await this.read({
      sql: `SELECT ${FEED_COLUMNS} FROM feed WHERE is_triaged = 0
            ORDER BY i_timestamp ASC, timestamp ASC, id ASC LIMIT ?`,
      args: [toLimit(limit)],
    });
    return result.rows.map(toFeedRow);
  }

  async markProcessed(ids: string[]): Promise<void> {
    await this.markFlag('is_processed', ids);
  }

  async markTriaged(ids: string[]): Promise<void> {
    await this.markFlag('is_triaged', ids);
  }

  async bumpTriageAttempts(ids: string[]): Promise<Array<{ id: string; attempts: number }>> {
    if (ids.length === 0) return [];
    const [result] = await this.write([
      {
        sql: `UPDATE feed SET triage_attempts = triage_attempts + 1
              WHERE id IN (SELECT value FROM json_each(?))
              RETURNING id, triage_attempts`,
        args: [JSON.stringify(ids)],
      },
    ]);
    return result.rows.map((row) => ({ id: asString(row.id), attempts: Number(row.triage_attempts) || 0 }));
  }

  async logToolCall(entry: ToolLogEntry): Promise<void> {
    const output = typeof entry.output === 'string' ? entry.output : serialize(entry.output);
    await this.write([
      {
        sql: `INSERT INTO memory_tool_log (id, tool, arguments, output, run_id, created_at)
              VALUES (?, ?, ?, ?, ?, ?)`,
        args: [randomUUID(), entry.tool, serialize(entry.arguments), output, entry.runId ?? null, nowIso()],
      },
    ]);
  }

  async listToolCalls(opts: { runId?: string; limit?: number } = {}): Promise<ToolLogRow[]> {
    const where = opts.runId === undefined ? '' : ' WHERE run_id = ?';
    const limit = opts.limit === undefined ? '' : ' LIMIT ?';
    const args: (string | number)[] = [];
    if (opts.runId !== undefined) args.push(opts.runId);
    if (opts.limit !== undefined) args.push(toLimit(opts.limit));
    const result = await this.read({
      sql: `SELECT id, tool, arguments, output, run_id, created_at FROM memory_tool_log${where}
            ORDER BY created_at ASC, rowid ASC${limit}`,
      args,
    });
    return result.rows.map(toToolLogRow);
  }

  async getConnectorState(connector: string): Promise<ConnectorState | null> {
    const result = await this.read({
      sql: 'SELECT connector, cursor, last_run, last_error FROM connector_state WHERE connector = ?',
      args: [connector],
    });
    const row = result.rows[0];
    return row ? toConnectorState(row) : null;
  }

  async setConnectorState(state: ConnectorState): Promise<void> {
    await this.write([
      {
        sql: `INSERT INTO connector_state (connector, cursor, last_run, last_error) VALUES (?, ?, ?, ?)
              ON CONFLICT (connector) DO UPDATE SET
                cursor = excluded.cursor, last_run = excluded.last_run, last_error = excluded.last_error`,
        args: [state.connector, state.cursor ?? null, state.last_run ?? null, state.last_error ?? null],
      },
    ]);
  }

  async close(): Promise<void> {
    if (!this.client.closed) this.client.close();
  }

  async getById(id: string): Promise<FeedRow | null> {
    const result = await this.read({
      sql: `SELECT ${FEED_COLUMNS} FROM feed WHERE id = ?`,
      args: [id],
    });
    const row = result.rows[0];
    return row ? toFeedRow(row) : null;
  }

  async getByIds(ids: string[]): Promise<FeedRow[]> {
    if (ids.length === 0) return [];
    const result = await this.read({
      sql: `SELECT ${FEED_COLUMNS} FROM feed WHERE id IN (SELECT value FROM json_each(?))`,
      args: [JSON.stringify(ids)],
    });
    const byId = new Map(result.rows.map((row) => [asString(row.id), toFeedRow(row)]));
    // The order the caller asked for, not the order SQLite returned.
    return ids.flatMap((id) => {
      const row = byId.get(id);
      return row ? [row] : [];
    });
  }

  private async markFlag(column: 'is_processed' | 'is_triaged', ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.write([
      {
        sql: `UPDATE feed SET ${column} = 1 WHERE id IN (SELECT value FROM json_each(?))`,
        args: [JSON.stringify(ids)],
      },
    ]);
  }

  private async migrateFeedColumns(): Promise<void> {
    const result = await this.read('PRAGMA table_info(feed)');
    // Existing databases predate the triage counter; add it only when missing (no try/catch:
    // the error text differs per driver, the pragma is the reliable check).
    if (!result.rows.some((row) => String(row.name) === 'triage_attempts')) {
      await this.write(['ALTER TABLE feed ADD COLUMN triage_attempts INTEGER NOT NULL DEFAULT 0']);
    }
  }

  private write(stmts: InStatement[]) {
    return this.withBusyRetry(() => this.client.batch(stmts, 'write'));
  }

  private read(stmt: InStatement) {
    return this.withBusyRetry(() => this.client.execute(stmt));
  }

  /**
   * SQLITE_BUSY leaves the connection with an open implicit transaction, so later writes
   * would "succeed" without committing. Reconnect after every BUSY, then retry once.
   */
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

/** One client per storage; `timeout` makes cross-process lock contention wait instead of failing. */
export function createSqliteFeedStorage(url: string): SqliteFeedStorage {
  return new SqliteFeedStorage(createClient({ url, timeout: 5000, concurrency: 1 }));
}
