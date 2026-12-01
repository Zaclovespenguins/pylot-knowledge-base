import { describe, expect, it } from 'vitest';
import { DEFAULT_MAX_FIELD_CHARS, flattenFeedRow, formatFeedRows } from '../format.js';
import type { FeedRow } from '../types.js';

function feedRow(overrides: Partial<FeedRow> = {}): FeedRow {
  return {
    id: 'row-1',
    i_timestamp: '2026-01-02T09:15:00.000Z',
    is_processed: 0,
    is_triaged: 0,
    triage_attempts: 0,
    sourceid: 'gmail:msg-0001',
    timestamp: '2026-01-02T09:00:00.000Z',
    source: 'email',
    title: 'Lunch on Friday',
    body: JSON.stringify({
      content: 'Hi Jane, are we still on for lunch? - Sam',
      emailSenderAddress: 'sam.example@example.com',
      emailToAddresses: ['jane.doe@example.com'],
      emailIsRead: false,
    }),
    ...overrides,
  };
}

function parseFenced(text: string): unknown {
  const match = /^```json\n([\s\S]*)\n```$/.exec(text);
  if (!match) throw new Error(`not a json fenced block: ${text}`);
  return JSON.parse(match[1]);
}

describe('flattenFeedRow', () => {
  it('puts columns first and lifts body fields to the top level', () => {
    const flat = flattenFeedRow(feedRow());
    expect(flat).toEqual({
      id: 'row-1',
      i_timestamp: '2026-01-02T09:15:00.000Z',
      sourceid: 'gmail:msg-0001',
      timestamp: '2026-01-02T09:00:00.000Z',
      source: 'email',
      title: 'Lunch on Friday',
      content: 'Hi Jane, are we still on for lunch? - Sam',
      emailSenderAddress: 'sam.example@example.com',
      emailToAddresses: ['jane.doe@example.com'],
      emailIsRead: false,
    });
    expect(Object.keys(flat).slice(0, 6)).toEqual(['id', 'i_timestamp', 'sourceid', 'timestamp', 'source', 'title']);
  });

  it('lets columns win over body fields with the same name', () => {
    const flat = flattenFeedRow(
      feedRow({
        body: JSON.stringify({ id: 'body-id', title: 'Body title', source: 'spoof', timestamp: 'never', extra: 'kept' }),
      }),
    );
    expect(flat).toMatchObject({
      id: 'row-1',
      title: 'Lunch on Friday',
      source: 'email',
      timestamp: '2026-01-02T09:00:00.000Z',
      extra: 'kept',
    });
  });

  it('omits internal columns, including body fields with those names', () => {
    const flat = flattenFeedRow(
      feedRow({
        is_processed: 1,
        is_triaged: 1,
        triage_attempts: 2,
        body: JSON.stringify({ is_processed: 0, is_triaged: 0, triage_attempts: 0, note: 'x' }),
      }),
    );
    expect(flat).not.toHaveProperty('is_processed');
    expect(flat).not.toHaveProperty('is_triaged');
    expect(flat).not.toHaveProperty('triage_attempts');
    expect(flat.note).toBe('x');
  });

  it('keeps a body field named `body` (the body column itself is not emitted)', () => {
    const flat = flattenFeedRow(feedRow({ body: JSON.stringify({ body: 'nested body text' }) }));
    expect(flat.body).toBe('nested body text');
  });

  it('keeps body keys that shadow Object.prototype members', () => {
    const flat = flattenFeedRow(feedRow({ body: '{"toString":"a","__proto__":{"b":1}}' }));
    expect(Object.hasOwn(flat, 'toString')).toBe(true);
    expect(Object.hasOwn(flat, '__proto__')).toBe(true);
    expect(JSON.parse(JSON.stringify(flat))).toMatchObject({ toString: 'a' });
  });

  it('wraps an invalid JSON body as { body: raw }', () => {
    const flat = flattenFeedRow(feedRow({ body: 'not json {' }));
    expect(flat).toEqual({
      id: 'row-1',
      i_timestamp: '2026-01-02T09:15:00.000Z',
      sourceid: 'gmail:msg-0001',
      timestamp: '2026-01-02T09:00:00.000Z',
      source: 'email',
      title: 'Lunch on Friday',
      body: 'not json {',
    });
  });

  it('wraps a JSON body that is not an object as { body: raw }', () => {
    expect(flattenFeedRow(feedRow({ body: '["a","b"]' })).body).toBe('["a","b"]');
    expect(flattenFeedRow(feedRow({ body: 'null' })).body).toBe('null');
  });
});

describe('formatFeedRows', () => {
  it('outputs a json fenced block with a 2-space pretty-printed array', () => {
    const rows = [feedRow(), feedRow({ id: 'row-2', sourceid: 'gmail:msg-0002', body: '{}' })];
    const text = formatFeedRows(rows);

    expect(text.startsWith('```json\n[\n  {\n    "id": "row-1",')).toBe(true);
    expect(text.endsWith('\n]\n```')).toBe(true);
    const parsed = parseFenced(text);
    expect(parsed).toEqual(rows.map((row) => flattenFeedRow(row)));
  });

  it('formats an empty list as an empty array', () => {
    expect(formatFeedRows([])).toBe('```json\n[]\n```');
  });

  it('truncates long strings with a marker, including nested ones', () => {
    const long = 'a'.repeat(25);
    const text = formatFeedRows(
      [feedRow({ title: 'b'.repeat(12), body: JSON.stringify({ content: long, list: [long], nested: { deep: long }, short: 'ok', n: 7 }) })],
      { maxFieldChars: 10 },
    );
    const [row] = parseFenced(text) as Record<string, unknown>[];
    const cut = `${'a'.repeat(10)}… [truncated 15 chars]`;
    expect(row.content).toBe(cut);
    expect(row.list).toEqual([cut]);
    expect(row.nested).toEqual({ deep: cut });
    expect(row.title).toBe(`${'b'.repeat(10)}… [truncated 2 chars]`);
    expect(row.short).toBe('ok');
    expect(row.n).toBe(7);
  });

  it('leaves a string exactly at the limit untouched and defaults to 4000 chars', () => {
    expect(DEFAULT_MAX_FIELD_CHARS).toBe(4000);
    const atLimit = 'x'.repeat(4000);
    const overLimit = 'y'.repeat(4005);
    const [row] = parseFenced(
      formatFeedRows([feedRow({ body: JSON.stringify({ atLimit, overLimit }) })]),
    ) as Record<string, unknown>[];
    expect(row.atLimit).toBe(atLimit);
    expect(row.overLimit).toBe(`${'y'.repeat(4000)}… [truncated 5 chars]`);
  });

  it('does not split a surrogate pair when truncating', () => {
    const [row] = parseFenced(
      formatFeedRows([feedRow({ body: JSON.stringify({ content: 'abc\u{1F600}def' }) })], { maxFieldChars: 4 }),
    ) as Record<string, unknown>[];
    expect(row.content).toBe('abc… [truncated 5 chars]');
  });

  it('formats an invalid JSON body under `body`', () => {
    const [row] = parseFenced(formatFeedRows([feedRow({ body: 'plain text body' })])) as Record<string, unknown>[];
    expect(row.body).toBe('plain text body');
    expect(row.id).toBe('row-1');
  });
});
