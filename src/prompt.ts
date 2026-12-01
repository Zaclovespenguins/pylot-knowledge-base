import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { renderDirectoryStructure } from './folders.js';
import { formatFeedRows } from './format.js';
import { MEMORY_EDITOR_TEMPLATE, TRIAGE_TEMPLATE } from './prompts/templates.generated.js';
import type { TriageItem, TriageStore } from './triage-store.js';
import type { FeedRow, FeedStorage, PageStore } from './types.js';

/** The three placeholders the editor template must fill (`{{NAME}}` in the markdown). */
export const EDITOR_PROMPT_PLACEHOLDERS = ['UNPROCESSED_DATA', 'MEMORY_INDEX', 'DIRECTORY_STRUCTURE'] as const;

/** Values substituted into each placeholder by `renderPrompt`. */
export interface EditorPromptValues {
  /** `buildUnprocessedBlock().text` — the new feed rows for this run. */
  unprocessedData: string;
  /** `buildIndexBlock()` — the existing pages, as index tables. */
  memoryIndex: string;
  /** `renderDirectoryStructure()` — the flat folder list. */
  directoryStructure: string;
}

/** Template text, or null when the file does not exist. Other read errors are real failures. */
async function readTemplateFile(path: string, label: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null;
    throw new Error(`Could not read the ${label.toLowerCase()} prompt template at ${path}: ${errorMessage(error)}`);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Read the editor prompt template. With `templatePath` (the `editorPromptPath` config key)
 * that exact file is used, relative paths resolving from the cwd. Without it, the bundled
 * `prompts/memory-editor.md` is used, inlined at build time so bundlers cannot lose it.
 */
export async function loadEditorTemplate(templatePath?: string): Promise<string> {
  if (templatePath && templatePath.trim() !== '') {
    const resolved = resolve(templatePath);
    const text = await readTemplateFile(resolved, 'Memory editor');
    if (text === null) {
      throw new Error(
        `Memory editor prompt template not found at ${resolved} (from editorPromptPath / MEMORY_EDITOR_PROMPT)`,
      );
    }
    return text;
  }

  return MEMORY_EDITOR_TEMPLATE;
}

/** The bundled triage prompt template (`prompts/triage.md`, inlined at build time). */
export async function loadTriageTemplate(): Promise<string> {
  return TRIAGE_TEMPLATE;
}

/**
 * Fill every `{{NAME}}` in `template` from `values`. A placeholder without a string value,
 * or one left in the result, throws: a half-rendered prompt would send the model raw
 * `{{...}}` markers instead of its data. Values are inserted literally (no `$&` patterns).
 */
export function renderTemplate(template: string, values: Record<string, string>): string {
  const rendered = template.replace(/\{\{([^{}]*)\}\}/g, (_match, name: string) => {
    const value = values[name];
    if (typeof value !== 'string') {
      throw new Error(`Prompt template value ${name} is missing`);
    }
    return value;
  });

  const leftover = /\{\{[^}]*\}\}/.exec(rendered);
  if (leftover) {
    throw new Error(`Prompt template still has an unreplaced placeholder: ${leftover[0]}`);
  }
  return rendered;
}

/**
 * Fill the three editor placeholders. A missing value or a placeholder left in the result
 * throws: a half-rendered prompt would send the editor raw `{{...}}` markers instead of the
 * batch. Values are inserted literally (no `$&`-style replacement patterns).
 */
export function renderPrompt(template: string, values: EditorPromptValues): string {
  const replacements: Record<(typeof EDITOR_PROMPT_PLACEHOLDERS)[number], string> = {
    UNPROCESSED_DATA: values.unprocessedData,
    MEMORY_INDEX: values.memoryIndex,
    DIRECTORY_STRUCTURE: values.directoryStructure,
  };

  for (const name of EDITOR_PROMPT_PLACEHOLDERS) {
    if (typeof replacements[name] !== 'string') {
      throw new Error(`Memory editor prompt value ${name} is missing`);
    }
  }

  let rendered = template;
  for (const name of EDITOR_PROMPT_PLACEHOLDERS) {
    rendered = rendered.split(`{{${name}}}`).join(replacements[name]);
  }

  const leftover = /\{\{[^}]*\}\}/.exec(rendered);
  if (leftover) {
    throw new Error(`Memory editor prompt still has an unreplaced placeholder: ${leftover[0]}`);
  }
  return rendered;
}

/** The feed rows for one run, with exactly the ids the formatted text contains. */
export interface FeedBlock {
  /** `formatFeedRows` output for `ids`. */
  text: string;
  /** Ids of the rows in `text`, in the same order; empty when there are no rows. */
  ids: string[];
  /** The rows in `text`, in the same order; empty when there are no rows. */
  rows: FeedRow[];
}

/** The feed rows for one editor run. */
export type UnprocessedBlock = FeedBlock;

/** The feed rows for one triage run. */
export type UntriagedBlock = FeedBlock;

export interface UnprocessedBlockOptions {
  /** Max rows to read from the feed. */
  limit: number;
  /** Char budget for the formatted block. At least one row is always kept. */
  maxChars?: number;
  /** Restrict the batch to one feed source (e.g. `conversation`). */
  source?: string;
  /** Newest rows first; default oldest first (the feed's order). */
  newestFirst?: boolean;
}

/**
 * Keep rows in feed order while the formatted block stays within `maxChars`; a first row
 * larger than the budget is still kept, so a run always has something to process. `ids` and
 * `rows` are exactly what `text` contains, which is what the pipelines mark on success.
 */
