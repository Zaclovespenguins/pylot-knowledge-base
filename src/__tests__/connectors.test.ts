import type { gmail_v1 } from '@googleapis/gmail';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultConnectors,
  createGmailConnector,
  gmailBody,
  createIcloudCalendarConnector,
  createIcloudMailConnector,
  parseEnabledConnectors,
  parseIcloudReadEmail,
} from '../connectors/index.js';
import {
  callMcpTool,
  mcpResultText,
  parseAddress,
  parseAddressList,
  toIsoUtc,
  type McpToolMap,
} from '../connectors/types.js';

// ---------------------------------------------------------------------------
// Fake MCP tool maps (shapes verified against the live mock servers)
// ---------------------------------------------------------------------------

const CONTENT = Symbol.for('mastra.mcp.callToolContent');
type Args = Record<string, unknown>;

function fakeTool(id: string, fn: (args: Args) => unknown) {
  return { id, description: 'fake', execute: vi.fn(async (args: Args) => fn(args)) };
}

function asToolMap(tools: Record<string, unknown>): McpToolMap {
  return tools as unknown as McpToolMap;
}

/** Structured `{ items, total }` with the human text on the hidden content symbol. */
function listResult(items: unknown[], text: string) {
  return Object.defineProperty({ items, total: items.length }, CONTENT, {
    value: [{ type: 'text', text }],
    enumerable: false,
  });
}

function validationError(toolId: string) {
  return {
    error: true,
    message: `Tool input validation failed for ${toolId}. Please fix the following errors and try again:\n- count: must be <= 50`,
    validationErrors: { errors: [], fields: { count: { errors: ['must be <= 50'] } } },
  };
}

// ---------------------------------------------------------------------------
// Gmail fixtures
// ---------------------------------------------------------------------------

const NOW = new Date('2026-11-22T21:00:00Z');
const USER = 'jane.doe@example.com';

const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64url');
const textPart = (mimeType: string, text: string): gmail_v1.Schema$MessagePart => ({ mimeType, body: { data: b64(text) } });

interface GmailFixture {
  id: string;
  subject: string;
  from: string;
  to: string;
  date: string; // ISO
  labels: string[];
  payload: gmail_v1.Schema$MessagePart;
}

/** Shape of a `users.messages.get` (format `full`) response. */
function toApiMessage(f: GmailFixture): gmail_v1.Schema$Message {
  const headers = [
    { name: 'subject', value: f.subject },
    { name: 'From', value: f.from },
    { name: 'Date', value: new Date(f.date).toUTCString() },
    ...(f.to ? [{ name: 'To', value: f.to }] : []),
  ];
  return {
    id: f.id,
    threadId: `t${f.id}`,
    labelIds: f.labels,
    internalDate: String(Date.parse(f.date)),
    payload: { ...f.payload, headers },
  };
}

const GMAIL_MESSAGES: GmailFixture[] = [
  {
    id: '18fb000000000001',
    subject: 'Lunch on Friday?',
    from: 'Sam Example <sam.example@example.com>',
    to: 'Jane Doe <jane.doe@example.com>, "Example, Pat" <pat.example@example.com>',
    date: '2026-11-22T20:00:00Z',
    labels: ['INBOX', 'STARRED', 'UNREAD', 'CATEGORY_PERSONAL'],
    payload: textPart('text/plain', 'Want to try the new noodle place on Friday around 12:30?\n\nSam'),
  },
  {
    id: '18fb000000000002',
    subject: 'Re: Invoice question',
    from: 'jane.doe@example.com',
    to: 'billing@example.com',
    date: '2026-11-22T18:00:00Z',
    labels: ['SENT'],
    payload: {
      mimeType: 'multipart/mixed',
      parts: [
        {
          mimeType: 'multipart/alternative',
          parts: [
            textPart('text/plain', 'Thanks, the invoice ending 1111 looks right.'),
            textPart('text/html', '<p>Thanks, the <b>invoice</b> ending 1111 looks right.</p>'),
          ],
        },
        { mimeType: 'application/pdf', filename: 'invoice.pdf', body: { attachmentId: 'att1', size: 10 } },
      ],
    },
  },
  {
    id: '18fb000000000003',
    subject: 'Weekly digest',
    from: 'Example News <news@example.com>',
    to: 'jane.doe@example.com',
    date: '2026-11-21T09:00:00Z',
    labels: ['CATEGORY_PROMOTIONS', 'Label_5'],
    payload: textPart('text/plain', 'x'.repeat(9000)),
  },
  {
    id: '18fb000000000004',
    subject: '',
    from: 'Sam Example <sam.example@example.com>',
    to: 'jane.doe@example.com',
    date: '2026-11-19T07:00:00Z',
    labels: ['INBOX'],
    payload: textPart('text/plain', 'No subject on this one.'),
  },
];

