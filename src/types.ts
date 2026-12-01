/**
 * Contract for the knowledge-base module. Every swappable seam (feed storage, page
 * store, connectors, recall) is an interface here with one default implementation
 * elsewhere in this directory. Nothing outside `src/mastra/knowledge-base/` should
 * import from this file directly; use the re-exports in `./index.ts`.
 */

// ---------------------------------------------------------------------------
// Feed (phase 1)
// ---------------------------------------------------------------------------

/** One row of the `feed` table, exactly as stored. */
export interface FeedRow {
  id: string;
  /** Ingestion time, ISO 8601 UTC. */
  i_timestamp: string;
  is_processed: 0 | 1;
  is_triaged: 0 | 1;
  /** Failed triage attempts so far. */
  triage_attempts: number;
  /** Id provided by the source (stable across re-polls). */
  sourceid: string;
  /** Event time provided by the source. */
  timestamp: string;
  /** `email`, `calendar`, `conversation`, ... */
  source: string;
  title: string;
  /** JSON string of every source field that is not a column. */
  body: string;
}

/**
 * What a connector (or the `remember` tool) hands to `ingestEvent`. The four named
 * fields become columns; every other field is serialized into `body`.
 */
export interface FeedEvent {
  source: string;
  sourceid: string;
  timestamp: string;
  title: string;
  [field: string]: unknown;
}

export interface IngestResult {
  /** False when `(source, sourceid)` already existed (insert-or-ignore). */
  inserted: boolean;
  /** Id of the new row, or of the existing row when not inserted. */
  id: string;
}

export interface ToolLogEntry {
  tool: string;
  /** Serialized to JSON. */
  arguments: unknown;
  /** The exact response returned to the model; serialized to JSON unless already a string. */
  output: unknown;
  /** Groups the calls of one pipeline run. */
  runId?: string;
}

export interface ToolLogRow {
  id: string;
  tool: string;
  arguments: string;
  output: string;
  run_id: string | null;
  created_at: string;
}

export interface ConnectorState {
  /** The connector's `id` (not its `source`). */
  connector: string;
  cursor: string | null;
  last_run: string | null;
  last_error: string | null;
}

