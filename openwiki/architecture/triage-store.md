---
type: architecture
title: Triage Item Store
description: How the libsql triage_items table stores todos, reminders and important items, how upsert dedupes them, how a patch can clear or keep a field, and how an item is deleted.
tags: [triage, libsql, sqlite, store, todos]
verified:
  - by: openwiki/0.9.0
    at: 2026-11-25T22:05:05.924Z
sources:
  - id: openwiki-source-c58336afa7f714f6dfc04f81
    resource: repo://src/triage-store.ts
generated: { by: "opencode", at: "2026-11-25T22:05:05.924Z" }
---

# Triage Item Store

Triage items are the todos, reminders and important items the package extracts. They live in their own `triage_items` table, in the same libsql database file as the feed. The contract is the `TriageStore` interface in [src/triage-store.ts](../../src/triage-store.ts); the only implementation is `SqliteTriageStore`, in the same file.

## Schema

`SqliteTriageStore.init()` creates the table and its two indexes idempotently:

- `triage_items`: `id` (UUID, primary key), `kind`, `title`, `detail`, `due_at`, `status` (default `open`), `source_row_ids` (a JSON array of feed row ids), `dedupe_key`, `created_at`, `updated_at`, `last_seen_at`.
- `triage_items_dedupe`: a unique index on `dedupe_key`.
- `triage_items_status`: an index on `(status, due_at)`.

The table and both indexes are byte-identical to the previously pinned commit, so a deployment that moves the package's pin needs no migration. `kind` is `todo`, `reminder` or `important`; `status` is `open`, `done` or `dismissed`.

## Reading

`list({ kind?, status?, limit? })` filters in SQL and orders by `created_at DESC, id ASC`. A negative limit means "no limit" (SQLite's own convention) and is only allowed for `Infinity`; any other negative value is clamped to zero. `get(id)` returns one row or `null`.

A stored row is mapped to a `TriageItem`, where `detail` and `dueAt` are `undefined` when the column is NULL — the read shape is `string | undefined`, not `string | null`.

## Writing

`upsert(item)` is the dedupe entry point. The dedupe key is `kind:title.trim().toLowerCase()`, so the same title of the same kind is the same item regardless of case or surrounding space. When a row with that key exists, `upsert` returns it with its original `id` and `created_at` and merges the new source row ids into the existing list; the new ids are appended, existing ones keep their order, and duplicates are dropped. It also refreshes `updated_at` and `last_seen_at`.

An existing item's `detail` and `due_at` are only filled in when they are currently empty (`CASE WHEN detail IS NULL OR detail = '' THEN ? ELSE detail END`). This is `upsert`'s own never-overwrite rule, and it is why `TriageItemInput` was deliberately left alone when `TriageItemPatch` gained null semantics.

`update(id, patch)` applies a patch in place and returns the stored row, or `null` for an unknown id. It reads and writes inside one write transaction so the merge and the timestamps see a stable row.

**`null` clears a field; `undefined` keeps it.** `TriageItemPatch.detail` and `TriageItemPatch.dueAt` are `string | null`. A `null` writes SQL NULL, an omitted field keeps whatever was stored. That distinction did not exist before, and it is the reason the patch type changed.

`sourceRowIds` in a patch is a union, not a replacement: ids can be added, never removed. Changing that would need a separate field, because `null` already means "clear" for the two scalar fields.

Changing `kind` or `title` recomputes the dedupe key, so a rename can collide with an existing item. The unique index turns that into `Triage item <key> already exists` rather than a silent duplicate.

`setStatus(id, status)` bumps `updated_at`. An unknown id is a silent no-op.

## Deleting

`remove(id)` deletes the row and returns whether one went away (`result.rowsAffected > 0`), so an unknown id reports `false` and changes nothing. It is wrapped in the same `withBusyRetry` the other writes use, because a delete on a busy libsql file throws `SQLITE_BUSY` like any other write.

The delete ignores the row's status: a `dismissed` item is still removable. Whether a delete means a hard delete or a dismiss is the caller's choice, not the store's. Before this method existed the package had no delete at all — the only way to remove an item was to set its status to `dismissed`.

Removing a row frees its `dedupe_key`, so upserting the same kind and title afterwards creates a new row with a new id rather than failing on the unique index.

## Concurrency

`upsert` and `update` use a libsql write transaction; a single delete does not need one. Reads and writes both go through `withBusyRetry`, which reconnects and retries once on `SQLITE_BUSY` — a busy error leaves an open implicit transaction on the connection, which would make later writes appear to succeed without committing.

See [feed storage](feed-storage.md) for the other half of the database, [triage pipeline](../workflows/triage-pipeline.md) for who writes these items, and [module architecture overview](overview.md) for where the store sits. Tests: `src/__tests__/triage-store.test.ts`.