const pageToken = (offset: number) => `page-${offset}`;
const tokenOffset = (token: unknown) => (typeof token === 'string' ? Number(token.slice('page-'.length)) : 0);

/**
 * Fake Gmail client: `messages.list` is newest-first, honors `after:<epoch seconds>`, and pages
 * by `pageSize` (ignoring `maxResults`) so pagination is testable; `messages.get` returns full messages.
 */
function gmailClient(messages: GmailFixture[] = GMAIL_MESSAGES, pageSize = 500, failIds: string[] = []) {
  const sorted = [...messages].sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
  const list = vi.fn(async (params: Args) => {
    const after = Number(String(params.q).match(/after:(\d+)/)?.[1] ?? 0);
    const matching = sorted.filter((m) => Date.parse(m.date) / 1000 >= after);
    const offset = tokenOffset(params.pageToken);
    const page = matching.slice(offset, offset + pageSize);
    const nextPageToken = offset + pageSize < matching.length ? pageToken(offset + pageSize) : undefined;
    return { data: { messages: page.map((m) => ({ id: m.id, threadId: `t${m.id}` })), nextPageToken } };
  });
  const get = vi.fn(async (params: Args) => {
    if (failIds.includes(String(params.id))) throw new Error('Quota exceeded for quota metric Total Query Cost');
    const msg = messages.find((m) => m.id === params.id);
    if (!msg) throw new Error(`Requested entity was not found: ${String(params.id)}`);
    return { data: toApiMessage(msg) };
  });
  return { list, get, gmail: { users: { messages: { list, get } } } as unknown as gmail_v1.Gmail };
}

// ---------------------------------------------------------------------------
// iCloud fixtures
// ---------------------------------------------------------------------------

const ICLOUD_INBOX = [
  {
    id: '101',
    subject: 'Dentist appointment reminder',
    from: 'Example Dental <frontdesk@example.com>',
    date: '2026-11-22T19:16:10.510273Z',
    read: false,
    account: 'iCloud',
    ref: '101',
    unread: true,
  },
  {
    id: '102',
    subject: 'Book club notes',
    from: 'sam.example@example.com',
    date: '2026-11-21T08:00:00.000001Z',
    read: true,
    account: 'iCloud',
    ref: '102',
    unread: false,
  },
];

const ICLOUD_SENT_CLOUD = [
  {
    seqno: 1,
    uid: '201',
    from: 'Jane Doe <jane.doe@icloud.example>',
    to: 'sam.example@example.com',
    subject: 'Re: Book club notes',
    date: '2026-11-22T10:00:00.250000Z',
    flags: ['\\Seen'],
    ref: '201',
    unread: false,
  },
];

const ICLOUD_BODIES: Record<string, string> = {
  '101': [
    'Subject: Dentist appointment reminder',
    'From: Example Dental <frontdesk@example.com>',
    'To: jane.doe@icloud.example',
    'CC: Sam Example <sam.example@example.com>',
    'Date: 22/11/2026, 20:16',
    'ID: 101',
    '',
    '---',
    '',
    'Hi Jane,\n\nThis is a reminder of your cleaning on Tuesday at 9:00.\n\nExample Dental',
    '',
    'Attachments (1):',
    '- reminder.pdf (12KB)',
  ].join('\n'),
  '102': [
    'Subject: Book club notes',
    'From: sam.example@example.com',
    'To: jane.doe@icloud.example',
    'Date: 21/11/2026, 09:00',
    'ID: 102',
    '',
    '---',
    '',
    `Notes from the meeting.\n${'y'.repeat(200)}`,
  ].join('\n'),
  '201': [
    'Subject: Re: Book club notes',
    'From: Jane Doe <jane.doe@icloud.example>',
    'To: sam.example@example.com',
    'Date: 22/11/2026, 11:00',
    'UID: 201',
    '',
    '---',
    '',
    'Thanks Sam, see you next month.',
  ].join('\n'),
};

