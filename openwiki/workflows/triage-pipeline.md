---
type: workflow
title: Triage Pipeline
description: The triage pipeline that files feed rows as triage items through four phases (acquire lock, prepare batch, run triage, finish), its attempt counting and give-up notices, and the Mastra workflow that schedules it.
tags: [triage, pipeline, workflow, mastra, attempts, cron]
verified:
  - by: openwiki/0.9.0
    at: 2026-11-25T22:06:41.091Z
sources:
  - id: openwiki-source-629444796d87762ec0714e4b
    resource: repo://src/todo-tools.ts
  - id: openwiki-source-9441b77c602221ab011ef4ec
    resource: repo://src/triage-pipeline.ts
  - id: openwiki-source-c58336afa7f714f6dfc04f81
    resource: repo://src/triage-store.ts
  - id: openwiki-source-ef0221702926b849012027ba
    resource: repo://src/triage-tools.ts
  - id: openwiki-source-56764e7c9e7da81290988d4f
    resource: repo://src/triage-workflow.ts
generated: { by: "opencode", at: "2026-11-25T21:56:55.678Z" }
---

# Triage Pipeline

The triage pipeline is the sibling of the [memory pipeline](./memory-pipeline.md). It reads unprocessed feed rows and asks the triage agent to file each one as a triage item. It is built by `createTriagePipeline` in [src/triage-pipeline.ts](../../src/triage-pipeline.ts) and wrapped by `createTriagePipelineWorkflow` in [src/triage-workflow.ts](../../src/triage-workflow.ts). Its triage tools and agent are described in [architecture](../architecture/overview.md).

## Four phases

`run()` is the four phases in order. The workflow runs each as its own step, and the steps' ids are `TRIAGE_PIPELINE_STEP_IDS` in [src/triage-workflow.ts](../../src/triage-workflow.ts): `acquire-lock`, `prepare-batch`, `run-triage` and `finish`. A phase never throws; a failure is recorded on the run.

1. **acquire-lock** takes the triage lock, so two runs never overlap, and returns `locked` if one is in flight.
2. **prepare-batch** reads up to `batchLimit` untriaged rows. With none it finishes with reason `no-rows` and the agent is not called.
3. **run-triage** calls the triage agent with `maxSteps` (default 25, `DEFAULT_MAX_STEPS`) over the batch.
4. **finish** records the result, flips the rows to triaged when the run was clean, and handles failed rows as below.

## Attempts and give-up

Only a clean `stop` finish marks the batch triaged. A failed run increments `triage_attempts` on each row in the batch. A row is given up once its attempts exceed `MAX_TRIAGE_ATTEMPTS` (3), which is when it stops blocking the queue. Given-up rows are marked triaged, reported in the result's `gaveUp` list, and each gets a `triage-error` conversation row describing the failure. The notice is marked triaged immediately so the next tick does not triage it again, which would otherwise create a loop. This keeps one poisonous row from blocking every later batch, at the cost of dropping it after three tries.

## The triage and todo tools

`createTriageTools` ([src/triage-tools.ts](../../src/triage-tools.ts)) gives the triage agent exactly two tools: `create_triage_item` records one item for one untriaged row, and `edit_item` updates an existing item in place so a correction does not become a duplicate. Both take the row's `id` verbatim into `source_row_ids`, both refuse a `due_at` that does not parse, and both answer `{ ok: false, error }` rather than throwing. A call with no editable fields is refused with "Nothing to update".

`createTodoTools` ([src/todo-tools.ts](../../src/todo-tools.ts)) is the main agent's surface: `list_todos` (filtered by kind, status and limit, default status `open` and limit 20), `complete_todo`, `dismiss_todo`, and `create_todo`. `list_todos` returns every item it is asked for, with no omissions count and no filtering. `complete_todo` and `dismiss_todo` set the item's status through the store, and `create_todo` writes through the store's `upsert`, so a todo the user states in chat dedupes against the same item the triage agent already created for that title.

The store behind those tools is described in [triage item store](../architecture/triage-store.md): the `triage_items` table, the dedupe key, the patch semantics where `null` clears a field and `undefined` keeps it, and `remove(id)`.

## Mastra workflow

`createTriagePipelineWorkflow` runs on `cron` with input `{ trigger: 'schedule' }`, and can be started by hand from Studio with `{ "trigger": "manual" }`. Scheduled fires happen only in a process that started the scheduler, which the dev and start server does. Crash recovery is disabled with `autoRestartActiveRuns: false`, so the next tick is the retry rather than a re-drive of the agent step. The schedule's `inputData` is required, because without it every scheduled fire fails input validation silently.

Configuration (cron, timezone, batch size) is in [configuration and build](../operations/configuration-and-build.md). Tests: `triage-pipeline.test.ts`, `triage-workflow.test.ts` and related files in the [test suite](../testing/test-suite.md).
