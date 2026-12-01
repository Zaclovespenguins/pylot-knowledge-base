import { MessageList } from '@mastra/core/agent';
import type { InputProcessor, ProcessInputStepArgs } from '@mastra/core/processors';
import { isValidationError } from '@mastra/core/tools';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { createSqliteFeedStorage, type SqliteFeedStorage } from '../feed-db.js';
import { EMPTY_MEMORY_LINE, TRUNCATION_MARKER, createRecallProvider, createRecallTools } from '../recall.js';
import { KB_RECALL_SYSTEM_TAG, KnowledgeBaseRecallProcessor } from '../recall-processor.js';
import { USER_PAGE_PATH, createFileSystemPageStore, type FileSystemPageStore } from '../store.js';
import type { NewPageInput, Page, RecallProvider } from '../types.js';
import { makeTempDir, removeTempDir } from './helpers/temp.js';

let dir: string;
let clock: Date;
let store: FileSystemPageStore;
let storage: SqliteFeedStorage;
let recall: RecallProvider;

function at(iso: string): void {
  clock = new Date(iso);
}

/** Create a page, with the clock set by the caller deciding `updated`. */
function page(folder: string, title: string, overrides: Partial<NewPageInput> = {}, body = ''): Promise<Page> {
  return store.createPage(
    folder,
    {
      title,
      description: `About ${title}`,
      original_source: 'email',
      aliases: [],
      staleness: 3,
      tags: [],
      ...overrides,
    },
    body,
  );
}

/** A `remember`-style conversation row in the feed. */
function note(content: string, kind: string, timestamp: string, sourceid: string) {
  return storage.ingestEvent({ source: 'conversation', sourceid, timestamp, title: content.slice(0, 80), content, kind });
}

function stubProvider(contextBlock: (opts?: { maxChars?: number }) => Promise<string>): RecallProvider {
  return {
    profile: async () => '',
    index: async () => '',
    search: async () => [],
    read: async () => null,
    pendingNotes: async () => [],
    contextBlock,
  };
}

/** A provider whose `contextBlock` returns each block in turn (the last one repeats). */
function stubSequence(blocks: string[]): { provider: RecallProvider; contextBlock: Mock } {
  let call = 0;
  const contextBlock = vi.fn(async () => blocks[Math.min(call++, blocks.length - 1)]!);
  return { provider: stubProvider(contextBlock as unknown as RecallProvider['contextBlock']), contextBlock };
}

function stepArgs(overrides: Record<string, unknown> = {}): ProcessInputStepArgs {
  const messageList = (overrides.messageList as MessageList | undefined) ?? new MessageList();
  return {
    messageList,
    messages: [],
    systemMessages: [],
    state: {},
    stepNumber: 0,
    steps: [],
    retryCount: 0,
    model: 'local/swift-1.5-iq2_xs',
    ...overrides,
  } as unknown as ProcessInputStepArgs;
}

function textOf(message: { content: unknown }): string {
  const { content } = message;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => (part && typeof part === 'object' && 'text' in part ? String(part.text) : '')).join('');
}

function rememberStep(toolName = 'remember'): { toolCalls: Array<Record<string, unknown>> } {
  return { toolCalls: [{ type: 'tool-call', toolCallId: 'call-1', toolName, input: {} }] };
}

beforeEach(async () => {
  dir = await makeTempDir('kb-recall-');
  clock = new Date('2026-01-01T00:00:00.000Z');
  store = createFileSystemPageStore(dir, { now: () => clock });
  await store.init();
  storage = createSqliteFeedStorage(':memory:');
  await storage.init();
  recall = createRecallProvider({ store, storage });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await storage.close();
  await removeTempDir(dir);
});

