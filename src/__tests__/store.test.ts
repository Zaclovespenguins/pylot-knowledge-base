import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { PageExistsError, PageNotFoundError, PathSafetyError } from '../errors.js';
import { FOLDER_NAMES, MEMORY_FOLDERS, renderDirectoryStructure } from '../folders.js';
import { parsePage } from '../frontmatter.js';
import {
  createFileSystemPageStore,
  extractLinks,
  type FileSystemPageStore,
  normalizePagePath,
  verifyBacklinks,
} from '../store.js';
import type { NewPageInput } from '../types.js';

let dir: string;
let store: FileSystemPageStore;
let clock: Date;

function input(title: string, overrides: Partial<NewPageInput> = {}): NewPageInput {
  return {
    title,
    description: `About ${title}`,
    original_source: 'email',
    aliases: [],
    staleness: 3,
    tags: [],
    ...overrides,
  };
}

async function tempFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true });
  return entries.filter((entry) => entry.endsWith('.tmp'));
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'kb-'));
  clock = new Date('2026-01-02T03:04:05.678Z');
  store = createFileSystemPageStore(dir, { now: () => clock });
  await store.init();
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('folders', () => {
  it('exposes the flat folder list as a z.enum-compatible tuple', () => {
    expect(FOLDER_NAMES).toEqual(MEMORY_FOLDERS.map((folder) => folder.name));
    const folderEnum = z.enum(FOLDER_NAMES);
    expect(folderEnum.parse('People')).toBe('People');
    expect(folderEnum.safeParse('people').success).toBe(false);
  });

  it('renders one line per folder', () => {
    const lines = renderDirectoryStructure().split('\n');
    expect(lines).toHaveLength(MEMORY_FOLDERS.length);
    MEMORY_FOLDERS.forEach((folder, i) => {
      expect(lines[i]).toMatch(new RegExp(`^- ${folder.name}/ — .+$`));
    });
  });
});

describe('init', () => {
  it('creates every folder and the root files', async () => {
    const entries = (await readdir(dir)).sort();
    expect(entries).toEqual([...FOLDER_NAMES, 'USER.md', '_index.md', '_log.md'].sort());

    const user = parsePage(await readFile(path.join(dir, 'USER.md'), 'utf8'));
    expect(user.frontmatter).toEqual({
      title: 'User Profile',
      description: 'Core identity and personal details about the user',
      created: '2026-01-02T03:04:05Z',
      updated: '2026-01-02T03:04:05Z',
      slug: 'USER',
      original_source: 'template',
      aliases: [],
      staleness: 3,
      tags: ['identity', 'profile'],
    });
    expect(user.body).toContain('## Identity');
    expect(user.body).toContain('- Pronouns:');
    expect(await readFile(path.join(dir, '_log.md'), 'utf8')).toBe('# Memory Log\n\n');
    expect(await readFile(path.join(dir, '_index.md'), 'utf8')).toBe(
      '# Memory Index\n\nGenerated automatically after every memory run. Do not edit.\n\n(no pages yet)\n',
    );
  });

  it('is idempotent and never overwrites existing root files', async () => {
    await store.updatePage('USER', { body: '- Prefers tea\n' });
    await store.appendLog('first run');
    await store.init();
    expect((await store.readPage('USER'))?.body).toBe('- Prefers tea\n');
    expect(await readFile(path.join(dir, '_log.md'), 'utf8')).toContain('first run');
  });
});

describe('path safety and normalization', () => {
  it.each([
    '../etc/passwd',
    'People/../../outside',
    'People/./Jane-Doe',
    '/etc/passwd',
    'C:/Users/Jane',
    'People\\Jane-Doe',
    'People//Jane-Doe',
    'Unknown/Jane-Doe',
    'People',
    'People/Sub/Jane-Doe',
    '_index',
    'memory/_index.md',
    '_log',
    'People/_index',
    '',
    '[[ ]]',
    'People/Jane|Doe',
  ])('rejects %j', async (unsafe) => {
    await expect(store.readPage(unsafe)).rejects.toThrow(PathSafetyError);
    expect(() => normalizePagePath(unsafe)).toThrow(PathSafetyError);
  });

  it.each([
    ['People/Jane-Doe', 'People/Jane-Doe'],
    ['memory/People/Jane-Doe.md', 'People/Jane-Doe'],
    ['[[People/Jane-Doe]]', 'People/Jane-Doe'],
    ['[[People/Jane-Doe|Jane]]', 'People/Jane-Doe'],
    ['  [[memory/People/Jane-Doe.md]]  ', 'People/Jane-Doe'],
    ['people/Jane-Doe', 'People/Jane-Doe'],
    ['USER', 'USER'],
    ['memory/USER.md', 'USER'],
    ['[[USER]]', 'USER'],
  ])('normalizes %j to %j', (raw, normalized) => {
    expect(normalizePagePath(raw)).toBe(normalized);
  });

  it('reads a page through any accepted form and returns the canonical path', async () => {
    await store.createPage('People', input('Jane Doe'), 'Body\n');
    for (const form of ['memory/People/Jane-Doe.md', '[[People/Jane-Doe]]', 'people/jane-doe']) {
      expect((await store.readPage(form))?.path).toBe('People/Jane-Doe');
      expect(await store.pageExists(form)).toBe(true);
    }
    expect(await store.readPage('People/Nobody')).toBeNull();
    expect(await store.pageExists('People/Nobody')).toBe(false);
  });

  it('rejects unknown folders on create and list', async () => {
    await expect(store.createPage('Pets', input('Rex'), '')).rejects.toThrow(PathSafetyError);
    await expect(store.listPages('Pets')).rejects.toThrow(PathSafetyError);
  });
});

