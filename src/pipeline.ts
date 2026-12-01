import { randomUUID } from 'node:crypto';

import type { Agent } from '@mastra/core/agent';
import type { ObservabilityContext } from '@mastra/core/observability';
import { RequestContext } from '@mastra/core/request-context';

import { runIngest, type ConnectorIngestResult } from './ingest.js';
import { buildEditorPrompt, buildUnprocessedBlock } from './prompt.js';
import { KB_RUN_ID_KEY } from './tools.js';
import type { FeedConnector, FeedStorage, PageStore } from './types.js';

/** What started the run. Only `schedule` and `manual` runs poll the connectors. */
export type PipelineTrigger = 'schedule' | 'manual' | 'remember';

/**
 * Outcome of one `run()`. The pipeline never throws: model, tool-run, and storage failures
 * come back as `status: 'failed'` with an `error`, because the caller is a workflow step or
 * a debounced timer that only logs.
 */
export interface PipelineResult {
  /** `success` (the batch was edited and marked), `failed`, or `skipped` (nothing to do). */
  status: 'success' | 'failed' | 'skipped';
  /** Feed rows marked processed. 0 unless the run succeeded, so a retry re-sends them. */
  processed: number;
  /** Ids of the rows this run marked processed. */
  ids?: string[];
  /** Id of this run, for grouping the tool log rows it produced. */
  runId?: string;
  /** Tool results the model saw as failures. Counted for diagnostics only; they do not block. */
  toolFailures?: number;
  /** `finishReason` of the editor's last step, when it returned one. */
  finishReason?: string;
  /** Why the run failed, when it did. */
  error?: string;
  /** Why the run was skipped: `locked` (another run is in progress) or `no-rows`. */
  reason?: string;
  /** Per-connector ingest results; present only when this run polled the connectors. */
  ingest?: ConnectorIngestResult[];
}

export interface MemoryPipelineDeps {
  storage: FeedStorage;
  store: PageStore;
  /** The memory editor agent from `createMemoryEditorAgent`. */
  agent: Agent;
  /** Polled by `schedule` and `manual` runs, never by `remember` runs. */
  connectors?: FeedConnector[];
  /** Max feed rows per run; default 25 (config `batchLimit`). */
  batchLimit?: number;
  /** Char budget for the unprocessed block; default 24000 (config `batchMaxChars`). */
  batchMaxChars?: number;
  /** Editor prompt override; defaults to the bundled template (config `editorPromptPath`). */
  editorPromptPath?: string;
  /** Agent step budget for one run; default 100 (the editor agent's own default). */
  maxSteps?: number;
  /** Clock used for connector state; defaults to the real time. */
  now?: () => Date;
}

export interface MemoryPipeline {
  /** Run one ingest + edit pass. Single-flight: a second concurrent call is skipped. */
  run(trigger: PipelineTrigger): Promise<PipelineResult>;
  /** True while a run holds the lock. */
  isRunning(): boolean;
  /** The same run as separate phases, for the workflow's step graph. */
  phases: MemoryPipelinePhases;
}

const DEFAULT_BATCH_LIMIT = 25;
const DEFAULT_BATCH_MAX_CHARS = 24_000;
const DEFAULT_MAX_STEPS = 100;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The parts of a generate result this module inspects (success/failure counting). */
interface GenerateResultLike {
  finishReason?: unknown;
  steps: ReadonlyArray<{ content: readonly unknown[] }>;
}

interface ToolResultPart {
  type?: unknown;
  output?: { type?: unknown; value?: unknown };
}

/**
 * A tool result the model saw as a failure: a thrown tool, an unknown tool name, or an
 * input-validation refusal. Mirrors the shapes in `__tests__/helpers/scripted-model.ts`.
 */
function isToolFailure(part: unknown): part is ToolResultPart {
  const { type, output } = (part ?? {}) as ToolResultPart;
  if (type !== 'tool-result' || !output) return false;
  if (output.type === 'error-text' || output.type === 'error-json') return true;
  const value = output.value as { error?: unknown } | null | undefined;
  return output.type === 'json' && typeof value === 'object' && value !== null && value.error === true;
}

function countToolFailures(result: GenerateResultLike): number {
  let count = 0;
  for (const step of result.steps) {
    for (const part of step.content) if (isToolFailure(part)) count += 1;
  }
  return count;
}