describe('profile and index', () => {
  it('returns an empty profile while USER.md is still the untouched template', async () => {
    expect(await recall.profile()).toBe('');
  });

  it('returns the USER.md body once the profile has been written', async () => {
    await store.updatePage(USER_PAGE_PATH, { body: 'Name: Jane Doe\nLives in Springfield.' });

    expect(await recall.profile()).toBe('Name: Jane Doe\nLives in Springfield.');
  });

  it('returns an empty profile and index when the store was never initialised', async () => {
    const bareDir = await makeTempDir('kb-recall-bare-');
    try {
      const bare = createRecallProvider({ store: createFileSystemPageStore(bareDir), storage });
      expect(await bare.profile()).toBe('');
      expect(await bare.index()).toBe('');
    } finally {
      await removeTempDir(bareDir);
    }
  });

  it('renders the compact catalog as "Folder: Title (alias, alias); ..."', async () => {
    await page('People', 'Jane Doe', { aliases: ['Janie', 'JD'] });
    await page('People', 'Sam Example');
    await page('Travel', 'Springfield Trip', { aliases: ['SF trip'] });

    expect(await recall.index()).toBe(
      ['People: Jane Doe (Janie, JD); Sam Example', 'Travel: Springfield Trip (SF trip)'].join('\n'),
    );
  });

  it('is empty for an empty knowledge base', async () => {
    expect(await recall.index()).toBe('');
  });
});

describe('read', () => {
  it('reads a page by link target and returns null for a missing one', async () => {
    await page('People', 'Jane Doe', {}, 'Swims on Tuesdays.');

    const found = await recall.read('People/Jane-Doe');
    expect(found?.frontmatter.title).toBe('Jane Doe');
    expect(found?.body).toBe('Swims on Tuesdays.');
    expect(await recall.read('People/Not-There')).toBeNull();
  });

  it('returns null for a path outside the memory tree instead of throwing', async () => {
    expect(await recall.read('../escape')).toBeNull();
    expect(await recall.read('/etc/passwd')).toBeNull();
  });
});

