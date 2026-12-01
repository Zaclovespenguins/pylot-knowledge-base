/**
 * Phase 8: the read side of the knowledge base. `createRecallProvider` turns a page store
 * plus the feed into the `RecallProvider` the main agent uses for always-on context
 * (`contextBlock`) and on-demand lookups (`search`, `read`). `createRecallTools` exposes
 * the same provider as the `search_memory` tool.
 *
 * No embeddings in v1: pages live in flat folders, so scoring a query against frontmatter
 * and body text is deterministic and cheap enough to run per turn.
 */
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import { PathSafetyError } from './errors.js';
import { FOLDER_NAMES, MEMORY_FOLDERS } from './folders.js';
import { USER_PAGE_PATH, isStarterProfile } from './store.js';
import type { FeedRow, FeedStorage, Page, PageStore, PendingNote, RecallHit, RecallProvider } from './types.js';

/** Hits returned by `search` when the caller passes no limit. */
export const DEFAULT_SEARCH_LIMIT = 10;

/** Pending conversation notes shown in the context block (and the `pendingNotes` default). */
export const PENDING_NOTE_LIMIT = 10;

/** Character budget of `contextBlock` when the caller passes none. */
export const CONTEXT_MAX_CHARS = 4000;

/** Appended when a section has to be cut to stay inside the budget. */
export const TRUNCATION_MARKER = '\n… [memory context truncated]';

/** The whole block when the knowledge base has nothing in it yet. */
export const EMPTY_MEMORY_LINE = 'Memory is empty: no profile, notes, or pages have been saved yet.';

const MIN_TOKEN_CHARS = 2;
/** Approximate length of a body-match snippet. */
const SNIPPET_CHARS = 160;
/** Do not start an index section with less room than this; drop it instead. */
const MIN_INDEX_ROOM = 40;

const SCORE = {
  exact: 100,
  title: 60,
  alias: 50,
  tag: 30,
  body: 10,
} as const;

const BODY_EXTRA_TOKEN_SCORE = 2;

const FOLDER_TITLES = MEMORY_FOLDERS.map((folder) => folder.name);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Collapse line breaks (and the whitespace around them) to one space. */
function singleLine(value: string): string {
  return value.replace(/\s*[\r\n]+\s*/g, ' ').trim();
}

/** Display folder of a page path (`People/Jane-Doe` -> `People`; `USER` -> ``). */
function folderOf(path: string): string {
  const index = path.indexOf('/');
  return index === -1 ? '' : path.slice(0, index);
}

/** Lowercase words of two or more characters, deduplicated in first-seen order. */
function tokenize(query: string): string[] {
  const seen = new Set<string>();
  for (const token of query.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (token.length >= MIN_TOKEN_CHARS) seen.add(token);
  }
  return [...seen];
}

/** Keep the whole block inside `budget`, ending with the truncation marker when it does not fit. */
function clampTo(text: string, budget: number): string {
  if (text.length <= budget) return text;
  if (budget <= TRUNCATION_MARKER.length) return text.slice(0, Math.max(0, budget));
  return `${text.slice(0, budget - TRUNCATION_MARKER.length)}${TRUNCATION_MARKER}`;
}

/** About `SNIPPET_CHARS` characters of `body` around `index`, with ellipses where it was cut. */
function snippetAround(body: string, index: number, length: number): string {
  const half = Math.max(0, Math.floor((SNIPPET_CHARS - length) / 2));
  const start = Math.max(0, index - half);
  const end = Math.min(body.length, start + SNIPPET_CHARS);
  const text = singleLine(body.slice(start, end));
  return `${start > 0 ? '…' : ''}${text}${end < body.length ? '…' : ''}`;
}

interface PageScore {
  score: number;
  matchedOn: RecallHit['matchedOn'];
  snippet?: string;
}

/** Snippet around the earliest match of the full query or any token, or `undefined` for no match. */
function bodySnippet(body: string, lowerBody: string, query: string | undefined, tokens: string[]): string | undefined {
  const candidates: Array<{ index: number; length: number }> = [];
  if (query !== undefined) candidates.push({ index: lowerBody.indexOf(query), length: query.length });
  for (const token of tokens) candidates.push({ index: lowerBody.indexOf(token), length: token.length });

  let first: { index: number; length: number } | undefined;
  for (const candidate of candidates) {
    if (candidate.index < 0) continue;
    if (!first || candidate.index < first.index) first = candidate;
  }
  return first ? snippetAround(body, first.index, first.length) : undefined;
}