export interface FeedStorage {
  /** Create tables and indexes if missing. Idempotent. */
  init(): Promise<void>;
  ingestEvent(event: FeedEvent): Promise<IngestResult>;
  /**
   * Oldest first (by `i_timestamp`, then `timestamp`, then `id`) unless `newestFirst`.
   * `source` restricts to one source (e.g. `conversation` for pending chat notes).
   */
  getUnprocessed(limit: number, opts?: { source?: string; newestFirst?: boolean }): Promise<FeedRow[]>;
  /** Oldest first. */
  getUntriaged(limit: number): Promise<FeedRow[]>;
  /** Single transaction. Unknown ids are ignored. */
  markProcessed(ids: string[]): Promise<void>;
  /** Single transaction. Unknown ids are ignored. */
  markTriaged(ids: string[]): Promise<void>;
  /**
   * Add one attempt to each row and return the new count per row.
   * Unknown ids are ignored. Single transaction.
   */
  bumpTriageAttempts(ids: string[]): Promise<Array<{ id: string; attempts: number }>>;
  logToolCall(entry: ToolLogEntry): Promise<void>;
  listToolCalls(opts?: { runId?: string; limit?: number }): Promise<ToolLogRow[]>;
  getConnectorState(connector: string): Promise<ConnectorState | null>;
  setConnectorState(state: ConnectorState): Promise<void>;
  /**
   * The row with this id, or `null` when there is no such row.
   *
   * This is a storage-level lookup for callers that already hold an id (a triage item's
   * `sourceRowIds`). It is deliberately not an agent tool: the agent must not be able to
   * read a feed row by id.
   */
  getById(id: string): Promise<FeedRow | null>;
  /**
   * The rows with these ids, in the order the ids were given, skipping ids that are gone.
   *
   * `body` is the stored JSON string, unmodified; bounding it is the caller's job.
   */
  getByIds(ids: string[]): Promise<FeedRow[]>;
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Pages (phase 2)
// ---------------------------------------------------------------------------

export interface PageFrontmatter {
  title: string;
  description: string;
  /** ISO 8601 UTC, set once on create. */
  created: string;
  /** ISO 8601 UTC, bumped on every write. */
  updated: string;
  /** Filename without `.md`; never changes after create, so links stay stable. */
  slug: string;
  original_source: string;
  aliases: string[];
  email?: string;
  /** Integer 0-10. */
  staleness: number;
  tags: string[];
}

export interface Page {
  /**
   * Link target: the path under the memory dir without `.md`, e.g. `People/Jane-Doe`.
   * The user profile is the single root-level page, `USER`.
   */
  path: string;
  frontmatter: PageFrontmatter;
  /** Markdown after the frontmatter. */
  body: string;
}

/** Fields a caller supplies when creating a page; timestamps and slug are derived. */
export type NewPageInput = Omit<PageFrontmatter, 'created' | 'updated' | 'slug'>;

export interface PagePatch {
  title?: string;
  description?: string;
  aliases?: string[];
  staleness?: number;
  tags?: string[];
  email?: string;
  /** Replaces the whole body. */
  body?: string;
}

export interface EntityQuery {
  title?: string;
  aliases?: string[];
  email?: string;
}

export interface PageStore {
  /** Create the folder tree and root files (`USER.md`, `_log.md`, `_index.md`) if absent. */
  init(): Promise<void>;
  readPage(path: string): Promise<Page | null>;
  pageExists(path: string): Promise<boolean>;
  /**
   * Create `<folder>/<slug>.md`. Throws `PageExistsError` if the slug is taken or
   * `resolveEntity` matches an existing page.
   */
  createPage(folder: string, input: NewPageInput, body: string): Promise<Page>;
  /** Apply a patch and bump `updated`. Throws `PageNotFoundError` if missing. */
  updatePage(path: string, patch: PagePatch): Promise<Page>;
  /** All pages in folders (excludes root files), optionally one folder. Sorted by path. */
  listPages(folder?: string): Promise<Page[]>;
  /** Case-insensitive match on title, any alias, or email across all pages. */
  resolveEntity(query: EntityQuery): Promise<Page | null>;
  /** Append `- YYYY-MM-DD: <line>` to `_log.md`. */
  appendLog(line: string, date?: Date): Promise<void>;
  /** One markdown table per folder (`link | title | aliases`), as injected into prompts. */
  renderIndexTables(): Promise<string>;
  /** Regenerate `_index.md` atomically from `renderIndexTables()`. */
  rebuildIndex(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Connectors (phase 6)
// ---------------------------------------------------------------------------

export interface FeedConnector {
  /**
   * Unique connector id, the key for its cursor in `connector_state` (e.g. `gmail`,
   * `icloud-mail`). Several connectors may share one `source`.
   */
  id: string;
  /** Value written to the feed's `source` column (`email`, `calendar`, ...). */
  source: string;
  /** Fetch events newer than `cursor` (null on first run). */
  fetchSince(cursor: string | null): Promise<{ events: FeedEvent[]; nextCursor: string | null }>;
}

// ---------------------------------------------------------------------------
// Recall (phases 8 and 9)
// ---------------------------------------------------------------------------

export interface RecallHit {
  path: string;
  title: string;
  description: string;
  /** Which field matched best. */
  matchedOn: 'title' | 'alias' | 'email' | 'tag' | 'body';
  /** Higher is better. */
  score: number;
  updated: string;
  staleness: number;
  /** Short excerpt around a body match, if any. */
  snippet?: string;
}

export interface PendingNote {
  id: string;
  timestamp: string;
  note: string;
  kind: string;
}

export interface RecallProvider {
  /** `USER.md` body (empty string if none). */
  profile(): Promise<string>;
  /** Compact catalog: folder -> title + aliases. */
  index(): Promise<string>;
  search(query: string, opts?: { folder?: string; limit?: number }): Promise<RecallHit[]>;
  read(path: string): Promise<Page | null>;
  /** Unprocessed `conversation` rows, newest first. */
  pendingNotes(limit?: number): Promise<PendingNote[]>;
  /** Bounded text injected into the main agent's context every turn. */
  contextBlock(opts?: { maxChars?: number }): Promise<string>;
}