describe('USER page', () => {
  it('is readable and updatable but not listed or matched as an entity', async () => {
    const user = await store.readPage('USER');
    expect(user?.path).toBe('USER');
    expect(user?.body).toContain('## Identity');

    clock = new Date('2026-02-03T04:05:06Z');
    const updated = await store.updatePage('USER', { body: '- Prefers tea\n', aliases: ['Me'] });
    expect(updated.frontmatter.updated).toBe('2026-02-03T04:05:06Z');
    expect(updated.frontmatter.created).toBe('2026-01-02T03:04:05Z');
    expect((await store.readPage('[[USER]]'))?.body).toBe('- Prefers tea\n');

    expect(await store.listPages()).toEqual([]);
    expect(await store.resolveEntity({ title: 'User Profile' })).toBeNull();
    expect(await store.resolveEntity({ aliases: ['me'] })).toBeNull();
  });
});

describe('createPage', () => {
  it('writes a page with derived slug and second-precision timestamps', async () => {
    const page = await store.createPage(
      'People',
      input('Jane Doe', { aliases: ['Jane', 'JD'], email: 'jane.doe@example.com', tags: ['friend'] }),
      '# Jane Doe\n',
    );
    expect(page.path).toBe('People/Jane-Doe');
    expect(page.frontmatter).toMatchObject({
      slug: 'Jane-Doe',
      created: '2026-01-02T03:04:05Z',
      updated: '2026-01-02T03:04:05Z',
      email: 'jane.doe@example.com',
    });
    const onDisk = parsePage(await readFile(path.join(dir, 'People', 'Jane-Doe.md'), 'utf8'));
    expect(onDisk).toEqual({ frontmatter: page.frontmatter, body: '# Jane Doe\n' });
    expect(await store.readPage('People/Jane-Doe')).toEqual(page);
  });

  it('accepts a folder name in any case', async () => {
    const page = await store.createPage('people', input('Sam Example'), '');
    expect(page.path).toBe('People/Sam-Example');
  });

  it('rejects invalid frontmatter such as out-of-range staleness', async () => {
    await expect(store.createPage('People', input('Jane Doe', { staleness: 11 }), '')).rejects.toThrow(/staleness/);
    expect(await readdir(path.join(dir, 'People'))).toEqual([]);
  });

  describe('duplicate refusal', () => {
    beforeEach(async () => {
      await store.createPage(
        'People',
        input('Jane Doe', { aliases: ['Jane', 'JD'], email: 'jane.doe@example.com' }),
        '',
      );
      await store.createPage('People', input('Sam Example', { aliases: ['sam@example.com'] }), '');
    });

    it.each([
      ['same slug', 'People', input('Jane-Doe'), 'People/Jane-Doe'],
      ['same slug, different case', 'People', input('jane-doe!'), 'People/Jane-Doe'],
      ['title', 'Work', input('  JANE DOE  '), 'People/Jane-Doe'],
      ['title matching an alias', 'Work', input('Jane'), 'People/Jane-Doe'],
      ['alias', 'Work', input('Janie', { aliases: ['jd'] }), 'People/Jane-Doe'],
      ['email', 'Work', input('Someone Else', { email: ' JANE.DOE@example.com ' }), 'People/Jane-Doe'],
      ['email matching a page alias', 'Work', input('S. Example', { email: 'sam@example.com' }), 'People/Sam-Example'],
    ])('refuses by %s', async (_label, folder, newPage, existingPath) => {
      const error = await store.createPage(folder, newPage, '').catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(PageExistsError);
      expect((error as PageExistsError).existingPath).toBe(existingPath);
    });

    it('writes nothing when refusing', async () => {
      await expect(store.createPage('Work', input('Jane'), '')).rejects.toThrow(PageExistsError);
      expect(await readdir(path.join(dir, 'Work'))).toEqual([]);
      expect(await tempFiles(dir)).toEqual([]);
    });

    it('allows an unrelated page', async () => {
      const page = await store.createPage('Work', input('Jane Doe Project Kickoff'), '');
      expect(page.path).toBe('Work/Jane-Doe-Project-Kickoff');
    });
  });
});

