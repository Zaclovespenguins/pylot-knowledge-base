import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';

import { PageExistsError, PageNotFoundError, PathSafetyError } from './errors.js';
import { FOLDER_NAMES, MEMORY_FOLDERS, type MemoryFolder } from './folders.js';
import { formatTimestamp, parsePage, serializePage, slugify, validateFrontmatter } from './frontmatter.js';
import { USER_TEMPLATE } from './prompts/templates.generated.js';
import type { EntityQuery, NewPageInput, Page, PageFrontmatter, PagePatch, PageStore } from './types.js';

/** Link target of the user profile, the only root-level page. */
export const USER_PAGE_PATH = 'USER';

const LOG_FILE = '_log.md';
const INDEX_FILE = '_index.md';
const LOG_HEADER = '# Memory Log\n\n';
const INDEX_HEADER = '# Memory Index\n\nGenerated automatically after every memory run. Do not edit.\n\n';
const NO_PAGES = '(no pages yet)';
const RESERVED_NAME = /^_(index|log)$/i;

const FOLDER_BY_LOWER = new Map<string, MemoryFolder>(FOLDER_NAMES.map((name) => [name.toLowerCase(), name]));
const titleCollator = new Intl.Collator('en', { sensitivity: 'accent' });

function isNotFound(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalFolder(name: string): MemoryFolder | undefined {
  return FOLDER_BY_LOWER.get(name.trim().replace(/\/+$/, '').toLowerCase());
}

/**
 * Normalize a page path or link target to `Folder/Slug` (or `USER`). Accepts a leading
 * `memory/`, a trailing `.md`, and surrounding `[[ ]]` (with optional `#heading`/`|alias`).
 * Folder names are matched case-insensitively. Throws `PathSafetyError` for anything else.
 */
export function normalizePagePath(input: string): string {
  function fail(reason: string): never {
    throw new PathSafetyError(input, reason);
  }

  let value = input.trim();
  if (value.startsWith('[[') && value.endsWith(']]')) {
    value = value.slice(2, -2).split('|')[0].split('#')[0].trim();
  }
  if (!value) fail('the path is empty');
  if (value.includes('\\')) fail('backslashes are not allowed');
  if (/[\u0000-\u001f\u007f]/.test(value)) fail('control characters are not allowed');
  if (/[[\]|#]/.test(value)) fail('brackets, "|" and "#" are not allowed in a page path');
  if (isAbsolute(value) || /^[a-z]:/i.test(value)) fail('absolute paths are not allowed');

  value = value.replace(/^memory\//i, '').replace(/\.md$/i, '');
  if (value.toUpperCase() === USER_PAGE_PATH) return USER_PAGE_PATH;

  const segments = value.split('/');
  if (segments.some((segment) => segment === '')) fail('empty path segments are not allowed');
  if (segments.some((segment) => segment === '.' || segment === '..')) fail('"." and ".." are not allowed');
  if (segments.some((segment) => RESERVED_NAME.test(segment))) fail('_index.md and _log.md are generated files');
  if (segments.length !== 2) fail('expected Folder/Slug (or USER)');

  const folder = canonicalFolder(segments[0]);
  if (!folder) fail(`unknown folder "${segments[0]}"; expected one of ${FOLDER_NAMES.join(', ')}`);
  return `${folder}/${segments[1]}`;
}

/** Write via a temp file in the same directory, then rename over the target. */
async function writeFileAtomic(file: string, content: string): Promise<void> {
  const temp = join(dirname(file), `.${basename(file)}.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, content, { encoding: 'utf8', flag: 'wx' });
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** Collapse line breaks (and the whitespace around them) to one space. */
function singleLine(value: string): string {
  return value.replace(/\s*[\r\n]+\s*/g, ' ').trim();
}

function tableCell(value: string): string {
  return singleLine(value).replace(/\|/g, '\\|');
}

function entityKeys(values: Array<string | undefined>): string[] {
  return values.map((value) => value?.trim().toLowerCase() ?? '').filter((value) => value.length > 0);
}

function isPageFileName(name: string): boolean {
  return name.toLowerCase().endsWith('.md') && !name.startsWith('.') && !name.startsWith('_');
}

/** The bundled starter profile, with both timestamps set to `now`; validated by the parse. */
function userProfileFromTemplate(now: string): string {
  const filled = USER_TEMPLATE.replaceAll('{{CREATED}}', now).replaceAll('{{UPDATED}}', now);
  const { frontmatter, body } = parsePage(filled, 'user-template');
  return serializePage({ ...frontmatter, slug: USER_PAGE_PATH }, body);
}

const STARTER_BODY = parsePage(USER_TEMPLATE.replaceAll('{{CREATED}}', '1970-01-01T00:00:00Z').replaceAll('{{UPDATED}}', '1970-01-01T00:00:00Z')).body;

/** True while USER.md still holds the untouched template, so recall can skip injecting empty headings. */
export function isStarterProfile(body: string): boolean {
  return body.trim() === STARTER_BODY.trim();
}

export interface FileSystemPageStoreOptions {
  /** Clock for `created`/`updated` and log dates; defaults to the system clock. */
  now?: () => Date;
}

/** Markdown pages with YAML frontmatter under `<memoryDir>/<Folder>/<Slug>.md`, plus root `USER.md`. */
export class FileSystemPageStore implements PageStore {
  /** Absolute memory dir. */
  readonly root: string;
  private readonly now: () => Date;

  constructor(memoryDir: string, options: FileSystemPageStoreOptions = {}) {
    this.root = resolve(memoryDir);
    this.now = options.now ?? (() => new Date());
  }

  async init(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    await Promise.all(FOLDER_NAMES.map((name) => mkdir(join(this.root, name), { recursive: true })));

    if (!(await this.findFile(this.root, `${USER_PAGE_PATH}.md`))) {
      const now = formatTimestamp(this.now());
      await writeFileAtomic(join(this.root, `${USER_PAGE_PATH}.md`), userProfileFromTemplate(now));
    }
    if (!(await this.findFile(this.root, LOG_FILE))) {
      await writeFileAtomic(join(this.root, LOG_FILE), LOG_HEADER);
    }
    if (!(await this.findFile(this.root, INDEX_FILE))) {
      await this.rebuildIndex();
    }
  }

  async readPage(path: string): Promise<Page | null> {
    return (await this.load(normalizePagePath(path)))?.page ?? null;
  }

  async pageExists(path: string): Promise<boolean> {
    return (await this.locate(normalizePagePath(path))) !== null;
  }

  async createPage(folder: string, input: NewPageInput, body: string): Promise<Page> {
    const folderName = this.requireFolder(folder);
    const slug = slugify(input.title);
    const path = normalizePagePath(`${folderName}/${slug}`);
    const now = formatTimestamp(this.now());
    const frontmatter = validateFrontmatter({ ...input, created: now, updated: now, slug }, path);

    const taken = await this.locate(path);
    if (taken) throw new PageExistsError(taken.path);
    const match = await this.resolveEntity({
      title: frontmatter.title,
      aliases: frontmatter.aliases,
      email: frontmatter.email,
    });
    if (match) throw new PageExistsError(match.path);

    await mkdir(join(this.root, folderName), { recursive: true });
    await writeFileAtomic(this.fileFor(path), serializePage(frontmatter, body));
    return { path, frontmatter, body };
  }

  async updatePage(path: string, patch: PagePatch): Promise<Page> {
    const normalized = normalizePagePath(path);
    const loaded = await this.load(normalized);
    if (!loaded) throw new PageNotFoundError(normalized);

    const { page, file } = loaded;
    const next: PageFrontmatter = { ...page.frontmatter, updated: formatTimestamp(this.now()) };
    if (patch.title !== undefined) next.title = patch.title;
    if (patch.description !== undefined) next.description = patch.description;
    if (patch.aliases !== undefined) next.aliases = patch.aliases;
    if (patch.staleness !== undefined) next.staleness = patch.staleness;
    if (patch.tags !== undefined) next.tags = patch.tags;
    if (patch.email !== undefined) next.email = patch.email.trim() || undefined;

    // `slug` and `created` come from the stored page and never change, so links stay stable.
    const frontmatter = validateFrontmatter(next, page.path);
    const body = patch.body ?? page.body;
    await writeFileAtomic(file, serializePage(frontmatter, body));
    return { path: page.path, frontmatter, body };
  }

  async listPages(folder?: string): Promise<Page[]> {
    const folders = folder === undefined ? FOLDER_NAMES : [this.requireFolder(folder)];
    const pages: Page[] = [];
    for (const name of folders) {
      const files = await this.listPageFiles(name);
      const loaded = await Promise.all(files.map((file) => this.readListedPage(name, file)));
      for (const page of loaded) if (page) pages.push(page);
    }
    return pages.sort((a, b) => compareStrings(a.path, b.path));
  }

  async resolveEntity(query: EntityQuery): Promise<Page | null> {
    const wanted = new Set(entityKeys([query.title, ...(query.aliases ?? []), query.email]));
    if (wanted.size === 0) return null;

    for (const page of await this.listPages()) {
      const { title, aliases, email } = page.frontmatter;
      if (entityKeys([title, ...aliases, email]).some((key) => wanted.has(key))) return page;
    }
    return null;
  }

  async appendLog(line: string, date: Date = this.now()): Promise<void> {
    const file = join(this.root, LOG_FILE);
    await mkdir(this.root, { recursive: true });
    const prefix = await this.logPrefix(file);
    await appendFile(file, `${prefix}- ${date.toISOString().slice(0, 10)}: ${singleLine(line)}\n`, 'utf8');
  }

  async renderIndexTables(): Promise<string> {
    const pages = await this.listPages();
    if (pages.length === 0) return NO_PAGES;

    const sections: string[] = [];
    for (const { name } of MEMORY_FOLDERS) {
      const inFolder = pages
        .filter((page) => page.path.startsWith(`${name}/`))
        .sort((a, b) => titleCollator.compare(a.frontmatter.title, b.frontmatter.title) || compareStrings(a.path, b.path));
      if (inFolder.length === 0) continue;

      const rows = inFolder.map((page) => {
        const cells = [`[[${page.path}]]`, page.frontmatter.title, page.frontmatter.aliases.join(', ')];
        return `| ${cells.map(tableCell).join(' | ')} |`;
      });
      sections.push([`### ${name}`, '', '| link | title | aliases |', '|------|-------|---------|', ...rows].join('\n'));
    }
    return sections.join('\n\n');
  }

  async rebuildIndex(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    await writeFileAtomic(join(this.root, INDEX_FILE), `${INDEX_HEADER}${await this.renderIndexTables()}\n`);
  }

  private requireFolder(folder: string): MemoryFolder {
    const name = canonicalFolder(folder);
    if (!name) throw new PathSafetyError(folder, `unknown folder; expected one of ${FOLDER_NAMES.join(', ')}`);
    return name;
  }

  /** Absolute file for a normalized path, asserting it stays inside the memory dir. */
  private fileFor(path: string): string {
    const file = resolve(this.root, `${path}.md`);
    if (!file.startsWith(this.root + sep)) throw new PathSafetyError(path, 'resolves outside the memory directory');
    return file;
  }

  /** Exact file name, else a case-insensitive match (so lookups behave alike on every filesystem). */
  private async findFile(dir: string, fileName: string): Promise<string | null> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
    const files = entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
    if (files.includes(fileName)) return fileName;
    const lower = fileName.toLowerCase();
    return files.find((name) => name.toLowerCase() === lower) ?? null;
  }

  /** Canonical path and absolute file of an existing page, or null. */
  private async locate(path: string): Promise<{ path: string; file: string } | null> {
    const file = this.fileFor(path);
    const name = await this.findFile(dirname(file), basename(file));
    if (!name) return null;
    if (path === USER_PAGE_PATH) return { path, file: join(dirname(file), name) };
    const folder = path.slice(0, path.indexOf('/'));
    const canonical = `${folder}/${name.slice(0, -'.md'.length)}`;
    return { path: canonical, file: this.fileFor(canonical) };
  }

  private async load(path: string): Promise<{ page: Page; file: string } | null> {
    const located = await this.locate(path);
    if (!located) return null;
    let text: string;
    try {
      text = await readFile(located.file, 'utf8');
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
    const { frontmatter, body } = parsePage(text, located.path);
    return { page: { path: located.path, frontmatter, body }, file: located.file };
  }

  private async listPageFiles(folder: MemoryFolder): Promise<string[]> {
    try {
      const entries = await readdir(join(this.root, folder), { withFileTypes: true });
      return entries
        .filter((entry) => entry.isFile() && isPageFileName(entry.name))
        .map((entry) => entry.name)
        .sort(compareStrings);
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
  }

  /** A page that fails to parse is skipped with a warning so one bad file cannot break listing. */
  private async readListedPage(folder: MemoryFolder, fileName: string): Promise<Page | null> {
    const path = `${folder}/${fileName.slice(0, -'.md'.length)}`;
    try {
      const text = await readFile(this.fileFor(path), 'utf8');
      const { frontmatter, body } = parsePage(text, path);
      return { path, frontmatter, body };
    } catch (error) {
      if (isNotFound(error)) return null;
      console.warn(`[knowledge-base] Skipping memory page ${path}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /** Header for a missing log, a newline when the file does not end with one, else nothing. */
  private async logPrefix(file: string): Promise<string> {
    let handle;
    try {
      handle = await open(file, 'r');
    } catch (error) {
      if (isNotFound(error)) return LOG_HEADER;
      throw error;
    }
    try {
      const { size } = await handle.stat();
      if (size === 0) return '';
      const last = Buffer.alloc(1);
      await handle.read(last, 0, 1, size - 1);
      return last[0] === 0x0a ? '' : '\n';
    } finally {
      await handle.close();
    }
  }
}

export function createFileSystemPageStore(memoryDir: string, options?: FileSystemPageStoreOptions): FileSystemPageStore {
  return new FileSystemPageStore(memoryDir, options);
}

/** `[[...]]` targets in a body, in first-seen order, without any `|alias` or `#heading` part. */
export function extractLinks(body: string): string[] {
  const targets = new Set<string>();
  for (const match of body.matchAll(/\[\[([^[\]\n]+?)\]\]/g)) {
    const target = match[1].split('|')[0].split('#')[0].trim();
    if (target) targets.add(target);
  }
  return [...targets];
}

function linkKeys(body: string): Set<string> {
  const keys = new Set<string>();
  for (const target of extractLinks(body)) {
    try {
      keys.add(normalizePagePath(target).toLowerCase());
    } catch {
      // Not a page link (e.g. an unknown folder); nothing to verify.
    }
  }
  return keys;
}

/**
 * Links whose target page does not link back. Includes `USER`; links to missing pages
 * and self-links are ignored (they are not backlink problems).
 */
export async function verifyBacklinks(store: PageStore): Promise<Array<{ from: string; to: string }>> {
  const user = await store.readPage(USER_PAGE_PATH);
  const pages = [...(user ? [user] : []), ...(await store.listPages())];
  const byKey = new Map(pages.map((page) => [page.path.toLowerCase(), { page, links: linkKeys(page.body) }]));

  const missing: Array<{ from: string; to: string }> = [];
  for (const [fromKey, { page, links }] of byKey) {
    for (const toKey of links) {
      const target = byKey.get(toKey);
      if (toKey === fromKey || !target) continue;
      if (!target.links.has(fromKey)) missing.push({ from: page.path, to: target.page.path });
    }
  }
  return missing;
}
