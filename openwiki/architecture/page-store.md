---
type: architecture
title: Markdown Page Store
description: The filesystem page store that holds memory as markdown files with YAML frontmatter, including the folder taxonomy, path safety rules, frontmatter schema, atomic writes, entity resolution, the change log and the generated index.
tags: [page-store, markdown, frontmatter, filesystem, memory]
verified:
  - by: openwiki/0.9.0
    at: 2026-11-25T00:26:36.205Z
sources:
  - id: openwiki-source-7a6ce9c9ce8d5e7c1c1f419d
    resource: repo://src/folders.ts
  - id: openwiki-source-084270040c58e368884b2fcb
    resource: repo://src/frontmatter.ts
  - id: openwiki-source-27abb14214c180f0798d6a54
    resource: repo://src/store.ts
generated: { by: "claude-code", at: "2026-11-25T00:26:36.205Z" }
---

# Markdown Page Store

Long-term memory is a directory of markdown pages. The `PageStore` interface in [src/types.ts](../../src/types.ts) is the seam; `FileSystemPageStore` in [src/store.ts](../../src/store.ts) is the default. The memory editor writes pages through [tools](../workflows/memory-pipeline.md), and [recall](../workflows/recall-and-remember.md) reads them.

## Layout

Under the configured memory directory there is one subfolder per entry in `MEMORY_FOLDERS` ([src/folders.ts](../../src/folders.ts)): Conversations, People, Health, Work, Home, Travel, Finances, Shopping, Education, Entertainment, Events, Vehicles, Legal and Misc. This list is the single extension point: it drives the editor tool's folder enum, the prompt's directory section, path validation and the index generator, so adding a folder is a one-line change. Pages are `<Folder>/<Slug>.md`. There is exactly one root-level page, `USER.md` (the user profile), plus two generated or system files, `_log.md` and `_index.md`.

`init()` creates the folder tree and, if absent, `USER.md`, `_log.md` and `_index.md`. It is safe to call repeatedly.

## Path safety

Every public method first passes paths through `normalizePagePath`. It accepts a leading `memory/`, a trailing `.md` and `[[wiki link]]` syntax (dropping `|alias` and `#heading`), and matches the folder case-insensitively. It rejects, with `PathSafetyError`, empty paths, backslashes, control characters, brackets, absolute paths, `.`/`..` segments, reserved `_index`/`_log` names, unknown folders, and anything that is not exactly `Folder/Slug` or `USER`. `fileFor` additionally asserts the resolved file stays inside the memory root. Lookups find files case-insensitively so behavior is the same on every filesystem.

## Frontmatter

[src/frontmatter.ts](../../src/frontmatter.ts) defines the schema with zod: `title`, `description`, `created`, `updated`, `slug`, `original_source`, `aliases`, optional `email`, `staleness` (integer 0 to 10) and `tags`. Scalars given where lists are expected are coerced to one-element lists. Parsing uses the YAML 1.2 core schema so ISO timestamps stay strings, and serialization writes fields in a fixed order with flow-style lists. `parsePage(serializePage(fm, body)).body` round-trips. Timestamps are ISO 8601 UTC without milliseconds.

`slugify` keeps case, strips diacritics and punctuation and joins words with hyphens; a title with no letters or digits is rejected.

## Creating and updating

- `createPage` derives the slug from the title and rejects the write with `PageExistsError` (carrying `existingPath`) if the slug is taken or `resolveEntity` finds an existing page with the same title, alias or email. This is how duplicate people and entities are prevented.
- `updatePage` applies a partial patch, bumps `updated`, and never changes `slug` or `created`, so links remain stable. A missing page raises `PageNotFoundError`. A patch `body` replaces the whole body.
- All writes go through a temporary file in the same directory followed by a rename, so readers never see a partial page.
- `resolveEntity` compares title, aliases and email case-insensitively across all pages.
- `listPages` returns pages sorted by path and skips, with a warning, any page that fails to parse so one bad file cannot break listing.

## Log, index and backlinks

`appendLog` appends `- YYYY-MM-DD: <single-line text>` to `_log.md`, repairing a missing trailing newline. `renderIndexTables` produces one markdown table per folder with link, title and aliases, which is also injected into editor prompts; `rebuildIndex` writes it atomically to `_index.md` (the pipeline calls this after every run). `extractLinks` and `verifyBacklinks` in the same file find `[[links]]` whose target does not link back, ignoring missing targets and self-links.

Tests: `src/__tests__/store.test.ts` and `src/__tests__/frontmatter.test.ts`.
