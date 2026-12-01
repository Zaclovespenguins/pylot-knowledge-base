import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createClient, LibsqlError, type Client } from '@libsql/client';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createSqliteFeedStorage, SqliteFeedStorage } from '../feed-db.js';
import type { FeedEvent } from '../types.js';

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function emailEvent(overrides: Partial<FeedEvent> = {}): FeedEvent {
  return {
    source: 'email',
    sourceid: 'gmail:msg-0001',
    timestamp: '2026-01-02T09:00:00.000Z',
    title: 'Lunch on Friday',
    content: 'Hi Jane, are we still on for lunch? - Sam',
    emailSenderAddress: 'sam.example@example.com',
    emailSenderName: 'Sam Example',
    emailToAddresses: ['jane.doe@example.com'],
    emailIsRead: false,
    ...overrides,
  };
}

function busyError(): LibsqlError {
  return new LibsqlError('SQLITE_BUSY: database is locked', 'SQLITE_BUSY');
}

describe('SqliteFeedStorage', () => {
  let storage: SqliteFeedStorage;

  beforeEach(async () => {
    storage = createSqliteFeedStorage(':memory:');
    await storage.init();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await storage.close();
  });

  describe('init', () => {
    it('is idempotent', async () => {
      await storage.init();
      await storage.init();
      const result = await storage.ingestEvent(emailEvent());
      expect(result.inserted).toBe(true);
    });

    describe('on a file database', () => {
      let dir: string;

      beforeEach(async () => {
        dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-'));
      });

      afterEach(async () => {
        await fs.rm(dir, { recursive: true, force: true });
      });

      it('keeps existing rows when re-initialized after reopening', async () => {
        const url = `file:${path.join(dir, 'memory-feed.db')}`;
        const first = createSqliteFeedStorage(url);
        await first.init();
        const { id } = await first.ingestEvent(emailEvent());
        await first.close();

        const second = createSqliteFeedStorage(url);
        try {
          await second.init();
          const rows = await second.getUnprocessed(10);
          expect(rows.map((row) => row.id)).toEqual([id]);
        } finally {
          await second.close();
        }
      });
    });
  });

  describe('ingestEvent', () => {
    it('inserts a row with columns, ISO i_timestamp, cleared flags, and the rest in body', async () => {
      const result = await storage.ingestEvent(emailEvent());
      expect(result.inserted).toBe(true);
      expect(result.id).toMatch(UUID_RE);

      const [row] = await storage.getUnprocessed(10);
      expect(row).toMatchObject({
        id: result.id,
        is_processed: 0,
        is_triaged: 0,
        triage_attempts: 0,
        source: 'email',
        sourceid: 'gmail:msg-0001',
        timestamp: '2026-01-02T09:00:00.000Z',
        title: 'Lunch on Friday',
      });
      expect(row.i_timestamp).toMatch(ISO_RE);
      expect(JSON.parse(row.body)).toEqual({
        content: 'Hi Jane, are we still on for lunch? - Sam',
        emailSenderAddress: 'sam.example@example.com',
        emailSenderName: 'Sam Example',
        emailToAddresses: ['jane.doe@example.com'],
        emailIsRead: false,
      });
    });

    it('keeps column names and internal fields out of body', async () => {
      await storage.ingestEvent(
        emailEvent({
          id: 'spoofed-id',
          i_timestamp: '1999-01-01',
          is_processed: 1,
          is_triaged: 1,
          triage_attempts: 5,
          note: 'kept',
        }),
      );
      const [row] = await storage.getUnprocessed(10);
      expect(JSON.parse(row.body)).not.toHaveProperty('id');
      expect(JSON.parse(row.body)).not.toHaveProperty('i_timestamp');
      expect(JSON.parse(row.body)).not.toHaveProperty('is_processed');
      expect(JSON.parse(row.body)).not.toHaveProperty('is_triaged');
      expect(JSON.parse(row.body)).not.toHaveProperty('triage_attempts');
      expect(JSON.parse(row.body)).not.toHaveProperty('title');
      expect(JSON.parse(row.body).note).toBe('kept');
      expect(row.id).not.toBe('spoofed-id');
      expect(row.is_processed).toBe(0);
      expect(row.triage_attempts).toBe(0);
    });

    it('stores an empty JSON object when there are no extra fields', async () => {
      await storage.ingestEvent({ source: 'calendar', sourceid: 'cal-1', timestamp: '2026-01-03', title: 'Dentist' });
      const [row] = await storage.getUnprocessed(10);
      expect(row.body).toBe('{}');
    });

    it('dedupes the same (source, sourceid) and returns the existing id', async () => {
      const first = await storage.ingestEvent(emailEvent());
      const second = await storage.ingestEvent(emailEvent({ title: 'Changed subject' }));
      expect(second).toEqual({ inserted: false, id: first.id });

      const rows = await storage.getUnprocessed(10);
      expect(rows).toHaveLength(1);
      expect(rows[0].title).toBe('Lunch on Friday');
    });

    it('inserts the same sourceid under different sources', async () => {
      const email = await storage.ingestEvent(emailEvent({ sourceid: 'shared-1' }));
      const calendar = await storage.ingestEvent(emailEvent({ source: 'calendar', sourceid: 'shared-1' }));
      expect(email.inserted).toBe(true);
      expect(calendar.inserted).toBe(true);
      expect(calendar.id).not.toBe(email.id);
      expect(await storage.getUnprocessed(10)).toHaveLength(2);
    });

    it.each([
      ['source', { source: '' }],
      ['sourceid', { sourceid: '   ' }],
      ['timestamp', { timestamp: undefined }],
      ['title', { title: 42 }],
    ])('rejects an invalid %s', async (field, overrides) => {
      await expect(storage.ingestEvent(emailEvent(overrides as Partial<FeedEvent>))).rejects.toThrow(
        new RegExp(`Invalid feed event[\\s\\S]*${field}`),
      );
      expect(await storage.getUnprocessed(10)).toHaveLength(0);
    });
  });

  describe('getUnprocessed', () => {
    async function ingestAt(iso: string, event: FeedEvent) {
      vi.setSystemTime(new Date(iso));
      return storage.ingestEvent(event);
    }

    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      await ingestAt('2026-01-01T10:00:00.000Z', emailEvent({ sourceid: 'e-1', title: 'First' }));
      await ingestAt('2026-01-01T10:05:00.000Z', {
        source: 'conversation',
        sourceid: 'thread-1:aaaa',
        timestamp: '2026-01-01T10:05:00.000Z',
        title: 'Jane prefers window seats',
        content: 'Jane prefers window seats',
        kind: 'preference',
      });
      await ingestAt('2026-01-01T10:10:00.000Z', emailEvent({ sourceid: 'e-2', title: 'Second' }));
      await ingestAt('2026-01-01T10:15:00.000Z', {
        source: 'conversation',
        sourceid: 'thread-1:bbbb',
        timestamp: '2026-01-01T10:15:00.000Z',
        title: 'Sam Example is Jane\'s brother',
        content: 'Sam Example is Jane\'s brother',
        kind: 'fact',
      });
    });

    it('returns oldest first by default', async () => {
      const rows = await storage.getUnprocessed(10);
      expect(rows.map((row) => row.title)).toEqual([
        'First',
        'Jane prefers window seats',
        'Second',
        'Sam Example is Jane\'s brother',
      ]);
      expect(rows[0].i_timestamp).toBe('2026-01-01T10:00:00.000Z');
    });

    it('supports newestFirst, a source filter, and a limit', async () => {
      const newest = await storage.getUnprocessed(2, { newestFirst: true });
      expect(newest.map((row) => row.title)).toEqual(['Sam Example is Jane\'s brother', 'Second']);

      const notes = await storage.getUnprocessed(10, { source: 'conversation', newestFirst: true });
      expect(notes.map((row) => row.sourceid)).toEqual(['thread-1:bbbb', 'thread-1:aaaa']);

      const emails = await storage.getUnprocessed(10, { source: 'email' });
      expect(emails.map((row) => row.sourceid)).toEqual(['e-1', 'e-2']);
    });

    it('breaks i_timestamp ties by event timestamp', async () => {
      vi.setSystemTime(new Date('2026-01-01T11:00:00.000Z'));
      await storage.ingestEvent(emailEvent({ sourceid: 'tie-b', timestamp: '2026-01-01T08:00:00.000Z' }));
      await storage.ingestEvent(emailEvent({ sourceid: 'tie-a', timestamp: '2026-01-01T07:00:00.000Z' }));
      const rows = await storage.getUnprocessed(10, { source: 'email' });
      expect(rows.map((row) => row.sourceid)).toEqual(['e-1', 'e-2', 'tie-a', 'tie-b']);
    });

    it('returns nothing for a zero or negative limit and everything for Infinity', async () => {
      expect(await storage.getUnprocessed(0)).toEqual([]);
      expect(await storage.getUnprocessed(-1)).toEqual([]);
      expect(await storage.getUnprocessed(Number.POSITIVE_INFINITY)).toHaveLength(4);
    });
  });

  describe('markProcessed and markTriaged', () => {
    it('markProcessed flips every given id and leaves triage flags alone', async () => {
      const a = await storage.ingestEvent(emailEvent({ sourceid: 'a' }));
      const b = await storage.ingestEvent(emailEvent({ sourceid: 'b' }));
      const c = await storage.ingestEvent(emailEvent({ sourceid: 'c' }));

      await storage.markProcessed([a.id, b.id]);

      const remaining = await storage.getUnprocessed(10);
      expect(remaining.map((row) => row.id)).toEqual([c.id]);
      expect(await storage.getUntriaged(10)).toHaveLength(3);
    });

    it('markTriaged flips every given id and leaves processed flags alone', async () => {
      const a = await storage.ingestEvent(emailEvent({ sourceid: 'a' }));
      const b = await storage.ingestEvent(emailEvent({ sourceid: 'b' }));
      const c = await storage.ingestEvent(emailEvent({ sourceid: 'c' }));

      await storage.markTriaged([a.id, b.id]);

      expect((await storage.getUntriaged(10)).map((row) => row.id)).toEqual([c.id]);
      expect(await storage.getUnprocessed(10)).toHaveLength(3);
    });

    it('ignores unknown ids and treats an empty list as a no-op', async () => {
      const a = await storage.ingestEvent(emailEvent({ sourceid: 'a' }));
      await storage.markProcessed(['does-not-exist', a.id]);
      await storage.markProcessed([]);
      await storage.markTriaged(['also-missing']);
      expect(await storage.getUnprocessed(10)).toEqual([]);
      expect((await storage.getUntriaged(10)).map((row) => row.id)).toEqual([a.id]);
    });

    it('marks triaged rows and returns untriaged oldest first', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const a = await storage.ingestEvent(emailEvent({ sourceid: 'a' }));
      vi.setSystemTime(new Date('2026-01-01T00:01:00.000Z'));
      const b = await storage.ingestEvent(emailEvent({ sourceid: 'b' }));
      vi.setSystemTime(new Date('2026-01-01T00:02:00.000Z'));
      const c = await storage.ingestEvent(emailEvent({ sourceid: 'c' }));

      await storage.markTriaged([b.id]);
      const untriaged = await storage.getUntriaged(10);
      expect(untriaged.map((row) => row.id)).toEqual([a.id, c.id]);
      expect((await storage.getUnprocessed(10)).find((row) => row.id === b.id)?.is_triaged).toBe(1);
    });
  });

  describe('triage_attempts column', () => {
    it('reads the column through both feed getters, defaulting to 0 on ingest', async () => {
      await storage.ingestEvent(emailEvent());
      const [unprocessed] = await storage.getUnprocessed(10);
      const [untriaged] = await storage.getUntriaged(10);
      expect(unprocessed.triage_attempts).toBe(0);
      expect(untriaged.triage_attempts).toBe(0);
    });

    it('bumpTriageAttempts adds one per id, ignores unknown ids, and returns the new counts', async () => {
      const a = await storage.ingestEvent(emailEvent({ sourceid: 'a' }));
      const b = await storage.ingestEvent(emailEvent({ sourceid: 'b' }));

      const first = await storage.bumpTriageAttempts([a.id, 'does-not-exist', b.id]);
      expect(first).toEqual(
        expect.arrayContaining([
          { id: a.id, attempts: 1 },
          { id: b.id, attempts: 1 },
        ]),
      );
      expect(first).toHaveLength(2);

      const second = await storage.bumpTriageAttempts([a.id]);
      expect(second).toEqual([{ id: a.id, attempts: 2 }]);
      expect((await storage.getUntriaged(10)).find((row) => row.id === a.id)?.triage_attempts).toBe(2);
      expect(await storage.bumpTriageAttempts([])).toEqual([]);
    });

    it('migrates a database whose feed table predates the column, once', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-'));
      // Runs even when an assertion above throws, so a failure does not leak the temp dir.
      onTestFinished(() => fs.rm(dir, { recursive: true, force: true }));
      const url = `file:${path.join(dir, 'memory-feed.db')}`;
      const raw = createClient({ url });
      try {
        await raw.execute(`CREATE TABLE feed (
          id TEXT PRIMARY KEY,
          i_timestamp TEXT NOT NULL,
          is_processed INTEGER NOT NULL DEFAULT 0,
          is_triaged INTEGER NOT NULL DEFAULT 0,
          sourceid TEXT NOT NULL,
          timestamp TEXT NOT NULL,
          source TEXT NOT NULL,
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          UNIQUE (source, sourceid)
        )`);
        await raw.execute({
          sql: `INSERT INTO feed (id, i_timestamp, sourceid, timestamp, source, title, body)
                VALUES (?, ?, ?, ?, ?, ?, ?)`,
          args: ['old-row', '2026-01-01T00:00:00.000Z', 'old-1', '2026-01-01T00:00:00.000Z', 'email', 'Old', '{}'],
        });
      } finally {
        raw.close();
      }

      const migrated = createSqliteFeedStorage(url);
      try {
        await migrated.init();
        const [row] = await migrated.getUnprocessed(10);
        expect(row.id).toBe('old-row');
        expect(row.triage_attempts).toBe(0);
        expect(await migrated.bumpTriageAttempts(['old-row'])).toEqual([{ id: 'old-row', attempts: 1 }]);

        await migrated.init();
        expect((await migrated.getUnprocessed(10))[0].triage_attempts).toBe(1);
      } finally {
        await migrated.close();
      }

      const verify = createClient({ url });
      try {
        const info = await verify.execute('PRAGMA table_info(feed)');
        expect(info.rows.filter((row) => String(row.name) === 'triage_attempts')).toHaveLength(1);
      } finally {
        verify.close();
      }
    });
  });

  describe('tool log', () => {
    it('stores arguments as JSON, string output verbatim, and object output as JSON', async () => {
      const exact = '{"ok":true,  "path":"People/Jane-Doe"}';
      await storage.logToolCall({
        tool: 'write_general_memory',
        arguments: { title: 'Jane Doe', memory_folder: 'People' },
        output: exact,
        runId: 'run-1',
      });
      await storage.logToolCall({
        tool: 'append_memory_log',
        arguments: { line: 'Created Jane Doe' },
        output: { ok: true },
        runId: 'run-1',
      });

      const rows = await storage.listToolCalls({ runId: 'run-1' });
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({
        tool: 'write_general_memory',
        arguments: '{"title":"Jane Doe","memory_folder":"People"}',
        output: exact,
        run_id: 'run-1',
      });
      expect(rows[0].id).toMatch(UUID_RE);
      expect(rows[0].created_at).toMatch(ISO_RE);
      expect(rows[1]).toMatchObject({ tool: 'append_memory_log', output: '{"ok":true}', run_id: 'run-1' });
    });

    it('stores a null run_id when no runId is given and serializes undefined as null', async () => {
      await storage.logToolCall({ tool: 'read_memory', arguments: undefined, output: undefined });
      const [row] = await storage.listToolCalls();
      expect(row).toMatchObject({ tool: 'read_memory', arguments: 'null', output: 'null', run_id: null });
    });

    it('filters by runId, orders by created_at then insertion, and applies a limit', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const log = async (at: string, tool: string, runId: string) => {
        vi.setSystemTime(new Date(at));
        await storage.logToolCall({ tool, arguments: {}, output: 'ok', runId });
      };
      // Inserted out of created_at order on purpose, with one created_at tie (t2 / t2b).
      await log('2026-01-01T00:02:00.000Z', 't3', 'run-a');
      await log('2026-01-01T00:00:00.000Z', 't1', 'run-a');
      await log('2026-01-01T00:01:00.000Z', 't2', 'run-a');
      await log('2026-01-01T00:01:00.000Z', 't2b', 'run-a');
      await log('2026-01-01T00:03:00.000Z', 'other', 'run-b');

      expect((await storage.listToolCalls({ runId: 'run-a' })).map((row) => row.tool)).toEqual([
        't1',
        't2',
        't2b',
        't3',
      ]);
      expect((await storage.listToolCalls({ runId: 'run-a', limit: 2 })).map((row) => row.tool)).toEqual(['t1', 't2']);
      expect(await storage.listToolCalls()).toHaveLength(5);
      expect(await storage.listToolCalls({ runId: 'run-missing' })).toEqual([]);
    });
  });

  describe('connector state', () => {
    it('returns null for an unknown connector and upserts by connector id', async () => {
      expect(await storage.getConnectorState('gmail')).toBeNull();

      await storage.setConnectorState({
        connector: 'gmail',
        cursor: '2026-01-01T00:00:00.000Z',
        last_run: '2026-01-01T00:15:00.000Z',
        last_error: null,
      });
      await storage.setConnectorState({
        connector: 'icloud-mail',
        cursor: null,
        last_run: null,
        last_error: 'mock server offline',
      });
      await storage.setConnectorState({
        connector: 'gmail',
        cursor: '2026-01-02T00:00:00.000Z',
        last_run: '2026-01-02T00:15:00.000Z',
        last_error: 'temporary failure',
      });

      expect(await storage.getConnectorState('gmail')).toEqual({
        connector: 'gmail',
        cursor: '2026-01-02T00:00:00.000Z',
        last_run: '2026-01-02T00:15:00.000Z',
        last_error: 'temporary failure',
      });
      expect(await storage.getConnectorState('icloud-mail')).toEqual({
        connector: 'icloud-mail',
        cursor: null,
        last_run: null,
        last_error: 'mock server offline',
      });
    });
  });

  describe('row lookup by id', () => {
    it('getById returns the row and null for an unknown id', async () => {
      const { id } = await storage.ingestEvent(emailEvent());

      const row = await storage.getById(id);
      expect(row).toMatchObject({
        id,
        source: 'email',
        sourceid: 'gmail:msg-0001',
        title: 'Lunch on Friday',
      });

      expect(await storage.getById('does-not-exist')).toBeNull();
    });

    it('getById returns the stored body unmodified', async () => {
      const { id } = await storage.ingestEvent(emailEvent());

      const row = await storage.getById(id);
      expect(row?.body).toBe(
        JSON.stringify({
          content: 'Hi Jane, are we still on for lunch? - Sam',
          emailSenderAddress: 'sam.example@example.com',
          emailSenderName: 'Sam Example',
          emailToAddresses: ['jane.doe@example.com'],
          emailIsRead: false,
        }),
      );
    });

    it('getByIds returns the rows in the order the ids were given', async () => {
      const first = await storage.ingestEvent(emailEvent({ sourceid: 'gmail:msg-0001' }));
      const second = await storage.ingestEvent(emailEvent({ sourceid: 'gmail:msg-0002' }));
      const third = await storage.ingestEvent(emailEvent({ sourceid: 'gmail:msg-0003' }));

      const rows = await storage.getByIds([third.id, first.id, second.id]);

      expect(rows.map((row) => row.id)).toEqual([third.id, first.id, second.id]);
    });

    it('getByIds skips ids that are not in the table', async () => {
      const kept = await storage.ingestEvent(emailEvent());

      const rows = await storage.getByIds(['does-not-exist', kept.id]);

      expect(rows.map((row) => row.id)).toEqual([kept.id]);
    });

    it('getByIds with an empty list returns an empty list', async () => {
      await storage.ingestEvent(emailEvent());

      expect(await storage.getByIds([])).toEqual([]);
    });

    it('getByIds returns a duplicated id twice', async () => {
      const row = await storage.ingestEvent(emailEvent());

      const rows = await storage.getByIds([row.id, row.id]);

      expect(rows.map((r) => r.id)).toEqual([row.id, row.id]);
    });
  });

  describe('close', () => {
    it('closes the client and tolerates a second close', async () => {
      await storage.close();
      await storage.close();
      await expect(storage.getUnprocessed(1)).rejects.toThrow();
    });
  });
});