function icloudMailTools() {
  const list = fakeTool('icloud_list-emails', (args) => {
    const items = args.folder === 'sent' ? ICLOUD_SENT_CLOUD : args.folder === 'inbox' ? ICLOUD_INBOX : null;
    if (!items) throw new Error(`Mailbox not found: ${String(args.folder)}`);
    return listResult(items, `Emails in ${String(args.folder)} (${items.length}):\n\n...`);
  });
  const read = fakeTool('icloud_read-email', (args) => {
    const text = ICLOUD_BODIES[String(args.uid)];
    if (!text) throw new Error(`Email not found: ${String(args.uid)}`);
    return { content: [{ type: 'text', text }], isError: false };
  });
  return { list, read, tools: asToolMap({ 'icloud_list-emails': list, 'icloud_read-email': read }) };
}

const STANDUP = {
  summary: 'Team standup',
  start: '2026-11-23T09:30:00Z',
  end: '2026-11-23T10:00:00Z',
  location: 'Video call',
  calendarName: 'Work',
  isAllDay: false,
  ref: 'evt-standup',
  uid: 'evt-standup',
};

const CALENDAR_ITEMS = [
  STANDUP,
  { ...STANDUP }, // exact duplicate: deduped by sourceid
  { ...STANDUP, start: '2026-11-24T09:30:00Z', end: '2026-11-24T10:00:00Z' }, // next occurrence
  {
    uid: 'evt-offsite',
    summary: 'Planning offsite',
    start: '2026-11-25T09:00:00Z',
    end: '2026-11-26T17:00:00Z',
    description: 'Two-day planning offsite. Bring the printed roadmap.',
    location: 'Example Lodge',
    calendar: 'Work',
    calendarName: 'Work',
    isAllDay: true,
    organizer: 'mailto:jane.doe@icloud.example',
    attendees: ['mailto:jane.doe@icloud.example'],
    status: 'CONFIRMED',
    created: '2026-10-23T21:16:10.510471Z',
    lastModified: '2026-11-21T21:16:10.510472Z',
    url: 'https://caldav.example.com/calendars/work/evt-offsite.ics',
    ref: 'https://caldav.example.com/calendars/work/evt-offsite.ics',
  },
  {
    summary: 'Dinner with Sam',
    start: '2026-11-27T19:00:00Z',
    end: '2026-11-27T21:00:00Z',
    location: '',
    calendarName: 'Personal',
    isAllDay: false,
    ref: 'evt-dinner',
    uid: 'evt-dinner',
  },
  { summary: 'Broken item without uid', start: '2026-11-28T10:00:00Z', end: '2026-11-28T11:00:00Z' },
];

