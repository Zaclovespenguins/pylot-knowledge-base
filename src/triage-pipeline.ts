/**
 * The triage pipeline: turns untriaged feed rows into triage items. The memory pipeline
 * (`./pipeline.ts`) is the template; triage has its own lock so the two never block each
 * other, and it never writes pages, so there is no index rebuild.
 */
import { randomUUID } from 'node:crypto';

import type { Agent } from '@mastra/core/agent';
import type { ObservabilityContext } from '@mastra/core/observability';
import { RequestContext } from '@mastra/core/request-context';

import { buildTriagePrompt, buildUntriagedBlock } from './prompt.js';
import { KB_RUN_ID_KEY } from './tools.js';
import type { TriageStore } from './triage-store.js';
import type { FeedRow, FeedStorage } from './types.js';

/** What started the run. The workflow fires `schedule`; `manual` and `triage` run on demand. */
export type TriageTrigger = 'schedule' | 'manual' | 'triage';

/**
 * Outcome of one `run()`. The pipeline never throws: model, tool-run, and storage failures
 * come back as `status: 'failed'` with an `error`, because the caller is a workflow step that
 * only logs.
 */
export interface TriagePipelineResult {
  /** `success` (the batch was marked), `failed`, or `skipped` (nothing to do). */
  status: 'success' | 'failed' | 'skipped';
  /** Feed rows marked triaged. 0 unless the run succeeded. */
  triaged: number;
  /** Ids of the rows this run marked triaged. */
  ids?: string[];
  /** Id of this run, for grouping the tool log rows it produced. */
  runId?: string;
  /** `finishReason` of the triage agent's last step, when it returned one. */
  finishReason?: string;
  /** Tool results the model saw as failures. Counted for diagnostics only; they do not block. */
  toolFailures?: number;
  /** Why the run failed, when it did. */
  error?: string;
  /** Why the run was skipped: `locked` (another run is in progress), `no-rows`, or `disabled` (module off). */
  reason?: 'locked' | 'no-rows' | 'disabled';
  /** Row ids flipped to triaged after more than three failed attempts. */
  gaveUp?: string[];
}

export interface TriagePipelineDeps {
  storage: FeedStorage;
  triageStore: TriageStore;
  /** The triage agent from `createTriageAgent`. */
  agent: Agent;
  /** Max feed rows per run; default 25 (config `batchLimit`). */
  batchLimit?: number;
  /** Char budget for the untriaged block; default 24000 (config `batchMaxChars`). */
  batchMaxChars?: number;
  /** Agent step budget for one run; default 25 (the triage agent's own default). */
  maxSteps?: number;
}

export interface TriagePipeline {
  /** Run one triage pass. Single-flight: a second concurrent call is skipped. */
  run(trigger: TriageTrigger): Promise<TriagePipelineResult>;
  /** True while a run holds the lock. */
  isRunning(): boolean;
  /** The same run as separate phases, for the workflow's step graph. */
  phases: TriagePipelinePhases;
}

const DEFAULT_BATCH_LIMIT = 25;
const DEFAULT_BATCH_MAX_CHARS = 24_000;
const DEFAULT_MAX_STEPS = 25;
/** `triage_attempts` counts failed runs; a row is given up once it has more than this. */
const MAX_TRIAGE_ATTEMPTS = 3;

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
export interface TriagePhaseSummary {
  /** Handle for the in-flight run; the next phase takes it. */
  token: string;
  /** `ok` to keep going, or the terminal status this run already reached (later phases no-op). */
  outcome: 'ok' | TriagePipelineResult['status'];
  /** Why the run stopped early (`locked`, `no-rows`) or the error that failed it. */
  detail?: string;
  /** Feed rows in the batch. */
  batchSize?: number;
  /** Ids of the rows in the batch. */
  ids?: string[];
  /** Size of the triage prompt, in characters. */
  promptChars?: number;
  /** Triage tool calls by tool name. */
  toolCalls?: Record<string, number>;
  /** Tool results the agent saw as failures. */
  toolFailures?: number;
  finishReason?: string;
  /** Row ids given up on after repeated failures. */
  gaveUp?: string[];
}

/** Observability handles a workflow step can hand to the agent so its spans nest under the step. */
export type TriagePhaseObservability = Partial<ObservabilityContext>;

/**
 * `run()` is these four phases in order; the workflow runs each as its own step. Phases never
 * throw: a failure is recorded on the run and every later phase becomes a no-op until `finish`,
 * which always releases the lock.
 */
