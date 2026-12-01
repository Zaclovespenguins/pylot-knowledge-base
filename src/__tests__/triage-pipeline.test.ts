import path from 'node:path';

import type { Agent } from '@mastra/core/agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createSqliteFeedStorage, type SqliteFeedStorage } from '../feed-db.js';
import { createTriagePipeline, type TriagePipeline } from '../triage-pipeline.js';
import { createSqliteTriageStore, type SqliteTriageStore } from '../triage-store.js';
import type { FeedEvent } from '../types.js';
import { makeTempDir, removeTempDir } from './helpers/temp.js';

/** A fake action row for Sam Example; fake data only. */
function actionEvent(overrides: Partial<FeedEvent> = {}): FeedEvent {
  return {
    source: 'email',
    sourceid: 'test:triage-pipeline-0001',
    timestamp: '2026-11-20T09:00:00.000Z',
    title: 'Dentist appointment needs rescheduling',
    content: 'Reply to the dentist office to reschedule the cleaning.',
    from: 'office@example.com',
    ...overrides,
  };
}

interface FakeAgentOptions {
  finishReason?: string;
  error?: Error;
  /** Hold the model call open until `release` resolves, to test the lock. */
  gate?: { entered: () => void; release: Promise<void> };
  /** Tool results the model saw as errors, reported in one step. */
  failedToolCalls?: number;
}

