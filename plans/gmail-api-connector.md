# Plan: Gmail connector on `@googleapis/gmail`

## Why

[src/connectors/gmail.ts](../src/connectors/gmail.ts) reads Gmail through two Google Workspace MCP tools and depends on their *presentation* format:

- `parseGmailSearch` regex-parses a human-readable text listing (`1. Message ID: ...`, `PAGINATION: ... page_token='...'`).
- `parseContentPage` `JSON.parse`s tool text and hard-fails on any shape change.
- Search is `newer_than:Nd` (whole days) and stops paging at the first row older than the cursor, which assumes strict newest-first order.
- Every call also needs an MCP server running and `user_google_email` threaded through.

The Gmail API returns structured JSON, so all of the scraping goes away.

## Scope

In: a new connector with the same `FeedConnector` contract, id `gmail`, source `email`, same `FeedEvent` fields, same `sourceid` (`gmail:<messageId>`).
Out (see "Later"): the History API, Pub/Sub push, attachments, sending or modifying mail.

## Auth

Env vars (names as specified):

| Var | Use |
| --- | --- |
| `GMAIL_CLIENT_ID` | `OAuth2Client` client id |
| `GMAIL_CLIENT_SECRET` | `OAuth2Client` secret |
| `GMAIL_REDIRECT_URI` | `OAuth2Client` redirect; used only by the one-time consent flow |

```ts
const auth = new OAuth2Client(
  process.env.GMAIL_CLIENT_ID,
  process.env.GMAIL_CLIENT_SECRET,
  process.env.GMAIL_REDIRECT_URI,
);
auth.setCredentials({ refresh_token: process.env.GMAIL_REFRESH_TOKEN });
const gmail = gmailApi({ version: 'v1', auth });
```

**Decided:** those three variables only identify the app. A headless poller also needs a long-lived credential for the mailbox, so a fourth variable, `GMAIL_REFRESH_TOKEN`, holds it. `OAuth2Client` then refreshes access tokens itself. If tokens ever move to a file or secret manager, only the `setCredentials` line changes.

Supporting pieces:
- Scope: `https://www.googleapis.com/auth/gmail.readonly` only.
- `scripts/gmail-auth.mjs` (one-time, manual): `generateAuthUrl({ access_type: 'offline', prompt: 'consent', scope })`, then exchange the pasted code with `getToken` and print the refresh token. This is the only place `GMAIL_REDIRECT_URI` matters.
- **Gotcha:** if the Google Cloud OAuth consent screen is in "Testing" status, refresh tokens expire after 7 days (`invalid_grant`). Publish the app (Internal if this is a Workspace domain) before relying on it.
- Missing `GMAIL_CLIENT_ID` / `GMAIL_CLIENT_SECRET` / `GMAIL_REFRESH_TOKEN` makes `createDefaultConnectors` skip Gmail with a warning, matching how the other connectors skip today. `GMAIL_USER_EMAIL` stays, for the `emailAccount` field.

## Design

New file `src/connectors/gmail-api.ts`, exporting `createGmailConnector({ gmail, userEmail, maxBodyChars?, firstRunDays?, maxPerRun?, now? })`.

The connector takes an injected `gmail_v1.Gmail` client, not the auth object. The env wiring lives in `createDefaultConnectors`, so tests pass a fake client.

`fetchSince(cursor)`:
1. **Query:** `-in:drafts -in:trash -in:spam after:<epochSeconds>`. `after:` is second-precision, so use `floor(cursorMs/1000) - 1` (the overlap is absorbed by the `(source, sourceid)` dedupe). First run uses `now - firstRunDays`.
2. **List ids:** `users.messages.list({ userId: 'me', q, maxResults: 500, pageToken })` until there is no `nextPageToken`. Ids are cheap, so collect them all, with a page cap as a safety bound.
3. **Fetch:** `users.messages.get({ userId: 'me', id, format: 'full' })` for each id, with small bounded concurrency (about 5; `get` costs 5 quota units, limit is 250 units/sec/user).
4. **Order and cap:** `messages.list` is newest-first and returns ids only, so reverse the ids, take the first `maxPerRun`, fetch just those, and return them sorted ascending by `internalDate` (implemented this way to avoid fetching messages that would be discarded). The cursor is the `internalDate` of the last one returned, as ISO UTC via `toIsoUtc`, so stored cursors from the MCP connector keep working.
   - This fixes a latent flaw in the current code: it pages newest-first and sets the cursor to the newest message, so hitting its page cap would silently skip the older unfetched mail.
