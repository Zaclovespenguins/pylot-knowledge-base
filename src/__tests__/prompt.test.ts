import fs from 'node:fs/promises';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createSqliteFeedStorage, type SqliteFeedStorage } from '../feed-db.js';
import { renderDirectoryStructure } from '../folders.js';
import {
  EDITOR_PROMPT_PLACEHOLDERS,
  buildEditorPrompt,
  buildActiveTriageItemsBlock,
  buildIndexBlock,
  buildTriagePrompt,
  buildUnprocessedBlock,
  buildUntriagedBlock,
  loadEditorTemplate,
  loadTriageTemplate,
  renderPrompt,
  renderTemplate,
} from '../prompt.js';
import { createFileSystemPageStore, type FileSystemPageStore } from '../store.js';
import { createSqliteTriageStore, type SqliteTriageStore } from '../triage-store.js';
import type { FeedEvent } from '../types.js';
import { makeTempDir, removeTempDir } from './helpers/temp.js';

/** A feed row for Sam Example, distinct from the fixtures used by the other test files. */
function feedEvent(overrides: Partial<FeedEvent> = {}): FeedEvent {
  return {
    source: 'email',
    sourceid: 'test:sample-0001',
    timestamp: '2026-03-04T08:30:00.000Z',
    title: 'Dentist appointment moved',
    content: 'Sam Example moved his dentist appointment to April 9.',
    from: 'sam.example@example.com',
    ...overrides,
  };
}

/** Strip the ```json fence `formatFeedRows` adds, so a test can compare ids in the text. */
function parseBlock(text: string): { id: string; title: string }[] {
  return JSON.parse(text.replace(/^```json\n/, '').replace(/\n```$/, '')) as { id: string; title: string }[];
}

describe('loadEditorTemplate', () => {
  let dir: string | undefined;

  beforeEach(async () => {
    dir = await makeTempDir('kb-prompt-');
  });

  afterEach(async () => {
    await removeTempDir(dir);
    dir = undefined;
  });

  it('reads the bundled editor template with its three placeholders', async () => {
    const template = await loadEditorTemplate();

    for (const name of EDITOR_PROMPT_PLACEHOLDERS) expect(template).toContain(`{{${name}}}`);
  });

  it('honours an absolute editorPromptPath override', async () => {
    const file = path.join(dir!, 'custom-editor.md');
    await fs.writeFile(file, 'Only {{UNPROCESSED_DATA}} here.', 'utf8');

    await expect(loadEditorTemplate(file)).resolves.toBe('Only {{UNPROCESSED_DATA}} here.');
  });

  it('resolves a relative editorPromptPath from the cwd', async () => {
    const file = path.join(dir!, 'relative-editor.md');
    await fs.writeFile(file, 'Relative template.', 'utf8');

    const relative = path.relative(process.cwd(), file);
    expect(relative.startsWith('..')).toBe(true);
    await expect(loadEditorTemplate(relative)).resolves.toBe('Relative template.');
  });

  it('reports a clear error for a missing override instead of falling back', async () => {
    const file = path.join(dir!, 'missing-editor.md');

    const attempt = loadEditorTemplate(file);
    await expect(attempt).rejects.toThrow(/not found at .*missing-editor\.md/);
    await expect(attempt).rejects.toThrow(/editorPromptPath/);
  });
});

describe('renderPrompt', () => {
  const values = {
    unprocessedData: 'BATCH-FOR-SAM',
    memoryIndex: 'INDEX-ROWS',
    directoryStructure: 'FOLDER-LIST',
  };

  it('replaces every placeholder and leaves none behind', () => {
    const template = [
      '## Source Data',
      '{{UNPROCESSED_DATA}}',
      '## Index',
      '{{MEMORY_INDEX}}',
      '## Folders',
      '{{DIRECTORY_STRUCTURE}}',
    ].join('\n');

    const rendered = renderPrompt(template, values);

    expect(rendered).toContain('BATCH-FOR-SAM');
    expect(rendered).toContain('INDEX-ROWS');
    expect(rendered).toContain('FOLDER-LIST');
    expect(rendered).not.toContain('{{');
  });

  it('throws when the template keeps a placeholder the values do not cover', () => {
    expect(() => renderPrompt('Only {{MEMORY_INDEX}} and {{SOMETHING_ELSE}}.', values)).toThrow(
      /SOMETHING_ELSE/,
    );
  });

  it('throws when a value is missing', () => {
    expect(() =>
      renderPrompt('{{UNPROCESSED_DATA}}', {
        ...values,
        unprocessedData: undefined as unknown as string,
      }),
    ).toThrow(/UNPROCESSED_DATA/);
  });

  it('inserts values literally, without replacement patterns', () => {
    const rendered = renderPrompt('{{UNPROCESSED_DATA}}', {
      ...values,
      unprocessedData: 'cost: $& and $` and $1',
    });

    expect(rendered).toBe('cost: $& and $` and $1');
  });
});