/**
 * Best tier the page reaches: exact frontmatter match, title, alias, tag, then body.
 * Tiers do not stack, so a page that matches its title exactly scores 100, not 160.
 */
function scorePage(page: Page, query: string, tokens: string[]): PageScore | null {
  const { title, aliases, email, tags } = page.frontmatter;
  const lowerTitle = title.toLowerCase();
  const lowerAliases = aliases.map((alias) => alias.toLowerCase());
  const lowerEmail = email?.toLowerCase();
  const lowerTags = tags.map((tag) => tag.toLowerCase());
  const lowerBody = page.body.toLowerCase();

  // The body match is scored independently: a frontmatter hit can still show a snippet.
  const bodyMatches = tokens.filter((token) => lowerBody.includes(token));
  const bodyHasQuery = query.length > 0 && lowerBody.includes(query);
  const snippet = bodySnippet(page.body, lowerBody, bodyHasQuery ? query : undefined, bodyMatches);

  if (lowerTitle === query) return { score: SCORE.exact, matchedOn: 'title', snippet };
  if (lowerAliases.includes(query)) return { score: SCORE.exact, matchedOn: 'alias', snippet };
  if (lowerEmail === query) return { score: SCORE.exact, matchedOn: 'email', snippet };
  if (lowerTitle.includes(query) || (tokens.length > 0 && tokens.every((token) => lowerTitle.includes(token)))) {
    return { score: SCORE.title, matchedOn: 'title', snippet };
  }
  if (lowerAliases.some((alias) => alias.includes(query))) return { score: SCORE.alias, matchedOn: 'alias', snippet };
  if (lowerTags.some((tag) => tokens.includes(tag))) return { score: SCORE.tag, matchedOn: 'tag', snippet };

  const matchedCount = bodyHasQuery ? Math.max(1, bodyMatches.length) : bodyMatches.length;
  if (matchedCount === 0) return null;
  const extra = Math.max(0, matchedCount - 1);
  return { score: SCORE.body + BODY_EXTRA_TOKEN_SCORE * extra, matchedOn: 'body', snippet };
}

function toHit(page: Page, scored: PageScore): RecallHit {
  const hit: RecallHit = {
    path: page.path,
    title: page.frontmatter.title,
    description: page.frontmatter.description,
    matchedOn: scored.matchedOn,
    score: scored.score,
    updated: page.frontmatter.updated,
    staleness: page.frontmatter.staleness,
  };
  if (scored.snippet) hit.snippet = scored.snippet;
  return hit;
}

/** Body of a `remember` feed row plus its kind; both live in the row's JSON body. */
function bodyObject(row: FeedRow): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(row.body);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // A body that is not JSON is handled by the callers' fallbacks.
  }
  return {};
}

function toPendingNote(row: FeedRow): PendingNote {
  const body = bodyObject(row);
  const content = typeof body.content === 'string' && body.content.trim() ? body.content : row.title;
  const kind = typeof body.kind === 'string' && body.kind.trim() ? body.kind : 'fact';
  return { id: row.id, timestamp: row.timestamp, note: content, kind };
}

export interface RecallProviderOptions {
  store: PageStore;
  storage: FeedStorage;
}

