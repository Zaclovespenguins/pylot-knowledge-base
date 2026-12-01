import path from 'node:path';

import { RequestContext } from '@mastra/core/request-context';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createSqliteFeedStorage, type SqliteFeedStorage } from '../feed-db.js';
import { KB_RUN_ID_KEY, type MemoryToolContext } from '../tools.js';
import { createSqliteTriageStore, type SqliteTriageStore } from '../triage-store.js';
import { createTriageTools, type TriageTools } from '../triage-tools.js';
import { makeTempDir, removeTempDir } from './helpers/temp.js';

type CreateInput = {
  kind: 'todo' | 'reminder' | 'important';
  title: string;
  detail?: string;
  due_at?: string;
  source_row_ids: string[];
};
type CreateOutput =
  | { ok: true; id: string; kind: 'todo' | 'reminder' | 'important'; title: string; status: 'open' | 'done' | 'dismissed' }
  | { ok: false; error: string };

type EditInput = {
  id: string;
  kind?: 'todo' | 'reminder' | 'important';
  title?: string;
  detail?: string;
  due_at?: string;
  source_row_ids?: string[];
};
type EditOutput =
  | { ok: true; id: string; kind: 'todo' | 'reminder' | 'important'; title: string; status: 'open' | 'done' | 'dismissed' }
  | { ok: false; error: string };

function execute<TOutput>(tool: unknown, input: unknown, context: MemoryToolContext = {}): Promise<TOutput> {
  const { execute: run } = tool as {
    execute: (i: unknown, c: MemoryToolContext) => Promise<TOutput>;
  };
  return run(input, context);
}

function parseJson<T>(value: string): T {
  return JSON.parse(value) as T;
}

