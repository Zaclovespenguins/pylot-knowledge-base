import fs from 'node:fs/promises';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadKnowledgeBaseConfig, type KnowledgeBaseConfig } from '../config.js';
import { createSqliteFeedStorage, type SqliteFeedStorage } from '../feed-db.js';
import { createKnowledgeBase, KB_AGENT_INSTRUCTIONS, type KnowledgeBase } from '../index.js';
import { USER_PAGE_PATH, createFileSystemPageStore, type FileSystemPageStore } from '../store.js';
import { createSqliteTriageStore } from '../triage-store.js';
import { makeTempDir, removeTempDir } from './helpers/temp.js';

const EDITOR_TOOLS = [
  'add_related_link',
  'append_memory_entry',
  'append_memory_log',
  'edit_memory_metadata',
  'read_memory',
  'write_general_memory',
];

const TODO_TOOLS = ['complete_todo', 'create_todo', 'dismiss_todo', 'list_todos'];
const MODULE_TOOLS = [...EDITOR_TOOLS, 'remember', 'search_memory', 'create_triage_item', 'edit_item', ...TODO_TOOLS];
const MAIN_AGENT_TOOLS = ['read_memory', 'remember', 'search_memory', ...TODO_TOOLS];

/** Config from defaults plus overrides; `env: {}` keeps the developer's shell out of the test. */
function config(overrides: Partial<KnowledgeBaseConfig> = {}): KnowledgeBaseConfig {
  return loadKnowledgeBaseConfig({ env: {}, model: { id: 'test/model' }, ...overrides });
}