describe('resolveEntity', () => {
  it('returns the first match by sorted path and null for an empty query', async () => {
    await store.createPage('Work', input('Sam Example Co', { aliases: ['Sam'] }), '');
    // Bypass the create-time refusal to set up an ambiguous alias on purpose.
    await store.createPage('People', input('Sam Example'), '');
    await store.updatePage('People/Sam-Example', { aliases: ['Sam'] });

    expect((await store.resolveEntity({ aliases: ['sam'] }))?.path).toBe('People/Sam-Example');
    expect(await store.resolveEntity({})).toBeNull();
    expect(await store.resolveEntity({ title: '  ', aliases: [''], email: '' })).toBeNull();
    expect(await store.resolveEntity({ title: 'Nobody' })).toBeNull();
  });
});

describe('updatePage', () => {
  it('bumps updated and never changes slug or created', async () => {
    await store.createPage('People', input('Jane Doe', { email: 'jane.doe@example.com' }), 'Old\n');
    clock = new Date('2026-05-06T07:08:09.999Z');
    const page = await store.updatePage('[[People/Jane-Doe]]', {
      title: 'Jane Q. Doe',
      description: 'Updated description',
      tags: ['friend'],
      staleness: 5,
      email: '',
      body: 'New\n',
    });
    expect(page.path).toBe('People/Jane-Doe');
    expect(page.frontmatter).toMatchObject({
      title: 'Jane Q. Doe',
      slug: 'Jane-Doe',
      created: '2026-01-02T03:04:05Z',
      updated: '2026-05-06T07:08:09Z',
      staleness: 5,
      tags: ['friend'],
    });
    expect(page.frontmatter.email).toBeUndefined();
    expect(await readFile(path.join(dir, 'People', 'Jane-Doe.md'), 'utf8')).not.toContain('email:');
    expect(await store.readPage('People/Jane-Doe')).toEqual(page);
  });

  it('keeps the body when the patch has none', async () => {
    await store.createPage('People', input('Jane Doe'), 'Keep me\n');
    const page = await store.updatePage('People/Jane-Doe', { aliases: ['Jane'] });
    expect(page.body).toBe('Keep me\n');
    expect(page.frontmatter.aliases).toEqual(['Jane']);
  });

  it('throws PageNotFoundError for a missing page and rejects invalid values', async () => {
    await expect(store.updatePage('People/Nobody', { body: 'x' })).rejects.toThrow(PageNotFoundError);
    await store.createPage('People', input('Jane Doe'), '');
    await expect(store.updatePage('People/Jane-Doe', { staleness: -1 })).rejects.toThrow(/staleness/);
  });
});

describe('listPages', () => {
  it('lists folder pages sorted by path, skipping root, hidden, temp, and broken files', async () => {
    await store.createPage('Work', input('Project Kickoff'), '');
    await store.createPage('People', input('Sam Example'), '');
    await store.createPage('People', input('Jane Doe'), '');
    await writeFile(path.join(dir, 'People', '.Jane-Doe.md.abc.tmp'), 'partial');
    await writeFile(path.join(dir, 'People', 'notes.txt'), 'not a page');
    await writeFile(path.join(dir, 'People', 'Broken.md'), 'no frontmatter');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect((await store.listPages()).map((page) => page.path)).toEqual([
      'People/Jane-Doe',
      'People/Sam-Example',
      'Work/Project-Kickoff',
    ]);
    expect((await store.listPages('People')).map((page) => page.path)).toEqual(['People/Jane-Doe', 'People/Sam-Example']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('People/Broken'));
    warn.mockRestore();
  });

  it('returns [] when the memory dir has not been initialized', async () => {
    const empty = createFileSystemPageStore(path.join(dir, 'missing'));
    expect(await empty.listPages()).toEqual([]);
    expect(await empty.readPage('People/Jane-Doe')).toBeNull();
  });
});

