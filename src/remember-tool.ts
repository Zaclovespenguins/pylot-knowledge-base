import { createHash } from 'node:crypto';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { FeedEvent, FeedStorage } from './types.js';

/** Acknowledgement the model sees after a note is accepted into the feed. */
export const REMEMBER_SAVED_MESSAGE = 'Saved. It will be added to memory shortly.';

/** Sentinel in the sourceid when the tool runs without a thread (Studio, scripts, tests). */
const NO_THREAD = 'no-thread';
const NOTE_MAX_CHARS = 1000;
const TITLE_MAX_CHARS = 80;
const SOURCEID_HASH_CHARS = 16;

const noteKind = z.enum(['fact', 'preference', 'correction', 'reminder_request']);

export interface RememberToolDeps {
  storage: FeedStorage;
  /**
   * Runs after a new feed row is inserted: the module wires it to a debounced early
   * pipeline run. Not called for duplicates or refusals, and its failures are logged,
   * never thrown.
   */
  onRemember?: () => void | Promise<void>;
}

/** The parts of the tool execution context this tool reads. */
export interface RememberToolContext {
  agent?: { threadId?: string; resourceId?: string };
}

/** Trimmed, whitespace-collapsed, lowercased text that decides the note's identity. */
function normalizeNote(note: string): string {
  return note.trim().replace(/\s+/g, ' ').toLowerCase();
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** An empty id is not an id: treat it like an absent context value. */
function idOrUndefined(value: string | undefined): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The `remember` tool: the main agent's write path for durable facts, preferences, and
 * corrections the user states in chat. Notes enter the same feed as connector rows, so
 * the memory editor, tool log, dedup, and index regeneration all apply unchanged.
 */
export function createRememberTool({ storage, onRemember }: RememberToolDeps) {
  const remember = createTool({
    id: 'remember',
    description:
      'Save a durable fact, preference, or correction that the user stated about themselves, their people, or ' +
      'their plans, so it can be remembered later. Write the note so it makes sense with no conversation context: ' +
      'name the people, places, and things involved, and include names exactly as the user said them. Save only ' +
      'what the user stated or confirmed, never your own guesses or inferences, small talk, or one-off task ' +
      'details; ask a clarifying question instead of saving something ambiguous.',
    inputSchema: z.object({
      note: z
        .string()
        .min(1)
        .max(NOTE_MAX_CHARS)
        .describe(
          'Self-contained statement, e.g. "Jane Doe\'s daughter Emma has a birthday on March 3." Use the names ' +
            'and words the user used.',
        ),
      kind: noteKind
        .default('fact')
        .describe('fact, preference, correction (replaces an earlier wrong value), or reminder_request.'),
    }),
    outputSchema: z.discriminatedUnion('ok', [
      z.object({
        ok: z.literal(true),
        message: z.string(),
        /** True when the same note was already saved in this thread; no new row was inserted. */
        duplicate: z.boolean(),
      }),
      z.object({
        ok: z.literal(false),
        error: z.string(),
      }),
    ]),
    execute: async ({ note, kind }, context: RememberToolContext) => {
      const threadId = idOrUndefined(context.agent?.threadId);
      const resourceId = idOrUndefined(context.agent?.resourceId);
      const sourceid = `${threadId ?? NO_THREAD}:${sha256(normalizeNote(note)).slice(0, SOURCEID_HASH_CHARS)}`;

      const event: FeedEvent = {
        source: 'conversation',
        sourceid,
        timestamp: new Date().toISOString(),
        title: note.slice(0, TITLE_MAX_CHARS),
        content: note,
        kind,
      };
      // Omitted, not set to undefined: libsql throws on undefined bindings.
      if (threadId !== undefined) event.threadId = threadId;
      if (resourceId !== undefined) event.resourceId = resourceId;

      const result = await storage.ingestEvent(event);

      if (result.inserted && onRemember) {
        try {
          await onRemember();
        } catch (error) {
          console.error('[knowledge-base] remember: onRemember failed:', errorMessage(error));
        }
      }

      return { ok: true as const, message: REMEMBER_SAVED_MESSAGE, duplicate: !result.inserted };
    },
  });

  return remember;
}

export type RememberTool = ReturnType<typeof createRememberTool>;