/** A model-free agent: records each prompt and returns a scripted finish reason. */
function fakeAgent(options: FakeAgentOptions = {}): { agent: Agent; prompts: string[] } {
  const prompts: string[] = [];
  const generate = async (prompt: string) => {
    prompts.push(prompt);
    if (options.gate) {
      options.gate.entered();
      await options.gate.release;
    }
    if (options.error) throw options.error;
    const failed = Array.from({ length: options.failedToolCalls ?? 0 }, () => ({
      type: 'tool-result',
      output: { type: 'error-text', value: 'no such tool' },
    }));
    return { finishReason: options.finishReason ?? 'stop', steps: failed.length ? [{ content: failed }] : [] };
  };
  return { agent: { generate } as unknown as Agent, prompts };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

describe('createTriagePipeline', () => {
  let dir: string;
  let storage: SqliteFeedStorage;
  let triageStore: SqliteTriageStore;

  beforeEach(async () => {
    dir = await makeTempDir('kb-triage-pipeline-');
    const url = `file:${path.join(dir, 'memory-feed.db')}`;
    storage = createSqliteFeedStorage(url);
    triageStore = createSqliteTriageStore(url);
    await storage.init();
    await triageStore.init();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await triageStore.close();
    await storage.close();
    await removeTempDir(dir);
  });

  function makePipeline(agent: Agent, overrides: Partial<Parameters<typeof createTriagePipeline>[0]> = {}): TriagePipeline {
    return createTriagePipeline({
      storage,
      triageStore,
      agent,
      batchLimit: 10,
      batchMaxChars: 10_000,
      ...overrides,
    });
  }

  it('marks exactly the batch triaged on a clean finish and puts the row in the prompt', async () => {
    // Three rows against a batch of two: the third must stay untriaged.
    const first = await storage.ingestEvent(actionEvent({ timestamp: '2026-11-20T09:00:00.000Z' }));
    const second = await storage.ingestEvent(
      actionEvent({
        sourceid: 'test:triage-pipeline-0002',
        timestamp: '2026-11-20T09:01:00.000Z',
        title: 'Book the annual check-up',
      }),
    );
    const third = await storage.ingestEvent(
      actionEvent({
        sourceid: 'test:triage-pipeline-0003',
        timestamp: '2026-11-20T09:02:00.000Z',
        title: 'Renew the parking pass',
      }),
    );
    const { agent, prompts } = fakeAgent();
    const pipeline = makePipeline(agent, { batchLimit: 2 });

    const result = await pipeline.run('manual');

    expect(result).toMatchObject({
      status: 'success',
      triaged: 2,
      ids: [first.id, second.id],
      finishReason: 'stop',
      toolFailures: 0,
    });
    expect(result.runId).toEqual(expect.any(String));
    expect((await storage.getUntriaged(10)).map((row) => row.id)).toEqual([third.id]);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('Dentist appointment needs rescheduling');
    expect(prompts[0]).toContain('Book the annual check-up');
    expect(prompts[0]).not.toContain('Renew the parking pass');
    expect(prompts[0]).not.toContain('{{');
  });

  it('counts failed tool results in the run but still marks the batch on a clean finish', async () => {
    const { id } = await storage.ingestEvent(actionEvent());
    const { agent } = fakeAgent({ failedToolCalls: 2 });
    const pipeline = makePipeline(agent);

    const result = await pipeline.run('manual');

    expect(result).toMatchObject({ status: 'success', triaged: 1, ids: [id], toolFailures: 2 });
    expect(await storage.getUntriaged(10)).toEqual([]);
  });

  it('skips without a model call when there are no untriaged rows', async () => {
    const { agent, prompts } = fakeAgent();
    const pipeline = makePipeline(agent);

    const result = await pipeline.run('schedule');

    expect(result).toEqual({ status: 'skipped', triaged: 0, reason: 'no-rows' });
    expect(prompts).toHaveLength(0);
  });

  it('is single-flight: a concurrent run is skipped while the first is in flight', async () => {
    await storage.ingestEvent(actionEvent());
    const entered = deferred();
    const release = deferred();
    const { agent } = fakeAgent({ gate: { entered: entered.resolve, release: release.promise } });
    const pipeline = makePipeline(agent);

    const firstRun = pipeline.run('manual');
    await entered.promise;
    expect(pipeline.isRunning()).toBe(true);

    await expect(pipeline.run('manual')).resolves.toEqual({ status: 'skipped', triaged: 0, reason: 'locked' });

    release.resolve();
    const first = await firstRun;
    expect(first.status).toBe('success');
    expect(first.triaged).toBe(1);
    expect(pipeline.isRunning()).toBe(false);
  });

  it('bumps the attempt counter and leaves the row untriaged on a non-stop finish', async () => {
    const { id } = await storage.ingestEvent(actionEvent());
    const { agent } = fakeAgent({ finishReason: 'length' });
    const pipeline = makePipeline(agent);

    const result = await pipeline.run('manual');

    expect(result).toMatchObject({
      status: 'failed',
      triaged: 0,
      finishReason: 'length',
      toolFailures: 0,
    });
    expect(result.error).toMatch(/finishReason: length/);
    expect(result.gaveUp).toBeUndefined();

    const [row] = await storage.getUntriaged(10);
    expect(row?.id).toBe(id);
    expect(row?.triage_attempts).toBe(1);
  });

  it('bumps the attempt counter and leaves the row untriaged when generate throws', async () => {
    const { id } = await storage.ingestEvent(actionEvent());
    const { agent } = fakeAgent({ error: new Error('triage model returned HTTP 500') });
    const pipeline = makePipeline(agent);

    const result = await pipeline.run('schedule');

    expect(result.status).toBe('failed');
    expect(result.triaged).toBe(0);
    expect(result.error).toContain('HTTP 500');
    expect(result.runId).toEqual(expect.any(String));

    const [row] = await storage.getUntriaged(10);
    expect(row?.id).toBe(id);
    expect(row?.triage_attempts).toBe(1);
  });

  it('gives up on the fourth consecutive failure: marks the row triaged and files one triaged notice', async () => {
    const { id } = await storage.ingestEvent(actionEvent());
    const { agent } = fakeAgent({ finishReason: 'length' });
    const pipeline = makePipeline(agent);

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const result = await pipeline.run('manual');
      expect(result.status).toBe('failed');
      expect(result.gaveUp).toBeUndefined();
      expect((await storage.getUntriaged(10))[0]?.triage_attempts).toBe(attempt);
    }

    const fourth = await pipeline.run('manual');

    expect(fourth.status).toBe('failed');
    expect(fourth.gaveUp).toEqual([id]);
    expect(await storage.getUntriaged(10)).toEqual([]);

    // The given-up row and its notice are both triaged; the notice is the pending-note source.
    const rows = await storage.getUnprocessed(10);
    const failedRow = rows.find((row) => row.id === id);
    const notice = rows.find((row) => row.sourceid === `triage-error:${id}:4`);

    expect(failedRow?.is_triaged).toBe(1);
    expect(notice).toMatchObject({
      source: 'conversation',
      title: 'Could not file "Dentist appointment needs rescheduling" after 4 attempts',
      is_triaged: 1,
    });
    expect(JSON.parse(notice!.body)).toMatchObject({
      kind: 'triage-error',
      feedRowId: id,
      attempts: 4,
    });
    expect(JSON.parse(notice!.body).lastError).toMatch(/finishReason: length/);
  });

  it('still triages normally when a row with three failed attempts succeeds on the next run', async () => {
    const { id } = await storage.ingestEvent(actionEvent());
    for (let attempt = 0; attempt < 3; attempt += 1) await storage.bumpTriageAttempts([id]);
    const { agent } = fakeAgent();
    const pipeline = makePipeline(agent);

    const result = await pipeline.run('manual');

    expect(result).toMatchObject({ status: 'success', triaged: 1, ids: [id] });
    expect(result.gaveUp).toBeUndefined();
    expect(await storage.getUntriaged(10)).toEqual([]);
  });
});
