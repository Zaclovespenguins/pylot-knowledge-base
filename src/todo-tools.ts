import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import {
  createStorageToolLogger,
  withLog,
  type MemoryToolContext,
  type ToolLogger,
} from './tools.js';
import type { TriageKind, TriageStatus, TriageStore } from './triage-store.js';
import type { FeedStorage } from './types.js';

const triageKind = z.enum(['todo', 'reminder', 'important']);
const triageStatus = z.enum(['open', 'done', 'dismissed']);

const DEFAULT_LIST_LIMIT = 20;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface TodoToolsDeps {
  /** Where triage items are stored; the same store the triage agent writes to. */
  store: TriageStore;
  /** Used for the shared tool log (`logToolCall`). */
  storage: FeedStorage;
  /** Defaults to `createStorageToolLogger(storage)`. */
  logger?: ToolLogger;
}

/**
 * The main agent's todo surface: list, close, dismiss, and save items by talking to the user.
 *
 * Expected refusals are returned as `{ ok: false, error }` instead of being thrown, and every
 * call is logged through `withLog`. `create_todo` writes through the store's `upsert`, so a
 * todo the user states in chat dedupes against the same item the triage agent already
 * created for that title.
 */
export function createTodoTools({ store, storage, logger = createStorageToolLogger(storage) }: TodoToolsDeps) {
  const list_todos = createTool({
    id: 'list_todos',
    description:
      "List the user's open todos and reminders. Use when the user asks what they have to do, " +
      'what is due, or what is on their plate.',
    inputSchema: z.object({
      kind: triageKind.optional().describe('Restrict to todo, reminder, or important items.'),
      status: triageStatus.optional().describe('Defaults to open.'),
      limit: z.number().int().min(1).max(100).optional().describe(`Defaults to ${DEFAULT_LIST_LIMIT}.`),
    }),
    outputSchema: z.discriminatedUnion('ok', [
      z.object({
        ok: z.literal(true),
        items: z.array(
          z.object({
            id: z.string(),
            kind: triageKind,
            title: z.string(),
            detail: z.string().optional(),
            dueAt: z.string().optional(),
            status: triageStatus,
            createdAt: z.string(),
          }),
        ),
      }),
      z.object({ ok: z.literal(false), error: z.string() }),
    ]),
    execute: withLog(
      logger,
      'list_todos',
      async (
        input: { kind?: TriageKind; status?: TriageStatus; limit?: number },
        _context: MemoryToolContext,
      ) => {
        try {
          const rows = await store.list({
            kind: input.kind,
            status: input.status ?? 'open',
            limit: input.limit ?? DEFAULT_LIST_LIMIT,
          });
          return {
            ok: true as const,
            items: rows.map((row) => ({
              id: row.id,
              kind: row.kind,
              title: row.title,
              detail: row.detail,
              dueAt: row.dueAt,
              status: row.status,
              createdAt: row.createdAt,
            })),
          };
        } catch (error) {
          return { ok: false as const, error: errorMessage(error) };
        }
      },
    ),
  });

  const closeItem = async <S extends 'done' | 'dismissed'>(
    id: string,
    status: S,
  ): Promise<{ ok: true; id: string; status: S } | { ok: false; error: string }> => {
    try {
      const item = await store.get(id);
      if (!item) return { ok: false as const, error: `No triage item with id ${id}` };
      // The store's setStatus bumps updated_at and is a no-op for an unknown id.
      await store.setStatus(id, status);
      return { ok: true as const, id, status };
    } catch (error) {
      return { ok: false as const, error: errorMessage(error) };
    }
  };

  const complete_todo = createTool({
    id: 'complete_todo',
    description: 'Mark a todo or reminder done. Use when the user says they did it or it is handled.',
    inputSchema: z.object({ id: z.string().min(1).describe('The item id from list_todos.') }),
    outputSchema: z.discriminatedUnion('ok', [
      z.object({ ok: z.literal(true), id: z.string(), status: z.literal('done') }),
      z.object({ ok: z.literal(false), error: z.string() }),
    ]),
    execute: withLog(
      logger,
      'complete_todo',
      async (input: { id: string }, _context: MemoryToolContext) =>
        closeItem(input.id, 'done'),
    ),
  });

  const dismiss_todo = createTool({
    id: 'dismiss_todo',
    description: 'Dismiss a todo or reminder the user does not want to act on.',
    inputSchema: z.object({ id: z.string().min(1).describe('The item id from list_todos.') }),
    outputSchema: z.discriminatedUnion('ok', [
      z.object({ ok: z.literal(true), id: z.string(), status: z.literal('dismissed') }),
      z.object({ ok: z.literal(false), error: z.string() }),
    ]),
    execute: withLog(
      logger,
      'dismiss_todo',
      async (input: { id: string }, _context: MemoryToolContext) =>
        closeItem(input.id, 'dismissed'),
    ),
  });

  const create_todo = createTool({
    id: 'create_todo',
    description:
      'Save a todo or reminder the user states in chat ("remind me to call the dentist"). ' +
      'Use the reminder kind when it has a date.',
    inputSchema: z.object({
      title: z.string().min(1).max(120).describe("Short and concrete, in the user's own words."),
      kind: triageKind.optional().describe("Defaults to todo; use reminder when it has a date."),
      detail: z.string().max(500).optional().describe('One line of context, if the user gave any.'),
      due_at: z.string().optional().describe('Only when the user stated a date; never invented.'),
    }),
    outputSchema: z.discriminatedUnion('ok', [
      z.object({
        ok: z.literal(true),
        id: z.string(),
        kind: triageKind,
        title: z.string(),
        status: triageStatus,
      }),
      z.object({ ok: z.literal(false), error: z.string() }),
    ]),
    execute: withLog(
      logger,
      'create_todo',
      async (
        input: { title: string; kind?: TriageKind; detail?: string; due_at?: string },
        _context: MemoryToolContext,
      ) => {
        try {
          if (input.due_at !== undefined && Number.isNaN(Date.parse(input.due_at))) {
            return {
              ok: false as const,
              error: `Refused: due_at is not a parseable date: ${input.due_at}. Copy the date the user stated, or omit it.`,
            };
          }
          const item = await store.upsert({
            kind: input.kind ?? 'todo',
            title: input.title,
            detail: input.detail,
            dueAt: input.due_at,
            // Chat items have no feed row behind them.
            sourceRowIds: [],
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

  return { list_todos, complete_todo, dismiss_todo, create_todo };
}

export type TodoTools = ReturnType<typeof createTodoTools>;
