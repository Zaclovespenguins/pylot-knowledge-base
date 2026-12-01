import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSqliteFeedStorage } from '../feed-db.js';
import { createSqliteTriageStore, SqliteTriageStore } from '../triage-store.js';
import { makeTempDir, removeTempDir } from './helpers/temp.js';

const T1 = new Date('2026-11-22T10:00:00.000Z');
const T2 = new Date('2026-11-22T10:05:00.000Z');

describe('SqliteTriageStore', () => {
  let dir: string;
  let store: SqliteTriageStore;

  beforeEach(async () => {
    // Fake only Date so store timestamps (new Date() in update/setStatus) are deterministic.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T1);
    dir = await makeTempDir();
    store = createSqliteTriageStore(`file:${path.join(dir, 'memory-feed.db')}`);
    await store.init();
  });

  afterEach(async () => {
    await store.close();
    await removeTempDir(dir);
    vi.useRealTimers();
  });

  it('is idempotent and close tolerates a second close', async () => {
    await store.init();
    await store.init();
    await store.upsert({ kind: 'todo', title: 'Still works', sourceRowIds: ['row-1'], now: T1 });
    expect(await store.list()).toHaveLength(1);
    await store.close();
    await store.close();
  });

  it('dedupes the same kind and title, unions source ids, and bumps last_seen_at', async () => {
    const first = await store.upsert({
      kind: 'todo',
      title: 'Call the dentist',
      detail: 'Book a cleaning',
      sourceRowIds: ['row-1'],
      now: T1,
    });
    const second = await store.upsert({
      kind: 'todo',
      title: '  call the DENTIST ',
      detail: 'Different detail',
      dueAt: '2026-11-25',
      sourceRowIds: ['row-1', 'row-2'],
      now: T2,
    });

    expect(second.id).toBe(first.id);
    expect(second.createdAt).toBe(T1.toISOString());
    expect(second.updatedAt).toBe(T2.toISOString());
    expect(second.lastSeenAt).toBe(T2.toISOString());
    expect(second.sourceRowIds).toEqual(['row-1', 'row-2']);
    // Filled from the input only when the stored value is empty; an existing detail never changes.
    expect(second.detail).toBe('Book a cleaning');
    expect(second.dueAt).toBe('2026-11-25');

    const rows = await store.list();
    expect(rows).toHaveLength(1);
    expect(rows[0].dedupeKey).toBe('todo:call the dentist');
  });

  it('keeps the same title under a different kind as two rows', async () => {
    await store.upsert({ kind: 'todo', title: 'Call the dentist', sourceRowIds: ['row-1'], now: T1 });
    await store.upsert({ kind: 'important', title: 'Call the dentist', sourceRowIds: ['row-2'], now: T2 });

    const rows = await store.list();
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.kind).sort()).toEqual(['important', 'todo']);
  });

  it('setStatus moves an item, bumps updated_at, and list({ status }) filters', async () => {
    const open = await store.upsert({ kind: 'todo', title: 'Call the dentist', sourceRowIds: ['row-1'], now: T1 });
    const other = await store.upsert({ kind: 'reminder', title: 'Take out bins', sourceRowIds: ['row-2'], now: T1 });

    vi.setSystemTime(T2);
    await store.setStatus(open.id, 'done');

    expect((await store.list({ status: 'done' })).map((row) => row.id)).toEqual([open.id]);
    expect((await store.list({ status: 'open' })).map((row) => row.id)).toEqual([other.id]);
    expect((await store.list({ kind: 'reminder' })).map((row) => row.id)).toEqual([other.id]);
    expect((await store.list({ kind: 'todo', status: 'open' }))).toEqual([]);

    const done = (await store.list({ status: 'done' }))[0];
    expect(done.updatedAt).toBe(T2.toISOString());
    expect((await store.get(other.id))?.updatedAt).toBe(T1.toISOString());
  });

  it('get returns the stored row, the same one upsert returned', async () => {
    const stored = await store.upsert({ kind: 'todo', title: 'Call the dentist', sourceRowIds: ['row-1'], now: T1 });

    await expect(store.get(stored.id)).resolves.toEqual(stored);
  });

  it('get returns null for a missing id', async () => {
    await expect(store.get('does-not-exist')).resolves.toBeNull();
  });

  it('update changes only the provided fields and bumps both timestamps', async () => {
    const item = await store.upsert({
      kind: 'reminder',
      title: 'Take out bins',
      detail: 'Green bin',
      dueAt: '2026-11-25',
      sourceRowIds: ['row-1'],
      now: T1,
    });

    vi.setSystemTime(T2);
    const updated = await store.update(item.id, { title: 'Take out the recycling' });

    expect(updated).toMatchObject({
      id: item.id,
      kind: 'reminder',
      title: 'Take out the recycling',
      detail: 'Green bin',
      dueAt: '2026-11-25',
      status: 'open',
      sourceRowIds: ['row-1'],
      createdAt: item.createdAt,
      dedupeKey: 'reminder:take out the recycling',
    });
    expect(updated?.updatedAt).toBe(T2.toISOString());
    expect(updated?.lastSeenAt).toBe(T2.toISOString());
    expect(await store.get(item.id)).toEqual(updated);
  });

  it('update returns null for an unknown id', async () => {
    await expect(store.update('does-not-exist', { title: 'Anything' })).resolves.toBeNull();
  });

  it('update unions sourceRowIds, keeping the existing order first', async () => {
    const item = await store.upsert({
      kind: 'todo',
      title: 'Call the dentist',
      sourceRowIds: ['row-1', 'row-2'],
      now: T1,
    });

    const updated = await store.update(item.id, { sourceRowIds: ['row-2', 'row-3'] });

    expect(updated?.sourceRowIds).toEqual(['row-1', 'row-2', 'row-3']);
  });

  it('update of kind or title changes the dedupe key so a later upsert re-sights the same row', async () => {
    const item = await store.upsert({ kind: 'todo', title: 'Call the dentist', sourceRowIds: ['row-1'], now: T1 });

    const updated = await store.update(item.id, { kind: 'reminder', title: 'Call the dentist office' });
    expect(updated?.dedupeKey).toBe('reminder:call the dentist office');

    const resighted = await store.upsert({
      kind: 'reminder',
      title: '  call the DENTIST office ',
      sourceRowIds: ['row-2'],
      now: T2,
    });

    expect(resighted.id).toBe(item.id);
    expect(resighted.sourceRowIds).toEqual(['row-1', 'row-2']);
    expect(await store.list()).toHaveLength(1);
  });

  it('update rejects a dedupe-key collision with another item and leaves both rows unchanged', async () => {
    const first = await store.upsert({ kind: 'todo', title: 'Call the dentist', sourceRowIds: ['row-1'], now: T1 });
    const second = await store.upsert({ kind: 'todo', title: 'Take out bins', sourceRowIds: ['row-2'], now: T1 });

    await expect(store.update(second.id, { title: 'Call the dentist' })).rejects.toThrow(
      'Triage item todo:call the dentist already exists',
    );

    expect(await store.get(first.id)).toMatchObject({ title: 'Call the dentist', dedupeKey: 'todo:call the dentist' });
    expect(await store.get(second.id)).toMatchObject({ title: 'Take out bins', dedupeKey: 'todo:take out bins' });
    expect(await store.list()).toHaveLength(2);
  });

  it('treats an unknown setStatus id as a no-op', async () => {
    const item = await store.upsert({ kind: 'todo', title: 'Call the dentist', sourceRowIds: ['row-1'], now: T1 });
    await store.setStatus('does-not-exist', 'dismissed');
    expect((await store.list())[0].status).toBe('open');
    expect((await store.list())[0].id).toBe(item.id);
  });

  it('remove deletes the row and reports that it did', async () => {
    const item = await store.upsert({ kind: 'todo', title: 'Call the dentist', sourceRowIds: ['row-1'], now: T1 });
    await store.upsert({ kind: 'todo', title: 'Take out bins', sourceRowIds: ['row-2'], now: T1 });

    await expect(store.remove(item.id)).resolves.toBe(true);

    expect(await store.get(item.id)).toBeNull();
    expect((await store.list()).map((row) => row.id)).not.toContain(item.id);
    expect(await store.list()).toHaveLength(1);
  });

  it('remove on an unknown id reports false and changes nothing', async () => {
    const item = await store.upsert({ kind: 'todo', title: 'Call the dentist', sourceRowIds: ['row-1'], now: T1 });

    await expect(store.remove('does-not-exist')).resolves.toBe(false);

    expect(await store.list()).toHaveLength(1);
    expect((await store.get(item.id))?.title).toBe('Call the dentist');
  });

  it('remove deletes a dismissed row too', async () => {
    const item = await store.upsert({ kind: 'todo', title: 'Call the dentist', sourceRowIds: ['row-1'], now: T1 });
    await store.setStatus(item.id, 'dismissed');

    await expect(store.remove(item.id)).resolves.toBe(true);

    expect(await store.get(item.id)).toBeNull();
  });

  it('remove frees the dedupe key so the same kind and title can be created again', async () => {
    const first = await store.upsert({ kind: 'todo', title: 'Call the dentist', sourceRowIds: ['row-1'], now: T1 });

    await expect(store.remove(first.id)).resolves.toBe(true);

    const second = await store.upsert({
      kind: 'todo',
      title: 'Call the dentist',
      sourceRowIds: ['row-2'],
      now: T2,
    });

    expect(second.id).not.toBe(first.id);
    expect(second.sourceRowIds).toEqual(['row-2']);
    expect(await store.list()).toHaveLength(1);
  });

  it('update clears the detail when it is null and keeps it when it is undefined', async () => {
    const item = await store.upsert({
      kind: 'reminder',
      title: 'Take out bins',
      detail: 'Green bin',
      dueAt: '2026-11-25',
      sourceRowIds: ['row-1'],
      now: T1,
    });

    const kept = await store.update(item.id, { detail: undefined, dueAt: undefined });
    expect(kept?.detail).toBe('Green bin');
    expect(kept?.dueAt).toBe('2026-11-25');

    const cleared = await store.update(item.id, { detail: null, dueAt: null });
    expect(cleared?.detail).toBeUndefined();
    expect(cleared?.dueAt).toBeUndefined();
    expect(await store.get(item.id)).toMatchObject({ detail: undefined, dueAt: undefined });
  });

  it('update leaves a field unset when it is cleared and already unset', async () => {
    const item = await store.upsert({ kind: 'todo', title: 'Call the dentist', sourceRowIds: ['row-1'], now: T1 });

    const updated = await store.update(item.id, { detail: null, dueAt: null });

    expect(updated?.detail).toBeUndefined();
    expect(updated?.dueAt).toBeUndefined();
  });

  it('update keeps both fields when the patch omits them entirely', async () => {
    const item = await store.upsert({
      kind: 'reminder',
      title: 'Take out bins',
      detail: 'Green bin',
      dueAt: '2026-11-25',
      sourceRowIds: ['row-1'],
      now: T1,
    });

    const updated = await store.update(item.id, { title: 'Take out the recycling' });

    expect(updated?.detail).toBe('Green bin');
    expect(updated?.dueAt).toBe('2026-11-25');
  });

  it('orders newest first, applies a limit, and clamps non-positive limits', async () => {
    await store.upsert({ kind: 'todo', title: 'First', sourceRowIds: ['row-1'], now: T1 });
    await store.upsert({ kind: 'todo', title: 'Second', sourceRowIds: ['row-2'], now: T2 });

    expect((await store.list()).map((row) => row.title)).toEqual(['Second', 'First']);
    expect((await store.list({ limit: 1 })).map((row) => row.title)).toEqual(['Second']);
    expect(await store.list({ limit: 0 })).toEqual([]);
    expect(await store.list({ limit: -1 })).toEqual([]);
    expect(await store.list({ limit: Number.POSITIVE_INFINITY })).toHaveLength(2);
  });

  it('shares the feed database file with the feed storage', async () => {
    const feed = createSqliteFeedStorage(`file:${path.join(dir, 'memory-feed.db')}`);
    try {
      await feed.init();
      const { id } = await feed.ingestEvent({
        source: 'email',
        sourceid: 'gmail:msg-0001',
        timestamp: '2026-11-22T09:00:00.000Z',
        title: 'Lunch on Friday',
      });
      const item = await store.upsert({ kind: 'todo', title: 'Reply to Sam', sourceRowIds: [id], now: T1 });

      expect((await feed.getUntriaged(10)).map((row) => row.id)).toEqual([id]);
      expect((await store.list()).map((row) => row.id)).toEqual([item.id]);
    } finally {
      await feed.close();
    }
  });
});