function buildFeedBlock(rows: FeedRow[], maxChars: number): FeedBlock {
  const kept: FeedRow[] = [];
  let text = formatFeedRows(kept);
  for (const row of rows) {
    if (kept.length === 0) {
      kept.push(row);
      text = formatFeedRows(kept);
      continue;
    }
    const candidate = formatFeedRows([...kept, row]);
    if (candidate.length > maxChars) break;
    kept.push(row);
    text = candidate;
  }

  return { text, ids: kept.map((row) => row.id), rows: kept };
}

/**
 * Read the unprocessed feed rows and format them for the editor prompt. Rows are kept in
 * feed order while the formatted block stays within `maxChars`; a first row larger than the
 * budget is still kept, so a run always has something to process. `ids` is exactly the rows
 * in `text`, which is what the pipeline marks processed on success.
 */
export async function buildUnprocessedBlock(
  storage: FeedStorage,
  opts: UnprocessedBlockOptions,
): Promise<UnprocessedBlock> {
  // Only the FeedStorage options are forwarded (omitted, not undefined); `limit`/`maxChars` are ours.
  const readOpts: { source?: string; newestFirst?: boolean } = {};
  if (opts.source !== undefined) readOpts.source = opts.source;
  if (opts.newestFirst !== undefined) readOpts.newestFirst = opts.newestFirst;
  const rows = await storage.getUnprocessed(opts.limit, readOpts);
  return buildFeedBlock(rows, opts.maxChars ?? Number.POSITIVE_INFINITY);
}

export interface UntriagedBlockOptions {
  /** Max rows to read from the feed. */
  limit: number;
  /** Char budget for the formatted block. At least one row is always kept. */
  maxChars?: number;
}

/**
 * Read the untriaged feed rows and format them for the triage prompt. Same truncation rule as
 * `buildUnprocessedBlock`: feed order, a char budget, and always at least one row. `ids` and
 * `rows` are exactly what `text` contains, which is what the pipeline marks triaged on success.
 */
export async function buildUntriagedBlock(
  storage: FeedStorage,
  opts: UntriagedBlockOptions,
): Promise<UntriagedBlock> {
  const rows = await storage.getUntriaged(opts.limit);
  return buildFeedBlock(rows, opts.maxChars ?? Number.POSITIVE_INFINITY);
}

/** The existing pages as markdown index tables (empty KB renders `(no pages yet)`). */
export async function buildIndexBlock(store: PageStore): Promise<string> {
  return store.renderIndexTables();
}

/** Everything `buildEditorPrompt` reads. */
export interface EditorPromptDeps {
  storage: FeedStorage;
  store: PageStore;
  /** Template override (`editorPromptPath`); defaults to the bundled template. */
  templatePath?: string;
}

export interface EditorPromptOptions extends UnprocessedBlockOptions {
  /**
   * A block already built for this run. Passing it avoids reading the feed twice, and
   * guarantees the prompt and the ids marked processed describe the same rows.
   */
  unprocessed?: UnprocessedBlock;
}

/**
 * The open triage items, one JSON object each, so the agent can spot a row that updates an item
 * it already filed (`edit_item` needs the `id`). Only `open` items: done and dismissed ones are
 * history, not context.
 */
function formatTriageItems(items: TriageItem[]): string {
  if (items.length === 0) return '(no open items)';
  const objects = items.map((item) => {
    const object: Record<string, string> = { id: item.id, kind: item.kind, title: item.title };
    if (item.dueAt !== undefined) object.due_at = item.dueAt;
    if (item.detail !== undefined) object.detail = item.detail;
    return object;
  });
  return `\`\`\`json\n${JSON.stringify(objects, null, 2)}\n\`\`\``;
}

/** The open triage items as a JSON block (`(no open items)` when there are none). */
export async function buildActiveTriageItemsBlock(triageStore: TriageStore): Promise<string> {
  return formatTriageItems(await triageStore.list({ status: 'open' }));
}

/** Everything `buildTriagePrompt` reads. */
export interface TriagePromptDeps {
  triageStore: TriageStore;
}

export interface TriagePromptOptions {
  /** The block already built for this run, so the prompt and the marked ids agree. */
  untriaged: { ids: string[]; text: string };
}

/** Assemble the full triage prompt: the untriaged rows and the open items it may update. */
export async function buildTriagePrompt(deps: TriagePromptDeps, opts: TriagePromptOptions): Promise<string> {
  const [template, activeItems] = await Promise.all([
    loadTriageTemplate(),
    buildActiveTriageItemsBlock(deps.triageStore),
  ]);
  return renderTemplate(template, { UNTRIAGED_DATA: opts.untriaged.text, ACTIVE_TRIAGE_ITEMS: activeItems });
}

/** Assemble the full editor prompt: the template plus the three blocks it expects. */
export async function buildEditorPrompt(deps: EditorPromptDeps, opts: EditorPromptOptions): Promise<string> {
  const [template, block, memoryIndex] = await Promise.all([
    loadEditorTemplate(deps.templatePath),
    opts.unprocessed ?? buildUnprocessedBlock(deps.storage, opts),
    buildIndexBlock(deps.store),
  ]);

  return renderPrompt(template, {
    unprocessedData: block.text,
    memoryIndex,
    directoryStructure: renderDirectoryStructure(),
  });
}
