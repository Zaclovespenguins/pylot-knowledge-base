import fs from 'node:fs/promises';
import { isValidationError } from '@mastra/core/tools';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createSqliteFeedStorage, type SqliteFeedStorage } from '../feed-db.js';
import {
  createRememberTool,
  REMEMBER_SAVED_MESSAGE,
  type RememberTool,
  type RememberToolContext,
} from '../remember-tool.js';
import type { FeedRow } from '../types.js';
import { makeTempDir, removeTempDir } from './helpers/temp.js';

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const NOTE = "Jane Doe's daughter Emma has a birthday on March 3.";
// sha256 of "jane doe's daughter emma has a birthday on march 3." (trimmed, collapsed, lowercased).
const NOTE_HASH = '6aa148043451c176';

type RememberKind = 'fact' | 'preference' | 'correction' | 'reminder_request';
type RememberResult =
  | { ok: true; message: string; duplicate: boolean }
  | { ok: false; error: string };

/** The execute callback as the runtime calls it (input validated, defaults applied). */
type RememberExecute = (
  input: { note: string; kind?: RememberKind },
  context: RememberToolContext,
) => Promise<RememberResult>;

function executeOf(tool: RememberTool): RememberExecute {
  return tool.execute as unknown as RememberExecute;
}

const threadContext: RememberToolContext = {
  agent: { threadId: 'thread-jane', resourceId: 'resource-jane-doe' },
};

function parseBody(row: FeedRow): Record<string, unknown> {
  return JSON.parse(row.body) as Record<string, unknown>;
}

