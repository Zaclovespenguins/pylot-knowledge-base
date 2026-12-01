import { gmail as gmailApi, type gmail_v1 } from '@googleapis/gmail';
import { OAuth2Client } from 'google-auth-library';
import type { FeedConnector, FeedEvent } from '../types.js';
import { cursorMs, parseAddress, parseAddressList, toIsoUtc, truncateText } from './types.js';

export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';

/** `messages.list` returns at most 500 ids per page. */
const LIST_PAGE_SIZE = 500;
/** Safety bound on list pages per fetch (100 x 500 = 50,000 ids). */
const MAX_LIST_PAGES = 100;
/** `messages.get` costs 5 quota units against a 250 units/sec/user limit; stay well under it. */
const GET_CONCURRENCY = 2;
const DAY_MS = 86_400_000;
const SYSTEM_FOLDERS = ['INBOX', 'SENT', 'DRAFT', 'TRASH', 'SPAM'] as const;

export interface GmailClientConfig {
  clientId: string;
  clientSecret: string;
  /** Only used by the one-time consent flow; refreshing an access token does not need it. */
  redirectUri?: string;
  refreshToken: string;
}

/** Gmail API client that refreshes its own access token from `refreshToken`. */
export function createGmailClient(config: GmailClientConfig): gmail_v1.Gmail {
  const auth = new OAuth2Client(config.clientId, config.clientSecret, config.redirectUri);
  auth.setCredentials({ refresh_token: config.refreshToken });
  // Back off and retry throttling (429) and server errors instead of failing the run:
  // ~1s, 3s, 9s, ... capped at 30s per wait and 2 minutes in total.
  const retryConfig = { retry: 6, retryDelay: 1000, retryDelayMultiplier: 3, maxRetryDelay: 30_000, totalTimeout: 120_000 };
  return gmailApi({ version: 'v1', auth, retryConfig });
}

export interface GmailConnectorOptions {
  gmail: gmail_v1.Gmail;
  /** Written to `emailAccount`; the API itself is addressed as `me`. */
  userEmail: string;
  maxBodyChars?: number;
  /** Look-back window on the first run (no cursor). */
  firstRunDays?: number;
  /** Most messages returned per fetch; the backlog drains over successive runs. */
  maxPerRun?: number;
  now?: () => Date;
}

/** First system folder label, or `ARCHIVE` when none is present (archived mail). */
export function gmailFolder(labels: string[]): string {
  return SYSTEM_FOLDERS.find((label) => labels.includes(label)) ?? 'ARCHIVE';
}

function header(message: gmail_v1.Schema$Message, name: string): string {
  const wanted = name.toLowerCase();
  const found = message.payload?.headers?.find((h) => h.name?.toLowerCase() === wanted);
  return (found?.value ?? '').trim();
}

/** Tags stripped, block tags turned into newlines, common entities decoded. Not a full HTML parser. */
function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>|<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/gi, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function walk(part: gmail_v1.Schema$MessagePart, out: { plain: string[]; html: string[] }): void {
  if (part.filename) return; // attachment
  if (part.mimeType === 'message/rfc822') return; // an attached message, not this message's body
  if (part.parts?.length) {
    for (const child of part.parts) walk(child, out);
    return;
  }
  // shortcut: a body too large for inline `data` arrives as an `attachmentId` and is skipped; fetch it via messages.attachments.get if that shows up.
  const data = part.body?.data;
  if (!data) return;
  const text = Buffer.from(data, 'base64url').toString('utf8');
  if (part.mimeType === 'text/plain') out.plain.push(text);
  else if (part.mimeType === 'text/html') out.html.push(text);
}

/** Decoded body: `text/plain` parts if any, else the `text/html` parts as text. Attachments are ignored. */
export function gmailBody(payload: gmail_v1.Schema$MessagePart | undefined): string {
  if (!payload) return '';
  const out = { plain: [] as string[], html: [] as string[] };
  walk(payload, out);
  return out.plain.length > 0 ? out.plain.join('\n') : htmlToText(out.html.join('\n'));
}

