import { describe, expect, it, vi } from 'vitest';

import type { TriagePipeline, TriagePipelineResult, TriageTrigger } from '../triage-pipeline.js';
import { createTriagePipelineWorkflow, TRIAGE_PIPELINE_STEP_IDS } from '../triage-workflow.js';

const CRON = '*/15 * * * *';

const SUCCESS: TriagePipelineResult = {
  status: 'success',
  triaged: 2,
  ids: ['feed-row-dentist', 'feed-row-checkup'],
  runId: 'run-triage-0001',
  finishReason: 'stop',
  toolFailures: 0,
};

/** A pipeline whose phases record their calls; `finish` resolves with `result`. */
function fakePipeline(result: TriagePipelineResult = SUCCESS) {
  const begin = vi.fn(async (_trigger: TriageTrigger) => ({ token: 't1', outcome: 'ok' as const }));
  const prepare = vi.fn(async (token: string) => ({ token, outcome: 'ok' as const, batchSize: 2, ids: SUCCESS.ids! }));
  const triage = vi.fn(async (token: string) => ({ token, outcome: 'ok' as const, toolCalls: { file_triage_item: 2 } }));
  const finish = vi.fn(async (_token: string) => result);
  const pipeline: TriagePipeline = {
    run: vi.fn(),
    isRunning: () => false,
    phases: { begin, prepare, triage, finish },
  };
  return { pipeline, begin, prepare, triage, finish };
}

describe('createTriagePipelineWorkflow', () => {
  it('is the triage-pipeline workflow with one step per phase', () => {
    const { pipeline } = fakePipeline();

    const workflow = createTriagePipelineWorkflow({ pipeline, cron: CRON });

    expect(workflow.id).toBe('triage-pipeline');
    expect(Object.keys(workflow.steps)).toEqual([...TRIAGE_PIPELINE_STEP_IDS]);
  });

  it('schedules a fire every tick with the schedule trigger as its input', () => {
    const { pipeline } = fakePipeline();

    const workflow = createTriagePipelineWorkflow({ pipeline, cron: CRON });

    // inputData is required: a schedule without it fails input validation on every fire.
    expect(workflow.getScheduleConfigs()).toEqual([{ cron: CRON, inputData: { trigger: 'schedule' } }]);
  });

  it('carries the timezone when one is configured and omits it otherwise', () => {
    const { pipeline } = fakePipeline();

    const zoned = createTriagePipelineWorkflow({ pipeline, cron: CRON, timezone: 'America/New_York' });
    expect(zoned.getScheduleConfigs()).toEqual([
      { cron: CRON, timezone: 'America/New_York', inputData: { trigger: 'schedule' } },
    ]);

    const unzoned = createTriagePipelineWorkflow({ pipeline, cron: CRON });
    expect(unzoned.getScheduleConfigs()[0]).not.toHaveProperty('timezone');
  });

  it('does not auto-restart active runs on boot', () => {
    const { pipeline } = fakePipeline();

    const workflow = createTriagePipelineWorkflow({ pipeline, cron: CRON });

    expect(workflow.options.autoRestartActiveRuns).toBe(false);
    for (const step of Object.values(workflow.steps)) expect(step.retries).toBeUndefined();
  });

  it.each<TriageTrigger>(['schedule', 'manual', 'triage'])(
    'runs every phase in order with the %s trigger and returns the final result',
    async (trigger) => {
      const { pipeline, begin, prepare, triage, finish } = fakePipeline();
      const workflow = createTriagePipelineWorkflow({ pipeline, cron: CRON });

      const run = await workflow.createRun();
      const outcome = await run.start({ inputData: { trigger } });

      expect(outcome.status).toBe('success');
      expect(begin).toHaveBeenCalledWith(trigger);
      expect(prepare).toHaveBeenCalledWith('t1');
      expect(triage).toHaveBeenCalledWith('t1', expect.anything());
      expect(finish).toHaveBeenCalledWith('t1');
      expect(outcome.status === 'success' && outcome.result).toEqual(SUCCESS);
    },
  );

  it('passes a skipped result through unchanged', async () => {
    const skipped: TriagePipelineResult = { status: 'skipped', triaged: 0, reason: 'no-rows' };
    const { pipeline } = fakePipeline(skipped);
    const workflow = createTriagePipelineWorkflow({ pipeline, cron: CRON });

    const run = await workflow.createRun();
    const outcome = await run.start({ inputData: { trigger: 'manual' } });

    expect(outcome.status === 'success' && outcome.result).toEqual(skipped);
  });

  it('accepts the three triggers and rejects anything else', async () => {
    const { pipeline } = fakePipeline();
    const workflow = createTriagePipelineWorkflow({ pipeline, cron: CRON });
    const validate = (input: unknown) => workflow.inputSchema['~standard'].validate(input);

    for (const trigger of ['schedule', 'manual', 'triage']) {
      const accepted = await validate({ trigger });
      expect(accepted).toHaveProperty('value', { trigger });
    }

    const rejected = await validate({ trigger: 'remember' });
    const issues = 'issues' in rejected ? rejected.issues : undefined;
    expect(issues?.length ?? 0).toBeGreaterThan(0);
  });
});
