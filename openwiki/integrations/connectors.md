---
type: integration
title: Feed Connectors
description: The FeedConnector contract and the Gmail API, iCloud mail and iCloud calendar (MCP) connectors, and the opt-in amazon-orders connector backed by a Python script, including how each uses its cursor and how createDefaultConnectors enables or skips them.
tags: [connectors, gmail, icloud, amazon, mcp, ingest]
verified:
  - by: openwiki/0.9.0
    at: 2026-11-25T00:26:36.205Z
sources:
  - id: openwiki-source-bd03c4c88b650336da94869a
    resource: repo://src/connectors/gmail.ts
  - id: openwiki-source-c942e4188579100db7f7b6bd
    resource: repo://src/connectors/icloud-calendar.ts
  - id: openwiki-source-eba32c8e4f1a5c5b82cbb746
    resource: repo://src/connectors/icloud-mail.ts
  - id: openwiki-source-1f412ae5457747a19f641fc4
    resource: repo://src/connectors/index.ts
  - id: openwiki-source-d66b21ba71e9866a0b433226
    resource: repo://src/connectors/types.ts
generated: { by: "claude-code", at: "2026-11-25T00:26:36.205Z" }
---

# Feed Connectors

A connector turns an external source into `FeedEvent`s. The contract in [src/types.ts](../../src/types.ts) is small: a unique `id` (the key of its cursor in `connector_state`), a `source` value written to the feed (`email`, `calendar`, `order`), and `fetchSince(cursor)` returning `{ events, nextCursor }`. [Ingest](../architecture/feed-storage.md) calls `fetchSince`, stores the events and persists the cursor only after every event is stored. Several connectors may share one `source`; Gmail and iCloud mail both use `email`.

## Two access paths

- **Gmail** calls the Gmail API directly through an injected `gmail_v1.Gmail` client built by `createGmailClient` in [src/connectors/gmail.ts](../../src/connectors/gmail.ts).
- **iCloud mail and calendar** receive an `McpToolMap` (tools as returned by `MCPClient.listTools()`, keyed `<server>_<tool>`) and call tools through `callMcpTool` in [src/connectors/types.ts](../../src/connectors/types.ts). `callMcpTool` makes server errors throw and converts validation errors into throws, so callers have one failure path. `mcpResultText` extracts text from the several result shapes MCP tools return.
- **amazon-orders** runs [scripts/amazon_orders.py](../../scripts/amazon_orders.py) as a subprocess and parses its JSON stdout (see below).

The host injects the MCP maps, which keeps the module self-contained (a package-boundary test forbids importing host code).

## Default connectors and skipping rules

`createDefaultConnectors` ([src/connectors/index.ts](../../src/connectors/index.ts)) builds connectors in the order given by `MEMORY_CONNECTORS`. Unset means `DEFAULT_CONNECTOR_IDS` (`gmail`, `icloud-mail`, `icloud-calendar`); an empty string means none. `OPT_IN_CONNECTOR_IDS` (`amazon-orders`) is not in the default list and runs only when named in `MEMORY_CONNECTORS`. A connector is skipped with a console warning, never an error, when its prerequisites are missing:

- Gmail needs `GMAIL_USER_EMAIL` (or `gmailUserEmail`). Unless a `gmailClient` is injected, it also needs `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET` and `GMAIL_REFRESH_TOKEN`; `GMAIL_REDIRECT_URI` is optional. Missing variables are listed in one warning.
- iCloud mail and calendar need their respective iCloud MCP tools; missing tools produce `MCP tools not available: ...`.
- Unknown ids are skipped with the list of known ids.

## Gmail

[src/connectors/gmail.ts](../../src/connectors/gmail.ts) asks the API for messages with the query `-in:drafts -in:trash -in:spam after:<epoch seconds - 1>`. The one-second step back keeps the second-precision boundary from being missed; the overlap is absorbed by the feed's unique `(source, sourceid)` constraint. The first run looks back 7 days (`firstRunDays`); later runs start from the cursor.

- Listing pages through results with `maxResults` 500, stopping when there is no next token, a token repeats, or 100 pages have been read.
- Message bodies are fetched two at a time (`GET_CONCURRENCY`) with `Promise.allSettled`. The fetch keeps the successful prefix and stops at the first failure.
- The fetched ids are sorted oldest first and capped at `maxPerRun` (200), so a large backlog drains over several runs.
- If nothing was fetched and there was an error, the run fails. If some messages were fetched, a warning reports how many of the batch were stored, and the cursor lands on the newest stored message so the next run resumes after it.
- A refresh-token `invalid_grant` error is rewritten to say the token expired or was revoked and to re-run `scripts/gmail-auth.mjs`.

Each message becomes an event with `sourceid` `gmail:<id>`, the body truncated to `maxBodyChars` (default 200) with a marker, sender name and address, recipients, subject, read state (no `UNREAD` label) and a folder from `gmailFolder` (the first system label present, otherwise `ARCHIVE`).

## iCloud mail

[src/connectors/icloud-mail.ts](../../src/connectors/icloud-mail.ts) lists up to 50 emails per configured folder (default `inbox`; names are normalized so display names and keys share one id space) and reads each new one. The list tool has no date filter, so items older than the cursor are skipped client-side. Source ids are `icloud:<folder>:<uid>`.

## iCloud calendar

[src/connectors/icloud-calendar.ts](../../src/connectors/icloud-calendar.ts) is a forward snapshot: it lists upcoming events (default 30 days ahead) because the tool has no "since" filter. The cursor is just the last run time. The `sourceid` combines series uid and start time so each occurrence of a recurring event is distinct. Edits to events that were already ingested are not picked up, since the source id does not change.

## amazon-orders (opt-in)

Order history is scraped from a third-party site, so this connector is opt-in: enable it with `MEMORY_CONNECTORS=...,amazon-orders`. [src/connectors/amazon-orders.ts](../../src/connectors/amazon-orders.ts) runs:

```bash
python3 scripts/amazon_orders.py --limit 5 --since <cursor or empty>
```

`AMAZON_ORDERS_PYTHON` and `AMAZON_ORDERS_SCRIPT` override the interpreter and script path (defaults `python3` and `scripts/amazon_orders.py`, resolved against the working directory). The interpreter must have the `amazon-orders` package installed.

- `parseOrdersOutput` treats the script's stdout as a trust boundary: every event must have string `source`, `sourceid`, `timestamp` and `title`, or the run throws `amazon_orders.py returned malformed events`.
- The subprocess has a 32 MB output buffer and a 5 minute timeout, because a login that hits MFA or CAPTCHA would otherwise hang.
- Source is `order`, id is `amazon-orders`, and each event's `sourceid` is per order, so repeated polls are absorbed by the unique constraint. `--since` is passed but the script ignores it; the cursor is the script's `nextCursor`.

The script ([scripts/amazon_orders.py](../../scripts/amazon_orders.py)) logs in with `amazon-orders`, takes this year's orders (plus last year's if fewer than `--limit`), keeps the newest `--limit`, and fetches each in full to get payment fields. Each order maps to an event with the first two item titles in `title`, order total, item list (title, price, quantity, ASIN), order link, recipient name, and payment method and last four digits.

## Adding a connector

Implement `FeedConnector`, return events with all four required fields, make the `sourceid` stable across re-polls, and register it in `createDefaultConnectors` (and in `DEFAULT_CONNECTOR_IDS` or `OPT_IN_CONNECTOR_IDS`). Tests are in `src/__tests__/connectors.test.ts` and `src/__tests__/amazon-orders.test.ts`. Configuration lives in [configuration](../operations/configuration-and-build.md).