function toEvent(message: gmail_v1.Schema$Message, userEmail: string, maxBodyChars: number): FeedEvent {
  const id = message.id as string;
  const timestamp = toIsoUtc(message.internalDate ? Number(message.internalDate) : header(message, 'Date'));
  if (!timestamp) throw new Error(`Gmail message ${id} has no usable timestamp`);
  const labels = message.labelIds ?? [];
  const subject = header(message, 'Subject');
  const sender = parseAddress(header(message, 'From'));
  return {
    source: 'email',
    sourceid: `gmail:${id}`,
    timestamp,
    title: subject || '(no subject)',
    content: truncateText(gmailBody(message.payload), maxBodyChars),
    emailAccount: userEmail,
    emailFolderName: gmailFolder(labels),
    emailIsRead: !labels.includes('UNREAD'),
    emailSenderAddress: sender?.address ?? null,
    emailSenderName: sender?.name ?? null,
    emailSubject: subject,
    emailToAddresses: parseAddressList(header(message, 'To')).map((addr) => addr.address),
  };
}

function withAuthHint(err: unknown): unknown {
  const message = err instanceof Error ? err.message : String(err);
  if (!/invalid_grant/.test(message)) return err;
  return new Error(
    'Gmail rejected the refresh token (invalid_grant): it expired or was revoked. ' +
      'Re-run scripts/gmail-auth.mjs and update GMAIL_REFRESH_TOKEN.',
    { cause: err },
  );
}

export function createGmailConnector(options: GmailConnectorOptions): FeedConnector {
  const { gmail, userEmail, maxBodyChars = 200, firstRunDays = 7, maxPerRun = 200, now = () => new Date() } = options;

  /** Message ids newer than `startMs`, newest first as the API returns them. */
  async function listIds(startMs: number): Promise<string[]> {
    // `after:` takes epoch seconds; step back one so the second-precision boundary is never missed.
    // The overlap is absorbed by the feed's UNIQUE(source, sourceid).
    const q = `-in:drafts -in:trash -in:spam after:${Math.floor(startMs / 1000) - 1}`;
    const ids: string[] = [];
    const seenTokens = new Set<string>();
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const { data } = await gmail.users.messages.list({
        userId: 'me',
        q,
        maxResults: LIST_PAGE_SIZE,
        ...(pageToken ? { pageToken } : {}),
      });
      for (const message of data.messages ?? []) if (message.id) ids.push(message.id);
      const next = data.nextPageToken ?? undefined;
      if (!next || seenTokens.has(next)) break;
      seenTokens.add(next);
      pageToken = next;
    }
    return ids;
  }

  /**
   * Fetch in order, stopping at the first failure. `messages` is the successful prefix, so with
   * ids oldest-first the caller can keep it and resume after it; `error` is why it stopped.
   */
  async function getMessages(ids: string[]): Promise<{ messages: gmail_v1.Schema$Message[]; error?: unknown }> {
    const messages: gmail_v1.Schema$Message[] = [];
    for (let i = 0; i < ids.length; i += GET_CONCURRENCY) {
      const batch = ids.slice(i, i + GET_CONCURRENCY);
      const results = await Promise.allSettled(
        batch.map((id) => gmail.users.messages.get({ userId: 'me', id, format: 'full' })),
      );
      for (const result of results) {
        if (result.status === 'rejected') return { messages, error: result.reason };
        messages.push(result.value.data);
      }
    }
    return { messages };
  }

  return {
    id: 'gmail',
    source: 'email',
    async fetchSince(cursor) {
      try {
        const sinceMs = cursorMs(cursor);
        const ids = await listIds(sinceMs ?? now().getTime() - firstRunDays * DAY_MS);
        // Oldest first, so hitting `maxPerRun` leaves only newer mail for the next run; the cursor
        // then lands on the last message returned and nothing older than it is skipped.
        const batch = ids.reverse().slice(0, maxPerRun);
        const { messages, error } = await getMessages(batch);
        // Nothing fetched: fail so the run records the error. Otherwise keep what was fetched; the
        // cursor then stops at the last good message and the next run resumes right after it.
        if (error && messages.length === 0) throw error;
        if (error) {
          const reason = withAuthHint(error);
          console.warn(
            `[knowledge-base] gmail fetch stopped after ${messages.length} of ${batch.length} messages: ${reason instanceof Error ? reason.message : String(reason)}`,
          );
        }
        const events = messages.map((m) => toEvent(m, userEmail, maxBodyChars));
        events.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
        const newest = events.at(-1)?.timestamp ?? (sinceMs !== null ? cursor : null);
        return { events, nextCursor: newest };
      } catch (err) {
        throw withAuthHint(err);
      }
    },
  };
}
