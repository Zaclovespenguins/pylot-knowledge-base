// One-time, manual: obtain the refresh token for GMAIL_REFRESH_TOKEN.
//   GMAIL_CLIENT_ID=... GMAIL_CLIENT_SECRET=... GMAIL_REDIRECT_URI=... node scripts/gmail-auth.mjs
// Open the printed URL, approve read-only access, then paste the `code` query parameter
// from the page the browser lands on (the redirect URI need not be reachable).
import { createInterface } from 'node:readline/promises';
import { OAuth2Client } from 'google-auth-library';

const { GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REDIRECT_URI } = process.env;
if (!GMAIL_CLIENT_ID || !GMAIL_CLIENT_SECRET || !GMAIL_REDIRECT_URI) {
  console.error('Set GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET and GMAIL_REDIRECT_URI first.');
  process.exit(1);
}

const client = new OAuth2Client(GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REDIRECT_URI);
console.log(
  client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent', // forces a refresh token even if this app was approved before
    scope: ['https://www.googleapis.com/auth/gmail.readonly'],
  }),
);

const rl = createInterface({ input: process.stdin, output: process.stdout });
const code = (await rl.question('\nPaste the code: ')).trim();
rl.close();

const { tokens } = await client.getToken(code);
if (!tokens.refresh_token) {
  console.error('No refresh token returned. Revoke the app at myaccount.google.com/permissions and retry.');
  process.exit(1);
}
console.log(`\nGMAIL_REFRESH_TOKEN=${tokens.refresh_token}`);
