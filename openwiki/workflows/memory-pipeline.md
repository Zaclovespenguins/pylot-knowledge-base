---
type: workflow
title: Memory Pipeline
description: The scheduled and remember-triggered memory pipeline as four phases (begin, prepare, edit, finish), its single-flight lock, the finishReason rule that decides whether a batch is marked processed, and how the Mastra workflow wraps those phases.
tags: [pipeline, workflow, mastra, memory-editor, cron, lock]
verified:
  - by: openwiki/0.9.0
    at: 2026-11-25T21:58:46.277Z
sources:
  - id: openwiki-source-b8541abf6b2326848c810d32
    resource: repo://src/debounce.ts
  - id: openwiki-source-3273f9cfadb037eb722620c8
    resource: repo://src/memory-agent.ts
  - id: openwiki-source-d62dc78a6b92f64549736a16
    resource: repo://src/pipeline.ts
  - id: openwiki-source-df61b174b04562744b743850
    resource: repo://src/prompt.ts
  - id: openwiki-source-18721b4c6a4a611c76a76aea
    resource: repo://src/tools.ts
  - id: openwiki-source-342799bb25d510a77d93c6ed
    resource: repo://src/workflow.ts
generated: { by: "claude-code", at: "2026-11-25T00:26:36.205Z" }
---

# Memory Pipeline

The memory pipeline turns unprocessed feed rows into durable memory pages. It has one entry point in [src/pipeline.ts](../../src/pipeline.ts) (`createMemoryPipeline`) and a Mastra workflow wrapper in [src/workflow.ts](../../src/workflow.ts) (`createMemoryPipelineWorkflow`). Triggers are `schedule` (cron), `remember` (debounced after a user asks to remember something) and `manual`. See [recall and remember](./recall-and-remember.md) for the remember path and [architecture](../architecture/overview.md) for how the pipeline is composed.

## Four phases

`createMemoryPipeline` returns a `MemoryPipelinePhases` object whose phases each take a run token and never throw. A failure is recorded on the run; later phases then do nothing, and `finish` always releases the lock.

1. **begin(trigger)** takes the single-flight lock. If a run is already in flight it returns `skipped` with reason `locked`. Otherwise it sets `running` before any `await`, and for every trigger except `remember` it polls the connectors through `runIngest`. A connector error marks the run `failed`.
2. **prepare(token)** builds the batch with `buildUnprocessedBlock` (limit `batchLimit`, size cap `batchMaxChars`). If no rows are unprocessed, the run ends `skipped` with reason `no-rows` and the model is never called. Otherwise it assigns a fresh run id, used to group this run's tool-log rows, and builds the editor prompt, using `editorPromptPath` when set.
3. **edit(token)** calls the memory editor agent (`agent.generate`) with the prompt, `maxSteps` (default 100, `DEFAULT_MAX_STEPS`) and a request context carrying the run id. A thrown error fails the run.
4. **finish(token)** records the final result, marks the batch processed only when the editor finished cleanly, rebuilds the page index, and releases the lock.

## When a batch is marked processed

Only an editor finish reason of `stop` marks the batch processed. Any other finish reason (`tool-calls` when the step budget ran out, `length`, or none) fails the run with `memory editor did not finish cleanly (finishReason: ...)` and marks nothing, so the next tick retries the same rows. A thrown error does the same. Tool failures inside the run are counted and reported but do not block marking.

## Locking and index rebuild

The lock is an in-process boolean, not a database lock, so it protects one process only. A run cancelled between `begin` and `finish` leaves the lock held until the process restarts; the code notes that a stale-lock timeout would be the upgrade path. The page index is rebuilt in a `finally`, after success, failure and skips alike. An index error is logged and does not replace the run result or keep the lock.

## Mastra workflow

`createMemoryPipelineWorkflow` maps the four phases to four workflow steps, whose ids are `MEMORY_PIPELINE_STEP_IDS` in [src/workflow.ts](../../src/workflow.ts): `ingest`, `prepare-batch`, `run-editor` and `finish`. The workflow runs on a `{ cron, timezone?, inputData: { trigger: 'schedule' } }` schedule with `autoRestartActiveRuns: false`, so crash recovery never re-drives the editor step; a half-finished run is simply retried on the next tick. Its output is the `PipelineResult` (status, processed count, reason, and ingest and tool-failure details when present).

The remember path calls the same phases with trigger `remember`, which skips the ingest step. See [triage pipeline](./triage-pipeline.md) for the sibling pipeline that runs the same way over triage items.

## Related

- Configuration variables (cron, batch size, editor prompt path): [configuration and build](../operations/configuration-and-build.md).
- Tests: [test suite](../testing/test-suite.md).