describe('search scoring', () => {
  it('scores an exact title match 100', async () => {
    await page('People', 'Jane Doe', { aliases: ['Janie'], email: 'jane.doe@example.com' }, 'Jane Doe swims.');

    const [hit] = await recall.search('Jane Doe');
    expect(hit).toMatchObject({ path: 'People/Jane-Doe', matchedOn: 'title', score: 100, staleness: 3 });
    expect(await recall.search('  JANE DOE  ')).toMatchObject([{ score: 100 }]);
  });

  it('scores an exact alias match 100', async () => {
    await page('People', 'Sam Example', { aliases: ['Sammy'] });

    const [hit] = await recall.search('sammy');
    expect(hit).toMatchObject({ path: 'People/Sam-Example', matchedOn: 'alias', score: 100 });
  });

  it('scores an exact email match 100', async () => {
    await page('People', 'Jane Doe', { email: 'jane.doe@example.com' });

    const [hit] = await recall.search('JANE.DOE@EXAMPLE.COM');
    expect(hit).toMatchObject({ matchedOn: 'email', score: 100 });
  });

  it('scores 60 when the title contains the query or every token', async () => {
    await page('People', 'Jane Doe', { aliases: ['Janie'] }, 'Pool on Tuesdays.');

    expect(await recall.search('jane')).toMatchObject([{ matchedOn: 'title', score: 60 }]);
    expect(await recall.search('doe jane')).toMatchObject([{ matchedOn: 'title', score: 60 }]);
  });

  it('scores 50 when an alias contains the query', async () => {
    await page('People', 'Sam Example', { aliases: ['Sammy'] }, 'Bakes on Sundays.');

    expect(await recall.search('samm')).toMatchObject([{ matchedOn: 'alias', score: 50 }]);
  });

  it('scores 30 when a tag equals a query token', async () => {
    await page('People', 'Sam Example', { tags: ['gardening'] });

    expect(await recall.search('gardening')).toMatchObject([{ matchedOn: 'tag', score: 30 }]);
  });

  it('scores a body match 10 plus 2 per extra matched token, with a snippet', async () => {
    await page('People', 'Sam Example', {}, 'Sam Example bakes sourdough on weekends.');

    const [single] = await recall.search('sourdough');
    expect(single).toMatchObject({ matchedOn: 'body', score: 10 });
    expect(single?.snippet).toContain('sourdough');

    const [double] = await recall.search('sourdough weekends');
    expect(double).toMatchObject({ matchedOn: 'body', score: 12 });
  });

  it('keeps the snippet near the match and under ~160 characters', async () => {
    const body = `Jane Doe keeps a paper address book. ${'Filler sentence here. '.repeat(20)}`;
    await page('Misc', 'Address Book', {}, body);

    const [hit] = await recall.search('paper');
    expect(hit?.snippet).toContain('paper address book');
    expect(hit?.snippet?.replace(/…/g, '').length).toBeLessThanOrEqual(160);
  });

  it('does not add a snippet when only frontmatter matched', async () => {
    await page('People', 'Jane Doe');

    const [hit] = await recall.search('Jane Doe');
    expect(hit?.snippet).toBeUndefined();
  });

  it('ranks an alias match above a body match', async () => {
    await page('People', 'Sam Example', { aliases: ['Sourdough Sam'] }, 'Bakes on Sundays.');
    await page('Misc', 'Bakery List', {}, 'The sourdough starter lives in the fridge.');

    const hits = await recall.search('sourdough');
    expect(hits.map((hit) => [hit.path, hit.matchedOn, hit.score])).toEqual([
      ['People/Sam-Example', 'alias', 50],
      ['Misc/Bakery-List', 'body', 10],
    ]);
  });

  it('breaks score ties by updated descending, then path ascending', async () => {
    at('2026-02-01T00:00:00.000Z');
    await page('Misc', 'Pool Badge', {}, 'Renew the pool pass before June.');
    at('2026-02-05T00:00:00.000Z');
    await page('Misc', 'Pool Lane', {}, 'The pool pass is in the drawer.');

    expect((await recall.search('pass')).map((hit) => hit.path)).toEqual(['Misc/Pool-Lane', 'Misc/Pool-Badge']);

    at('2026-03-01T00:00:00.000Z');
    await page('Misc', 'Pool Token', {}, 'Another pool pass here.');
    await page('Misc', 'Pool Album', {}, 'A third pool pass here.');

    expect((await recall.search('pass')).map((hit) => hit.path)).toEqual([
      'Misc/Pool-Album',
      'Misc/Pool-Token',
      'Misc/Pool-Lane',
      'Misc/Pool-Badge',
    ]);
  });

  it('returns [] for an empty query and for a query with no usable token', async () => {
    await page('People', 'Jane Doe', {}, 'Swims on Tuesdays.');

    expect(await recall.search('')).toEqual([]);
    expect(await recall.search('   ')).toEqual([]);
    expect(await recall.search('a')).toEqual([]);
  });

  it('returns [] when nothing matches', async () => {
    await page('People', 'Jane Doe', {}, 'Swims on Tuesdays.');

    expect(await recall.search('zebra')).toEqual([]);
  });
});

describe('search filters', () => {
  beforeEach(async () => {
    await page('People', 'Jane Doe', {}, 'Jane Doe booked a checkup.');
    await page('Health', 'Annual Checkup', {}, 'Annual checkup in April.');
    await page('Travel', 'Springfield Trip', {}, 'Booked for May.');
  });

  it('filters hits by folder, case-insensitively', async () => {
    expect((await recall.search('checkup', { folder: 'People' })).map((hit) => hit.path)).toEqual(['People/Jane-Doe']);
    expect((await recall.search('checkup', { folder: 'health' })).map((hit) => hit.path)).toEqual(['Health/Annual-Checkup']);
    expect(await recall.search('checkup', { folder: 'Travel' })).toEqual([]);
  });

  it('caps the number of hits with limit', async () => {
    expect(await recall.search('checkup', { limit: 1 })).toHaveLength(1);
    expect(await recall.search('checkup', { limit: 0 })).toEqual([]);
    expect(await recall.search('checkup', { limit: 2 })).toHaveLength(2);
  });
});

