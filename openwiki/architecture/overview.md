---
type: architecture
title: Module Architecture Overview
description: How createKnowledgeBase composes feed storage, the markdown page store, the memory-editor and triage agents, tools, workflows and recall into one Mastra module, including enabled/disabled behavior, lifecycle and the package boundary.
tags: [architecture, mastra, wiring, lifecycle]
verified:
  - by: openwiki/0.9.0
    at: 2026-11-25T00:26:36.205Z
sources:
  - id: openwiki-source-2bafb168f19ec02ab8f78b73
    resource: repo://src/__tests__/module-boundary.test.ts
  - id: openwiki-source-d1fbef09192ffbab6eff0bc2
    resource: repo://src/index.ts
generated: { by: "claude-code", at: "2026-11-25T00:26:36.205Z" }
---

# Module Architecture Overview

`@pylot/knowledge-base` is a Mastra module that turns a stream of events (email, calendar, chat notes) into a folder of markdown memory pages, extracts todos and reminders from the same stream, and gives a main chat agent recall over both. Everything is assembled by `createKnowledgeBase(config)` in [src/index.ts](../../src/index.ts), which is also the module's public barrel.

## Data flow at a glance

1. Connectors and the `remember` tool write events into the **feed** ([feed storage](feed-storage.md)).
2. The **memory pipeline** hands unprocessed rows to a memory-editor agent that edits markdown pages ([memory pipeline](../workflows/memory-pipeline.md), [page store](page-store.md)).
3. The **triage pipeline** hands untriaged rows to a triage agent that files todo/reminder/important items ([triage pipeline](../workflows/triage-pipeline.md)).
4. The main agent reads memory through a recall context block and tools, and writes through `remember` and todo tools ([recall and remember](../workflows/recall-and-remember.md)).

## Composition

`createKnowledgeBase` builds, in order: feed storage (`config.storage` or a libsql one), page store (`config.store` or a filesystem one), editor tools, the recall provider, the memory-editor agent, the memory pipeline and its workflow, a triage store on the same database URL, triage and todo tools, the triage agent, triage pipeline and workflow, a debounced pipeline trigger, the `remember` tool and the recall input processor. The `storage` and `store` config fields are test and embedding seams; every other seam (connectors, recall) is also an interface in [src/types.ts](../../src/types.ts) with one default implementation.

The returned `KnowledgeBase` exposes:

- `agents` and `workflows` for registration with the host Mastra instance (`memoryEditor`, `triageAgent`, `memoryPipeline`, `triagePipeline`);
- `tools`: every module tool for Studio and the server API;
- `mainAgent`: the narrower subset the chat agent should get (`search_memory`, `read_memory`, `remember` and the todo tools), the recall `inputProcessors`, and `KB_AGENT_INSTRUCTIONS` to append to its prompt;
- `recall`, `runMemoryPipeline`, `runTriagePipeline`, `start` and `stop`.

The write-capable editor and triage tools are deliberately not given to the main agent.

## Enabled versus disabled

When `config.enabled` is false, `createKnowledgeBase` returns a disabled module without creating any storage or store, so a misconfigured path cannot create files or open a database on a machine that opted out. Its recall answers "nothing saved", its pipelines return `status: 'skipped'` with reason `disabled`, and `start`/`stop` are no-ops. Enabling is controlled in [config](../operations/configuration-and-build.md).

## Lifecycle

Nothing touches disk or the database until `start()`. It creates the feed tables, the page tree and the triage table, and is memoized so a second call does not re-run initialization. `stop()` cancels the pending debounced run and closes both database clients. A burst of `remember` calls collapses into one pending early memory-pipeline run because the trigger is debounced.

## Package boundary

The module must be self-contained: `src/__tests__/module-boundary.test.ts` scans every non-test source file and fails if a relative import escapes `src/` or a bare import names a package not listed in `dependencies` or `peerDependencies`. Host-specific MCP tool maps are therefore injected into connectors rather than imported (see [connectors](../integrations/connectors.md)). `src/__tests__/knowledge-base.test.ts` exercises the composed module.