function calendarTools(items: unknown[] = CALENDAR_ITEMS) {
  const list = fakeTool('icloud_list-events', () => listResult(items, `Upcoming events (${items.length}):\n\n...`));
  return { list, tools: asToolMap({ 'icloud_list-events': list }) };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('connector helpers', () => {
  it('callMcpTool passes args and the abort signal, and returns the output', async () => {
    const tool = fakeTool('x_tool', () => ({ result: 'ok' }));
    const signal = new AbortController().signal;
    const out = await callMcpTool(asToolMap({ x_tool: tool }), 'x_tool', { a: 1 }, signal);
    expect(out).toEqual({ result: 'ok' });
    expect(tool.execute).toHaveBeenCalledWith({ a: 1 }, { abortSignal: signal });
  });

  it('callMcpTool throws a clear error when the tool is missing or not executable', async () => {
    await expect(callMcpTool(asToolMap({}), 'icloud_nope', {})).rejects.toThrow('MCP tool not available: icloud_nope');
    await expect(callMcpTool(asToolMap({ t: { id: 't' } }), 't', {})).rejects.toThrow('MCP tool not available: t');
  });

  it('callMcpTool throws on a validation-error result', async () => {
    const tool = fakeTool('icloud_list-emails', () => validationError('icloud_list-emails'));
    await expect(callMcpTool(asToolMap({ 'icloud_list-emails': tool }), 'icloud_list-emails', { count: 100 })).rejects.toThrow(
      /icloud_list-emails failed validation: .*must be <= 50/s,
    );
  });

  it('callMcpTool lets server-side errors propagate', async () => {
    const tool = fakeTool('icloud_read-email', () => {
      throw new Error('Email not found: 999');
    });
    await expect(callMcpTool(asToolMap({ 'icloud_read-email': tool }), 'icloud_read-email', { uid: '999' })).rejects.toThrow(
      'Email not found: 999',
    );
  });

  it('mcpResultText returns a string result as-is', () => {
    expect(mcpResultText({ result: 'gmail text' })).toBe('gmail text');
  });

  it('mcpResultText joins text content blocks and skips non-text blocks', () => {
    expect(mcpResultText({ content: [{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }], isError: false })).toBe(
      'a\nb',
    );
  });

  it('mcpResultText reads the hidden content symbol of list results', () => {
    expect(mcpResultText(listResult([], 'No emails found in inbox.'))).toBe('No emails found in inbox.');
  });

  it('mcpResultText reads nested result content', () => {
    expect(mcpResultText({ result: { content: 'thread text', analysis: {} } })).toBe('thread text');
  });

  it('mcpResultText returns empty text for null and for structured output with no text', () => {
    expect(mcpResultText(null)).toBe('');
    expect(mcpResultText({ items: [], total: 0 })).toBe('');
  });

  it('parses sender and recipient addresses', () => {
    expect(parseAddress('Sam Example <sam.example@example.com>')).toEqual({ name: 'Sam Example', address: 'sam.example@example.com' });
    expect(parseAddress('"Doe, Jane" <jane.doe@example.com>')).toEqual({ name: 'Doe, Jane', address: 'jane.doe@example.com' });
    expect(parseAddress('jane.doe@example.com')).toEqual({ name: null, address: 'jane.doe@example.com' });
    expect(parseAddress('<jane.doe@example.com>')).toEqual({ name: null, address: 'jane.doe@example.com' });
    expect(parseAddress('  ')).toBeNull();
    expect(parseAddressList('Jane Doe <jane.doe@example.com>, "Example, Pat" <pat.example@example.com>, sam@example.com').map((a) => a.address)).toEqual([
      'jane.doe@example.com',
      'pat.example@example.com',
      'sam@example.com',
    ]);
    expect(parseAddressList('[not present in Gmail response]')).toEqual([]);
  });

  it('normalizes timestamps to ISO UTC without milliseconds', () => {
    expect(toIsoUtc('Sun, 22 Nov 2026 20:16:10 +0000')).toBe('2026-11-22T20:16:10Z');
    expect(toIsoUtc('2026-11-22T19:16:10.510273Z')).toBe('2026-11-22T19:16:10Z');
    expect(toIsoUtc('2026-11-26T14:00:00-07:00')).toBe('2026-11-26T21:00:00Z');
    expect(toIsoUtc('not a date')).toBeNull();
  });
});

describe('Gmail connector', () => {
  const afterSeconds = (iso: string) => Math.floor(Date.parse(iso) / 1000) - 1;
  const query = (iso: string) => `-in:drafts -in:trash -in:spam after:${afterSeconds(iso)}`;

  /** Full first-run fetch over the fixture mailbox, two ids per list page. */
  async function firstRunGmail() {
    const fixture = gmailClient(GMAIL_MESSAGES, 2);
    const connector = createGmailConnector({ gmail: fixture.gmail, userEmail: USER, now: () => NOW });
    return { ...fixture, ...(await connector.fetchSince(null)) };
  }

  it('lists with the default query and follows every page on the first run', async () => {
    const { list, get, events } = await firstRunGmail();

    expect(list).toHaveBeenCalledTimes(2);
    // First run looks back 7 days.
    expect(list.mock.calls[0][0]).toEqual({ userId: 'me', q: query('2026-11-15T21:00:00Z'), maxResults: 500 });
    expect(list.mock.calls[1][0]).toMatchObject({ pageToken: pageToken(2) });
    expect(get.mock.calls[0][0]).toEqual({ userId: 'me', id: '18fb000000000004', format: 'full' });
    expect(events.map((e) => e.sourceid)).toEqual([
      'gmail:18fb000000000004',
      'gmail:18fb000000000003',
      'gmail:18fb000000000002',
      'gmail:18fb000000000001',
    ]);
  });

  it('maps message fields to feed events and returns the newest timestamp as the cursor', async () => {
    const { events, nextCursor } = await firstRunGmail();
    expect(events[3]).toEqual({
      source: 'email',
      sourceid: 'gmail:18fb000000000001',
      timestamp: '2026-11-22T20:00:00Z',
      title: 'Lunch on Friday?',
      content: 'Want to try the new noodle place on Friday around 12:30?\n\nSam',
      emailAccount: USER,
      emailFolderName: 'INBOX',
      emailIsRead: false,
      emailSenderAddress: 'sam.example@example.com',
      emailSenderName: 'Sam Example',
      emailSubject: 'Lunch on Friday?',
      emailToAddresses: ['jane.doe@example.com', 'pat.example@example.com'],
    });
    // Bare sender address, SENT folder, read; the plain part wins over html and the attachment is ignored.
    expect(events[2]).toMatchObject({
      content: 'Thanks, the invoice ending 1111 looks right.',
      emailFolderName: 'SENT',
      emailIsRead: true,
      emailSenderAddress: 'jane.doe@example.com',
      emailSenderName: null,
      emailToAddresses: ['billing@example.com'],
    });
    expect(nextCursor).toBe('2026-11-22T20:00:00Z');
  });

  it('maps no system folder label to ARCHIVE and truncates long bodies with a marker', async () => {
    const { events } = await firstRunGmail();
    expect(events[1].emailFolderName).toBe('ARCHIVE');
    expect(events[1].content).toBe(`${'x'.repeat(200)}\n… [truncated 8800 chars]`);
  });

  it('gives an empty subject a non-empty title', async () => {
    const { events } = await firstRunGmail();
    expect(events[0]).toMatchObject({ title: '(no subject)', emailSubject: '' });
  });

  it('keeps messages at or after the cursor', async () => {
    const { gmail, list, get } = gmailClient();
    const connector = createGmailConnector({ gmail, userEmail: USER, now: () => NOW });

    const { events, nextCursor } = await connector.fetchSince('2026-11-22T18:00:00Z');

    expect(list.mock.calls[0][0]).toMatchObject({ q: query('2026-11-22T18:00:00Z') });
    // The message exactly at the cursor is re-fetched; the feed's unique constraint drops it.
    expect(events.map((e) => e.sourceid)).toEqual(['gmail:18fb000000000002', 'gmail:18fb000000000001']);
    expect(get).toHaveBeenCalledTimes(2);
    expect(nextCursor).toBe('2026-11-22T20:00:00Z');
  });

  it('caps a run at maxPerRun oldest-first, and the next run picks up where it stopped', async () => {
    const { gmail } = gmailClient();
    const connector = createGmailConnector({ gmail, userEmail: USER, maxPerRun: 2, now: () => NOW });

    const first = await connector.fetchSince(null);
    expect(first.events.map((e) => e.sourceid)).toEqual(['gmail:18fb000000000004', 'gmail:18fb000000000003']);
    expect(first.nextCursor).toBe('2026-11-21T09:00:00Z');

    const second = await connector.fetchSince(first.nextCursor);
    expect(second.events.map((e) => e.sourceid)).toEqual(['gmail:18fb000000000003', 'gmail:18fb000000000002']);
    expect(second.nextCursor).toBe('2026-11-22T18:00:00Z');
  });

  it('returns the previous cursor when nothing is new, and null on an empty first run', async () => {
    const { gmail, get } = gmailClient();
    const connector = createGmailConnector({ gmail, userEmail: USER, now: () => NOW });
    const cursor = '2026-11-22T20:00:05Z'; // past the overlap second
    expect(await connector.fetchSince(cursor)).toEqual({ events: [], nextCursor: cursor });
    expect(get).not.toHaveBeenCalled();

    const empty = createGmailConnector({ gmail: gmailClient([]).gmail, userEmail: USER, now: () => NOW });
    expect(await empty.fetchSince(null)).toEqual({ events: [], nextCursor: null });
  });

  it('keeps the messages fetched before an error and resumes the cursor after them', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Oldest-first order is 04, 03, 02, 01; 03 fails, so only 04 is kept.
    const { gmail } = gmailClient(GMAIL_MESSAGES, 500, ['18fb000000000003']);
    const connector = createGmailConnector({ gmail, userEmail: USER, now: () => NOW });

    const { events, nextCursor } = await connector.fetchSince(null);

    expect(events.map((e) => e.sourceid)).toEqual(['gmail:18fb000000000004']);
    expect(nextCursor).toBe('2026-11-19T07:00:00Z');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('stopped after 1 of 4 messages: Quota exceeded'));
    warn.mockRestore();
  });

  it('throws when the very first message cannot be fetched', async () => {
    const { gmail } = gmailClient(GMAIL_MESSAGES, 500, ['18fb000000000004']);
    const connector = createGmailConnector({ gmail, userEmail: USER, now: () => NOW });
    await expect(connector.fetchSince(null)).rejects.toThrow('Quota exceeded');
  });

  it('explains an invalid_grant failure', async () => {
    const { gmail, list } = gmailClient();
    list.mockRejectedValueOnce(new Error('invalid_grant'));
    const connector = createGmailConnector({ gmail, userEmail: USER, now: () => NOW });
    await expect(connector.fetchSince(null)).rejects.toThrow(/refresh token.*gmail-auth\.mjs/s);
  });

  describe('gmailBody', () => {
    it('reads a single-part body and returns empty for no payload', () => {
      expect(gmailBody(textPart('text/plain', 'hi'))).toBe('hi');
      expect(gmailBody(undefined)).toBe('');
    });

    it('falls back to html as text, dropping style and script and decoding entities', () => {
      const html = '<style>p{color:red}</style><p>Fish &amp; chips</p><script>x()</script><div>2 &lt; 3<br>done</div>';
      expect(gmailBody(textPart('text/html', html))).toBe('Fish & chips\n2 < 3\ndone');
    });

    it('walks nested multiparts, skips attachments and attached messages', () => {
      const payload: gmail_v1.Schema$MessagePart = {
        mimeType: 'multipart/mixed',
        parts: [
          { mimeType: 'multipart/related', parts: [{ mimeType: 'multipart/alternative', parts: [textPart('text/plain', 'deep body')] }] },
          { ...textPart('text/plain', 'attached notes'), filename: 'notes.txt' },
          { mimeType: 'message/rfc822', parts: [textPart('text/plain', 'forwarded message')] },
        ],
      };
      expect(gmailBody(payload)).toBe('deep body');
    });
  });
});

