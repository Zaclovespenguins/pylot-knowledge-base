---
type: testing
title: Test Suite and Scripted Model
description: How the vitest suite is organized, how the scripted-model helper drives real Mastra agents deterministically without a network model, the temp-directory helpers, and which test file covers which subsystem, including the amazon-orders connector tests.
tags: [testing, vitest, scripted-model, mastra, amazon]
verified:
  - by: openwiki/0.9.0
    at: 2026-11-25T21:56:55.678Z
sources:
  - id: openwiki-source-5b54a58d1b51cd490b0e7162
    resource: repo://package.json
  - id: openwiki-source-bd3c77ef615b358671ab96da
    resource: repo://src/__tests__/helpers/scripted-model.ts
  - id: openwiki-source-8680b1eb9707582b14170240
    resource: repo://src/__tests__/helpers/temp.ts
  - id: openwiki-source-fbadcd8591b65031efaaedce
    resource: repo://vitest.config.ts
generated: { by: "opencode", at: "2026-11-25T21:56:55.678Z" }
---

# Test Suite and Scripted Model

Tests live in `src/__tests__/*.test.ts` and run with `npm test` (`vitest run`, node environment, 15 second timeout, see [configuration](../operations/configuration-and-build.md)). The pretest hook regenerates the inlined prompt templates first. No test needs a network or a real model.

## Scripted model

`scriptedModel(steps)` in [src/__tests__/helpers/scripted-model.ts](../../src/__tests__/helpers/scripted-model.ts) wraps Mastra's `MastraLanguageModelV2Mock`. Model call number N returns `steps[N]`, whether the agent uses `generate()` or `stream()`. A step is text, a list of tool calls (`{ toolName, args }`, where a string `args` is sent verbatim to script malformed JSON), an explicit `finishReason`, or `{ error }` which makes that call throw. Tool-call steps finish with `tool-calls` and others with `stop` unless overridden. Running out of steps throws a readable error that names the call number, and the returned model exposes `calls` (the options of every model call, so tests can assert on the prompt a given step saw) and `remaining` (unconsumed steps).

This is what lets pipeline tests run a genuine `Agent` with genuine tools: the test scripts the model's decisions, the agent executes the real tools against a temporary page store and feed, and the test asserts on pages written, rows marked and the `PipelineResult`. Two further helpers are used constantly:

- `promptText(call)` flattens a call's messages to `role: text` lines for `toContain` assertions, for example checking that the editor prompt included the unprocessed rows.
- `toolFailures(result)` extracts failed tool results from `result.steps[].content`. Agent generation does not reject on tool failure: thrown errors and unknown tool names appear as `error-text` or `error-json` results, and input validation failures as `json` with `value.error === true`. The production pipelines use the same detection to count `toolFailures` (see [memory pipeline](../workflows/memory-pipeline.md)).

Standalone agents in tests omit Memory, because a standalone `Agent` configured with Memory but no storage rejects every call. `scripted-model.test.ts` documents the helper itself.

## Temp directories

`makeTempDir` creates a fresh directory under the OS temp dir (for a test's memory directory) and `removeTempDir` deletes it recursively, refusing any path outside the OS temp dir.

## Coverage map

| Subsystem | Tests |
| --- | --- |
| Feed database, busy retry, migration | `feed-db.test.ts` |
| Connector ingest and cursors | `ingest.test.ts` |
| Gmail and iCloud connectors | `connectors.test.ts` |
| amazon-orders connector (args, output validation, opt-in registration) | `amazon-orders.test.ts` |
| Page store and path safety | `store.test.ts` |
| Frontmatter parse and serialize | `frontmatter.test.ts` |
| Feed row formatting | `format.test.ts` |
| Prompt building and templates | `prompt.test.ts` |
| Memory pipeline, workflow, debounce | `pipeline.test.ts`, `workflow.test.ts`, `debounce.test.ts` |
| Triage store, tools, agent, pipeline, workflow, todos | `triage-store.test.ts`, `triage-tools.test.ts`, `triage-agent.test.ts`, `triage-pipeline.test.ts`, `triage-workflow.test.ts`, `todo-tools.test.ts` |
| Recall and the `remember` tool | `recall.test.ts`, `remember.test.ts` |
| Composed module and package boundary | `knowledge-base.test.ts`, `module-boundary.test.ts` |

The amazon-orders tests stub the subprocess runner, so they do not start Python or contact Amazon. They cover argument passing (including the `--limit` value), rejection of malformed script output, and opt-in registration with an empty environment.

When adding behavior, put the test beside the subsystem's existing file, use `scriptedModel` for anything that involves an agent, and use `makeTempDir` for filesystem state. See [overview](../architecture/overview.md) for how the subsystems fit together.