describe('pendingNotes', () => {
  it('returns unprocessed conversation notes newest first, with note and kind from the body', async () => {
    await note('Jane Doe prefers morning appointments.', 'preference', '2026-03-01T10:00:00.000Z', 'n1');
    await note('Sam Example is allergic to peanuts.', 'fact', '2026-03-02T10:00:00.000Z', 'n2');

    const notes = await recall.pendingNotes();
    expect(notes).toHaveLength(2);
    expect(notes.map((pending) => pending.note)).toEqual([
      'Sam Example is allergic to peanuts.',
      'Jane Doe prefers morning appointments.',
    ]);
    expect(notes.map((pending) => pending.kind)).toEqual(['fact', 'preference']);
    expect(notes.map((pending) => pending.timestamp)).toEqual([
      '2026-03-02T10:00:00.000Z',
      '2026-03-01T10:00:00.000Z',
    ]);
  });

  it('ignores other sources and processed rows', async () => {
    await note('Jane Doe prefers morning appointments.', 'preference', '2026-03-01T10:00:00.000Z', 'n1');
    await storage.ingestEvent({
      source: 'email',
      sourceid: 'e1',
      timestamp: '2026-03-02T10:00:00.000Z',
      title: 'Re: checkup',
      content: 'Jane Doe confirmed the checkup.',
    });

    expect(await recall.pendingNotes()).toHaveLength(1);
    const [pending] = await storage.getUnprocessed(10, { source: 'conversation' });
    await storage.markProcessed([pending.id]);
    expect(await recall.pendingNotes()).toEqual([]);
  });

  it('honours the limit and falls back to the row title and kind "fact"', async () => {
    await storage.ingestEvent({
      source: 'conversation',
      sourceid: 'plain',
      timestamp: '2026-03-01T10:00:00.000Z',
      title: 'Sam Example moved to Springfield.',
    });

    const [pending] = await recall.pendingNotes(1);
    expect(pending).toMatchObject({ note: 'Sam Example moved to Springfield.', kind: 'fact' });
    expect(await recall.pendingNotes(0)).toEqual([]);
  });
});

