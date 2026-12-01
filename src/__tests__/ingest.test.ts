import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createIcloudMailConnector } from '../connectors/index.js';
import type { McpToolMap } from '../connectors/types.js';
import { runIngest } from '../ingest.js';
import type {
  ConnectorState,
  FeedConnector,
  FeedEvent,
  FeedRow,
  FeedStorage,
  IngestResult,
  ToolLogEntry,
  ToolLogRow,
} from '../types.js';

/** Map-based FeedStorage so these tests do not depend on the SQLite implementation. */
class FakeFeedStorage implements FeedStorage {
  rows = new Map<string, FeedRow>();
  states = new Map<string, ConnectorState>();
  logs: ToolLogRow[] = [];
  /** Throw from `ingestEvent` for this sourceid (simulates a storage failure mid-batch). */
  failOnSourceid: string | null = null;
  failSetState = false;
  failGetState = false;
  private nextId = 1;

  async init(): Promise<void> {}

  async ingestEvent(event: FeedEvent): Promise<IngestResult> {
    if (event.sourceid === this.failOnSourceid) throw new Error('SQLITE_BUSY: database is locked');
    const key = `${event.source}\u0000${event.sourceid}`;
    const existing = this.rows.get(key);
    if (existing) return { inserted: false, id: existing.id };
    const { source, sourceid, timestamp, title, ...body } = event;
    const id = `row-${this.nextId++}`;
    this.rows.set(key, {
      id,
      i_timestamp: new Date().toISOString(),
      is_processed: 0,
      is_triaged: 0,
      triage_attempts: 0,
      sourceid,
      timestamp,
      source,
      title,
      body: JSON.stringify(body),
    });
    return { inserted: true, id };
  }

  async getUnprocessed(limit: number): Promise<FeedRow[]> {
    return [...this.rows.values()].filter((r) => r.is_processed === 0).slice(0, limit);
  }

  async getUntriaged(limit: number): Promise<FeedRow[]> {
    return [...this.rows.values()].filter((r) => r.is_triaged === 0).slice(0, limit);
  }

  async markProcessed(ids: string[]): Promise<void> {
    for (const row of this.rows.values()) if (ids.includes(row.id)) row.is_processed = 1;
  }

  async markTriaged(ids: string[]): Promise<void> {
    for (const row of this.rows.values()) if (ids.includes(row.id)) row.is_triaged = 1;
  }

  async bumpTriageAttempts(ids: string[]): Promise<Array<{ id: string; attempts: number }>> {
    const bumped: Array<{ id: string; attempts: number }> = [];
    for (const row of this.rows.values()) {
      if (!ids.includes(row.id)) continue;
      row.triage_attempts += 1;
      bumped.push({ id: row.id, attempts: row.triage_attempts });
    }
    return bumped;
  }

  async logToolCall(entry: ToolLogEntry): Promise<void> {
    this.logs.push({
      id: String(this.logs.length + 1),
      tool: entry.tool,
      arguments: JSON.stringify(entry.arguments),
      output: typeof entry.output === 'string' ? entry.output : JSON.stringify(entry.output),
      run_id: entry.runId ?? null,
      created_at: new Date().toISOString(),
    });
  }

  async listToolCalls(): Promise<ToolLogRow[]> {
    return this.logs;
  }

  async getConnectorState(connector: string): Promise<ConnectorState | null> {
    if (this.failGetState) throw new Error('SQLITE_BUSY: database is locked');
    return this.states.get(connector) ?? null;
  }

  async setConnectorState(state: ConnectorState): Promise<void> {
    if (this.failSetState) throw new Error('disk full');
    this.states.set(state.connector, { ...state });
  }

  async getById(id: string): Promise<FeedRow | null> {
    return [...this.rows.values()].find((row) => row.id === id) ?? null;
  }

  async getByIds(ids: string[]): Promise<FeedRow[]> {
    const byId = new Map([...this.rows.values()].map((row) => [row.id, row]));
    return ids.flatMap((id) => {
      const row = byId.get(id);
      return row ? [row] : [];
    });
  }

  async close(): Promise<void> {}
}

const NOW = new Date('2026-11-22T21:00:00Z');
const now = () => NOW;