describe('iCloud mail connector', () => {
  it('maps local and cloud item shapes with canonical folder keys', async () => {
    const { tools, list, read } = icloudMailTools();
    const connector = createIcloudMailConnector({ tools, folders: ['INBOX', 'Sent Messages'], maxBodyChars: 100 });
    expect(connector).toMatchObject({ id: 'icloud-mail', source: 'email' });

    const { events, nextCursor } = await connector.fetchSince(null);

    expect(list.execute.mock.calls.map((c) => c[0])).toEqual([
      { folder: 'inbox', count: 50 },
      { folder: 'sent', count: 50 },
    ]);
    expect(read.execute.mock.calls.map((c) => c[0])).toEqual([
      { uid: '101', folder: 'inbox' },
      { uid: '102', folder: 'inbox' },
      { uid: '201', folder: 'sent' },
    ]);
    expect(events.map((e) => e.sourceid)).toEqual(['icloud:inbox:101', 'icloud:inbox:102', 'icloud:sent:201']);

    expect(events[0]).toEqual({
      source: 'email',
      sourceid: 'icloud:inbox:101',
      timestamp: '2026-11-22T19:16:10Z',
      title: 'Dentist appointment reminder',
      content: 'Hi Jane,\n\nThis is a reminder of your cleaning on Tuesday at 9:00.\n\nExample Dental',
      emailAccount: 'iCloud',
      emailFolderName: 'inbox',
      emailIsRead: false,
      emailSenderAddress: 'frontdesk@example.com',
      emailSenderName: 'Example Dental',
      emailSubject: 'Dentist appointment reminder',
      emailToAddresses: ['jane.doe@icloud.example'],
    });
    // Bare sender, read, body truncated at maxBodyChars.
    expect(events[1]).toMatchObject({ emailIsRead: true, emailSenderName: null, emailSenderAddress: 'sam.example@example.com' });
    expect(events[1].content).toMatch(/^Notes from the meeting\.\ny+\n… \[truncated \d+ chars\]$/);
    // Cloud shape: uid + flags, no account.
    expect(events[2]).toMatchObject({ emailFolderName: 'sent', emailIsRead: true, emailToAddresses: ['sam.example@example.com'] });
    expect(events[2]).not.toHaveProperty('emailAccount');

    expect(nextCursor).toBe('2026-11-22T19:16:10Z');
  });

  it('keeps only items at or after the cursor and reads only those bodies', async () => {
    const { tools, read } = icloudMailTools();
    const connector = createIcloudMailConnector({ tools, folders: ['inbox', 'sent'] });

    const { events, nextCursor } = await connector.fetchSince('2026-11-22T10:00:00Z');

    expect(events.map((e) => e.sourceid)).toEqual(['icloud:inbox:101', 'icloud:sent:201']);
    expect(read.execute).toHaveBeenCalledTimes(2);
    expect(nextCursor).toBe('2026-11-22T19:16:10Z');

    // Re-poll with the returned cursor: only the newest item overlaps (>=), deduped by the feed.
    read.execute.mockClear();
    const again = await connector.fetchSince(nextCursor);
    expect(again.events.map((e) => e.sourceid)).toEqual(['icloud:inbox:101']);
    expect(read.execute).toHaveBeenCalledTimes(1);
    expect(read.execute.mock.calls[0][0]).toEqual({ uid: '101', folder: 'inbox' });
    expect(again.nextCursor).toBe(nextCursor);
  });

  it('returns the previous cursor when nothing is new', async () => {
    const { tools, read } = icloudMailTools();
    const connector = createIcloudMailConnector({ tools });
    expect(await connector.fetchSince('2026-11-23T00:00:00Z')).toEqual({ events: [], nextCursor: '2026-11-23T00:00:00Z' });
    expect(read.execute).not.toHaveBeenCalled();
  });

  it('strips the attachments trailer and reads To/CC from read-email text', () => {
    expect(parseIcloudReadEmail(ICLOUD_BODIES['101'])).toEqual({
      to: 'jane.doe@icloud.example',
      cc: 'Sam Example <sam.example@example.com>',
      body: 'Hi Jane,\n\nThis is a reminder of your cleaning on Tuesday at 9:00.\n\nExample Dental',
    });
    expect(parseIcloudReadEmail('just text')).toEqual({ to: '', cc: '', body: 'just text' });
  });

  it('rejects an unknown folder at creation', () => {
    expect(() => createIcloudMailConnector({ tools: asToolMap({}), folders: ['Receipts'] })).toThrow(
      'Unknown iCloud mail folder: Receipts',
    );
  });

  it('fails clearly when tools are missing or list output is malformed', async () => {
    await expect(createIcloudMailConnector({ tools: asToolMap({}) }).fetchSince(null)).rejects.toThrow(
      'MCP tool not available: icloud_list-emails',
    );
    const list = fakeTool('icloud_list-emails', () => ({ content: [{ type: 'text', text: 'oops' }], isError: false }));
    const { read } = icloudMailTools();
    const connector = createIcloudMailConnector({ tools: asToolMap({ 'icloud_list-emails': list, 'icloud_read-email': read }) });
    await expect(connector.fetchSince(null)).rejects.toThrow('Unexpected output from icloud_list-emails');
  });

});

