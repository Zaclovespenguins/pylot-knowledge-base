/**
 * The triage pipeline as a Mastra workflow, next to the memory pipeline, so the scheduler can
 * fire it and Studio can run it manually. Each phase of `pipeline.run()` is its own step, so
 * Studio's graph shows the lock, batch, agent, and finish separately. `run()` and the steps share
 * the same phase functions, so the workflow and a direct `pipeline.run()` behave identically.
 *
 * Step inputs and outputs are persisted in workflow snapshots and shown in Studio, so they carry
 * only counts, ids, and a run token. The batch and prompt text stay inside the pipeline.
 */
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';

import type { TriagePipeline } from './triage-pipeline.js';

/** Workflow id; the registration key is `triagePipeline` (see `./index.ts`). */
export const TRIAGE_PIPELINE_WORKFLOW_ID = 'triage-pipeline';

/** Step ids, in run order. The last one produces the workflow's result. */
export const TRIAGE_PIPELINE_STEP_IDS = ['acquire-lock', 'prepare-batch', 'run-triage', 'finish'] as const;

const triggerSchema = z.object({
  trigger: z.enum(['schedule', 'manual', 'triage']),
});

/** What each non-final step reports; the next step only needs the token. */
const phaseSummarySchema = z.object({
  token: z.string(),
  outcome: z.enum(['ok', 'success', 'failed', 'skipped']),
  detail: z.string().optional(),
  batchSize: z.number().optional(),
  ids: z.array(z.string()).optional(),
  promptChars: z.number().optional(),
  toolCalls: z.record(z.string(), z.number()).optional(),
  toolFailures: z.number().optional(),
  finishReason: z.string().optional(),
  gaveUp: z.array(z.string()).optional(),
});

const tokenSchema = z.object({ token: z.string() });

/** Mirrors `TriagePipelineResult`; a superset is fine because every extra field is optional. */
const triagePipelineResultSchema = z.object({
  status: z.enum(['success', 'failed', 'skipped']),
  triaged: z.number(),
  ids: z.array(z.string()).optional(),
  runId: z.string().optional(),
  toolFailures: z.number().optional(),
  finishReason: z.string().optional(),
  error: z.string().optional(),
  reason: z.enum(['locked', 'no-rows', 'disabled']).optional(),
  gaveUp: z.array(z.string()).optional(),
});

export interface TriagePipelineWorkflowOptions {
  /** The pipeline built by `createTriagePipeline`; the steps call its `phases`. */
  pipeline: TriagePipeline;
  /** Cron expression for the scheduled fire (already validated by `loadKnowledgeBaseConfig`). */
  cron: string;
  /** Optional IANA timezone; omitted from the schedule when undefined. */
  timezone?: string;
}

/**
 * `triage-pipeline`: fires on `cron` with `{ trigger: 'schedule' }`, and can be run by hand
 * from Studio with `{ "trigger": "manual" }`. A scheduled fire only happens in a process
 * that started the scheduler (the dev/start server does).
 */
export function createTriagePipelineWorkflow({ pipeline, cron, timezone }: TriagePipelineWorkflowOptions) {
  const { phases } = pipeline;
  const [lockId, prepareId, triageId, finishId] = TRIAGE_PIPELINE_STEP_IDS;

  return createWorkflow({
    id: TRIAGE_PIPELINE_WORKFLOW_ID,
    inputSchema: triggerSchema,
    outputSchema: triagePipelineResultSchema,
    // `inputData` is required: without it every scheduled fire fails input validation silently.
    schedule: {
      cron,
      ...(timezone === undefined ? {} : { timezone }),
      inputData: { trigger: 'schedule' as const },
    },
    // Crash recovery must not re-drive the triage step; the next tick is the retry.
    options: { autoRestartActiveRuns: false },
  })
    .then(
      createStep({
        id: lockId,
        description: 'Takes the triage lock so two runs never overlap.',
        inputSchema: triggerSchema,
        outputSchema: phaseSummarySchema,
        execute: async ({ inputData }) => phases.begin(inputData.trigger),
      }),
    )
    .then(
      createStep({
        id: prepareId,
        description: 'Selects the oldest untriaged feed rows and builds the triage prompt.',
        inputSchema: tokenSchema,
        outputSchema: phaseSummarySchema,
        execute: async ({ inputData }) => phases.prepare(inputData.token),
      }),
    )
    .then(
      createStep({
        id: triageId,
        description: 'The triage agent files items for the batch; its model and tool spans nest under this step.',
        inputSchema: tokenSchema,
        outputSchema: phaseSummarySchema,
        execute: async ({ inputData, tracingContext }) =>
          phases.triage(inputData.token, tracingContext ? { tracingContext } : {}),
      }),
    )
    .then(
      createStep({
        id: finishId,
        description: 'Marks the batch triaged and releases the lock.',
        inputSchema: tokenSchema,
        outputSchema: triagePipelineResultSchema,
        execute: async ({ inputData }) => phases.finish(inputData.token),
      }),
    )
    .commit();
}

export type TriagePipelineWorkflow = ReturnType<typeof createTriagePipelineWorkflow>;
