---
type: workflow
title: Recall and Remember
description: The main agent's read and write paths into memory, covering the always-on context block, ranked page search, the tagged input processor that injects recall every step, and the remember tool with deduplication.
tags: [recall, remember, search, input-processor]
verified:
  - by: openwiki/0.9.0
    at: 2026-11-25T21:56:55.678Z
sources:
  - id: openwiki-source-e6f6ba267d8e168588d10d75
    resource: repo://src/recall-processor.ts
  - id: openwiki-source-bf8746aa2c073e1097807bc0
    resource: repo://src/recall.ts
  - id: openwiki-source-d73e42ea44a414917a6c1fb5
    resource: repo://src/remember-tool.ts
generated: { by: "opencode", at: "2026-11-25T21:56:55.678Z" }
---

# Recall and Remember

The main chat agent never writes pages. It reads memory through recall and saves new information by dropping a note into the feed, where the [memory pipeline](./memory-pipeline.md) later files it. Recall is built by `createRecallProvider` in [src/recall.ts](../../src/recall.ts) from the [page store](../architecture/page-store.md) and the [feed](../architecture/feed-storage.md).

## Context block

`contextBlock({ maxChars })` (default 4000) is the bounded text injected every turn. It has up to three sections: the user profile (`USER.md` body), recently noted notes that are not yet filed, and a compact folder index (`Folder: Title (alias, alias); ...`). Pending notes are unprocessed `conversation` feed rows, newest first, so a fact the user just stated is visible before the pipeline files it. With nothing saved the block is a single "Memory is empty" line. When over budget the index is cut first, because the profile and unfiled notes matter most; a section that does not fit is clamped with a truncation marker, and an index section with less than 40 characters of room is dropped.

## Search

`search(query, { folder, limit })` is deterministic keyword scoring over frontmatter and body with no embeddings, which is cheap enough to run per turn. Each page gets its best single tier (tiers do not stack): exact title, alias or email match scores 100, a title containing the query or all its tokens 60, an alias containing the query 50, a tag equal to a token 30, and a body match 10 plus 2 per additional matched token. Ties sort by most recently updated, then path. A body snippet is attached whenever the body matches, even if the page scored on frontmatter. Queries shorter than two characters per token, empty queries and a zero limit return nothing, and the default limit is 10. `read` returns `null` rather than throwing for an unsafe path. The `search_memory` tool wraps this and returns `{ ok: false, error }` on failure so a search error cannot end the turn.

## Recall input processor

`KnowledgeBaseRecallProcessor` ([src/recall-processor.ts](../../src/recall-processor.ts)) is a Mastra input processor that installs the context block as a system message tagged `knowledge-base-recall` on every model step, so it never collides with the agent's own instructions and can be replaced in place. The block is cached in per-request state and rebuilt only after a step that called the `remember` tool, so a note saved mid-turn appears on the next step. The old tagged message is cleared and the new one added only when the installed text differs. The host must place it before tool search so the block is present on every step.

## The remember tool

`createRememberTool` ([src/remember-tool.ts](../../src/remember-tool.ts)) accepts a self-contained note (up to 1000 characters) and a kind (`fact`, `preference`, `correction`, `reminder_request`) and ingests it as a `conversation` feed event. Its `sourceid` is `<threadId or no-thread>:<first 16 hex of sha256 of the normalized note>`, where normalization trims, collapses whitespace and lowercases. Because feed ingest is insert-or-ignore, saying the same thing twice in a thread yields `duplicate: true` and no new row. Only a newly inserted row triggers the debounced early pipeline run; a failing trigger is logged, not thrown. The note is stored as `content` with the thread and resource ids when known, and the tool answers with a fixed acknowledgement.

Tests: `recall.test.ts` and `remember.test.ts` (see [test suite](../testing/test-suite.md)).