export function createRecallProvider({ store, storage }: RecallProviderOptions): RecallProvider {
  // Local helpers keep every method free of `this`, so a destructured method still works.
  async function profile(): Promise<string> {
    const page = await store.readPage(USER_PAGE_PATH);
    return page && !isStarterProfile(page.body) ? page.body : '';
  }

  async function index(): Promise<string> {
    const pages = await store.listPages();
    if (pages.length === 0) return '';

    const lines: string[] = [];
    for (const folder of FOLDER_TITLES) {
      const entries = pages
        .filter((page) => folderOf(page.path) === folder)
        .sort((a, b) => compareStrings(a.frontmatter.title, b.frontmatter.title) || compareStrings(a.path, b.path))
        .map((page) => {
          const title = singleLine(page.frontmatter.title);
          const aliases = page.frontmatter.aliases.map(singleLine).filter((alias) => alias.length > 0);
          return aliases.length > 0 ? `${title} (${aliases.join(', ')})` : title;
        });
      if (entries.length > 0) lines.push(`${folder}: ${entries.join('; ')}`);
    }
    return lines.join('\n');
  }

  async function pendingNotes(limit = PENDING_NOTE_LIMIT): Promise<PendingNote[]> {
    const rows = await storage.getUnprocessed(limit, { source: 'conversation', newestFirst: true });
    return rows.map(toPendingNote);
  }

  return {
    profile,
    index,

    async search(query: string, opts: { folder?: string; limit?: number } = {}): Promise<RecallHit[]> {
      const normalized = singleLine(query.toLowerCase());
      if (!normalized) return [];
      const tokens = tokenize(normalized);
      if (tokens.length === 0) return [];

      const wantedFolder = opts.folder?.trim().toLowerCase();
      const limit = Math.max(0, Math.floor(opts.limit ?? DEFAULT_SEARCH_LIMIT));
      if (limit === 0) return [];

      const pages = (await store.listPages()).filter(
        (page) => wantedFolder === undefined || wantedFolder === '' || folderOf(page.path).toLowerCase() === wantedFolder,
      );

      const hits: RecallHit[] = [];
      for (const page of pages) {
        const scored = scorePage(page, normalized, tokens);
        if (scored) hits.push(toHit(page, scored));
      }

      hits.sort(
        (a, b) => b.score - a.score || compareStrings(b.updated, a.updated) || compareStrings(a.path, b.path),
      );
      return hits.slice(0, limit);
    },

    async read(path: string): Promise<Page | null> {
      try {
        return await store.readPage(path);
      } catch (error) {
        // A path outside the memory tree is simply not a page, like a missing one.
        if (error instanceof PathSafetyError) return null;
        throw error;
      }
    },

    pendingNotes,

    async contextBlock({ maxChars = CONTEXT_MAX_CHARS }: { maxChars?: number } = {}): Promise<string> {
      const budget = Math.max(0, Math.floor(maxChars));
      const [profileText, notes, catalog] = await Promise.all([profile(), pendingNotes(), index()]);

      const headSections: string[] = [];
      const profileBody = profileText.trim();
      if (profileBody) headSections.push(`## Memory: user profile\n${profileBody}`);
      if (notes.length > 0) {
        const lines = notes.map((note) => `- ${singleLine(note.note)}`);
        headSections.push(`## Memory: recently noted, not yet filed\n${lines.join('\n')}`);
      }
      const catalogText = catalog.trim();
      const indexSection = catalogText ? `## Memory: index\n${catalogText}` : '';

      if (headSections.length === 0 && !indexSection) return clampTo(EMPTY_MEMORY_LINE, budget);

      const head = headSections.join('\n\n');
      const full = [head, indexSection].filter((section) => section.length > 0).join('\n\n');
      if (full.length <= budget) return full;

      // The index goes first: the profile and the unfiled notes are what the agent needs most.
      if (!head) return clampTo(indexSection, budget);
      if (head.length >= budget) return clampTo(head, budget);

      const room = budget - head.length - '\n\n'.length;
      if (room < MIN_INDEX_ROOM) return clampTo(head, budget);
      return `${head}\n\n${clampTo(indexSection, room)}`;
    },
  };
}

const hitSchema = z.object({
  path: z.string(),
  title: z.string(),
  description: z.string(),
  matchedOn: z.enum(['title', 'alias', 'email', 'tag', 'body']),
  score: z.number(),
  updated: z.string(),
  staleness: z.number(),
  snippet: z.string().optional(),
});

const searchRefusal = z.object({
  ok: z.literal(false),
  error: z.string(),
});

/**
 * Read-only recall tools for the main agent. Refusals are returned, never thrown, so a
 * failed search cannot end the turn (same contract as the editor tools in `tools.ts`).
 */
export function createRecallTools(recall: RecallProvider) {
  const search_memory = createTool({
    id: 'search_memory',
    description:
      "Search the user's memory pages by keyword. Returns ranked hits with the page path, " +
      'title, and a short snippet; open a page with read_memory. Call it before answering ' +
      "questions about the user's people, plans, accounts, or history.",
    inputSchema: z.object({
      query: z.string().describe('Keywords to look for, e.g. "Jane Doe dentist" or "lease renewal".'),
      folder: z.enum(FOLDER_NAMES).optional().describe('Restrict the search to one memory folder.'),
      limit: z.number().int().min(1).max(50).default(DEFAULT_SEARCH_LIMIT).describe('Maximum number of hits.'),
    }),
    outputSchema: z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), hits: z.array(hitSchema) }), searchRefusal]),
    execute: async ({ query, folder, limit }) => {
      try {
        const hits = await recall.search(query, { folder, limit });
        return { ok: true as const, hits };
      } catch (error) {
        return { ok: false as const, error: `Memory search failed: ${errorMessage(error)}` };
      }
    },
  });

  return { search_memory };
}

export type RecallTools = ReturnType<typeof createRecallTools>;