function emailEvent(sourceid: string, title: string): FeedEvent {
  return {
    source: 'email',
    sourceid,
    timestamp: '2026-11-22T20:00:00Z',
    title,
    content: `Body of ${title}`,
    emailSenderAddress: 'sam.example@example.com',
  };
}

function staticConnector(id: string, events: FeedEvent[], nextCursor: string | null): FeedConnector & {
  fetchSince: ReturnType<typeof vi.fn>;
} {
  return { id, source: 'email', fetchSince: vi.fn(async () => ({ events, nextCursor })) };
}

function failingConnector(id: string, message: string): FeedConnector {
  return {
    id,
    source: 'email',
    fetchSince: async () => {
      throw new Error(message);
    },
  };
}

describe('runIngest', () => {
  let storage: FakeFeedStorage;
  let warn: ReturnType<typeof vi.spyOn>;
  let error: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    storage = new FakeFeedStorage();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
    error.mockRestore();
  });

  it('ingests events, then saves the cursor and last_run', async () => {
    const connector = staticConnector('gmail', [emailEvent('gmail:1', 'One'), emailEvent('gmail:2', 'Two')], '2026-11-22T20:00:00Z');

    const results = await runIngest(storage, [connector], { now });

    expect(results).toEqual([{ connector: 'gmail', fetched: 2, inserted: 2 }]);
    expect(connector.fetchSince).toHaveBeenCalledWith(null);
    expect(storage.rows.size).toBe(2);
    const row = [...storage.rows.values()][0];
    expect(row).toMatchObject({ source: 'email', sourceid: 'gmail:1', title: 'One', is_processed: 0 });
    expect(JSON.parse(row.body)).toEqual({ content: 'Body of One', emailSenderAddress: 'sam.example@example.com' });
    expect(storage.states.get('gmail')).toEqual({
      connector: 'gmail',
      cursor: '2026-11-22T20:00:00Z',
      last_run: '2026-11-22T21:00:00Z',
      last_error: null,
    });
  });

  it('passes the stored cursor to fetchSince and keeps it when the connector returns null', async () => {
    storage.states.set('icloud-mail', { connector: 'icloud-mail', cursor: '2026-11-20T00:00:00Z', last_run: null, last_error: 'old' });
    const connector = staticConnector('icloud-mail', [], null);

    await runIngest(storage, [connector], { now });

    expect(connector.fetchSince).toHaveBeenCalledWith('2026-11-20T00:00:00Z');
    expect(storage.states.get('icloud-mail')).toEqual({
      connector: 'icloud-mail',
      cursor: '2026-11-20T00:00:00Z',
      last_run: '2026-11-22T21:00:00Z',
      last_error: null,
    });
  });

  it('isolates a failing connector: records last_error, keeps its cursor, and still runs the next one', async () => {
    storage.states.set('gmail', {
      connector: 'gmail',
      cursor: '2026-11-21T00:00:00Z',
      last_run: '2026-11-21T00:15:00Z',
      last_error: null,
    });
    const ok = staticConnector('icloud-mail', [emailEvent('icloud:inbox:101', 'Hello')], '2026-11-22T19:00:00Z');

    const results = await runIngest(storage, [failingConnector('gmail', 'MCP tool not available: googleWorkspace_search_gmail_messages'), ok], {
      now,
    });

    expect(results).toEqual([
      { connector: 'gmail', fetched: 0, inserted: 0, error: 'MCP tool not available: googleWorkspace_search_gmail_messages' },
      { connector: 'icloud-mail', fetched: 1, inserted: 1 },
    ]);
    expect(storage.states.get('gmail')).toEqual({
      connector: 'gmail',
      cursor: '2026-11-21T00:00:00Z',
      last_run: '2026-11-21T00:15:00Z',
      last_error: 'MCP tool not available: googleWorkspace_search_gmail_messages',
    });
    expect(storage.states.get('icloud-mail')).toMatchObject({ cursor: '2026-11-22T19:00:00Z', last_error: null });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ingest failed for connector gmail'));
  });

  it('does not advance the cursor when an insert fails mid-batch', async () => {
    storage.failOnSourceid = 'gmail:2';
    const connector = staticConnector(
      'gmail',
      [emailEvent('gmail:1', 'One'), emailEvent('gmail:2', 'Two'), emailEvent('gmail:3', 'Three')],
      '2026-11-22T20:00:00Z',
    );

    const [result] = await runIngest(storage, [connector], { now });

    expect(result).toEqual({ connector: 'gmail', fetched: 3, inserted: 1, error: 'SQLITE_BUSY: database is locked' });
    expect(storage.states.get('gmail')).toEqual({
      connector: 'gmail',
      cursor: null,
      last_run: null,
      last_error: 'SQLITE_BUSY: database is locked',
    });

    // The next run re-fetches from the old cursor; the already-stored row is a duplicate.
    storage.failOnSourceid = null;
    const [retry] = await runIngest(storage, [connector], { now });
    expect(connector.fetchSince).toHaveBeenLastCalledWith(null);
    expect(retry).toEqual({ connector: 'gmail', fetched: 3, inserted: 2 });
    expect(storage.states.get('gmail')?.cursor).toBe('2026-11-22T20:00:00Z');
  });

  it('keeps going when recording the failure itself fails', async () => {
    storage.failSetState = true;
    const results = await runIngest(storage, [failingConnector('gmail', 'boom'), failingConnector('icloud-mail', 'bang')], { now });
    expect(results.map((r) => r.error)).toEqual(['boom', 'bang']);
    expect(error).toHaveBeenCalledTimes(2);
  });

  it('leaves the stored state untouched and skips the fetch when the state cannot be read', async () => {
    const saved = { connector: 'gmail', cursor: '2026-11-21T00:00:00Z', last_run: '2026-11-21T00:15:00Z', last_error: null };
    storage.states.set('gmail', saved);
    storage.failGetState = true;
    const connector = staticConnector('gmail', [emailEvent('gmail:1', 'One')], '2026-11-22T20:00:00Z');

    const [result] = await runIngest(storage, [connector], { now });

    expect(result).toEqual({ connector: 'gmail', fetched: 0, inserted: 0, error: 'SQLITE_BUSY: database is locked' });
    expect(connector.fetchSince).not.toHaveBeenCalled();
    expect(storage.states.get('gmail')).toEqual(saved);
  });

  it('end to end with the iCloud mail connector: cursor advances and the re-poll overlap is ignored', async () => {
    const items = [
      { id: '101', subject: 'Dentist appointment reminder', from: 'Example Dental <frontdesk@example.com>', date: '2026-11-22T19:16:10.510273Z', read: false, account: 'iCloud', ref: '101', unread: true },
      { id: '102', subject: 'Book club notes', from: 'sam.example@example.com', date: '2026-11-21T08:00:00.000001Z', read: true, account: 'iCloud', ref: '102', unread: false },
    ];
    const tools = {
      'icloud_list-emails': { id: 'icloud_list-emails', execute: vi.fn(async () => ({ items, total: items.length })) },
      'icloud_read-email': {
        id: 'icloud_read-email',
        execute: vi.fn(async (args: { uid: string }) => ({
          content: [{ type: 'text', text: `Subject: s\nFrom: f\nTo: jane.doe@icloud.example\nDate: 22/11/2026, 20:16\nID: ${args.uid}\n\n---\n\nBody ${args.uid}` }],
          isError: false,
        })),
      },
    } as unknown as McpToolMap;
    const connector = createIcloudMailConnector({ tools });

    const [first] = await runIngest(storage, [connector], { now });
    expect(first).toEqual({ connector: 'icloud-mail', fetched: 2, inserted: 2 });
    expect(storage.states.get('icloud-mail')?.cursor).toBe('2026-11-22T19:16:10Z');

    const [second] = await runIngest(storage, [connector], { now });
    expect(second).toEqual({ connector: 'icloud-mail', fetched: 1, inserted: 0 });
    expect(storage.rows.size).toBe(2);
    expect(storage.states.get('icloud-mail')?.cursor).toBe('2026-11-22T19:16:10Z');
  });

  it('returns an empty list for no connectors', async () => {
    expect(await runIngest(storage, [])).toEqual([]);
  });
});