describe('iCloud calendar connector', () => {
  it('maps upcoming events with per-occurrence sourceids and dedupes', async () => {
    const { tools, list } = calendarTools();
    const connector = createIcloudCalendarConnector({ tools, now: () => NOW });
    expect(connector).toMatchObject({ id: 'icloud-calendar', source: 'calendar' });

    const { events, nextCursor } = await connector.fetchSince('2026-11-22T20:45:00Z');

    expect(list.execute).toHaveBeenCalledWith({ count: 50, daysAhead: 30 }, undefined);
    expect(events.map((e) => e.sourceid)).toEqual([
      'icloud-cal:evt-standup:2026-11-23T09:30:00Z',
      'icloud-cal:evt-standup:2026-11-24T09:30:00Z',
      'icloud-cal:evt-offsite:2026-11-25T09:00:00Z',
      'icloud-cal:evt-dinner:2026-11-27T19:00:00Z',
    ]);
    expect(events[0]).toEqual({
      source: 'calendar',
      sourceid: 'icloud-cal:evt-standup:2026-11-23T09:30:00Z',
      timestamp: '2026-11-23T09:30:00Z',
      title: 'Team standup',
      calendarEventStartDate: '2026-11-23T09:30:00Z',
      calendarEventEndDate: '2026-11-23T10:00:00Z',
      calendarEventLocation: 'Video call',
      calendarEventIsAllDay: false,
      calendarName: 'Work',
      recurrenceRule: null,
      recurrenceOccurrenceDate: null,
    });
    // Cloud shape: description becomes content, real all-day flag.
    expect(events[2]).toMatchObject({
      title: 'Planning offsite',
      content: 'Two-day planning offsite. Bring the printed roadmap.',
      calendarEventIsAllDay: true,
      calendarEventLocation: 'Example Lodge',
    });
    expect(events[3].calendarEventLocation).toBeNull();
    expect(nextCursor).toBe('2026-11-22T21:00:00Z');
  });

  it('passes daysAhead to the list tool', async () => {
    const { tools, list } = calendarTools([]);
    await createIcloudCalendarConnector({ tools, daysAhead: 60, now: () => NOW }).fetchSince(null);
    expect(list.execute).toHaveBeenCalledWith({ count: 50, daysAhead: 60 }, undefined);
  });

  it('fails when list-events resolves to a validation error', async () => {
    const bad = fakeTool('icloud_list-events', () => validationError('icloud_list-events'));
    await expect(
      createIcloudCalendarConnector({ tools: asToolMap({ 'icloud_list-events': bad }) }).fetchSince(null),
    ).rejects.toThrow(/failed validation/);
  });
});