describe('createTriageTools', () => {
  let dir: string;
  let store: SqliteTriageStore;
  let storage: SqliteFeedStorage;
  let tools: TriageTools;

  beforeEach(async () => {
    dir = await makeTempDir('kb-triage-tools-');
    store = createSqliteTriageStore(`file:${path.join(dir, 'memory-feed.db')}`);
    await store.init();
    storage = createSqliteFeedStorage(':memory:');
    await storage.init();
    tools = createTriageTools({ store, storage });
  });

  afterEach(async () => {
    await storage.close();
    await store.close();
    await removeTempDir(dir);
  });

  const create = (input: CreateInput, context?: MemoryToolContext) =>
    execute<CreateOutput>(tools.create_triage_item, input, context);
  const edit = (input: EditInput, context?: MemoryToolContext) =>
    execute<EditOutput>(tools.edit_item, input, context);

  describe('create_triage_item', () => {
    it('creates an open item with the given fields and source rows', async () => {
      const output = await create({
        kind: 'todo',
        title: 'Call the dentist',
        detail: 'Book a cleaning',
        due_at: '2026-11-25',
        source_row_ids: ['row-1'],
      });

      expect(output).toEqual({
        ok: true,
        id: expect.any(String),
        kind: 'todo',
        title: 'Call the dentist',
        status: 'open',
      });
      const items = await store.list();
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        id: output.ok ? output.id : '',
        kind: 'todo',
        title: 'Call the dentist',
        detail: 'Book a cleaning',
        dueAt: '2026-11-25',
        sourceRowIds: ['row-1'],
        status: 'open',
      });
    });

    it('dedupes by kind and normalized title, merging source rows into the first item', async () => {
      const first = await create({ kind: 'todo', title: 'Call the dentist', source_row_ids: ['row-1'] });
      const second = await create({ kind: 'todo', title: '  CALL THE dentist ', source_row_ids: ['row-2'] });

      expect(first.ok && second.ok).toBe(true);
      expect(second).toMatchObject({ ok: true, id: first.ok ? first.id : '' });
      const items = await store.list();
      expect(items).toHaveLength(1);
      expect(items[0]?.sourceRowIds).toEqual(['row-1', 'row-2']);

      // The same title under another kind is a different item.
      const reminder = await create({ kind: 'reminder', title: 'Call the dentist', source_row_ids: ['row-3'] });
      expect(reminder).toMatchObject({ ok: true, kind: 'reminder' });
      expect(reminder.ok && first.ok && reminder.id !== first.id).toBe(true);
      expect(await store.list()).toHaveLength(2);
    });

    it('refuses a due_at that does not parse and stores nothing', async () => {
      const output = await create({
        kind: 'reminder',
        title: 'Renew the passport',
        due_at: 'sometime next week',
        source_row_ids: ['row-1'],
      });

      expect(output.ok).toBe(false);
      if (output.ok) return;
      expect(output.error).toContain('due_at is not a parseable date');
      expect(await store.list()).toEqual([]);
    });

    it('logs create_triage_item under the run id through the storage tool log', async () => {
      const requestContext = new RequestContext();
      requestContext.set(KB_RUN_ID_KEY, 'run-triage-create-1');

      const output = await create({ kind: 'important', title: 'Sign the lease', source_row_ids: ['row-1'] }, {
        requestContext,
      });
      expect(output.ok).toBe(true);

      const logs = await storage.listToolCalls({ runId: 'run-triage-create-1' });
      expect(logs).toHaveLength(1);
      expect(logs[0]?.tool).toBe('create_triage_item');
      expect(logs[0]?.run_id).toBe('run-triage-create-1');
      expect(parseJson<CreateInput>(logs[0]!.arguments)).toEqual({
        kind: 'important',
        title: 'Sign the lease',
        source_row_ids: ['row-1'],
      });
      expect(parseJson<{ ok: boolean; title: string }>(logs[0]!.output)).toMatchObject({
        ok: true,
        title: 'Sign the lease',
      });
    });
  });

  describe('edit_item', () => {
    it('updates an existing item in place and returns the stored shape', async () => {
      const item = await store.upsert({
        kind: 'todo',
        title: 'Call the dentist',
        detail: 'Book a cleaning',
        sourceRowIds: ['row-1'],
      });

      const output = await edit({
        id: item.id,
        kind: 'reminder',
        title: 'Call the dentist office',
        due_at: '2026-11-25',
      });

      expect(output).toEqual({
        ok: true,
        id: item.id,
        kind: 'reminder',
        title: 'Call the dentist office',
        status: 'open',
      });
      expect(await store.get(item.id)).toMatchObject({
        id: item.id,
        kind: 'reminder',
        title: 'Call the dentist office',
        detail: 'Book a cleaning',
        dueAt: '2026-11-25',
        sourceRowIds: ['row-1'],
      });
      expect(await store.list()).toHaveLength(1);
    });

    it('returns a refusal for an unknown id instead of throwing', async () => {
      const output = await edit({ id: 'does-not-exist', title: 'Call the dentist' });

      expect(output).toEqual({ ok: false, error: 'No triage item with id does-not-exist' });
    });

    it('refuses a due_at that does not parse and leaves the item unchanged', async () => {
      const item = await store.upsert({ kind: 'todo', title: 'Renew the passport', sourceRowIds: ['row-1'] });

      const output = await edit({ id: item.id, due_at: 'sometime next week' });

      expect(output.ok).toBe(false);
      if (output.ok) return;
      expect(output.error).toContain('due_at is not a parseable date');
      expect(await store.get(item.id)).toEqual(item);
    });

    it('refuses a call with no editable fields', async () => {
      const item = await store.upsert({ kind: 'todo', title: 'Call the dentist', sourceRowIds: ['row-1'] });

      const output = await edit({ id: item.id });

      expect(output).toEqual({ ok: false, error: 'Nothing to update' });
      expect(await store.get(item.id)).toEqual(item);
    });

    it('logs the call under the run id through the storage tool log', async () => {
      const item = await store.upsert({ kind: 'todo', title: 'Call the dentist', sourceRowIds: ['row-1'] });
      const requestContext = new RequestContext();
      requestContext.set(KB_RUN_ID_KEY, 'run-triage-edit-1');

      const output = await edit({ id: item.id, title: 'Call the dentist office', source_row_ids: ['row-2'] }, {
        requestContext,
      });
      expect(output.ok).toBe(true);

      const logs = await storage.listToolCalls({ runId: 'run-triage-edit-1' });
      expect(logs).toHaveLength(1);
      expect(logs[0]?.tool).toBe('edit_item');
      expect(logs[0]?.run_id).toBe('run-triage-edit-1');
      const loggedInput = parseJson<{ id: string; title: string; source_row_ids: string[] }>(logs[0]!.arguments);
      expect(loggedInput).toEqual({
        id: item.id,
        title: 'Call the dentist office',
        source_row_ids: ['row-2'],
      });
      const loggedOutput = parseJson<{ ok: boolean; id: string; title: string }>(logs[0]!.output);
      expect(loggedOutput).toMatchObject({ ok: true, id: item.id, title: 'Call the dentist office' });
    });
  });
});