describe('index', () => {
  async function seedFixture(): Promise<void> {
    await store.createPage('Shopping', input('Streaming Service', { aliases: ['TV plan'] }), '');
    await store.createPage('People', input('Sam Example', { aliases: ['Sam', 'S | E', 'Line\nBreak'] }), '');
    await store.createPage('People', input('Jane Doe', { aliases: ['Jane', 'JD'] }), '');
    await store.createPage('People', input('alex Example', { aliases: ['Alex'] }), '');
    await store.createPage('Conversations', input('Planning Call'), '');
  }

  it('renders "(no pages yet)" when empty', async () => {
    expect(await store.renderIndexTables()).toBe('(no pages yet)');
  });

  it('renders tables in folder order, sorted by title, with escaped cells', async () => {
    await seedFixture();
    expect(await store.renderIndexTables()).toBe(
      [
        '### Conversations',
        '',
        '| link | title | aliases |',
        '|------|-------|---------|',
        '| [[Conversations/Planning-Call]] | Planning Call |  |',
        '',
        '### People',
        '',
        '| link | title | aliases |',
        '|------|-------|---------|',
        '| [[People/alex-Example]] | alex Example | Alex |',
        '| [[People/Jane-Doe]] | Jane Doe | Jane, JD |',
        '| [[People/Sam-Example]] | Sam Example | Sam, S \\| E, Line Break |',
        '',
        '### Shopping',
        '',
        '| link | title | aliases |',
        '|------|-------|---------|',
        '| [[Shopping/Streaming-Service]] | Streaming Service | TV plan |',
      ].join('\n'),
    );
  });

  it('rebuildIndex writes the header plus tables and leaves no temp files', async () => {
    await seedFixture();
    await store.rebuildIndex();
    const text = await readFile(path.join(dir, '_index.md'), 'utf8');
    expect(text).toBe(
      `# Memory Index\n\nGenerated automatically after every memory run. Do not edit.\n\n${await store.renderIndexTables()}\n`,
    );
    expect(await tempFiles(dir)).toEqual([]);
  });

  it('removes its temp file when the final rename fails', async () => {
    await rm(path.join(dir, '_index.md'));
    await mkdir(path.join(dir, '_index.md', 'blocker'), { recursive: true });
    await expect(store.rebuildIndex()).rejects.toThrow();
    expect(await tempFiles(dir)).toEqual([]);
  });
});

describe('appendLog', () => {
  it('appends "- YYYY-MM-DD: line" with the UTC date and collapsed newlines', async () => {
    await store.appendLog('Created [[People/Jane-Doe]]\n  from an email', new Date('2026-03-04T23:30:00-05:00'));
    await store.appendLog('Second entry');
    expect(await readFile(path.join(dir, '_log.md'), 'utf8')).toBe(
      '# Memory Log\n\n- 2026-03-05: Created [[People/Jane-Doe]] from an email\n- 2026-01-02: Second entry\n',
    );
  });

  it('recreates a missing log and adds a newline when the file lacks one', async () => {
    await rm(path.join(dir, '_log.md'));
    await store.appendLog('After delete');
    expect(await readFile(path.join(dir, '_log.md'), 'utf8')).toBe('# Memory Log\n\n- 2026-01-02: After delete\n');

    await writeFile(path.join(dir, '_log.md'), '# Memory Log\n\n- 2026-01-01: hand edit');
    await store.appendLog('Next');
    expect(await readFile(path.join(dir, '_log.md'), 'utf8')).toBe(
      '# Memory Log\n\n- 2026-01-01: hand edit\n- 2026-01-02: Next\n',
    );
  });
});

describe('links', () => {
  it('extractLinks returns unique targets without alias or heading parts', () => {
    const body =
      'See [[People/Jane-Doe]], [[Work/Project-Kickoff|the project]], [[People/Jane-Doe]], [[USER]], and [[People/Sam-Example#Notes]]. Not [this] or [[]].';
    expect(extractLinks(body)).toEqual(['People/Jane-Doe', 'Work/Project-Kickoff', 'USER', 'People/Sam-Example']);
  });

  it('verifyBacklinks reports one-directional links only', async () => {
    await store.createPage(
      'People',
      input('Jane Doe'),
      '## Related\n- [[People/Sam-Example]] — friend\n- [[People/alex-Example]] — coworker\n- [[People/Jane-Doe]] — self\n- [[People/Nobody]] — dangling\n',
    );
    await store.createPage('People', input('Sam Example'), '## Related\n- [[memory/People/Jane-Doe.md]] — friend\n');
    await store.createPage('People', input('alex Example'), 'No links here.\n');
    await store.updatePage('USER', { body: '- Best friend: [[People/Jane-Doe]]\n' });

    expect(await verifyBacklinks(store)).toEqual([
      { from: 'USER', to: 'People/Jane-Doe' },
      { from: 'People/Jane-Doe', to: 'People/alex-Example' },
    ]);
  });
});
