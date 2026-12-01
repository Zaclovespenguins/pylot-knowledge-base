// Local check: print the 10 most recent messages (not drafts, trash, or spam) using the
// same client and body parsing as the connector. Writes nothing.
//   npm run build && node --env-file=.env scripts/gmail-peek.mjs
// Needs GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET and GMAIL_REFRESH_TOKEN.
import { createGmailClient, gmailBody, gmailFolder } from '../dist/connectors/index.js';

const { GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN, GMAIL_REDIRECT_URI } = process.env;
const missing = ['GMAIL_CLIENT_ID', 'GMAIL_CLIENT_SECRET', 'GMAIL_REFRESH_TOKEN'].filter((name) => !process.env[name]);
if (missing.length > 0) {
  console.error(`Missing ${missing.join(', ')}. Run with: node --env-file=.env scripts/gmail-peek.mjs`);
  process.exit(1);
}

const gmail = createGmailClient({
  clientId: GMAIL_CLIENT_ID,
  clientSecret: GMAIL_CLIENT_SECRET,
  redirectUri: GMAIL_REDIRECT_URI,
  refreshToken: GMAIL_REFRESH_TOKEN,
});

const header = (message, name) =>
  message.payload?.headers?.find((h) => h.name?.toLowerCase() === name)?.value ?? '';

try {
  const { data } = await gmail.users.messages.list({
    userId: 'me',
    q: '-in:drafts -in:trash -in:spam',
    maxResults: 10,
  });
  const ids = (data.messages ?? []).map((m) => m.id);
  if (ids.length === 0) console.log('No messages found.');

  for (const id of ids) {
    const { data: message } = await gmail.users.messages.get({ userId: 'me', id, format: 'full' });
    const labels = message.labelIds ?? [];
    const body = gmailBody(message.payload).replace(/\s+/g, ' ').trim();
    console.log(`\n${new Date(Number(message.internalDate)).toISOString()}  gmail:${id}`);
    console.log(`  From:    ${header(message, 'from')}`);
    console.log(`  Subject: ${header(message, 'subject') || '(no subject)'}`);
    console.log(`  Folder:  ${gmailFolder(labels)}${labels.includes('UNREAD') ? '  (unread)' : ''}`);
    console.log(`  Body:    ${body.slice(0, 200)}${body.length > 200 ? '…' : ''}  [${body.length} chars total]`);
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
