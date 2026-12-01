/**
 * Phase 7: the memory pipeline as a Mastra workflow, so the scheduler can fire it and
 * Studio can run it manually. Each phase of `pipeline.run()` is its own step, so Studio's graph
 * shows ingest, batch, editor, and finish separately. `run()` and the steps share the same
 * phase functions, so the workflow and a direct `pipeline.run()` behave identically.
 *
 * Step inputs and outputs are persisted in workflow snapshots and shown in Studio, so they carry
 * only counts, ids, and a run token. The batch and prompt text stay inside the pipeline.
 */
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';

import type { MemoryPipeline } from './pipeline.js';

/** Workflow id; the registration key is `memoryPipeline` (see `./index.ts`). */
export const MEMORY_PIPELINE_WORKFLOW_ID = 'memory-pipeline';

/** Step ids, in run order. The last one produces the workflow's result. */
export const MEMORY_PIPELINE_STEP_IDS = ['ingest', 'prepare-batch', 'run-editor', 'finish'] as const;

const triggerSchema = z.object({
  trigger: z.enum(['schedule', 'manual', 'remember']),
});

const ingestResultSchema = z.object({
  connector: z.string(),
  fetched: z.number(),
  inserted: z.number(),
  error: z.string().optional(),
});

/** What each non-final step reports; the next step only needs the token. */
const phaseSummarySchema = z.object({
  token: z.string(),
  outcome: z.enum(['ok', 'success', 'failed', 'skipped']),
  detail: z.string().optional(),
  batchSize: z.number().optional(),
  ids: z.array(z.string()).optional(),
  promptChars: z.number().optional(),
  ingest: z.array(ingestResultSchema).optional(),
  toolCalls: z.record(z.string(), z.number()).optional(),
  toolFailures: z.number().optional(),
  finishReason: z.string().optional(),
});

const tokenSchema = z.object({ token: z.string() });

/** Mirrors `PipelineResult`; a superset is fine here because every extra field is optional. */
const pipelineResultSchema = z.object({
  status: z.enum(['success', 'failed', 'skipped']),
  processed: z.number(),
  ids: z.array(z.string()).optional(),
  runId: z.string().optional(),
  toolFailures: z.number().optional(),
  finishReason: z.string().optional(),
  error: z.string().optional(),
  reason: z.string().optional(),
  ingest: z.array(ingestResultSchema).optional(),
});

export interface MemoryPipelineWorkflowOptions {
  /** The pipeline built by `createMemoryPipeline`; the steps call its `phases`. */
  pipeline: MemoryPipeline;
  /** Cron expression for the scheduled fire (already validated by `loadKnowledgeBaseConfig`). */
  cron: string;
  /** Optional IANA timezone; omitted from the schedule when undefined. */
  timezone?: string;
}

/**
 * `memory-pipeline`: fires on `cron` with `{ trigger: 'schedule' }`, and can be run by hand
 * from Studio with `{ "trigger": "manual" }`. A scheduled fire only happens in a process
 * that started the scheduler (the dev/start server does).
 */
export function createMemoryPipelineWorkflow({ pipeline, cron, timezone }: MemoryPipelineWorkflowOptions) {
  const { phases } = pipeline;
  const [ingestId, prepareId, editorId, finishId] = MEMORY_PIPELINE_STEP_IDS;

  return createWorkflow({
    id: MEMORY_PIPELINE_WORKFLOW_ID,
    inputSchema: triggerSchema,
    outputSchema: pipelineResultSchema,
    // `inputData` is required: without it every scheduled fire fails input validation silently.
    schedule: {
      cron,
      ...(timezone === undefined ? {} : { timezone }),
      inputData: { trigger: 'schedule' as const },
    },
    // Crash recovery must not re-drive the editor step; the next tick is the retry.
    options: { autoRestartActiveRuns: false },
  })
    .then(
      createStep({
        id: ingestId,
        description: 'Takes the pipeline lock and polls the enabled connectors for new feed rows.',
        inputSchema: triggerSchema,
        outputSchema: phaseSummarySchema,
        execute: async ({ inputData }) => phases.begin(inputData.trigger),
      }),
    )
    .then(
      createStep({
        id: prepareId,
        description: 'Selects the unprocessed feed rows and builds the editor prompt.',
        inputSchema: tokenSchema,
        outputSchema: phaseSummarySchema,
        execute: async ({ inputData }) => phases.prepare(inputData.token),
      }),
    )
    .then(
      createStep({
        id: editorId,
        description: 'The memory editor agent works through the batch; its model and tool spans nest under this step.',
        inputSchema: tokenSchema,
        outputSchema: phaseSummarySchema,
        execute: async ({ inputData, tracingContext }) =>
          phases.edit(inputData.token, tracingContext ? { tracingContext } : {}),
      }),
    )
    .then(
      createStep({
        id: finishId,
        description: 'Marks the batch processed, rebuilds the index, and releases the lock.',
        inputSchema: tokenSchema,
        outputSchema: pipelineResultSchema,
        execute: async ({ inputData }) => phases.finish(inputData.token),
      }),
    )
    .commit();
}

export type MemoryPipelineWorkflow = ReturnType<typeof createMemoryPipelineWorkflow>;