describe('renderTemplate', () => {
  it('throws when a placeholder value is missing', async () => {
    const template = await loadTriageTemplate();

    expect(() => renderTemplate('{{UNTRIAGED_DATA}}', {})).toThrow(/UNTRIAGED_DATA/);
    expect(() => renderTemplate(template, {})).toThrow(/UNTRIAGED_DATA/);
  });
});

describe('buildUnprocessedBlock', () => {
  let storage: SqliteFeedStorage;

  beforeEach(async () => {
    storage = createSqliteFeedStorage(':memory:');
    await storage.init();
  });

  afterEach(async () => {
    await storage.close();
  });

  it('formats the unprocessed rows and returns exactly their ids', async () => {
    const first = await storage.ingestEvent(feedEvent());
    const second = await storage.ingestEvent(
      feedEvent({
        source: 'calendar',
        sourceid: 'test:sample-0002',
        title: 'Lunch with Jane Doe',
        timestamp: '2026-03-05T08:30:00.000Z',
      }),
    );
    // Already handled by an earlier run: never part of a new batch.
    const processed = await storage.ingestEvent(feedEvent({ sourceid: 'test:sample-0003', title: 'Old news' }));
    await storage.markProcessed([processed.id]);

    const block = await buildUnprocessedBlock(storage, { limit: 10 });

    expect(block.ids).toEqual([first.id, second.id]);
    expect(block.text.startsWith('```json\n')).toBe(true);
    expect(parseBlock(block.text).map((row) => row.id)).toEqual(block.ids);
    expect(block.text).toContain('Lunch with Jane Doe');
    expect(block.text).not.toContain('Old news');
  });

  it('returns an empty id list and an empty array block when nothing is pending', async () => {
    const block = await buildUnprocessedBlock(storage, { limit: 10 });

    expect(block.ids).toEqual([]);
    expect(parseBlock(block.text)).toEqual([]);
  });

  it('respects the row limit', async () => {
    // Distinct timestamps keep the feed order deterministic (it sorts by timestamp, then id).
    const first = await storage.ingestEvent(feedEvent({ sourceid: 'test:sample-0010' }));
    await storage.ingestEvent(
      feedEvent({ sourceid: 'test:sample-0011', timestamp: '2026-03-06T08:30:00.000Z' }),
    );

    const block = await buildUnprocessedBlock(storage, { limit: 1 });

    expect(block.ids).toEqual([first.id]);
  });

  it('drops the rows that do not fit the char budget, keeping the earlier ones', async () => {
    await storage.ingestEvent(feedEvent({ sourceid: 'test:sample-0020' }));
    const second = await storage.ingestEvent(
      feedEvent({ sourceid: 'test:sample-0021', timestamp: '2026-03-07T08:30:00.000Z' }),
    );

    const all = await buildUnprocessedBlock(storage, { limit: 10 });
    const oneRow = await buildUnprocessedBlock(storage, { limit: 1 });
    const capped = await buildUnprocessedBlock(storage, { limit: 10, maxChars: oneRow.text.length });

    expect(capped.ids).toEqual([oneRow.ids[0]]);
    expect(capped.text).toBe(oneRow.text);
    expect(capped.ids).not.toContain(second.id);
    expect(all.ids).toHaveLength(2);
  });

  it('always keeps at least one row, even under a tiny budget', async () => {
    const first = await storage.ingestEvent(feedEvent({ sourceid: 'test:sample-0030' }));

    const block = await buildUnprocessedBlock(storage, { limit: 10, maxChars: 1 });

    expect(block.ids).toEqual([first.id]);
    expect(block.text).toContain('Dentist appointment moved');
  });

  it('can restrict the batch to one source', async () => {
    await storage.ingestEvent(feedEvent({ sourceid: 'test:sample-0040' }));
    const note = await storage.ingestEvent(
      feedEvent({ source: 'conversation', sourceid: 'test:sample-0041', title: 'Sam prefers decaf' }),
    );

    const block = await buildUnprocessedBlock(storage, { limit: 10, source: 'conversation' });

    expect(block.ids).toEqual([note.id]);
    expect(block.text).toContain('Sam prefers decaf');
  });
});