/** What a phase reports to the workflow graph: counts and ids only, never feed or mail text. */
export interface PhaseSummary {
  /** Handle for the in-flight run; the next phase takes it. */
  token: string;
  /** `ok` to keep going, or the terminal status this run already reached (later phases no-op). */
  outcome: 'ok' | PipelineResult['status'];
  /** Why the run stopped early (`locked`, `no-rows`) or the error that failed it. */
  detail?: string;
  /** Feed rows in the batch. */
  batchSize?: number;
  /** Ids of the rows in the batch. */
  ids?: string[];
  /** Size of the editor prompt, in characters. */
  promptChars?: number;
  /** Per-connector ingest results. */
  ingest?: ConnectorIngestResult[];
  /** Editor tool calls by tool name. */
  toolCalls?: Record<string, number>;
  /** Tool results the editor saw as failures. */
  toolFailures?: number;
  finishReason?: string;
}

/** Observability handles a workflow step can hand to the agent so its spans nest under the step. */
export type PhaseObservability = Partial<ObservabilityContext>;

/**
 * `run()` is these four phases in order; the workflow runs each as its own step. Phases never
 * throw: a failure is recorded on the run and every later phase becomes a no-op until `finish`,
 * which always releases the lock.
 */
export interface MemoryPipelinePhases {
  /** Take the lock and, unless the trigger is `remember`, poll the connectors. */
  begin(trigger: PipelineTrigger): Promise<PhaseSummary>;
  /** Build the batch and the editor prompt. */
  prepare(token: string): Promise<PhaseSummary>;
  /** Let the editor agent work through the batch. */
  edit(token: string, observability?: PhaseObservability): Promise<PhaseSummary>;
  /** Mark the batch processed, rebuild the index, release the lock, and return the result. */
  finish(token: string): Promise<PipelineResult>;
}

/** The parts of a generate result that name tool calls. */
function countToolCalls(result: GenerateResultLike): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const step of result.steps) {
    for (const part of step.content) {
      const { type, toolName } = (part ?? {}) as { type?: unknown; toolName?: unknown };
      if (type === 'tool-call' && typeof toolName === 'string') counts[toolName] = (counts[toolName] ?? 0) + 1;
    }
  }
  return counts;
}

/**
 * The memory pipeline: ingest (scheduled/manual only), build the prompt from the unprocessed
 * rows, let the editor agent work, then mark exactly those rows processed and rebuild the
 * index. Marking happens only after a clean finish, so a failed run is retried by the next
 * tick; the prompt's dedup rules and `append_memory_entry` cover the partially-written case.
 *
 * The lock is in-process: it covers scheduled, manual, and `remember` runs of one server.
 * Two server processes over the same feed database are unsupported (see the module README).
 *
 * shortcut: a workflow run cancelled between `begin` and `finish` leaves the lock held until the
 * server restarts; add a stale-lock timeout if cancelling runs from Studio becomes routine.
 */
