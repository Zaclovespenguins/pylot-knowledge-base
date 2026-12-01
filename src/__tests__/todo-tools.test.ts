import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createSqliteFeedStorage, type SqliteFeedStorage } from '../feed-db.js';
import { createTodoTools, type TodoTools } from '../todo-tools.js';
import { createSqliteTriageStore, type SqliteTriageStore, type TriageKind, type TriageStatus } from '../triage-store.js';
import { makeTempDir, removeTempDir } from './helpers/temp.js';

type ListInput = { kind?: TriageKind; status?: TriageStatus; limit?: number };
type ListOutput =
  | {
      ok: true;
      items: Array<{
        id: string;
        kind: TriageKind;
        title: string;
        detail?: string;
        dueAt?: string;
        status: TriageStatus;
        createdAt: string;
      }>;
    }
  | { ok: false; error: string };
type CloseOutput = { ok: true; id: string; status: TriageStatus } | { ok: false; error: string };
type CreateInput = { title: string; kind?: TriageKind; detail?: string; due_at?: string };
type CreateOutput =
  | { ok: true; id: string; kind: TriageKind; title: string; status: TriageStatus }
  | { ok: false; error: string };

function execute<TOutput>(tool: unknown, input: unknown): Promise<TOutput> {
  const { execute } = tool as { execute: (i: unknown, c: Record<string, never>) => Promise<TOutput> };
  return execute(input, {});
}

describe('createTodoTools', () => {
  let dir: string;
  let store: SqliteTriageStore;
  let storage: SqliteFeedStorage;
  let tools: TodoTools;

  beforeEach(async () => {
    dir = await makeTempDir('kb-todos-');
    store = createSqliteTriageStore(`file:${path.join(dir, 'memory-feed.db')}`);
    await store.init();
    storage = createSqliteFeedStorage(':memory:');
    await storage.init();
    tools = createTodoTools({ store, storage });
  });

  afterEach(async () => {
    await storage.close();
    await store.close();
    await removeTempDir(dir);
  });

  const list = (input: ListInput = {}) => execute<ListOutput>(tools.list_todos, input);
  const create = (input: CreateInput) => execute<CreateOutput>(tools.create_todo, input);

  describe('list_todos', () => {
    it('returns only open items by default', async () => {
      const open = await store.upsert({ kind: 'todo', title: 'Renew the library card', sourceRowIds: ['row-1'] });
      const done = await store.upsert({ kind: 'todo', title: 'Return the borrowed book', sourceRowIds: ['row-2'] });
      await store.setStatus(done.id, 'done');

      const output = await list();

      expect(output.ok).toBe(true);
      if (!output.ok) return;
      expect(output.items.map((item) => item.id)).toEqual([open.id]);
    });

    it('filters by kind and limit, in the store order', async () => {
      await store.upsert({ kind: 'todo', title: 'Water the plants', sourceRowIds: [] });
      await store.upsert({ kind: 'reminder', title: 'Take out the bins', sourceRowIds: [] });
      await store.upsert({ kind: 'important', title: 'Renew the passport', sourceRowIds: [] });

      const reminders = await list({ kind: 'reminder' });
      expect(reminders.ok && reminders.items.map((item) => item.title)).toEqual(['Take out the bins']);

      const limited = await list({ limit: 1 });
      expect(limited.ok && limited.items).toHaveLength(1);
      if (limited.ok) {
        // Same order the store itself returns.
        const stored = await store.list({ status: 'open', limit: 1 });
        expect(limited.items[0]?.id).toBe(stored[0]?.id);
      }
    });
  });

  describe('complete_todo', () => {
    it('moves an item to done, and a second call still succeeds', async () => {
      const item = await store.upsert({ kind: 'todo', title: 'Water the plants', sourceRowIds: [] });

      const first = await execute<CloseOutput>(tools.complete_todo, { id: item.id });
      expect(first).toEqual({ ok: true, id: item.id, status: 'done' });
      expect((await store.get(item.id))?.status).toBe('done');

      const second = await execute<CloseOutput>(tools.complete_todo, { id: item.id });
      expect(second).toEqual({ ok: true, id: item.id, status: 'done' });
    });

    it('returns a refusal for an unknown id instead of throwing', async () => {
      const output = await execute<CloseOutput>(tools.complete_todo, { id: 'does-not-exist' });

      expect(output).toEqual({ ok: false, error: 'No triage item with id does-not-exist' });
    });
  });

  describe('dismiss_todo', () => {
    it('moves an item to dismissed, and list distinguishes the two closed states', async () => {
      const dismissed = await store.upsert({ kind: 'todo', title: 'Water the plants', sourceRowIds: [] });
      const done = await store.upsert({ kind: 'todo', title: 'Return the borrowed book', sourceRowIds: [] });

      const output = await execute<CloseOutput>(tools.dismiss_todo, { id: dismissed.id });
      expect(output).toEqual({ ok: true, id: dismissed.id, status: 'dismissed' });
      await execute<CloseOutput>(tools.complete_todo, { id: done.id });

      expect(await list({ status: 'dismissed' })).toMatchObject({ ok: true, items: [{ id: dismissed.id }] });
      expect(await list({ status: 'done' })).toMatchObject({ ok: true, items: [{ id: done.id }] });
      expect(await list()).toMatchObject({ ok: true, items: [] });
    });

    it('returns a refusal for an unknown id instead of throwing', async () => {
      const output = await execute<CloseOutput>(tools.dismiss_todo, { id: 'does-not-exist' });

      expect(output).toEqual({ ok: false, error: 'No triage item with id does-not-exist' });
    });
  });

  describe('create_todo', () => {
    it('creates an open todo with no source rows and defaults the kind', async () => {
      const output = await create({ title: 'Call the dentist' });

      expect(output).toMatchObject({ ok: true, kind: 'todo', title: 'Call the dentist', status: 'open' });
      if (!output.ok) return;
      const stored = await store.get(output.id);
      expect(stored).toMatchObject({ title: 'Call the dentist', kind: 'todo', sourceRowIds: [] });
    });

    it('keeps a stated reminder kind and due date', async () => {
      const output = await create({
        title: 'Take out the bins',
        kind: 'reminder',
        due_at: '2026-11-25',
      });

      expect(output.ok).toBe(true);
      if (!output.ok) return;
      const stored = await store.get(output.id);
      expect(stored?.kind).toBe('reminder');
      expect(stored?.dueAt).toBe('2026-11-25');
    });

    it('dedupes against an item with the same kind and normalized title and keeps its status', async () => {
      const existing = await store.upsert({ kind: 'todo', title: 'Call the plumber', sourceRowIds: ['row-1'] });
      await store.setStatus(existing.id, 'done');

      const output = await create({ title: '  call the PLUMBER ' });

      expect(output).toMatchObject({ ok: true, id: existing.id, status: 'done' });
      expect(await store.list()).toHaveLength(1);
    });

    it('refuses a due_at that does not parse', async () => {
      const output = await create({ title: 'Renew the passport', due_at: 'sometime next week' });

      expect(output.ok).toBe(false);
      if (output.ok) return;
      expect(output.error).toContain('due_at is not a parseable date');

      const stored = await store.list();
      expect(stored).toEqual([]);
    });
  });
});