describe('buildUntriagedBlock / buildTriagePrompt', () => {
  let storage: SqliteFeedStorage;
  let triageStore: SqliteTriageStore;

  beforeEach(async () => {
    storage = createSqliteFeedStorage(':memory:');
    await storage.init();
    triageStore = createSqliteTriageStore(':memory:');
    await triageStore.init();
  });

  afterEach(async () => {
    await triageStore.close();
    await storage.close();
  });

  it('formats the untriaged rows and returns exactly their ids and rows', async () => {
    const first = await storage.ingestEvent(feedEvent());
    const second = await storage.ingestEvent(
      feedEvent({ source: 'calendar', sourceid: 'test:sample-0101', title: 'Lunch with Jane Doe' }),
    );
    const alreadyTriaged = await storage.ingestEvent(
      feedEvent({ sourceid: 'test:sample-0102', title: 'Handled earlier' }),
    );
    await storage.markTriaged([alreadyTriaged.id]);
    // A processed row that is still untriaged is triage's work, not the editor's.
    const processed = await storage.ingestEvent(
      feedEvent({ sourceid: 'test:sample-0103', title: 'Filed but not triaged' }),
    );
    await storage.markProcessed([processed.id]);

    const block = await buildUntriagedBlock(storage, { limit: 10 });

    expect(block.ids).toHaveLength(3);
    expect(block.ids).toEqual(expect.arrayContaining([first.id, second.id, processed.id]));
    expect(block.rows.map((row) => row.id)).toEqual(block.ids);
    expect(parseBlock(block.text).map((row) => row.id)).toEqual(block.ids);
    expect(block.text).toContain('Lunch with Jane Doe');
    expect(block.text).not.toContain('Handled earlier');
    expect(block.text).not.toContain('is_triaged');
    expect(block.text).not.toContain('triage_attempts');
  });

  it('always keeps at least one row, even under a tiny char budget', async () => {
    const first = await storage.ingestEvent(feedEvent());

    const block = await buildUntriagedBlock(storage, { limit: 10, maxChars: 1 });

    expect(block.ids).toEqual([first.id]);
    expect(block.rows).toHaveLength(1);
    expect(block.text).toContain('Dentist appointment moved');
  });

  it('renders the untriaged rows with no placeholder left', async () => {
    await storage.ingestEvent(feedEvent());
    const block = await buildUntriagedBlock(storage, { limit: 10 });

    const prompt = await buildTriagePrompt({ triageStore }, { untriaged: block });

    expect(prompt).not.toContain('{{');
    expect(prompt).toContain('Dentist appointment moved');
    expect(prompt).toContain('create_triage_item');
    expect(prompt).toContain('(no open items)');
  });

  it('uses the block text verbatim, not a fresh feed read', async () => {
    await storage.ingestEvent(feedEvent());
    const block = await buildUntriagedBlock(storage, { limit: 10 });
    // A second read would now be empty, a reused block is not.
    await storage.markTriaged(block.ids);

    const prompt = await buildTriagePrompt({ triageStore }, { untriaged: block });

    expect(prompt).toContain(block.text);
    expect(prompt).toContain('Dentist appointment moved');
  });
});

