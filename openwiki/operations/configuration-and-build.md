---
type: operations
title: Configuration and Build
description: Environment variables and overrides read by loadKnowledgeBaseConfig, cron validation and defaults, connector configuration variables, how prompt templates are inlined at build time, and the build, typecheck and test scripts with runtime requirements.
tags: [configuration, environment, build, cron, prompts, gmail, amazon]
verified:
  - by: openwiki/0.9.0
    at: 2026-11-25T00:26:36.205Z
sources:
  - id: openwiki-source-5b54a58d1b51cd490b0e7162
    resource: repo://package.json
  - id: openwiki-source-b3a44818aa7cc79f6596cbca
    resource: repo://scripts/gen-prompts.mjs
  - id: openwiki-source-2b68006c6421e01c95988dcc
    resource: repo://src/config.ts
  - id: openwiki-source-df61b174b04562744b743850
    resource: repo://src/prompt.ts
generated: { by: "claude-code", at: "2026-11-25T00:26:36.205Z" }
---

# Configuration and Build

## Configuration

`loadKnowledgeBaseConfig(overrides)` in [src/config.ts](../../src/config.ts) builds the `KnowledgeBaseConfig` that `createKnowledgeBase` consumes ([architecture](../architecture/overview.md)). Precedence is: explicit override, then environment variable, then default. The environment is `process.env` unless `overrides.env` is supplied (useful in tests). The model is the only required input and has no default: the host application owns model choice and passes an OpenAI-compatible `{ id: 'provider/model', url?, apiKey? }`.

| Setting | Variable | Default |
| --- | --- | --- |
| enabled | `KNOWLEDGE_BASE_ENABLED` | on; only the string `false` (case-insensitive) disables |
| memoryDir | `MEMORY_DIR` | `./memory` |
| feedDb | `MEMORY_FEED_DB` | `file:./memory-feed.db` |
| cron | `MEMORY_PIPELINE_CRON` | `*/15 * * * *` |
| triageCron | `MEMORY_TRIAGE_CRON` | `*/15 * * * *` |
| timezone | `MEMORY_PIPELINE_TZ` | unset |
| batchLimit | `MEMORY_BATCH_LIMIT` | 25 |
| batchMaxChars | `MEMORY_BATCH_MAX_CHARS` | 24000 |
| rememberDebounceMs | `MEMORY_REMEMBER_DEBOUNCE_MS` | 45000 |
| editorPromptPath | `MEMORY_EDITOR_PROMPT` | bundled template |
| connectors | `MEMORY_CONNECTORS` (read by `createDefaultConnectors`) | all default connectors; `amazon-orders` is opt-in |

Behavior worth knowing:

- Empty strings count as unset. Numeric variables must be positive integers; an invalid value logs a warning and falls back to the default rather than failing.
- Both cron expressions are validated with Mastra's `validateCron` (with the timezone) at load time, and an invalid expression throws an error naming the variable. A misconfigured schedule therefore fails at boot, not silently at the first tick.
- `storage` and `store` overrides replace the libsql feed storage and filesystem page store; they exist for tests and embedding.
- The triage store reuses the `feedDb` URL, so triage items live in the same database as the feed.

## Connector variables

These are read by [createDefaultConnectors](../../src/connectors/index.ts) and [the connector page](../integrations/connectors.md), not by `loadKnowledgeBaseConfig`:

- Gmail: `GMAIL_USER_EMAIL`, `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN` (required unless a client is injected), and optional `GMAIL_REDIRECT_URI`. Re-run `scripts/gmail-auth.mjs` to obtain a new refresh token.
- amazon-orders (opt-in, `MEMORY_CONNECTORS=...,amazon-orders`): `AMAZON_ORDERS_PYTHON` (default `python3`) and `AMAZON_ORDERS_SCRIPT` (default `scripts/amazon_orders.py`). The interpreter needs the `amazon-orders` Python package. Credentials for the Amazon login are handled by that library and the script, not by these variables.

## Prompt templates

The editor and triage prompts are authored as markdown in `src/prompts/memory-editor.md`, `src/prompts/triage.md` and `src/prompts/user-template.md`. [scripts/gen-prompts.mjs](../../scripts/gen-prompts.mjs) inlines them into `src/prompts/templates.generated.ts` as string exports so bundlers cannot lose the files. The script runs automatically before `build`, `typecheck` and `test` (npm `pre*` hooks); the generated file must not be edited by hand. Editor prompts can instead be loaded from `editorPromptPath`, resolved from the working directory; a missing file raises an error naming the path and the option. Rendering fills `{{NAME}}` placeholders and throws if one is missing or left unfilled, so a model never receives raw markers (see [memory pipeline](../workflows/memory-pipeline.md)).

## Scripts and runtime

- Package `@pylot/knowledge-base`, ESM, Node 22.13 or newer; entry is `dist/index.js` and only `dist` is published.
- `npm run build`: removes `dist` and compiles with `tsconfig.build.json` (declarations and source maps, tests excluded). `prebuild` regenerates the prompt templates first, and `prepare` runs the build, so installing from git builds the package.
- `npm run typecheck`: `tsc --noEmit`, preceded by the prompt generator. `npm test`: `vitest run`, preceded by the prompt generator; see [test suite](../testing/test-suite.md).
- Runtime dependencies are `@libsql/client`, `yaml`, `@googleapis/gmail` and `google-auth-library` (the Gmail connector). `@mastra/core`, `@mastra/mcp` and `zod` are peer dependencies supplied by the host.
- Git ignores `memory/`, `*.db`, `*.db-*`, `dist` and `.env`, so local data never gets committed.