export interface TriagePipelinePhases {
  /** Take the lock. */
  begin(trigger: TriageTrigger): Promise<TriagePhaseSummary>;
  /** Build the batch and the triage prompt. */
  prepare(token: string): Promise<TriagePhaseSummary>;
  /** Let the triage agent work through the batch; a failed attempt is counted here. */
  triage(token: string, observability?: TriagePhaseObservability): Promise<TriagePhaseSummary>;
  /** Mark the batch triaged, release the lock, and return the result. */
  finish(token: string): Promise<TriagePipelineResult>;
}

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
 * The triage pipeline: read the oldest untriaged rows, let the triage agent file items, then
 * mark exactly those rows triaged. Marking happens only after a clean finish, so a failed run
 * is retried by the next tick. Each failed row counts an attempt; after more than three the
 * row is marked triaged anyway and a conversation notice tells the user it could not be filed.
 *
 * The lock is in-process, like the memory pipeline's: it covers scheduled and manual runs of
 * one server. Two server processes over the same feed database are unsupported.
 *
 * shortcut: a workflow run cancelled between `begin` and `finish` leaves the lock held until the
 * server restarts; add a stale-lock timeout if cancelling runs from Studio becomes routine.
 */
export function createTriagePipeline(deps: TriagePipelineDeps): TriagePipeline {
  const { storage, agent } = deps;
  const batchLimit = deps.batchLimit ?? DEFAULT_BATCH_LIMIT;
  const batchMaxChars = deps.batchMaxChars ?? DEFAULT_BATCH_MAX_CHARS;
  const maxSteps = deps.maxSteps ?? DEFAULT_MAX_STEPS;

  let running = false;

  /** In-flight runs by token. Batch and prompt text stay here, out of workflow snapshots. */
  interface RunState {
    ownsLock: boolean;
    runId?: string;
    block?: Awaited<ReturnType<typeof buildUntriagedBlock>>;
    prompt?: string;
    finishReason?: string;
    toolFailures?: number;
    /** Set once the run reaches a terminal outcome; later phases then do nothing. */
    result?: TriagePipelineResult;
  }
  const runs = new Map<string, RunState>();

  /** Give up on rows whose new attempt count passed the cap; tell the user about each one. */
  async function giveUp(
    rows: Map<string, FeedRow>,
    bumped: Array<{ id: string; attempts: number }>,
    error: string,
  ): Promise<string[]> {
    const exhausted = bumped.filter((entry) => entry.attempts > MAX_TRIAGE_ATTEMPTS);
    if (exhausted.length === 0) return [];

    // Flip them first: the notice rows must never be the reason a retry happens again.
    await storage.markTriaged(exhausted.map((entry) => entry.id));

    for (const { id, attempts } of exhausted) {
      const row = rows.get(id);
      const title = row?.title ?? 'an untriaged row';
      const notice = await storage.ingestEvent({
        source: 'conversation',
        sourceid: `triage-error:${id}:${attempts}`,
        timestamp: new Date().toISOString(),
        title: `Could not file "${title}" after ${attempts} attempts`,
        content: `Triage could not file feed row ${id}. Last error: ${error}`,
        kind: 'triage-error',
        feedRowId: id,
        attempts,
        lastError: error,
      });
      // The notice is a conversation row, so recall's pending notes would show it and the
      // next tick would triage it again. Mark it triaged as soon as it exists.
      if (notice.id) {
        await storage.markTriaged([notice.id]);
      } else {
        const pending = await storage.getUntriaged(batchLimit);
        const match = pending.find(
          (candidate) => candidate.sourceid === `triage-error:${id}:${attempts}` && candidate.source === 'conversation',
        );
        if (match) await storage.markTriaged([match.id]);
      }
    }
    return exhausted.map((entry) => entry.id);
  }

  function stateOf(token: string): RunState {
    const state = runs.get(token);
    if (!state) throw new Error(`unknown triage pipeline run "${token}"`);
    return state;
  }

  function summarize(token: string, state: RunState): TriagePhaseSummary {
    const { result, block } = state;
    return {
      token,
      outcome: result?.status ?? 'ok',
      ...(result ? { detail: result.error ?? result.reason } : {}),
      ...(block ? { batchSize: block.ids.length, ids: block.ids } : {}),
      ...(state.prompt ? { promptChars: state.prompt.length } : {}),
      ...(state.finishReason ? { finishReason: state.finishReason } : {}),
      ...(state.toolFailures !== undefined ? { toolFailures: state.toolFailures } : {}),
      ...(result?.gaveUp ? { gaveUp: result.gaveUp } : {}),
    };
  }

  /** A failed agent attempt: count it on every row, and give up on rows past the cap. */
  async function failAttempt(state: RunState, message: string, extra: Partial<TriagePipelineResult> = {}) {
    const block = state.block;
    if (!block) return;
    const bumped = await storage.bumpTriageAttempts(block.ids);
    const gaveUp = await giveUp(new Map(block.rows.map((row: FeedRow) => [row.id, row])), bumped, message);
    state.result = {
      status: 'failed',
      triaged: 0,
      ...(state.runId ? { runId: state.runId } : {}),
      ...extra,
      error: message,
      ...(gaveUp.length > 0 ? { gaveUp } : {}),
    };
  }

  async function begin(_trigger: TriageTrigger): Promise<TriagePhaseSummary> {
    const token = randomUUID();
    // Single-flight lock. Checked and taken before any await so two callers cannot race.
    if (running) {
      const state: RunState = { ownsLock: false, result: { status: 'skipped', triaged: 0, reason: 'locked' } };
      runs.set(token, state);
      return summarize(token, state);
    }
    running = true;
    const state: RunState = { ownsLock: true };
    runs.set(token, state);
    return summarize(token, state);
  }

  async function prepare(token: string): Promise<TriagePhaseSummary> {
    const state = stateOf(token);
    if (state.result) return summarize(token, state);
    try {
      // No untriaged rows means no model call at all.
      const block = await buildUntriagedBlock(storage, { limit: batchLimit, maxChars: batchMaxChars });
      if (block.ids.length === 0) {
        state.result = { status: 'skipped', triaged: 0, reason: 'no-rows' };
        return summarize(token, state);
      }
      state.block = block;
      // Group this run's tool log rows under one id.
      state.runId = randomUUID();
      state.prompt = await buildTriagePrompt({ triageStore: deps.triageStore }, { untriaged: block });
    } catch (error) {
      // A storage failure before the batch never bumps or gives up.
      state.result = {
        status: 'failed',
        triaged: 0,
        ...(state.runId ? { runId: state.runId } : {}),
        error: errorMessage(error),
      };
    }
    return summarize(token, state);
  }

  async function triage(token: string, observability: TriagePhaseObservability = {}): Promise<TriagePhaseSummary> {
    const state = stateOf(token);
    if (state.result || state.prompt === undefined || state.runId === undefined) return summarize(token, state);

    const requestContext = new RequestContext();
    requestContext.set(KB_RUN_ID_KEY, state.runId);

    try {
      let generation: GenerateResultLike;
      try {
        generation = await agent.generate(state.prompt, {
          maxSteps,
          requestContext,
          ...(observability.tracingContext ? { tracingContext: observability.tracingContext } : {}),
        });
      } catch (error) {
        await failAttempt(state, errorMessage(error));
        return summarize(token, state);
      }

      // Only a clean final step is a success: `tool-calls` (step budget exhausted) and
      // `length` mean the batch may be half-filed, so it must not be marked.
      const finishReason = typeof generation.finishReason === 'string' ? generation.finishReason : undefined;
      // Tool failures are reported, but they do not block marking.
      const toolFailures = countToolFailures(generation);
      if (finishReason) state.finishReason = finishReason;
      state.toolFailures = toolFailures;

      if (finishReason !== 'stop') {
        await failAttempt(state, `triage agent did not finish cleanly (finishReason: ${finishReason ?? 'unknown'})`, {
          ...(finishReason ? { finishReason } : {}),
          toolFailures,
        });
      }
      return { ...summarize(token, state), toolCalls: countToolCalls(generation) };
    } catch (error) {
      // Bumping attempts or filing a give-up notice failed: surface it without bumping again.
      state.result = {
        status: 'failed',
        triaged: 0,
        ...(state.runId ? { runId: state.runId } : {}),
        error: errorMessage(error),
      };
      return summarize(token, state);
    }
  }

  async function finish(token: string): Promise<TriagePipelineResult> {
    const state = stateOf(token);
    try {
      if (!state.result && state.block) {
        try {
          // Mark only the rows this prompt contained; ignored rows are part of the batch too.
          await storage.markTriaged(state.block.ids);
          state.result = {
            status: 'success',
            triaged: state.block.ids.length,
            ids: state.block.ids,
            ...(state.runId ? { runId: state.runId } : {}),
            ...(state.finishReason ? { finishReason: state.finishReason } : {}),
            ...(state.toolFailures !== undefined ? { toolFailures: state.toolFailures } : {}),
          };
        } catch (error) {
          state.result = {
            status: 'failed',
            triaged: 0,
            ...(state.runId ? { runId: state.runId } : {}),
            error: errorMessage(error),
          };
        }
      }
      return (
        state.result ?? {
          status: 'failed',
          triaged: 0,
          error: 'triage pipeline finished before preparing a batch',
        }
      );
    } finally {
      // No index rebuild: triage never writes pages.
      if (state.ownsLock) running = false;
      runs.delete(token);
    }
  }

  async function run(trigger: TriageTrigger): Promise<TriagePipelineResult> {
    const { token } = await begin(trigger);
    await prepare(token);
    await triage(token);
    return finish(token);
  }

  return { run, isRunning: () => running, phases: { begin, prepare, triage, finish } };
}