describe('contextBlock', () => {
  async function seed(): Promise<string> {
    await store.updatePage(USER_PAGE_PATH, { body: 'Name: Jane Doe\nLives in Springfield.' });
    await page('People', 'Jane Doe', { aliases: ['Janie'] }, 'Swims on Tuesdays.');
    await page('Travel', 'Springfield Trip', { aliases: ['SF trip'] }, 'Booked for May.');
    await note('Jane Doe prefers morning appointments.', 'preference', '2026-03-01T10:00:00.000Z', 'n1');
    await note('Sam Example is allergic to peanuts.', 'fact', '2026-03-02T10:00:00.000Z', 'n2');
    return 'Name: Jane Doe\nLives in Springfield.';
  }

  it('orders the sections profile, pending notes, index and carries no timestamps', async () => {
    const profile = await seed();
    const block = await recall.contextBlock();

    const profileAt = block.indexOf('## Memory: user profile');
    const notesAt = block.indexOf('## Memory: recently noted, not yet filed');
    const indexAt = block.indexOf('## Memory: index');
    expect(profileAt).toBeGreaterThanOrEqual(0);
    expect(notesAt).toBeGreaterThan(profileAt);
    expect(indexAt).toBeGreaterThan(notesAt);

    expect(block).toContain(profile);
    expect(block).toContain('- Sam Example is allergic to peanuts.');
    expect(block).toContain('- Jane Doe prefers morning appointments.');
    expect(block.indexOf('peanuts')).toBeLessThan(block.indexOf('morning appointments'));
    expect(block).toContain('People: Jane Doe (Janie)');
    expect(block).toContain('Travel: Springfield Trip (SF trip)');

    // Exactly three sections, in this order.
    expect(block.match(/^## Memory: .+$/gm)).toEqual([
      '## Memory: user profile',
      '## Memory: recently noted, not yet filed',
      '## Memory: index',
    ]);

    // Deterministic: no row or page timestamps leak into the block.
    expect(block).not.toContain('2026-03-01T10:00:00');
    expect(block).not.toContain('2026-03-02T10:00:00');
    expect(block).not.toContain('2026-01-01T00:00:00');
    expect(await recall.contextBlock()).toBe(block);
  });

  it('stays inside maxChars and cuts the index first', async () => {
    const profile = await seed();
    const full = await recall.contextBlock();
    const indexAt = full.indexOf('## Memory: index');
    const head = full.slice(0, indexAt - '\n\n'.length);

    const truncated = await recall.contextBlock({ maxChars: indexAt + 40 });
    expect(truncated.length).toBeLessThanOrEqual(indexAt + 40);
    expect(truncated.startsWith(head)).toBe(true);
    expect(truncated).toContain(profile);
    expect(truncated).toContain('- Sam Example is allergic to peanuts.');
    expect(truncated).toContain('- Jane Doe prefers morning appointments.');
    expect(truncated).toContain(TRUNCATION_MARKER.trim());
    expect(truncated).not.toContain('Travel: Springfield Trip');
  });

  it('drops the index entirely when there is no room for it', async () => {
    await seed();
    const full = await recall.contextBlock();
    const indexAt = full.indexOf('## Memory: index');
    const head = full.slice(0, indexAt - '\n\n'.length);

    const block = await recall.contextBlock({ maxChars: head.length + 12 });
    expect(block).toBe(head);
  });

  it('hard-truncates with a marker when even the profile and notes do not fit', async () => {
    await seed();

    const block = await recall.contextBlock({ maxChars: 80 });
    expect(block.length).toBeLessThanOrEqual(80);
    expect(block).toContain(TRUNCATION_MARKER.trim());
    expect(block).not.toContain('## Memory: index');
  });

  it('says memory is empty when the knowledge base has nothing in it', async () => {
    expect(await recall.contextBlock()).toBe(EMPTY_MEMORY_LINE);
    expect((await recall.contextBlock({ maxChars: 10 })).length).toBeLessThanOrEqual(10);
  });

  it('uses the default cap of 4000 characters', async () => {
    await store.updatePage(USER_PAGE_PATH, { body: 'Name: Jane Doe. '.repeat(400) });
    await page('Misc', 'Long Notes', {}, 'Jane Doe said hello.');

    const block = await recall.contextBlock();
    // Content is ~6400 chars, so the block must fill most of the 4000 budget, not stop early.
    expect(block.length).toBeGreaterThan(3500);
    expect(block.length).toBeLessThanOrEqual(4000);
    expect(block).toContain(TRUNCATION_MARKER.trim());
    expect(block.startsWith('## Memory: user profile')).toBe(true);
  });
});

describe('createRecallTools', () => {
  type SearchResult = { ok: true; hits: Array<{ path: string; matchedOn: string; score: number }> } | { ok: false; error: string };
  type SearchExecute = (
    input: { query: string; folder?: string; limit?: number },
    context: unknown,
  ) => Promise<SearchResult>;

  function executeOf(tools: ReturnType<typeof createRecallTools>): SearchExecute {
    return tools.search_memory.execute as unknown as SearchExecute;
  }

  it('returns ranked hits for a query through the one search_memory tool', async () => {
    await page('People', 'Jane Doe', { aliases: ['Janie'] }, 'Jane Doe swims on Tuesdays.');

    const tools = createRecallTools(recall);
    expect(Object.keys(tools)).toEqual(['search_memory']);
    const result = await executeOf(tools)({ query: 'jane doe' }, {});
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]).toMatchObject({ path: 'People/Jane-Doe', matchedOn: 'title', score: 100 });
  });

  it('passes folder and limit through, and defaults the limit to 10', async () => {
    const search = vi.fn(async () => []);
    const tools = createRecallTools({ ...recall, search } as unknown as RecallProvider);

    await executeOf(tools)({ query: 'checkup', folder: 'People', limit: 3 }, {});
    await executeOf(tools)({ query: 'checkup' }, {});

    expect(search).toHaveBeenNthCalledWith(1, 'checkup', { folder: 'People', limit: 3 });
    expect(search).toHaveBeenNthCalledWith(2, 'checkup', { folder: undefined, limit: 10 });
  });

  it('returns a refusal instead of throwing when the search fails', async () => {
    const tools = createRecallTools({
      ...recall,
      search: async () => {
        throw new Error('index unreadable');
      },
    } as unknown as RecallProvider);

    await expect(executeOf(tools)({ query: 'jane' }, {})).resolves.toEqual({
      ok: false,
      error: 'Memory search failed: index unreadable',
    });
  });

  it('rejects an unknown folder as an input validation error', async () => {
    const result: unknown = await executeOf(createRecallTools(recall))({ query: 'jane', folder: 'Nope' }, {});

    expect(isValidationError(result)).toBe(true);
  });
});

