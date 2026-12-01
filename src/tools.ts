import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import { PageExistsError, PageNotFoundError, PathSafetyError } from './errors.js';
import { FOLDER_NAMES } from './folders.js';
import { normalizePagePath, USER_PAGE_PATH } from './store.js';
import type { FeedStorage, Page, PageStore } from './types.js';

/** Request-context key carrying the pipeline run id, so tool calls can be grouped per run. */
export const KB_RUN_ID_KEY = 'kbRunId';

/** The subset of the tool execution context these tools read. */
export interface MemoryToolContext {
  requestContext?: { get(key: string): unknown };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function runIdOf(context: MemoryToolContext | undefined): string | undefined {
  const value = context?.requestContext?.get(KB_RUN_ID_KEY);
  return typeof value === 'string' && value ? value : undefined;
}

function link(path: string): string {
  return `[[${path}]]`;
}

const frontmatterSchema = z.object({
  title: z.string(),
  description: z.string(),
  created: z.string(),
  updated: z.string(),
  slug: z.string(),
  original_source: z.string(),
  aliases: z.array(z.string()),
  email: z.string().optional(),
  staleness: z.number(),
  tags: z.array(z.string()),
});

const refusalSchema = z.object({
  ok: z.literal(false),
  error: z.string(),
  /** Link of the page that already matches, for the "update instead" refusal. */
  existing_link: z.string().optional(),
});

const pageInput = z
  .string()
  .min(1)
  .describe(`Link target from the index, e.g. "People/Jane-Doe" (no "memory/" prefix, no ".md"), or "${USER_PAGE_PATH}".`);

const changeReason = z
  .string()
  .min(1)
  .describe('One short sentence on why this change is being made; recorded in the tool log.');

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

export interface ToolLogger {
  /** Best-effort; a logging failure never changes the tool result. */
  log(entry: { tool: string; arguments: unknown; output: unknown; runId?: string }): Promise<void>;
}

export function createStorageToolLogger(storage: FeedStorage): ToolLogger {
  return {
    async log(entry) {
      try {
        await storage.logToolCall(entry);
      } catch (error) {
        console.error(`[knowledge-base] failed to log tool call ${entry.tool}:`, error);
      }
    },
  };
}

/**
 * Wraps a tool so every call logs the exact object it returns (or the error it rethrows),
 * after the work is done. Expected refusals are returned by the tool itself, not thrown.
 */
export function withLog<TInput, TOutput>(
  logger: ToolLogger,
  toolId: string,
  execute: (input: TInput, context: MemoryToolContext) => Promise<TOutput>,
): (input: TInput, context: MemoryToolContext) => Promise<TOutput> {
  return async (input, context) => {
    try {
      const output = await execute(input, context);
      await logger.log({ tool: toolId, arguments: input, output, runId: runIdOf(context) });
      return output;
    } catch (error) {
      await logger.log({ tool: toolId, arguments: input, output: { error: errorMessage(error) }, runId: runIdOf(context) });
      throw error;
    }
  };
}

// ---------------------------------------------------------------------------
// Page-body editing helpers
// ---------------------------------------------------------------------------

const RELATED_HEADING = 'Related';
const EM_DASH = '—';

function headingName(line: string): string | null {
  const match = /^##[ \t]+(.+?)[ \t]*$/.exec(line);
  return match ? match[1].trim() : null;
}

/** Index of the `## <name>` line (case-insensitive), or -1. */
function findHeading(lines: string[], name: string): number {
  const wanted = name.replace(/^#+[ \t]*/, '').trim().toLowerCase();
  return lines.findIndex((line) => headingName(line)?.toLowerCase() === wanted);
}

/** Index one past the last content line of the section starting at `headingIndex`. */
function sectionEnd(lines: string[], headingIndex: number): number {
  for (let i = headingIndex + 1; i < lines.length; i++) {
    if (headingName(lines[i]) !== null) return i;
  }
  return lines.length;
}

/** Insert `line` at the end of a section, trimming its trailing blank lines. */
function appendToSection(lines: string[], headingIndex: number, line: string): void {
  let at = sectionEnd(lines, headingIndex);
  while (at > headingIndex + 1 && lines[at - 1].trim() === '') at--;
  const needsTrailingBlank = at < lines.length && lines[at].trim() !== '';
  lines.splice(at, 0, line, ...(needsTrailingBlank ? [''] : []));
}

/** Position just above `## Related` (after trimming blank lines), or the end of the body. */
function positionBeforeRelated(lines: string[]): number {
  const related = findHeading(lines, RELATED_HEADING);
  let at = related === -1 ? lines.length : related;
  while (at > 0 && lines[at - 1].trim() === '') at--;
  return at;
}

/** `- 2026-01-02: entry`, or `- entry`; an entry that already starts with `- ` keeps it. */
export function entryLine(entry: string, date?: string): string {
  const text = entry.trim();
  const prefix = date ? `${date}: ` : '';
  if (text.startsWith('- ')) return `- ${prefix}${text.slice(2).trim()}`;
  return `- ${prefix}${text}`;
}

/** Append an entry (optionally under a heading) unless the identical line is already present. */
export function appendEntryToBody(body: string, line: string, heading?: string): { body: string; added: boolean } {
  const lines = body.split('\n');
  if (lines.some((existing) => existing.trim() === line.trim())) return { body, added: false };

  if (heading?.trim()) {
    const name = heading.trim();
    const index = findHeading(lines, name);
    if (index !== -1) {
      appendToSection(lines, index, line);
    } else {
      const at = positionBeforeRelated(lines);
      const block = ['', `## ${name}`, '', line];
      lines.splice(at, 0, ...block);
      if (lines[at + block.length]?.trim()) lines.splice(at + block.length, 0, '');
    }
  } else {
    const at = positionBeforeRelated(lines);
    const needsLeadingBlank = at > 0 && lines[at - 1].trim() !== '';
    const needsTrailingBlank = at < lines.length;
    lines.splice(at, 0, ...(needsLeadingBlank ? [''] : []), line, ...(needsTrailingBlank ? [''] : []));
  }
  return { body: lines.join('\n'), added: true };
}

/** Ensure a `## Related` section with `- [[target]] — label`; an existing line for the target is kept. */
export function addRelatedLinkToBody(body: string, target: string, label: string): { body: string; added: boolean } {
  const lines = body.split('\n');
  const related = findHeading(lines, RELATED_HEADING);
  const end = related === -1 ? lines.length : sectionEnd(lines, related);

  for (let i = related === -1 ? 0 : related + 1; i < end; i++) {
    for (const match of lines[i].matchAll(/\[\[([^[\]\n]+?)\]\]/g)) {
      const existing = match[1].split('|')[0].split('#')[0].trim();
      try {
        if (normalizePagePath(existing).toLowerCase() === normalizePagePath(target).toLowerCase()) {
          return { body, added: false };
        }
      } catch {
        // Not a page link; keep looking.
      }
    }
  }

  const text = `- [[${target}]] ${EM_DASH} ${label.trim()}`;
  if (related === -1) {
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
    lines.push('', `## ${RELATED_HEADING}`, text);
  } else {
    appendToSection(lines, related, text);
  }
  return { body: lines.join('\n').trim(), added: true };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

export interface MemoryToolsDeps {
  storage: FeedStorage;
  store: PageStore;
  logger?: ToolLogger;
}

export function createMemoryTools({ storage, store, logger = createStorageToolLogger(storage) }: MemoryToolsDeps) {
  const read_memory = createTool({
    id: 'read_memory',
    description:
      'Read one memory page: its frontmatter and markdown body. Use it before editing a page, and to answer questions about the user.',
    inputSchema: z.object({ memory_path: pageInput }),
    outputSchema: z.union([
      z.object({
        ok: z.literal(true),
        path: z.string(),
        link: z.string(),
        frontmatter: frontmatterSchema,
        body: z.string(),
      }),
      refusalSchema,
    ]),
    execute: withLog(logger, 'read_memory', async ({ memory_path }) => {
      let page: Page | null;
      try {
        page = await store.readPage(memory_path);
      } catch (error) {
        return refusal(error);
      }
      if (!page) return { ok: false as const, error: `Memory page not found: ${memory_path}` };
      return { ok: true as const, path: page.path, link: link(page.path), frontmatter: page.frontmatter, body: page.body };
    }),
  });

  const write_general_memory = createTool({
    id: 'write_general_memory',
    description:
      'Create a NEW memory page for an entity that has no page yet. Refuses when a page already matches the title, an alias, or the email; update that page instead.',
    inputSchema: z.object({
      memory_folder: z
        .enum(FOLDER_NAMES)
        .describe('Top-level folder the page belongs to (flat: there are no subfolders).'),
      title: z.string().min(1).describe('Subject of the page: a person, organization, account, condition, project...'),
      description: z.string().min(1).describe('One line describing what the page covers.'),
      aliases: z.array(z.string()).default([]).describe('Other names, nicknames, and email addresses this entity is known by.'),
      original_source: z
        .string()
        .min(1)
        .describe('Where this page first came from: email, calendar, conversation, or system.'),
      staleness: z
        .number()
        .int()
        .min(0)
        .max(10)
        .describe('How fast the page goes out of date: 0-1 permanent, 2-4 years, 5-7 weeks/months, 8-10 days.'),
      tags: z.array(z.string()).default([]).describe('A few short tags.'),
      email: z.string().optional().describe('Primary email address, when this is a person or organization.'),
      page_content: z.string().default('').describe('Markdown body for the page.'),
    }),
    outputSchema: z.union([
      z.object({ ok: z.literal(true), path: z.string(), link: z.string() }),
      refusalSchema,
    ]),
    execute: withLog(logger, 'write_general_memory', async (input) => {
      try {
        const page = await store.createPage(
          input.memory_folder,
          {
            title: input.title,
            description: input.description,
            original_source: input.original_source,
            aliases: input.aliases,
            staleness: input.staleness,
            tags: input.tags,
            email: input.email,
          },
          input.page_content,
        );
        return { ok: true as const, path: page.path, link: link(page.path) };
      } catch (error) {
        return refusal(error);
      }
    }),
  });

  const edit_memory_metadata = createTool({
    id: 'edit_memory_metadata',
    description:
      'Change an existing page: title, description, aliases, staleness, tags, email, or replace its whole body. ' +
      'Only the fields you pass change. `new_aliases` and `new_tags` REPLACE the old lists, so include the values to keep. ' +
      'The file name (slug) never changes, so links stay stable.',
    inputSchema: z.object({
      memory_path: pageInput,
      change_reason: changeReason,
      new_title: z.string().min(1).optional(),
      new_description: z.string().min(1).optional(),
      new_aliases: z.array(z.string()).optional(),
      new_staleness: z.number().int().min(0).max(10).optional(),
      new_tags: z.array(z.string()).optional(),
      new_email: z.string().optional().describe('Pass an empty string to remove the email.'),
      new_page_content: z.string().optional().describe('Replaces the whole markdown body.'),
    }),
    outputSchema: z.union([
      z.object({ ok: z.literal(true), path: z.string(), changed: z.array(z.string()) }),
      refusalSchema,
    ]),
    execute: withLog(logger, 'edit_memory_metadata', async (input) => {
      const patch: Record<string, unknown> = {};
      const changed: string[] = [];
      const assign = (key: string, value: unknown) => {
        if (value === undefined) return;
        patch[key] = value;
        changed.push(key.replace(/^new_/, ''));
      };
      assign('title', input.new_title);
      assign('description', input.new_description);
      assign('aliases', input.new_aliases);
      assign('staleness', input.new_staleness);
      assign('tags', input.new_tags);
      assign('email', input.new_email);
      assign('body', input.new_page_content);

      if (changed.length === 0) {
        return { ok: false as const, error: 'Nothing to change: pass at least one new_* field.' };
      }
      try {
        const page = await store.updatePage(input.memory_path, patch as Parameters<PageStore['updatePage']>[1]);
        return { ok: true as const, path: page.path, changed };
      } catch (error) {
        return refusal(error);
      }
    }),
  });

  const append_memory_entry = createTool({
    id: 'append_memory_entry',
    description:
      'Append a dated entry to an existing page, optionally under a heading. Exact duplicate lines are skipped. ' +
      'Use this for new events, activity, or state-change notes instead of rewriting the whole body.',
    inputSchema: z.object({
      memory_path: pageInput,
      entry: z.string().min(1).describe('The entry text, one or two sentences.'),
      change_reason: changeReason,
      heading: z.string().optional().describe('Section to append to, e.g. "Activity". Created when missing.'),
      date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe('Date of the source event (YYYY-MM-DD). It prefixes the line.'),
    }),
    outputSchema: z.union([
      z.object({ ok: z.literal(true), path: z.string(), skipped: z.literal('duplicate').optional() }),
      refusalSchema,
    ]),
    execute: withLog(logger, 'append_memory_entry', async (input) => {
      try {
        const page = await store.readPage(input.memory_path);
        if (!page) return { ok: false as const, error: `Memory page not found: ${input.memory_path}` };
        const next = appendEntryToBody(page.body, entryLine(input.entry, input.date), input.heading);
        if (!next.added) return { ok: true as const, path: page.path, skipped: 'duplicate' as const };
        await store.updatePage(page.path, { body: next.body });
        return { ok: true as const, path: page.path };
      } catch (error) {
        return refusal(error);
      }
    }),
  });

  const append_memory_log = createTool({
    id: 'append_memory_log',
    description: 'Append a one-line summary of what was processed to the memory log (_log.md). The date is added for you.',
    inputSchema: z.object({ line: z.string().min(1).describe('One line, past tense, naming the sources processed.') }),
    outputSchema: z.union([z.object({ ok: z.literal(true) }), refusalSchema]),
    execute: withLog(logger, 'append_memory_log', async ({ line }) => {
      try {
        await store.appendLog(line);
        return { ok: true as const };
      } catch (error) {
        return refusal(error);
      }
    }),
  });

  const add_related_link = createTool({
    id: 'add_related_link',
    description:
      'Link two pages in BOTH directions, each with its own short relationship label. ' +
      'Use only when the relationship is evidenced in one source entry or already on a page.',
    inputSchema: z.object({
      from_path: pageInput,
      to_path: pageInput,
      label_from: z.string().min(1).describe('How "from" relates to "to", 1-4 words, e.g. "employer".'),
      label_to: z.string().min(1).describe('How "to" relates back to "from", e.g. "employee".'),
    }),
    outputSchema: z.union([z.object({ ok: z.literal(true), added: z.number() }), refusalSchema]),
    execute: withLog(logger, 'add_related_link', async (input) => {
      try {
        const from = await store.readPage(input.from_path);
        if (!from) return { ok: false as const, error: `Memory page not found: ${input.from_path}` };
        const to = await store.readPage(input.to_path);
        if (!to) return { ok: false as const, error: `Memory page not found: ${input.to_path}` };
        if (from.path === to.path) return { ok: false as const, error: 'Cannot link a page to itself.' };

        const forward = addRelatedLinkToBody(from.body, to.path, input.label_from);
        const back = addRelatedLinkToBody(to.body, from.path, input.label_to);
        if (forward.added) await store.updatePage(from.path, { body: forward.body });
        if (back.added) await store.updatePage(to.path, { body: back.body });
        return { ok: true as const, added: Number(forward.added) + Number(back.added) };
      } catch (error) {
        return refusal(error);
      }
    }),
  });

  return { read_memory, write_general_memory, edit_memory_metadata, append_memory_entry, append_memory_log, add_related_link };
}

export type MemoryTools = ReturnType<typeof createMemoryTools>;

/** Map a thrown, expected error to its tool-result refusal; unexpected errors keep throwing. */
function refusal(error: unknown): { ok: false; error: string; existing_link?: string } {
  if (error instanceof PageExistsError) {
    return { ok: false, error: error.message, existing_link: link(error.existingPath) };
  }
  if (error instanceof PageNotFoundError || error instanceof PathSafetyError) {
    return { ok: false, error: error.message };
  }
  throw error;
}
