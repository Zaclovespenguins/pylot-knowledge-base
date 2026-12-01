import type { FeedRow } from './types.js';

export interface FormatFeedRowsOptions {
  /** String values longer than this are cut with a truncation marker. Default 4000. */
  maxFieldChars?: number;
}

export const DEFAULT_MAX_FIELD_CHARS = 4000;

/** Columns that never reach the model, even when a body field of the same name exists. */
const INTERNAL_KEYS = new Set(['is_processed', 'is_triaged', 'triage_attempts']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Parsed body fields; a body that is not a JSON object is kept whole under `body`. */
function parseBody(body: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(body);
    if (isPlainObject(parsed)) return parsed;
  } catch {
    // fall through to the raw string
  }
  return { body };
}

/**
 * Columns (`id, i_timestamp, sourceid, timestamp, source, title`) plus the body fields
 * flattened to the top level. Columns win on key collisions.
 */
export function flattenFeedRow(row: FeedRow): Record<string, unknown> {
  const columns = {
    id: row.id,
    i_timestamp: row.i_timestamp,
    sourceid: row.sourceid,
    timestamp: row.timestamp,
    source: row.source,
    title: row.title,
  };
  const bodyFields = Object.entries(parseBody(row.body)).filter(
    ([key]) => !Object.hasOwn(columns, key) && !INTERNAL_KEYS.has(key),
  );
  // fromEntries defines own properties, so keys like `__proto__` survive as data.
  return Object.fromEntries([...Object.entries(columns), ...bodyFields]);
}

function truncateString(value: string, max: number): string {
  if (value.length <= max) return value;
  let cut = Math.max(0, max);
  // Do not split a surrogate pair.
  const last = value.charCodeAt(cut - 1);
  if (cut > 0 && last >= 0xd800 && last <= 0xdbff) cut -= 1;
  return `${value.slice(0, cut)}… [truncated ${value.length - cut} chars]`;
}

/** Truncate every string, including those nested in arrays and objects. */
function truncateDeep(value: unknown, max: number): unknown {
  if (typeof value === 'string') return truncateString(value, max);
  if (Array.isArray(value)) return value.map((item) => truncateDeep(item, max));
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, truncateDeep(item, max)]));
  }
  return value;
}

/** Model-facing feed rows: a ```json fenced, 2-space pretty-printed array of flattened rows. */
export function formatFeedRows(rows: FeedRow[], opts: FormatFeedRowsOptions = {}): string {
  const max = opts.maxFieldChars ?? DEFAULT_MAX_FIELD_CHARS;
  const objects = rows.map((row) => truncateDeep(flattenFeedRow(row), max));
  return `\`\`\`json\n${JSON.stringify(objects, null, 2)}\n\`\`\``;
}