describe('KnowledgeBaseRecallProcessor', () => {
  it('is registered as "knowledge-base-recall" and satisfies InputProcessor', () => {
    const processor: InputProcessor = new KnowledgeBaseRecallProcessor({ recall });

    expect(processor.id).toBe('knowledge-base-recall');
  });

  it('installs the context block as one tagged system message and returns the messageList', async () => {
    await store.updatePage(USER_PAGE_PATH, { body: 'Name: Jane Doe' });
    await page('People', 'Jane Doe', { aliases: ['Janie'] });
    const processor = new KnowledgeBaseRecallProcessor({ recall });
    const messageList = new MessageList();
    messageList.addSystem('You are a helpful agent.');

    const result = await processor.processInputStep(stepArgs({ messageList }));

    expect(result).toEqual({ messageList });
    const installed = messageList.getSystemMessages(KB_RECALL_SYSTEM_TAG);
    expect(installed).toHaveLength(1);
    expect(textOf(installed[0]!)).toBe(await recall.contextBlock());
    expect(textOf(installed[0]!)).toContain('Name: Jane Doe');
    // Untagged instructions are untouched.
    expect(messageList.getSystemMessages().map(textOf)).toEqual(['You are a helpful agent.']);
  });

  it('caches the block per request instead of rebuilding it on every step', async () => {
    const { provider, contextBlock } = stubSequence(['block one']);
    const processor = new KnowledgeBaseRecallProcessor({ recall: provider });
    const messageList = new MessageList();
    const state: Record<string, unknown> = {};

    await processor.processInputStep(stepArgs({ messageList, state, steps: [], stepNumber: 0 }));
    await processor.processInputStep(stepArgs({ messageList, state, steps: [], stepNumber: 1 }));
    await processor.processInputStep(stepArgs({ messageList, state, steps: [], stepNumber: 2 }));

    expect(contextBlock).toHaveBeenCalledTimes(1);
    expect(messageList.getSystemMessages(KB_RECALL_SYSTEM_TAG)).toHaveLength(1);
  });

  it('skips the clear/add when the tagged content is already identical', async () => {
    const { provider } = stubSequence(['stable block']);
    const processor = new KnowledgeBaseRecallProcessor({ recall: provider });
    const messageList = new MessageList();
    const state: Record<string, unknown> = {};
    const clear = vi.spyOn(messageList, 'clearSystemMessages');
    const add = vi.spyOn(messageList, 'addSystem');

    await processor.processInputStep(stepArgs({ messageList, state }));
    expect(clear).toHaveBeenCalledTimes(1);
    expect(clear).toHaveBeenLastCalledWith(KB_RECALL_SYSTEM_TAG);
    expect(add).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenLastCalledWith('stable block', KB_RECALL_SYSTEM_TAG);

    clear.mockClear();
    add.mockClear();
    await processor.processInputStep(stepArgs({ messageList, state, stepNumber: 1 }));

    expect(clear).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
    expect(messageList.getSystemMessages(KB_RECALL_SYSTEM_TAG)).toHaveLength(1);
  });

  it('re-reads the block after a step that called remember, then reuses it', async () => {
    const { provider, contextBlock } = stubSequence(['before', 'after']);
    const processor = new KnowledgeBaseRecallProcessor({ recall: provider });
    const messageList = new MessageList();
    const state: Record<string, unknown> = {};
    const steps: Array<Record<string, unknown>> = [];

    await processor.processInputStep(stepArgs({ messageList, state, steps, stepNumber: 0 }));
    expect(textOf(messageList.getSystemMessages(KB_RECALL_SYSTEM_TAG)[0]!)).toBe('before');

    steps.push(rememberStep());
    await processor.processInputStep(stepArgs({ messageList, state, steps, stepNumber: 1 }));
    expect(contextBlock).toHaveBeenCalledTimes(2);
    expect(messageList.getSystemMessages(KB_RECALL_SYSTEM_TAG)).toHaveLength(1);
    expect(textOf(messageList.getSystemMessages(KB_RECALL_SYSTEM_TAG)[0]!)).toBe('after');

    // The same completed remember step must not rebuild the block again.
    await processor.processInputStep(stepArgs({ messageList, state, steps, stepNumber: 2 }));
    expect(contextBlock).toHaveBeenCalledTimes(2);
  });

  it('re-reads when only tool results reported the remember call', async () => {
    const { provider, contextBlock } = stubSequence(['before', 'after']);
    const processor = new KnowledgeBaseRecallProcessor({ recall: provider });
    const messageList = new MessageList();
    const state: Record<string, unknown> = {};

    await processor.processInputStep(stepArgs({ messageList, state, steps: [] }));
    await processor.processInputStep(
      stepArgs({
        messageList,
        state,
        stepNumber: 1,
        steps: [{ toolResults: [{ type: 'tool-result', toolCallId: 'call-1', toolName: 'remember' }] }],
      }),
    );

    expect(contextBlock).toHaveBeenCalledTimes(2);
    expect(textOf(messageList.getSystemMessages(KB_RECALL_SYSTEM_TAG)[0]!)).toBe('after');
  });

  it('does not re-read after a step that called another tool', async () => {
    const { provider, contextBlock } = stubSequence(['block']);
    const processor = new KnowledgeBaseRecallProcessor({ recall: provider });
    const messageList = new MessageList();
    const state: Record<string, unknown> = {};

    await processor.processInputStep(stepArgs({ messageList, state, steps: [] }));
    await processor.processInputStep(stepArgs({ messageList, state, steps: [rememberStep('read_memory')], stepNumber: 1 }));

    expect(contextBlock).toHaveBeenCalledTimes(1);
  });

  it('shows a note saved through remember on the next step', async () => {
    await store.updatePage(USER_PAGE_PATH, { body: 'Name: Jane Doe' });
    const processor = new KnowledgeBaseRecallProcessor({ recall });
    const messageList = new MessageList();
    const state: Record<string, unknown> = {};
    const steps: Array<Record<string, unknown>> = [];

    await processor.processInputStep(stepArgs({ messageList, state, steps }));
    expect(textOf(messageList.getSystemMessages(KB_RECALL_SYSTEM_TAG)[0]!)).not.toContain('peanuts');

    await note('Sam Example is allergic to peanuts.', 'fact', '2026-03-02T10:00:00.000Z', 'n1');
    steps.push(rememberStep());
    await processor.processInputStep(stepArgs({ messageList, state, steps, stepNumber: 1 }));

    const block = textOf(messageList.getSystemMessages(KB_RECALL_SYSTEM_TAG)[0]!);
    expect(block).toContain('## Memory: recently noted, not yet filed');
    expect(block).toContain('- Sam Example is allergic to peanuts.');
  });

  it('forwards maxChars to contextBlock', async () => {
    const contextBlock = vi.fn(async () => 'block');
    const processor = new KnowledgeBaseRecallProcessor({
      recall: stubProvider(contextBlock as unknown as RecallProvider['contextBlock']),
      maxChars: 500,
    });

    await processor.processInputStep(stepArgs());

    expect(contextBlock).toHaveBeenCalledWith({ maxChars: 500 });
  });
});
