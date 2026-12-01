import { readFile } from 'node:fs/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { createTool } from '@mastra/core/tools';
import { RequestContext } from '@mastra/core/request-context';

import { createSqliteFeedStorage, type SqliteFeedStorage } from '../feed-db.js';
import { createMemoryEditorAgent } from '../memory-agent.js';
import { createMemoryPipeline, type MemoryPipeline, type PipelineResult } from '../pipeline.js';
import { createFileSystemPageStore, type FileSystemPageStore } from '../store.js';
import { createMemoryTools, KB_RUN_ID_KEY } from '../tools.js';
import type { FeedConnector, FeedEvent } from '../types.js';
import { promptText, scriptedModel, toolFailures, type ScriptedModel } from './helpers/scripted-model.js';
import { makeTempDir, removeTempDir } from './helpers/temp.js';

const NOTE = 'Jane Doe is Sam Example’s dentist and prefers morning appointments.';

/** One unprocessed chat note, distinct from the fixtures used by the other test files. */
function noteEvent(overrides: Partial<FeedEvent> = {}): FeedEvent {
  return {
    source: 'conversation',
    sourceid: 'pipeline-note-0001',
    timestamp: '2026-02-11T09:15:00.000Z',
    title: 'Jane Doe is my dentist',
    content: NOTE,
    kind: 'fact',
    ...overrides,
  };
}

/** A connector that records the cursors it was asked for. */
function countingConnector(
  events: FeedEvent[],
  overrides: Partial<FeedConnector> = {},
): FeedConnector & { cursors: (string | null)[] } {
  const cursors: (string | null)[] = [];
  return {
    id: 'fake-mail',
    source: 'email',
    cursors,
    async fetchSince(cursor) {
      cursors.push(cursor);
      return { events, nextCursor: null };
    },
    ...overrides,
  };
}

