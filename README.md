# knowledge-base

Memory pipeline for Mastra agents: connectors ingest external data into a feed, and an editor agent turns it into memory pages.

## Privacy and credentials

Feed databases and memory pages can contain sensitive information from connected accounts, including email, calendar events, and purchases. Keep them private, restrict access to their storage and backups, and review any data sent to model or tracing providers. The default `memory/` directory and database files are ignored by Git, but custom locations need their own protections. Ignore rules do not protect files already tracked by Git.

Keep credentials in the host environment or a secret manager, never in source files or logs. `scripts/gmail-auth.mjs` prints a refresh token, and `scripts/gmail-peek.mjs` prints mailbox content; run them only in a trusted terminal and handle its output as sensitive. If a credential is exposed, revoke or rotate it.

## Connectors

`MEMORY_CONNECTORS` is a comma list of connector ids (`gmail`, `icloud-mail`, `icloud-calendar`, `amazon-orders`). When unset, the first three are enabled; an empty string enables none. `amazon-orders` is opt-in and requires Python and the `amazon-orders` package. A connector whose configuration is missing is skipped with a warning.

## Gmail setup

The Gmail connector reads one mailbox through the Gmail API (`gmail.readonly`). It authenticates with a refresh token you create once.

### Environment variables

| Variable | Purpose |
| --- | --- |
| `GMAIL_USER_EMAIL` | Mailbox address, written to each event's `emailAccount` |
| `GMAIL_CLIENT_ID` | OAuth client ID |
| `GMAIL_CLIENT_SECRET` | OAuth client secret |
| `GMAIL_REFRESH_TOKEN` | Long-lived mailbox credential (created in step 4) |
| `GMAIL_REDIRECT_URI` | Needed only by `scripts/gmail-auth.mjs`; optional at runtime |

### One-time setup

1. In Google Cloud, enable the Gmail API and create an OAuth client ID. Add your redirect URI to its authorized redirect URIs.
2. Check the OAuth consent screen's publishing status. In **Testing**, refresh tokens expire after 7 days (`invalid_grant`). Publish the app, or make it **Internal** on a Google Workspace domain.
3. Run the auth script:

   ```bash
   GMAIL_CLIENT_ID=... GMAIL_CLIENT_SECRET=... GMAIL_REDIRECT_URI=... node scripts/gmail-auth.mjs
   ```

4. Open the printed URL signed in as the mailbox owner and approve read-only access. Google redirects to your redirect URI with `?code=...`; the page does not need to load. Paste the `code` value into the script. It prints `GMAIL_REFRESH_TOKEN=...`.
5. Set `GMAIL_REFRESH_TOKEN` (with the other variables above) in the host's environment. Treat it like a password: it grants read access to the whole mailbox.

If the script reports that no refresh token was returned, revoke the app at <https://myaccount.google.com/permissions> and run it again.

### Behavior

- Message bodies are truncated to 200 characters (with a `… [truncated N chars]` marker). Each event's `sourceid` is `gmail:<messageId>`, so an agent can fetch the full message by that id.
- If the token expires or is revoked, ingest records an error telling you to re-run `scripts/gmail-auth.mjs` and update `GMAIL_REFRESH_TOKEN`.
- Throttling (HTTP 429) and server errors are retried with backoff. If a fetch still fails partway, the messages already fetched are kept and the next run resumes after them; a failure before any message is fetched is recorded as the connector's `last_error`.
- One mailbox per deployment.

## License

Apache License 2.0; see [LICENSE](LICENSE).