5. **Failure:** any throw from `get` fails the whole batch and leaves the cursor unmoved, which is what `runIngest` already expects.

Mapping to `FeedEvent` (parity with today):

| Field | Source |
| --- | --- |
| `sourceid` | `gmail:${id}` |
| `timestamp` | `internalDate` (epoch ms string) |
| `title`, `emailSubject` | `Subject` header, else `(no subject)` |
| `emailSenderAddress/Name` | `parseAddress(From)` |
| `emailToAddresses` | `parseAddressList(To)` |
| `emailFolderName` | `gmailFolder(labelIds)` (reuse as-is) |
| `emailIsRead` | `!labelIds.includes('UNREAD')` |
| `emailAccount` | `userEmail` |
| `content` | decoded body, truncated with `truncateText` to `maxBodyChars` |

Body extraction (the one genuinely new piece of logic): walk `payload.parts` recursively, base64url-decode, prefer `text/plain`, fall back to `text/html` with tags stripped, ignore anything with `filename` or `attachmentId` (no attachment downloads). Header lookup is case-insensitive.

Reused unchanged from [src/connectors/types.ts](../src/connectors/types.ts): `parseAddress`, `parseAddressList`, `cursorMs`, `toIsoUtc`, `truncateText`.

## Dependencies

Add to `dependencies`: `@googleapis/gmail` and `google-auth-library` (import it directly, so pin a range compatible with the version `@googleapis/gmail` pulls in to avoid two copies). Both are loaded only by `gmail-api.ts`.

## Steps

**Status:** steps 1-5 and 7 (code removal) are implemented, typecheck and tests pass. Step 6 (live check against a real mailbox) is not done; the old MCP code was removed without it, so it is only recoverable from git.

1. Add deps, with `gmail-api.ts` skeleton: body decoding plus event mapping (pure functions, exported for tests).
2. Implement list, get and cursor logic against the injected client.
3. Rewire the `gmail` branch of `createDefaultConnectors` to build the client from env. Drop the `googleWorkspaceTools` option, the `GMAIL_*_TOOL` constants and `parseGmailSearch` (breaking change to `DefaultConnectorsOptions` and the `src/index.ts` exports; grep for consumers first, including the host app).
4. Replace the Gmail section of [src/__tests__/connectors.test.ts](../src/__tests__/connectors.test.ts) with fake-client tests:
   - first run and incremental run
   - pagination across `nextPageToken`
   - the `maxPerRun` cap: oldest-first, cursor lands on the last returned message
   - `multipart/alternative`, nested multipart, html-only, base64url, and an attachment-only part
   - missing or odd headers, label to folder mapping
   - a failing `get` leaves the cursor unchanged
5. `scripts/gmail-auth.mjs` for the one-time refresh token.
6. Manual live check (not in CI): run once against a real mailbox, then compare ingested `gmail:<id>` rows against the MCP-era rows. They should dedupe, since both use Gmail message ids. That equality is an assumption to verify, not something confirmed yet.
7. Remove the old MCP Gmail code once step 6 passes. Run `npm run typecheck` and `npm test`.

## Risks

- **Refresh token expiry** (Testing-mode consent screen, or a revoked grant): surfaces as `invalid_grant` in `last_error`. The message should say to re-run `gmail-auth`.
- **Id parity** between the MCP server and the Gmail API: believed identical, unverified.
- **Quota/429s:** rely on bounded concurrency; set gaxios `retryConfig` on the client if live runs show throttling.
- **Large mailboxes on first run:** bounded by `firstRunDays` and `maxPerRun`; the backlog drains over successive runs.

## Later

- Cursor on `historyId` with `users.history.list` (exact incremental sync; needs handling for the 404 "history expired" case and a full resync).
- `users.watch` with Pub/Sub push into the webhook path discussed for real-time ingest. The same message mapper would serve both.
