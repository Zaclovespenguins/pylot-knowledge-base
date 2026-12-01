---
type: architecture
title: Feed Storage and Ingest
description: How the libsql feed table, tool log and connector cursor state work, how events are deduplicated and stored, how SQLITE_BUSY is handled, and how runIngest polls connectors and advances cursors.
tags: [feed, libsql, sqlite, ingest, storage]
verified:
  - by: openwiki/0.9.0
    at: 2026-11-25T22:05:05.924Z
sources:
  - id: openwiki-source-71ba8c47636b3188a450ab04
    resource: repo://src/feed-db.ts
  - id: openwiki-source-c30a6a65e9e6e3c4937d8531
    resource: repo://src/format.ts
  - id: openwiki-source-7e75c18005ca7f3e012e0b05
    resource: repo://src/ingest.ts
  - id: openwiki-source-c457d3d1a63d5dc86f0da7ef
    resource: repo://src/types.ts
generated: { by: "opencode", at: "2026-11-25T22:05:05.924Z" }
---

# Feed Storage and Ingest

The feed is the single inbox of the knowledge base. Connectors (email, calendar) and the `remember` tool both write events into it; the memory pipeline and the triage pipeline each consume it independently using separate flags. The contract is the `FeedStorage` interface in [src/types.ts](../../src/types.ts); the default implementation is `SqliteFeedStorage` in [src/feed-db.ts](../../src/feed-db.ts).

## Tables

`SqliteFeedStorage.init()` creates three tables idempotently:

- `feed`: one row per event. Columns `id`, `i_timestamp` (ingestion time), `is_processed`, `is_triaged`, `triage_attempts`, `sourceid`, `timestamp` (source event time), `source`, `title`, `body`. A `UNIQUE (source, sourceid)` constraint makes re-polling a source safe.
- `memory_tool_log`: an audit trail of tool calls made by agents, grouped by `run_id`.
- `connector_state`: per-connector `cursor`, `last_run` and `last_error`.

Because `is_processed` (memory editor) and `is_triaged` (triage agent) are separate flags, the two pipelines consume the same rows without coordinating. `init()` also migrates older databases by adding `triage_attempts` only when `PRAGMA table_info(feed)` shows it missing.

## Event shape and deduplication

A `FeedEvent` has four required columns (`source`, `sourceid`, `timestamp`, `title`), validated as non-empty strings with zod. Every other field is serialized as JSON into `body`, except keys that would shadow a column. `ingestEvent` does `INSERT OR IGNORE` and a lookup in one transaction, so it returns `inserted: true` for a new row, or `inserted: false` with the id of the pre-existing row. Callers such as the `remember` tool rely on this to detect duplicates.

## Reading rows

- `getUnprocessed(limit, { source?, newestFirst? })` returns rows with `is_processed = 0`, oldest first by `i_timestamp`, then `timestamp`, then `id`. Recall uses `source: 'conversation'` with `newestFirst` to show pending chat notes.
- `getUntriaged(limit)` returns rows with `is_triaged = 0`, oldest first.
- `markProcessed`, `markTriaged` and `bumpTriageAttempts` operate on id lists through `json_each`, so unknown ids are ignored and an empty list is a no-op.
- `getById(id)` returns one row by id, or `null`. `getByIds(ids)` returns the rows for a list of ids **in the order the ids were given**, skipping ids that are gone; an empty list returns an empty list without querying. The query uses `id IN (SELECT value FROM json_each(?))`, the same idiom as the flag updates, and the caller's ordering is applied in JavaScript because an `IN` query returns rows in whatever order the plan picks.

These two are storage methods, not agent tools. They exist for a caller that already holds a triage item's `sourceRowIds`, and nothing was added to the tool registry in [src/index.ts](../../src/index.ts) — the agent must not be able to read a feed row by id. The returned `body` is the stored JSON string, unmodified; bounding it is the caller's job, and the package does not interpret it. The fake storage in `src/__tests__/ingest.test.ts` implements both as well.

Model-facing rendering is in [src/format.ts](../../src/format.ts): `formatFeedRows` flattens the JSON body into top-level fields (columns win on collision), hides internal flags, truncates long strings (default 4000 characters, without splitting surrogate pairs) and emits a fenced JSON array.

## Concurrency and failure handling

The client is created with a 5 second lock timeout and `concurrency: 1`. Every read and write goes through `withBusyRetry`: after `SQLITE_BUSY` the client is reconnected (a busy error leaves an open implicit transaction on the connection that would make later writes appear to succeed without committing) and the operation is retried once. A second busy failure is thrown after another reconnect. Running two server processes over the same feed database is unsupported; the pipeline locks are in-process only.

## Ingest

`runIngest` in [src/ingest.ts](../../src/ingest.ts) polls connectors sequentially. For each one it loads the stored state, calls `fetchSince(cursor)`, inserts every event (filling `source` from the connector when the event has none), and only then writes the new cursor with `last_error: null`. A failure keeps the previous cursor and records `last_error`, so the batch is re-fetched next time and duplicates are absorbed by the unique constraint. If the stored state cannot even be read, nothing is written, because saving would reset the cursor to null. One failing connector never stops the others; the result lists `fetched`, `inserted` and any `error` per connector.

See [connectors](../integrations/connectors.md) for what produces events, and [memory pipeline](../workflows/memory-pipeline.md) and [triage pipeline](../workflows/triage-pipeline.md) for the consumers. Tests: `src/__tests__/feed-db.test.ts` and `src/__tests__/ingest.test.ts`.