describe('buildActiveTriageItemsBlock', () => {
  it('lists only the open items, with the id an edit needs', async () => {
    const triageStore = createSqliteTriageStore(':memory:');
    await triageStore.init();
    try {
      const open = await triageStore.upsert({
        kind: 'reminder',
        title: 'Dentist appointment',
        dueAt: '2026-11-25',
        sourceRowIds: ['row-1'],
      });
      const done = await triageStore.upsert({ kind: 'todo', title: 'Return the parcel', sourceRowIds: ['row-2'] });
      const dismissed = await triageStore.upsert({ kind: 'todo', title: 'Read the newsletter', sourceRowIds: ['row-3'] });
      await triageStore.setStatus(done.id, 'done');
      await triageStore.setStatus(dismissed.id, 'dismissed');

      const block = await buildActiveTriageItemsBlock(triageStore);

      expect(block).toContain(open.id);
      expect(block).toContain('Dentist appointment');
      expect(block).toContain('2026-11-25');
      expect(block).not.toContain(done.id);
      expect(block).not.toContain('Return the parcel');
      expect(block).not.toContain('Read the newsletter');
    } finally {
      await triageStore.close();
    }
  });

  it('renders a plain sentence when nothing is open', async () => {
    const triageStore = createSqliteTriageStore(':memory:');
    await triageStore.init();
    try {
      expect(await buildActiveTriageItemsBlock(triageStore)).toBe('(no open items)');
    } finally {
      await triageStore.close();
    }
  });
});

describe('buildIndexBlock / buildEditorPrompt', () => {
  let storage: SqliteFeedStorage;
  let memoryDir: string;
  let store: FileSystemPageStore;

  beforeEach(async () => {
    storage = createSqliteFeedStorage(':memory:');
    await storage.init();
    memoryDir = await makeTempDir('kb-prompt-store-');
    store = createFileSystemPageStore(memoryDir);
    await store.init();
  });

  afterEach(async () => {
    await storage.close();
    await removeTempDir(memoryDir);
  });

  it('renders "(no pages yet)" for an empty knowledge base', async () => {
    expect(await buildIndexBlock(store)).toContain('(no pages yet)');
  });

  it('renders the same tables the page store injects into the prompt', async () => {
    await store.createPage(
      'People',
      {
        title: 'Jane Doe',
        description: 'Sam Example’s dentist',
        original_source: 'email',
        aliases: ['Jane'],
        email: 'jane.doe@example.com',
        staleness: 2,
        tags: ['health'],
      },
      'Jane Doe is a dentist.',
    );

    const block = await buildIndexBlock(store);

    expect(block).toBe(await store.renderIndexTables());
    expect(block).toContain('[[People/Jane-Doe]]');
    expect(block).toContain('| link | title | aliases |');
  });

  it('assembles the template with the batch, the index, and the folder list', async () => {
    await storage.ingestEvent(feedEvent());
    await store.createPage(
      'People',
      {
        title: 'Jane Doe',
        description: 'Sam Example’s dentist',
        original_source: 'email',
        aliases: [],
        staleness: 2,
        tags: [],
      },
      'Body.',
    );

    const prompt = await buildEditorPrompt({ storage, store }, { limit: 10, maxChars: 10_000 });

    expect(prompt).not.toContain('{{');
    expect(prompt).toContain('Dentist appointment moved');
    expect(prompt).toContain('sam.example@example.com');
    expect(prompt).toContain('[[People/Jane-Doe]]');
    expect(prompt).toContain(renderDirectoryStructure());
    expect(prompt).toContain('- People/ —');
  });

  it('uses a pre-built block instead of reading the feed again', async () => {
    await storage.ingestEvent(feedEvent());

    const block = await buildUnprocessedBlock(storage, { limit: 10 });
    // Mark the row processed: a second read would now be empty, a reused block is not.
    await storage.markProcessed(block.ids);

    const prompt = await buildEditorPrompt({ storage, store }, { limit: 10, unprocessed: block });

    expect(prompt).toContain('Dentist appointment moved');
    expect(prompt).toContain(block.text);
  });

  it('honours a custom template path', async () => {
    const file = path.join(memoryDir, 'custom.md');
    await fs.writeFile(file, 'CUSTOM {{UNPROCESSED_DATA}}|{{DIRECTORY_STRUCTURE}}', 'utf8');
    await storage.ingestEvent(feedEvent());

    const prompt = await buildEditorPrompt(
      { storage, store, templatePath: file },
      { limit: 10, maxChars: 10_000 },
    );

    expect(prompt.startsWith('CUSTOM ```json')).toBe(true);
    expect(prompt.endsWith(`|${renderDirectoryStructure()}`)).toBe(true);
  });
});