describe('createKnowledgeBase', () => {
  let memoryDir: string;

  beforeEach(async () => {
    memoryDir = await makeTempDir('kb-module-');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await removeTempDir(memoryDir);
  });

  describe('disabled', () => {
    let knowledgeBase: KnowledgeBase;
    let feedDbPath: string;

    beforeEach(() => {
      feedDbPath = path.join(memoryDir, 'memory-feed.db');
      knowledgeBase = createKnowledgeBase(config({ enabled: false, memoryDir, feedDb: `file:${feedDbPath}` }));
    });

    it('registers nothing', () => {
      expect(knowledgeBase.enabled).toBe(false);
      expect(knowledgeBase.agents).toEqual({});
      expect(knowledgeBase.workflows).toEqual({});
      expect(knowledgeBase.tools).toEqual({});
      expect(knowledgeBase.mainAgent).toEqual({ tools: {}, inputProcessors: [], instructions: '' });
    });

    it('answers recall calls with empty values', async () => {
      const { recall } = knowledgeBase;

      await expect(recall.profile()).resolves.toBe('');
      await expect(recall.index()).resolves.toBe('');
      await expect(recall.search('Jane Doe')).resolves.toEqual([]);
      await expect(recall.read(USER_PAGE_PATH)).resolves.toBeNull();
      await expect(recall.pendingNotes()).resolves.toEqual([]);
      await expect(recall.contextBlock()).resolves.toBe('');
    });

    it('skips both pipelines with the disabled reason and makes start/stop no-ops', async () => {
      await expect(knowledgeBase.runMemoryPipeline('manual')).resolves.toEqual({
        status: 'skipped',
        processed: 0,
        reason: 'disabled',
      });
      await expect(knowledgeBase.runTriagePipeline('manual')).resolves.toEqual({
        status: 'skipped',
        triaged: 0,
        reason: 'disabled',
      });
      await expect(knowledgeBase.start()).resolves.toBeUndefined();
      await expect(knowledgeBase.stop()).resolves.toBeUndefined();
    });

    it('creates no files and no database', async () => {
      await knowledgeBase.start();
      await knowledgeBase.runMemoryPipeline('manual');
      await knowledgeBase.stop();

      expect(await fs.readdir(memoryDir)).toEqual([]);
      await expect(fs.access(feedDbPath)).rejects.toThrow();
    });
  });

  describe('enabled', () => {
    let storage: SqliteFeedStorage;
    let store: FileSystemPageStore;
    let knowledgeBase: KnowledgeBase;

    beforeEach(() => {
      storage = createSqliteFeedStorage(':memory:');
      store = createFileSystemPageStore(memoryDir);
      knowledgeBase = createKnowledgeBase(
        config({ memoryDir, storage, store, feedDb: `file:${path.join(memoryDir, 'memory-feed.db')}` }),
      );
    });

    afterEach(async () => {
      await knowledgeBase.stop();
    });

    it('initializes storage and the page tree once, no matter how often start() is called', async () => {
      const storageInit = vi.spyOn(storage, 'init');
      const storeInit = vi.spyOn(store, 'init');

      await knowledgeBase.start();
      await knowledgeBase.start();

      expect(storageInit).toHaveBeenCalledTimes(1);
      expect(storeInit).toHaveBeenCalledTimes(1);
      // store.init() writes the folder tree and the root pages.
      expect(await store.readPage(USER_PAGE_PATH)).not.toBeNull();
    });

    it('registers the editor and triage agents, both pipeline workflows, and the module tools', async () => {
      await knowledgeBase.start();

      expect(knowledgeBase.enabled).toBe(true);
      expect(knowledgeBase.agents.memoryEditor?.id).toBe('memory-editor');
      expect(knowledgeBase.agents.triageAgent?.id).toBe('triage-agent');
      expect(Object.keys(knowledgeBase.workflows).sort()).toEqual(['memoryPipeline', 'triagePipeline']);

      expect(Object.keys(knowledgeBase.tools).sort()).toEqual(MODULE_TOOLS.sort());
      for (const id of MODULE_TOOLS) {
        expect((knowledgeBase.tools[id] as { id?: string } | undefined)?.id).toBe(id);
      }
    });

    it('gives the main agent only the read, search, remember, and todo tools, plus the recall processor', async () => {
      await knowledgeBase.start();

      // The triage tools (create_triage_item, edit_item) are deliberately absent from the main agent.
      expect(Object.keys(knowledgeBase.mainAgent.tools).sort()).toEqual([...MAIN_AGENT_TOOLS].sort());
      expect(knowledgeBase.mainAgent.inputProcessors).toHaveLength(1);
      expect(knowledgeBase.mainAgent.inputProcessors[0]?.id).toBe('knowledge-base-recall');
      expect(knowledgeBase.mainAgent.instructions).toBe(KB_AGENT_INSTRUCTIONS);
    });

    it('initialises the triage store on start(), so an item can be written', async () => {
      await knowledgeBase.start();

      const create = knowledgeBase.tools.create_triage_item as unknown as {
        execute: (
          input: { kind: 'todo'; title: string; source_row_ids: string[] },
          context: Record<string, never>,
        ) => Promise<{ ok: boolean; id?: string }>;
      };
      const output = await create.execute(
        { kind: 'todo', title: 'Call the dentist', source_row_ids: ['row-1'] },
        {},
      );

      expect(output.ok).toBe(true);
      const reader = createSqliteTriageStore(`file:${path.join(memoryDir, 'memory-feed.db')}`);
      try {
        // No init() here: the table must already exist from knowledgeBase.start().
        const items = await reader.list();
        expect(items.map((item) => item.title)).toEqual(['Call the dentist']);
        expect(items[0]?.id).toBe(output.id);
      } finally {
        await reader.close();
      }
    });

    it('reports an empty triage pass as skipped without touching the pages', async () => {
      await knowledgeBase.start();
      const rebuildIndex = vi.spyOn(store, 'rebuildIndex');

      const result = await knowledgeBase.runTriagePipeline('manual');

      expect(result).toEqual({ status: 'skipped', triaged: 0, reason: 'no-rows' });
      expect(rebuildIndex).not.toHaveBeenCalled();
    });

    it('exposes a recall provider backed by the page store', async () => {
      await knowledgeBase.start();
      await store.createPage(
        'People',
        {
          title: 'Jane Doe',
          description: "Sam Example's dentist",
          original_source: 'conversation',
          aliases: ['Jane'],
          staleness: 2,
          tags: ['health'],
          email: 'jane.doe@example.com',
        },
        'Jane Doe prefers morning appointments.',
      );

      const hits = await knowledgeBase.recall.search('Jane Doe');
      expect(hits.map((hit) => hit.path)).toEqual(['People/Jane-Doe']);
      await expect(knowledgeBase.recall.read('People/Jane-Doe')).resolves.toMatchObject({
        frontmatter: { title: 'Jane Doe' },
      });
    });

    it('runs the pipeline through the module and reports the empty feed as skipped', async () => {
      await knowledgeBase.start();
      const getUnprocessed = vi.spyOn(storage, 'getUnprocessed');
      const rebuildIndex = vi.spyOn(store, 'rebuildIndex');

      const result = await knowledgeBase.runMemoryPipeline('manual');

      expect(getUnprocessed).toHaveBeenCalled();
      expect(rebuildIndex).toHaveBeenCalled();
      expect(result).toMatchObject({ status: 'skipped', processed: 0, reason: 'no-rows' });
    });

    it('closes the feed database on stop()', async () => {
      await knowledgeBase.start();
      const close = vi.spyOn(storage, 'close');

      await knowledgeBase.stop();

      expect(close).toHaveBeenCalledTimes(1);
    });
  });
});
