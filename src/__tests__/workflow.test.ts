import { describe, expect, it, vi } from 'vitest';

import type { MemoryPipeline, PipelineResult, PipelineTrigger } from '../pipeline.js';
import { createMemoryPipelineWorkflow, MEMORY_PIPELINE_STEP_IDS } from '../workflow.js';

const CRON = '*/15 * * * *';

const SUCCESS: PipelineResult = {
  status: 'success',
  processed: 2,
  ids: ['feed-row-jane-doe', 'feed-row-sam-example'],
  runId: 'run-jane-doe-0001',
  finishReason: 'stop',
  toolFailures: 0,
};

/** A pipeline whose phases record their calls; `finish` resolves with `result`. */
function fakePipeline(result: PipelineResult = SUCCESS) {
  const begin = vi.fn(async (_trigger: PipelineTrigger) => ({ token: 't1', outcome: 'ok' as const }));
  const prepare = vi.fn(async (token: string) => ({ token, outcome: 'ok' as const, batchSize: 2, ids: SUCCESS.ids! }));
  const edit = vi.fn(async (token: string) => ({ token, outcome: 'ok' as const, toolCalls: { append_memory_entry: 2 } }));
  const finish = vi.fn(async (_token: string) => result);
  const pipeline: MemoryPipeline = {
    run: vi.fn(),
    isRunning: () => false,
    phases: { begin, prepare, edit, finish },
  };
  return { pipeline, begin, prepare, edit, finish };
}

describe('createMemoryPipelineWorkflow', () => {
  it('is the memory-pipeline workflow with one step per phase', () => {
    const { pipeline } = fakePipeline();

    const workflow = createMemoryPipelineWorkflow({ pipeline, cron: CRON });

    expect(workflow.id).toBe('memory-pipeline');
    expect(Object.keys(workflow.steps)).toEqual([...MEMORY_PIPELINE_STEP_IDS]);
  });

  it('schedules a fire every tick with the schedule trigger as its input', () => {
    const { pipeline } = fakePipeline();

    const workflow = createMemoryPipelineWorkflow({ pipeline, cron: CRON });

    // inputData is required: a schedule without it fails input validation on every fire.
    expect(workflow.getScheduleConfigs()).toEqual([{ cron: CRON, inputData: { trigger: 'schedule' } }]);
  });

  it('carries the timezone when one is configured and omits it otherwise', () => {
    const { pipeline } = fakePipeline();

    const zoned = createMemoryPipelineWorkflow({ pipeline, cron: CRON, timezone: 'America/New_York' });
    expect(zoned.getScheduleConfigs()).toEqual([
      { cron: CRON, timezone: 'America/New_York', inputData: { trigger: 'schedule' } },
    ]);

    const unzoned = createMemoryPipelineWorkflow({ pipeline, cron: CRON });
    expect(unzoned.getScheduleConfigs()[0]).not.toHaveProperty('timezone');
  });

  it('does not auto-restart active runs on boot', () => {
    const { pipeline } = fakePipeline();

    const workflow = createMemoryPipelineWorkflow({ pipeline, cron: CRON });

    // Crash recovery must not re-drive the editor step; the next cron tick is the retry.
    expect(workflow.options.autoRestartActiveRuns).toBe(false);
    for (const step of Object.values(workflow.steps)) expect(step.retries).toBeUndefined();
  });

  it.each<PipelineTrigger>(['schedule', 'manual', 'remember'])(
    'runs every phase in order with the %s trigger and returns the final result',
    async (trigger) => {
      const { pipeline, begin, prepare, edit, finish } = fakePipeline();
      const workflow = createMemoryPipelineWorkflow({ pipeline, cron: CRON });

      const run = await workflow.createRun();
      const outcome = await run.start({ inputData: { trigger } });

      expect(outcome.status).toBe('success');
      expect(begin).toHaveBeenCalledWith(trigger);
      expect(prepare).toHaveBeenCalledWith('t1');
      expect(edit).toHaveBeenCalledWith('t1', expect.anything());
      expect(finish).toHaveBeenCalledWith('t1');
      expect(outcome.status === 'success' && outcome.result).toEqual(SUCCESS);
    },
  );

  it('keeps feed and mail text out of step outputs', async () => {
    const { pipeline } = fakePipeline();
    const workflow = createMemoryPipelineWorkflow({ pipeline, cron: CRON });

    const run = await workflow.createRun();
    const outcome = await run.start({ inputData: { trigger: 'manual' } });

    // Only counts, ids, and the run token are persisted between steps.
    const prepared = outcome.steps['prepare-batch'];
    expect(prepared?.status === 'success' && prepared.output).toEqual({
      token: 't1',
      outcome: 'ok',
      batchSize: 2,
      ids: SUCCESS.ids,
    });
  });

  it('passes a skipped result through unchanged', async () => {
    const skipped: PipelineResult = { status: 'skipped', processed: 0, reason: 'no-rows' };
    const { pipeline } = fakePipeline(skipped);
    const workflow = createMemoryPipelineWorkflow({ pipeline, cron: CRON });

    const run = await workflow.createRun();
    const outcome = await run.start({ inputData: { trigger: 'manual' } });

    expect(outcome.status === 'success' && outcome.result).toEqual(skipped);
  });

  it('accepts the three triggers and rejects anything else', async () => {
    const { pipeline } = fakePipeline();
    const workflow = createMemoryPipelineWorkflow({ pipeline, cron: CRON });
    const validate = (input: unknown) => workflow.inputSchema['~standard'].validate(input);

    for (const trigger of ['schedule', 'manual', 'remember']) {
      const accepted = await validate({ trigger });
      expect(accepted).toHaveProperty('value', { trigger });
    }

    const rejected = await validate({ trigger: 'later' });
    const issues = 'issues' in rejected ? rejected.issues : undefined;
    expect(issues?.length ?? 0).toBeGreaterThan(0);
  });
});