export function createMemoryPipeline(deps: MemoryPipelineDeps): MemoryPipeline {
  const { storage, store, agent } = deps;
  const connectors = deps.connectors ?? [];
  const batchLimit = deps.batchLimit ?? DEFAULT_BATCH_LIMIT;
  const batchMaxChars = deps.batchMaxChars ?? DEFAULT_BATCH_MAX_CHARS;
  const maxSteps = deps.maxSteps ?? DEFAULT_MAX_STEPS;

  let running = false;

  /** In-flight runs by token. Batch and prompt text stay here, out of workflow snapshots. */
  interface RunState {
    ownsLock: boolean;
    ingest?: ConnectorIngestResult[];
    runId?: string;
    block?: Awaited<ReturnType<typeof buildUnprocessedBlock>>;
    prompt?: string;
    finishReason?: string;
    toolFailures?: number;
    /** Set once the run reaches a terminal outcome; later phases then do nothing. */
    result?: PipelineResult;
  }
  const runs = new Map<string, RunState>();

  function failed(state: RunState, error: unknown, extra: Partial<PipelineResult> = {}): PipelineResult {
    return {
      status: 'failed',
      processed: 0,
      ...(state.runId ? { runId: state.runId } : {}),
      error: errorMessage(error),
      ...extra,
      ...(state.ingest ? { ingest: state.ingest } : {}),
    };
  }

  function summarize(token: string, state: RunState): PhaseSummary {
    const { result, block } = state;
    return {
      token,
      outcome: result?.status ?? 'ok',
      ...(result ? { detail: result.error ?? result.reason } : {}),
      ...(block ? { batchSize: block.ids.length, ids: block.ids } : {}),
      ...(state.prompt ? { promptChars: state.prompt.length } : {}),
      ...(state.ingest ? { ingest: state.ingest } : {}),
      ...(state.finishReason ? { finishReason: state.finishReason } : {}),
      ...(state.toolFailures !== undefined ? { toolFailures: state.toolFailures } : {}),
    };
  }

  function stateOf(token: string): RunState {
    const state = runs.get(token);
    if (!state) throw new Error(`unknown memory pipeline run "${token}"`);
    return state;
  }

  async function begin(trigger: PipelineTrigger): Promise<PhaseSummary> {
    const token = randomUUID();
    // Single-flight lock. Checked and taken before any await so two callers cannot race.
    if (running) {
      const state: RunState = { ownsLock: false, result: { status: 'skipped', processed: 0, reason: 'locked' } };
      runs.set(token, state);
      return summarize(token, state);
    }
    running = true;
    const state: RunState = { ownsLock: true };
    runs.set(token, state);
    try {
      // Poll the connectors only for runs that are expected to fetch new data.
      if (trigger !== 'remember') {
        state.ingest = await runIngest(storage, connectors, deps.now ? { now: deps.now } : {});
      }
    } catch (error) {
      state.result = failed(state, error);
    }
    return summarize(token, state);
  }

  async function prepare(token: string): Promise<PhaseSummary> {
    const state = stateOf(token);
    if (state.result) return summarize(token, state);
    try {
      // No new rows means no model call at all.
      const block = await buildUnprocessedBlock(storage, { limit: batchLimit, maxChars: batchMaxChars });
      if (block.ids.length === 0) {
        state.result = { status: 'skipped', processed: 0, reason: 'no-rows', ...(state.ingest ? { ingest: state.ingest } : {}) };
        return summarize(token, state);
      }
      state.block = block;
      // Group this run's tool log rows under one id.
      state.runId = randomUUID();
      state.prompt = await buildEditorPrompt(
        { storage, store, ...(deps.editorPromptPath ? { templatePath: deps.editorPromptPath } : {}) },
        { limit: batchLimit, maxChars: batchMaxChars, unprocessed: block },
      );
    } catch (error) {
      state.result = failed(state, error);
    }
    return summarize(token, state);
  }

  async function edit(token: string, observability: PhaseObservability = {}): Promise<PhaseSummary> {
    const state = stateOf(token);
    if (state.result || state.prompt === undefined || state.runId === undefined) return summarize(token, state);

    const requestContext = new RequestContext();
    requestContext.set(KB_RUN_ID_KEY, state.runId);

    let generation: GenerateResultLike;
    try {
      generation = await agent.generate(state.prompt, {
        maxSteps,
        requestContext,
        ...(observability.tracingContext ? { tracingContext: observability.tracingContext } : {}),
      });
    } catch (error) {
      state.result = failed(state, error);
      return summarize(token, state);
    }

    // Only a clean final step is a success: `tool-calls` (step budget exhausted) and `length`
    // mean the batch may be half-written, so it must not be marked.
    const finishReason = typeof generation.finishReason === 'string' ? generation.finishReason : undefined;
    // Tool failures are reported, but they do not block marking.
    const toolFailures = countToolFailures(generation);
    if (finishReason) state.finishReason = finishReason;
    state.toolFailures = toolFailures;

    if (finishReason !== 'stop') {
      state.result = failed(state, `memory editor did not finish cleanly (finishReason: ${finishReason ?? 'unknown'})`, {
        ...(finishReason ? { finishReason } : {}),
        toolFailures,
      });
    }
    return { ...summarize(token, state), toolCalls: countToolCalls(generation) };
  }

  async function finish(token: string): Promise<PipelineResult> {
    const state = stateOf(token);
    try {
      if (!state.result && state.block) {
        try {
          // Mark only the rows this prompt contained.
          await storage.markProcessed(state.block.ids);
          state.result = {
            status: 'success',
            processed: state.block.ids.length,
            ids: state.block.ids,
            ...(state.runId ? { runId: state.runId } : {}),
            ...(state.finishReason ? { finishReason: state.finishReason } : {}),
            ...(state.toolFailures !== undefined ? { toolFailures: state.toolFailures } : {}),
            ...(state.ingest ? { ingest: state.ingest } : {}),
          };
        } catch (error) {
          state.result = failed(state, error);
        }
      }
      return state.result ?? failed(state, 'memory pipeline finished before preparing a batch');
    } finally {
      if (state.ownsLock) {
        // Always rebuild: a failed or skipped run may still follow partial writes, and the next
        // prompt's index must match the pages on disk. Index errors must not mask the result
        // or keep the lock held.
        try {
          await store.rebuildIndex();
        } catch (error) {
          console.error(`[knowledge-base] failed to rebuild the memory index: ${errorMessage(error)}`);
        }
        running = false;
      }
      runs.delete(token);
    }
  }

  async function run(trigger: PipelineTrigger): Promise<PipelineResult> {
    const { token } = await begin(trigger);
    await prepare(token);
    await edit(token);
    return finish(token);
  }

  return { run, isRunning: () => running, phases: { begin, prepare, edit, finish } };
}
