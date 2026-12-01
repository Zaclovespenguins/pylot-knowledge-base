---
type: guide
title: Quickstart
description: Orientation for the @pylot/knowledge-base module, with the commands to build and test it, a map from common tasks to the wiki page that explains the relevant code, and the rules to know before changing it.
tags: [quickstart, onboarding, navigation]
verified:
  - by: openwiki/0.9.0
    at: 2026-11-25T22:06:41.091Z
sources:
  - id: openwiki-source-5b54a58d1b51cd490b0e7162
    resource: repo://package.json
  - id: openwiki-source-d1fbef09192ffbab6eff0bc2
    resource: repo://src/index.ts
generated: { by: "opencode", at: "2026-11-25T21:56:55.678Z" }
---

# Quickstart

`@pylot/knowledge-base` is a Mastra module that keeps a personal knowledge base. Connectors and chat notes feed a libsql inbox; a memory-editor agent turns it into markdown pages, a triage agent turns it into todos and reminders, and a main chat agent recalls both. The whole thing is assembled by `createKnowledgeBase(config)` in [src/index.ts](../src/index.ts), and nothing runs until `start()` is called.

## Commands

```bash
npm install
npm run typecheck
npm test
npm run build
```

Node 22.13 or newer is required. `typecheck`, `test` and `build` first regenerate `src/prompts/templates.generated.ts` from the markdown prompts, so edit the `.md` files, never the generated file. Tests use a scripted fake model and need no network or API key. The optional amazon-orders connector needs `python3` and the `amazon-orders` package only when enabled (see [connectors](./integrations/connectors.md)).

## Mental model

1. **Feed**: every event, from a connector or the `remember` tool, becomes a row with separate `is_processed` and `is_triaged` flags.
2. **Memory pipeline**: unprocessed rows go to the editor agent, which edits pages in the filesystem store.
3. **Triage pipeline**: untriaged rows go to the triage agent, which files todo, reminder and important items.
4. **Recall**: the main agent gets a context block every step and searches pages on demand.

Both pipelines run on cron (default every 15 minutes), hold an in-process lock, and mark rows only after the agent finishes cleanly.

## Where to read for each task

| If you are working on... | Read |
| --- | --- |
| How the pieces are wired, enabled/disabled mode, start/stop | [Module Architecture Overview](./architecture/overview.md) |
| The feed table, dedupe, cursors, SQLite busy handling | [Feed Storage and Ingest](./architecture/feed-storage.md) |
| The triage_items table, dedupe by title, clearing a field, deleting | [Triage Item Store](./architecture/triage-store.md) |
| Page files, folders, frontmatter, path safety, the index | [Markdown Page Store](./architecture/page-store.md) |
| Editor prompt, editor tools, run results, scheduling | [Memory Editor Pipeline](./workflows/memory-pipeline.md) |
| Todos, reminders, triage prompt, give-up behavior | [Triage Pipeline and Todos](./workflows/triage-pipeline.md) |
| Search ranking, context block, `remember` tool | [Recall and Remember](./workflows/recall-and-remember.md) |
| Gmail, iCloud mail or calendar ingestion, adding a connector | [Feed Connectors](./integrations/connectors.md) |
| Environment variables, cron, build scripts, prompt generation | [Configuration and Build](./operations/configuration-and-build.md) |
| Writing or fixing tests, the scripted model | [Test Suite and Scripted Model](./testing/test-suite.md) |

## Rules worth knowing before you change code

- The module must stay self-contained: a test fails if source imports outside `src/` or from an undeclared package. Host-provided things, such as MCP tool maps, are injected.
- Tools return `{ ok: false, error }` refusals instead of throwing, for expected problems such as an existing page, a missing page, an unsafe path, or an unparseable date.
- The top-level memory folders come from one list in `src/folders.ts`; add a folder there.