describe('SQLITE_BUSY handling', () => {
  let client: Client;
  let storage: SqliteFeedStorage;

  beforeEach(async () => {
    client = createClient({ url: ':memory:' });
    storage = new SqliteFeedStorage(client);
    await storage.init();
  });

  afterEach(() => {
    client.close();
  });

  // Reconnecting a :memory: client would drop the database, so stub it in these tests.
  function stubReconnect() {
    return vi.spyOn(client, 'reconnect').mockImplementation(() => undefined);
  }

  it('reconnects and retries a write once', async () => {
    const reconnect = stubReconnect();
    vi.spyOn(client, 'batch').mockRejectedValueOnce(busyError());

    const result = await storage.ingestEvent(emailEvent());
    expect(result.inserted).toBe(true);
    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(await storage.getUnprocessed(10)).toHaveLength(1);
  });

  it('reconnects and retries a read once', async () => {
    const reconnect = stubReconnect();
    vi.spyOn(client, 'execute').mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked'));
    expect(await storage.getUnprocessed(10)).toEqual([]);
    expect(reconnect).toHaveBeenCalledTimes(1);
  });

  it('reconnects again and rethrows when the retry is also busy', async () => {
    const reconnect = stubReconnect();
    vi.spyOn(client, 'batch').mockRejectedValueOnce(busyError()).mockRejectedValueOnce(busyError());

    await expect(storage.markProcessed(['x'])).rejects.toMatchObject({ code: 'SQLITE_BUSY' });
    expect(reconnect).toHaveBeenCalledTimes(2);
  });

  it('does not retry other errors', async () => {
    const reconnect = stubReconnect();
    const batch = vi.spyOn(client, 'batch').mockRejectedValueOnce(new LibsqlError('constraint', 'SQLITE_CONSTRAINT'));

    await expect(storage.logToolCall({ tool: 't', arguments: {}, output: 'ok' })).rejects.toThrow('constraint');
    expect(reconnect).not.toHaveBeenCalled();
    expect(batch).toHaveBeenCalledTimes(1);
  });
});