describe('createRememberTool', () => {
  let storage: SqliteFeedStorage;
  let memoryDir: string;
  let previousMemoryDir: string | undefined;

  beforeEach(async () => {
    storage = createSqliteFeedStorage(':memory:');
    await storage.init();
    memoryDir = await makeTempDir('kb-remember-');
    previousMemoryDir = process.env.MEMORY_DIR;
    process.env.MEMORY_DIR = memoryDir;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (previousMemoryDir === undefined) delete process.env.MEMORY_DIR;
    else process.env.MEMORY_DIR = previousMemoryDir;
    await storage.close();
    await removeTempDir(memoryDir);
  });

  it('is registered as "remember"', () => {
    expect(createRememberTool({ storage }).id).toBe('remember');
  });

  describe('inserting a note', () => {
    it('inserts one conversation row with the expected columns and body', async () => {
      const remember = createRememberTool({ storage });

      const result = await executeOf(remember)({ note: NOTE, kind: 'preference' }, threadContext);

      expect(result).toEqual({ ok: true, message: REMEMBER_SAVED_MESSAGE, duplicate: false });

      const rows = await storage.getUnprocessed(10);
      expect(rows).toHaveLength(1);
      const [row] = rows;
      expect(row.source).toBe('conversation');
      expect(row.sourceid).toBe(`thread-jane:${NOTE_HASH}`);
      expect(row.title).toBe(NOTE);
      expect(row.is_processed).toBe(0);
      expect(row.is_triaged).toBe(0);
      expect(row.timestamp).toMatch(ISO_RE);
      expect(row.i_timestamp).toMatch(ISO_RE);
      expect(parseBody(row)).toEqual({
        content: NOTE,
        kind: 'preference',
        threadId: 'thread-jane',
        resourceId: 'resource-jane-doe',
      });
      // The tool only feeds the feed table: no page files, no MEMORY_DIR writes.
      expect(await fs.readdir(memoryDir)).toEqual([]);
    });

    it('defaults kind to fact and cuts the title to the first 80 characters', async () => {
      const remember = createRememberTool({ storage });
      const note = `Jane Doe keeps her passport in the desk drawer. ${'Sam Example'.repeat(5)}`;
      expect(note.length).toBeGreaterThan(80);

      const result = await executeOf(remember)({ note }, { agent: { threadId: 'thread-ops' } });

      expect(result).toMatchObject({ ok: true, duplicate: false });
      const [row] = await storage.getUnprocessed(10);
      expect(row.title).toHaveLength(80);
      expect(row.title).toBe(note.slice(0, 80));
      expect(row.sourceid).toMatch(/^thread-ops:[0-9a-f]{16}$/);
      expect(parseBody(row)).toEqual({ content: note, kind: 'fact', threadId: 'thread-ops' });
    });

    it('uses the no-thread sentinel and omits thread and resource ids when the context has none', async () => {
      const remember = createRememberTool({ storage });

      const result = await executeOf(remember)({ note: NOTE, kind: 'fact' }, {});

      expect(result).toMatchObject({ ok: true, duplicate: false });
      const [row] = await storage.getUnprocessed(10);
      expect(row.sourceid).toBe(`no-thread:${NOTE_HASH}`);
      const body = parseBody(row);
      expect(body).toEqual({ content: NOTE, kind: 'fact' });
    });
  });

  describe('duplicates', () => {
    it('does not insert the same note twice in one thread', async () => {
      const remember = createRememberTool({ storage });
      const run = executeOf(remember);

      const first = await run({ note: NOTE, kind: 'fact' }, threadContext);
      const second = await run(
        { note: `  JANE DOE'S   daughter Emma has a birthday on March 3.  `, kind: 'fact' },
        threadContext,
      );

      expect(first).toMatchObject({ ok: true, duplicate: false });
      expect(second).toEqual({ ok: true, message: REMEMBER_SAVED_MESSAGE, duplicate: true });
      const rows = await storage.getUnprocessed(10);
      expect(rows).toHaveLength(1);
      expect(parseBody(rows[0]).content).toBe(NOTE);
    });

    it('keeps notes from different threads apart', async () => {
      const remember = createRememberTool({ storage });
      const run = executeOf(remember);

      await run({ note: NOTE, kind: 'fact' }, threadContext);
      const other = await run({ note: NOTE, kind: 'fact' }, { agent: { threadId: 'thread-sam' } });

      expect(other).toMatchObject({ ok: true, duplicate: false });
      expect(await storage.getUnprocessed(10)).toHaveLength(2);
    });
  });

  describe('onRemember', () => {
    it('runs once after a successful insert', async () => {
      const onRemember = vi.fn(async () => {});
      const remember = createRememberTool({ storage, onRemember });

      await executeOf(remember)({ note: NOTE, kind: 'fact' }, threadContext);

      expect(onRemember).toHaveBeenCalledTimes(1);
    });

    it('does not run for a duplicate', async () => {
      const onRemember = vi.fn(async () => {});
      const remember = createRememberTool({ storage, onRemember });
      const run = executeOf(remember);

      await run({ note: NOTE, kind: 'fact' }, threadContext);
      await run({ note: NOTE, kind: 'fact' }, threadContext);

      expect(onRemember).toHaveBeenCalledTimes(1);
    });

    it('logs a failing hook without changing the tool result', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const remember = createRememberTool({
        storage,
        onRemember: () => {
          throw new Error('pipeline trigger exploded');
        },
      });

      const result = await executeOf(remember)({ note: NOTE, kind: 'fact' }, threadContext);

      expect(result).toEqual({ ok: true, message: REMEMBER_SAVED_MESSAGE, duplicate: false });
      expect(consoleError).toHaveBeenCalledTimes(1);
      expect(String(consoleError.mock.calls[0][0])).toContain('onRemember');
      expect(await storage.getUnprocessed(10)).toHaveLength(1);
    });
  });

  describe('input validation', () => {
    it('rejects a note longer than 1000 characters without inserting a row', async () => {
      const remember = createRememberTool({ storage });

      const result: unknown = await executeOf(remember)({ note: 'a'.repeat(1001), kind: 'fact' }, threadContext);

      expect(isValidationError(result)).toBe(true);
      expect(await storage.getUnprocessed(10)).toEqual([]);
    });

    it('rejects an empty note and an unknown kind without inserting a row', async () => {
      const remember = createRememberTool({ storage });
      const run = executeOf(remember);

      expect(isValidationError(await run({ note: '' }, threadContext))).toBe(true);
      expect(
        isValidationError(await run({ note: NOTE, kind: 'gossip' as RememberKind }, threadContext)),
      ).toBe(true);
      expect(await storage.getUnprocessed(10)).toEqual([]);
    });
  });
});
