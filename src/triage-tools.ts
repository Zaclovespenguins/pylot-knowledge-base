import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import {
  createStorageToolLogger,
  withLog,
  type MemoryToolContext,
  type ToolLogger,
} from './tools.js';
import type { TriageKind, TriageStore } from './triage-store.js';
import type { FeedStorage } from './types.js';

const triageKind = z.enum(['todo', 'reminder', 'important']);
const triageStatus = z.enum(['open', 'done', 'dismissed']);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface TriageToolsDeps {
  /** Where triage items are stored. */
  store: TriageStore;
  /** Used for the shared tool log (`logToolCall`). */
  storage: FeedStorage;
  /** Defaults to `createStorageToolLogger(storage)`. */
  logger?: ToolLogger;
}

/**
 * The triage agent's tools. One create tool, not one per kind: a small model picks the right
 * tool more reliably when there are few, and one call means one log line per item. `edit_item`
 * updates an existing item in place so a change does not become a duplicate.
 *
 * Successful calls and expected refusals are both logged through `withLog`, which records
 * the tool name, its arguments, the exact result, and the pipeline run id. Thrown errors are
 * turned into a refusal by `execute`, so the model sees `{ ok: false, error }`.
 */
export function createTriageTools({ store, storage, logger = createStorageToolLogger(storage) }: TriageToolsDeps) {
  const create_triage_item = createTool({
    id: 'create_triage_item',
    description:
      'Record one triage item for an untriaged feed row. Call it once per item, and copy the ' +
      "row's `id` value verbatim into `source_row_ids`. Never call it for a row you are ignoring.",
    inputSchema: z.object({
      kind: triageKind.describe('todo (an action), reminder (time-bound), or important (worth keeping in view).'),
      title: z.string().min(1).max(120).describe("Short and concrete, using the row's own words."),
      detail: z.string().max(500).optional().describe('One line of context from the row.'),
      due_at: z
        .string()
        .optional()
        .describe('Only when the row itself states a date or deadline; never invented.'),
      source_row_ids: z
        .array(z.string().min(1))
        .min(1)
        .describe('The `id` field of every feed row this item came from, copied verbatim.'),
    }),
    outputSchema: z.discriminatedUnion('ok', [
      z.object({
        ok: z.literal(true),
        id: z.string(),
        kind: triageKind,
        title: z.string(),
        status: triageStatus,
      }),
      z.object({
        ok: z.literal(false),
        error: z.string(),
      }),
    ]),
    execute: withLog(
      logger,
      'create_triage_item',
      async (input: {
        kind: TriageKind;
        title: string;
        detail?: string;
        due_at?: string;
        source_row_ids: string[];
      }, _context: MemoryToolContext) => {
        try {
          if (input.due_at !== undefined && Number.isNaN(Date.parse(input.due_at))) {
            return {
              ok: false as const,
              error: `Refused: due_at is not a parseable date: ${input.due_at}. Copy the date the row stated, or omit it.`,
            };
          }
          const item = await store.upsert({
            kind: input.kind,
            title: input.title,
            detail: input.detail,
            dueAt: input.due_at,
            sourceRowIds: input.source_row_ids,
          });
          return {
            ok: true as const,
            id: item.id,
            kind: item.kind,
            title: item.title,
            status: item.status,
          };
        } catch (error) {
          return { ok: false as const, error: errorMessage(error) };
        }
      },
    ),
  });

  const edit_item = createTool({
    id: 'edit_item',
    description:
      'Update an existing triage item in place instead of creating a duplicate. Use the item `id` ' +
      'from the Existing Triage Items block, and pass only the fields that changed.',
    inputSchema: z.object({
      id: z.string().min(1).describe('The id of the existing triage item to edit.'),
      kind: triageKind.optional().describe('New kind: todo (an action), reminder (time-bound), or important.'),
      title: z.string().min(1).max(120).optional().describe('New short and concrete title.'),
      detail: z.string().max(500).optional().describe('New one line of context.'),
      due_at: z
        .string()
        .optional()
        .describe('New date or deadline, only when the update states one; never invented.'),
      source_row_ids: z
        .array(z.string().min(1))
        .min(1)
        .optional()
        .describe('Feed row ids to add to the item; existing ids are kept.'),
    }),
    outputSchema: z.discriminatedUnion('ok', [
      z.object({
        ok: z.literal(true),
        id: z.string(),
        kind: triageKind,
        title: z.string(),
        status: triageStatus,
      }),
      z.object({
        ok: z.literal(false),
        error: z.string(),
      }),
    ]),
    execute: withLog(
      logger,
      'edit_item',
      async (input: {
        id: string;
        kind?: TriageKind;
        title?: string;
        detail?: string;
        due_at?: string;
        source_row_ids?: string[];
      }, _context: MemoryToolContext) => {
        try {
          if (
            input.kind === undefined &&
            input.title === undefined &&
            input.detail === undefined &&
            input.due_at === undefined &&
            input.source_row_ids === undefined
          ) {
            return { ok: false as const, error: 'Nothing to update' };
          }
          if (input.due_at !== undefined && Number.isNaN(Date.parse(input.due_at))) {
            return {
              ok: false as const,
              error: `Refused: due_at is not a parseable date: ${input.due_at}. Copy the date the row stated, or omit it.`,
            };
          }
          const item = await store.update(input.id, {
            kind: input.kind,
            title: input.title,
            detail: input.detail,
            dueAt: input.due_at,
            sourceRowIds: input.source_row_ids,
          });
          if (!item) return { ok: false as const, error: `No triage item with id ${input.id}` };
          return {
            ok: true as const,
            id: item.id,
            kind: item.kind,
            title: item.title,
            status: item.status,
          };
        } catch (error) {
          return { ok: false as const, error: errorMessage(error) };
        }
      },
    ),
  });

  return { create_triage_item, edit_item };
}

export type TriageTools = ReturnType<typeof createTriageTools>;