describe('createDefaultConnectors', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
  });

  const allTools = () => ({
    gmailClient: gmailClient().gmail,
    icloudTools: asToolMap({ ...icloudMailTools().tools, ...calendarTools().tools }),
  });

  it('parses MEMORY_CONNECTORS', () => {
    expect(parseEnabledConnectors(undefined)).toEqual(['gmail', 'icloud-mail', 'icloud-calendar']);
    expect(parseEnabledConnectors('')).toEqual([]);
    expect(parseEnabledConnectors(' icloud-mail , ,gmail ')).toEqual(['icloud-mail', 'gmail']);
  });

  it('builds all three by default when the Gmail user is configured', () => {
    const connectors = createDefaultConnectors({ ...allTools(), env: { GMAIL_USER_EMAIL: USER } });
    expect(connectors.map((c) => c.id)).toEqual(['gmail', 'icloud-mail', 'icloud-calendar']);
    expect(warn).not.toHaveBeenCalled();
  });

  it('builds none when MEMORY_CONNECTORS is empty', () => {
    expect(createDefaultConnectors({ ...allTools(), env: { MEMORY_CONNECTORS: '', GMAIL_USER_EMAIL: USER } })).toEqual([]);
  });

  it('skips Gmail with a warning naming every missing variable', () => {
    const connectors = createDefaultConnectors({ icloudTools: allTools().icloudTools, env: {} });
    expect(connectors.map((c) => c.id)).toEqual(['icloud-mail', 'icloud-calendar']);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('gmail skipped: GMAIL_USER_EMAIL, GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN not set'),
    );
  });

  it('builds the Gmail client from the environment', () => {
    const connectors = createDefaultConnectors({
      enabled: ['gmail'],
      env: {
        GMAIL_USER_EMAIL: USER,
        GMAIL_CLIENT_ID: 'client-id',
        GMAIL_CLIENT_SECRET: 'client-secret',
        GMAIL_REFRESH_TOKEN: 'refresh-token',
      },
    });
    expect(connectors.map((c) => c.id)).toEqual(['gmail']);
    expect(warn).not.toHaveBeenCalled();
  });

  it('prefers explicit options over the environment', () => {
    const connectors = createDefaultConnectors({
      ...allTools(),
      enabled: ['gmail'],
      gmailUserEmail: USER,
      env: { MEMORY_CONNECTORS: 'icloud-calendar' },
    });
    expect(connectors.map((c) => c.id)).toEqual(['gmail']);
  });

  it('skips connectors whose credentials or MCP tools are missing, and unknown ids', () => {
    const connectors = createDefaultConnectors({
      env: {},
      icloudTools: calendarTools().tools,
      enabled: ['gmail', 'icloud-mail', 'icloud-calendar', 'protonmail'],
      gmailUserEmail: USER,
    });
    expect(connectors.map((c) => c.id)).toEqual(['icloud-calendar']);
    const messages = warn.mock.calls.map((call: unknown[]) => String(call[0]));
    expect(messages).toEqual([
      expect.stringContaining('gmail skipped: GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN not set'),
      expect.stringContaining('icloud-mail skipped: MCP tools not available: icloud_list-emails, icloud_read-email'),
      expect.stringContaining('protonmail skipped: unknown connector'),
    ]);
  });
});