/** A deferred the test resolves to release a blocked tool call. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const janeDoePage = {
  memory_folder: 'People',
  title: 'Jane Doe',
  description: 'Sam Example’s dentist',
  aliases: ['Jane'],
  original_source: 'conversation',
  staleness: 2,
  tags: ['health'],
  email: 'jane.doe@example.com',
  page_content: 'Jane Doe is Sam Example’s dentist. She prefers morning appointments.',
};

describe('createMemoryEditorAgent', () => {
  let storage: SqliteFeedStorage;
  let memoryDir: string;
  let store: FileSystemPageStore;

  beforeEach(async () => {
    storage = createSqliteFeedStorage(':memory:');
    await storage.init();
    memoryDir = await makeTempDir('kb-agent-');
    store = createFileSystemPageStore(memoryDir);
    await store.init();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await storage.close();
    await removeTempDir(memoryDir);
  });

  it('is the "memory-editor" agent with the memory tools and a high step budget', async () => {
    const agent = createMemoryEditorAgent({
      model: scriptedModel([{ text: 'nothing to do' }]),
      tools: createMemoryTools({ storage, store }),
      storage,
    });

    expect(agent.id).toBe('memory-editor');
    expect(agent.name).toBe('Memory Editor');
    expect(Object.keys(await agent.listTools()).sort()).toEqual([
      'add_related_link',
      'append_memory_entry',
      'append_memory_log',
      'edit_memory_metadata',
      'read_memory',
      'write_general_memory',
    ]);
    const defaults = await agent.getDefaultOptions();
    expect(defaults.maxSteps).toBe(100);
  });

  it('logs only input-validation failures, with the tool name, input, and run id', async () => {
    const model = scriptedModel([
      // `memory_folder` is not one of the folders and `title` is empty: a validation failure
      // that never reaches the tool's execute, so only the agent hook can log it.
      { toolCalls: [{ toolName: 'write_general_memory', args: { memory_folder: 'NotAFolder', title: '' } }] },
      { text: 'I could not record that.' },
    ]);
    const agent = createMemoryEditorAgent({ model, tools: createMemoryTools({ storage, store }), storage });
    const requestContext = new RequestContext();
    requestContext.set(KB_RUN_ID_KEY, 'run-validation-1');

    const result = await agent.generate('Record Jane Doe.', { maxSteps: 5, requestContext });

    expect(result.finishReason).toBe('stop');
    expect(toolFailures(result)).toHaveLength(1);

    const logs = await storage.listToolCalls({ runId: 'run-validation-1' });
    expect(logs).toHaveLength(1);
    const [log] = logs;
    expect(log?.tool).toBe('write_general_memory');
    expect(log?.run_id).toBe('run-validation-1');
    expect(JSON.parse(log!.arguments)).toEqual({ memory_folder: 'NotAFolder', title: '' });
    const output = JSON.parse(log!.output) as { error?: unknown; validationErrors?: unknown };
    expect(output.error).toBe(true);
    expect(output.validationErrors).toBeDefined();
  });

  it('does not log successful tool calls from the hook (the tools log themselves once)', async () => {
    const model = scriptedModel([
      { toolCalls: [{ toolName: 'write_general_memory', args: janeDoePage }] },
      { text: 'Recorded Jane Doe.' },
    ]);
    const agent = createMemoryEditorAgent({ model, tools: createMemoryTools({ storage, store }), storage });

    await agent.generate('Record Jane Doe.', { maxSteps: 5 });

    const logs = await storage.listToolCalls();
    expect(logs).toHaveLength(1);
    expect(logs[0]?.tool).toBe('write_general_memory');
    expect(logs[0]?.run_id).toBeNull();
  });

  it('never fails a tool call when the failure log cannot be written', async () => {
    const logToolCall = vi
      .spyOn(storage, 'logToolCall')
      .mockRejectedValue(new Error('SQLITE_BUSY: database is locked'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const model = scriptedModel([
      { toolCalls: [{ toolName: 'write_general_memory', args: { memory_folder: 'NotAFolder', title: '' } }] },
      { text: 'I could not record that.' },
    ]);
    const agent = createMemoryEditorAgent({ model, tools: createMemoryTools({ storage, store }), storage });

    const result = await agent.generate('Record Jane Doe.', { maxSteps: 5 });

    expect(logToolCall).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalled();
    expect(result.finishReason).toBe('stop');
    expect(toolFailures(result)).toHaveLength(1);
  });
});

describe('createMemoryPipeline', () => {
  let storage: SqliteFeedStorage;
  let memoryDir: string;
  let store: FileSystemPageStore;

  beforeEach(async () => {
    storage = createSqliteFeedStorage(':memory:');
    await storage.init();
    memoryDir = await makeTempDir('kb-pipeline-');
    store = createFileSystemPageStore(memoryDir);
    await store.init();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await storage.close();
    await removeTempDir(memoryDir);
  });

  /** A pipeline wired to the real storage, the real page store, and a real editor agent. */
  function makePipeline(
    model: ScriptedModel,
    overrides: Partial<Parameters<typeof createMemoryPipeline>[0]> = {},
    extraTools: Record<string, ReturnType<typeof createTool>> = {},
  ): { pipeline: MemoryPipeline; agent: ReturnType<typeof createMemoryEditorAgent> } {
    const agent = createMemoryEditorAgent({
      model,
      tools: { ...createMemoryTools({ storage, store }), ...extraTools },
      storage,
    });
    const pipeline = createMemoryPipeline({
      storage,
      store,
      agent,
      connectors: [],
      batchLimit: 10,
      batchMaxChars: 10_000,
      ...overrides,
    });
    return { pipeline, agent };
  }

  it('processes the batch, marks the rows, logs under the run id, and rebuilds the index', async () => {
    // Three rows against a batch of two: the third must stay unprocessed.
    const first = await storage.ingestEvent(noteEvent({ timestamp: '2026-02-11T09:15:00.000Z' }));
    const second = await storage.ingestEvent(
      noteEvent({ sourceid: 'pipeline-note-0002', timestamp: '2026-02-11T09:16:00.000Z', title: 'Dentist moved' }),
    );
    const third = await storage.ingestEvent(
      noteEvent({ sourceid: 'pipeline-note-0003', timestamp: '2026-02-11T09:17:00.000Z', title: 'Parking pass due' }),
    );
    const rebuild = vi.spyOn(store, 'rebuildIndex');

    const model = scriptedModel([
      {
        toolCalls: [
          { toolName: 'write_general_memory', args: janeDoePage },
          { toolName: 'append_memory_log', args: { line: 'Recorded Jane Doe from a chat note.' } },
        ],
      },
      { text: 'Recorded Jane Doe.' },
    ]);
    const { pipeline } = makePipeline(model, { batchLimit: 2 });

    const result = await pipeline.run('manual');

    expect(result.status).toBe('success');
    expect(result.processed).toBe(2);
    expect(result.ids).toEqual([first.id, second.id]);
    expect(result.finishReason).toBe('stop');
    expect(result.toolFailures).toBe(0);
    expect(result.runId).toEqual(expect.any(String));
    expect(result.ingest).toEqual([]);

    // The rows the prompt contained are the rows marked; the row beyond the batch is not.
    expect((await storage.getUnprocessed(10)).map((row) => row.id)).toEqual([third.id]);
    expect(rebuild).toHaveBeenCalledTimes(1);
    expect(await store.readPage('People/Jane-Doe')).not.toBeNull();

    // The index on disk (not just the rendered tables) was regenerated.
    const index = await readFile(`${memoryDir}/_index.md`, 'utf8');
    expect(index).toContain('[[People/Jane-Doe]]');

    // Both successes (via the tool logger) carry this run's id, so the request context reached them.
    const logs = await storage.listToolCalls({ runId: result.runId });
    expect(logs.map((log) => log.tool).sort()).toEqual(['append_memory_log', 'write_general_memory']);

    // The prompt carried the batch, the (empty) index, and the folder list.
    const firstPrompt = model.calls[0] ? promptText(model.calls[0]) : '';
    expect(firstPrompt).toContain(NOTE);
    expect(firstPrompt).toContain('(no pages yet)');
    expect(firstPrompt).toContain('Jane Doe is my dentist');
    expect(firstPrompt).toContain('Dentist moved');
    expect(firstPrompt).not.toContain('Parking pass due');
    expect(firstPrompt).toContain('- People/ —');
  });

  it('skips without a model call when there are no unprocessed rows, still rebuilding the index', async () => {
    const rebuild = vi.spyOn(store, 'rebuildIndex');
    const model = scriptedModel([]);
    const { pipeline } = makePipeline(model);

    const result = await pipeline.run('schedule');

    expect(result).toMatchObject<PipelineResult>({ status: 'skipped', processed: 0, reason: 'no-rows' });
    expect(model.calls).toHaveLength(0);
    expect(rebuild).toHaveBeenCalledTimes(1);
  });

  it('treats a non-stop finishReason as a failure and leaves the rows unprocessed', async () => {
    await storage.ingestEvent(noteEvent());
    const rebuild = vi.spyOn(store, 'rebuildIndex');
    const model = scriptedModel([{ text: 'I only got partway through', finishReason: 'length' }]);
    const { pipeline } = makePipeline(model);

    const result = await pipeline.run('manual');

    expect(result.status).toBe('failed');
    expect(result.processed).toBe(0);
    expect(result.finishReason).toBe('length');
    expect(result.error).toMatch(/finishReason: length/);
    expect(await storage.getUnprocessed(10)).toHaveLength(1);
    expect(rebuild).toHaveBeenCalledTimes(1);
  });

  it('reports a rejected generate() as a failure and leaves the rows unprocessed', async () => {
    await storage.ingestEvent(noteEvent());
    const rebuild = vi.spyOn(store, 'rebuildIndex');
    const model = scriptedModel([{ error: 'editor model returned HTTP 500' }]);
    const { pipeline } = makePipeline(model);

    const result = await pipeline.run('schedule');

    expect(result.status).toBe('failed');
    expect(result.processed).toBe(0);
    expect(result.error).toContain('HTTP 500');
    expect(result.runId).toEqual(expect.any(String));
    expect(await storage.getUnprocessed(10)).toHaveLength(1);
    expect(rebuild).toHaveBeenCalledTimes(1);
  });

  it('counts tool failures but still marks the batch on a clean finish', async () => {
    await storage.ingestEvent(noteEvent());
    const model = scriptedModel([
      { toolCalls: [{ toolName: 'no_such_tool', args: { value: 'Jane Doe' } }] },
      { text: 'That tool does not exist.' },
    ]);
    const { pipeline } = makePipeline(model);

    const result = await pipeline.run('manual');

    expect(result.status).toBe('success');
    expect(result.toolFailures).toBe(1);
    expect(result.processed).toBe(1);
    expect(await storage.getUnprocessed(10)).toEqual([]);
  });

  it('is single-flight: a concurrent run is skipped while the first still works', async () => {
    await storage.ingestEvent(noteEvent());
    const entered = deferred();
    const release = deferred();
    const slowTool = createTool({
      id: 'slow_tool',
      description: 'Test-only tool that blocks until the test releases it.',
      inputSchema: z.object({}),
      outputSchema: z.object({ ok: z.literal(true) }),
      execute: async () => {
        entered.resolve();
        await release.promise;
        return { ok: true as const };
      },
    });
    const model = scriptedModel([{ toolCalls: [{ toolName: 'slow_tool', args: {} }] }, { text: 'Done.' }]);
    const { pipeline } = makePipeline(model, {}, { slow_tool: slowTool });

    const firstRun = pipeline.run('manual');
    await entered.promise;
    expect(pipeline.isRunning()).toBe(true);

    const second = await pipeline.run('manual');
    expect(second).toMatchObject<PipelineResult>({ status: 'skipped', processed: 0, reason: 'locked' });

    release.resolve();
    const first = await firstRun;
    expect(first.status).toBe('success');
    expect(first.processed).toBe(1);
    expect(pipeline.isRunning()).toBe(false);
  });

  it('runs ingest for schedule/manual runs only', async () => {
    await storage.ingestEvent(noteEvent());
    const connector = countingConnector([
      {
        source: 'email',
        sourceid: 'pipeline-mail-0001',
        timestamp: '2026-02-12T07:00:00.000Z',
        title: 'Invoice from Example Dental',
        content: 'Jane Doe’s cleaning invoice is due.',
      },
    ]);
    const model = scriptedModel([{ text: 'Nothing to change.' }, { text: 'Nothing to change.' }]);
    const { pipeline } = makePipeline(model, { connectors: [connector] });

    const remembered = await pipeline.run('remember');
    expect(connector.cursors).toEqual([]);
    expect(remembered.ingest).toBeUndefined();
    expect(remembered.status).toBe('success');
    expect(remembered.processed).toBe(1);

    const manual = await pipeline.run('manual');
    expect(connector.cursors).toEqual([null]);
    expect(manual.ingest).toEqual([{ connector: 'fake-mail', fetched: 1, inserted: 1 }]);
    expect(manual.status).toBe('success');
    expect(manual.processed).toBe(1);
    expect(await storage.getUnprocessed(10)).toEqual([]);
  });

  it('reports the per-connector ingest result when the batch is empty afterwards', async () => {
    const connector = countingConnector([], {
      id: 'empty-mail',
      async fetchSince() {
        return { events: [], nextCursor: 'cursor-1' };
      },
    });
    const model = scriptedModel([]);
    const { pipeline } = makePipeline(model, { connectors: [connector] });

    const result = await pipeline.run('schedule');

    expect(result).toMatchObject({ status: 'skipped', reason: 'no-rows' });
    expect(result.ingest).toEqual([{ connector: 'empty-mail', fetched: 0, inserted: 0 }]);
    expect(model.calls).toHaveLength(0);
  });

  it('does not throw when the index rebuild fails, and still releases the lock', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(store, 'rebuildIndex').mockRejectedValue(new Error('EACCES: permission denied'));
    await storage.ingestEvent(noteEvent());
    const model = scriptedModel([{ text: 'Nothing to change.' }]);
    const { pipeline } = makePipeline(model);

    const result = await pipeline.run('manual');

    expect(result.status).toBe('success');
    expect(pipeline.isRunning()).toBe(false);
    expect(consoleError).toHaveBeenCalled();
    await expect(pipeline.run('manual')).resolves.toMatchObject({ status: 'skipped', reason: 'no-rows' });
  });
});
