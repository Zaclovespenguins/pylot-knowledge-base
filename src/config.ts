import { validateCron } from '@mastra/core/workflows';

import type { FeedConnector, FeedStorage, PageStore } from './types.js';

/** An OpenAI-compatible model: `provider/model` id, plus a base URL for local or custom servers. */
export type ModelConfig = {
  id: `${string}/${string}`;
  url?: string;
  apiKey?: string;
};

/** Everything the module needs; built from the environment plus overrides. */
export interface KnowledgeBaseConfig {
  enabled: boolean;
  /** Directory holding the markdown pages (relative paths resolve from the server cwd). */
  memoryDir: string;
  /** libsql URL of the feed database. */
  feedDb: string;
  /** Cron expression for the memory pipeline. */
  cron: string;
  /** Cron expression for the triage pipeline. */
  triageCron: string;
  /** Optional IANA timezone for the cron expression. */
  timezone?: string;
  /** Max feed rows per editor run. */
  batchLimit: number;
  /** Char budget for the unprocessed block (always at least one row). */
  batchMaxChars: number;
  /** Model for the memory editor. */
  model: ModelConfig;
  connectors: FeedConnector[];
  /** Delay before the early pipeline run triggered by `remember`. */
  rememberDebounceMs: number;
  /** Optional override for the editor prompt template location. */
  editorPromptPath?: string;
  /** Test/embedding seams; the defaults are libsql and the filesystem. */
  storage?: FeedStorage;
  store?: PageStore;
}

/** Config overrides; unset fields fall back to the environment, then to defaults. */
export type KnowledgeBaseOverrides = Partial<Omit<KnowledgeBaseConfig, 'model'>> & {
  /** The host app owns model choice; the package has no default. */
  model: ModelConfig;
  /** Environment to read; `process.env` by default. */
  env?: Record<string, string | undefined>;
};

const DEFAULT_CRON = '*/15 * * * *';
const DEFAULT_TRIAGE_CRON = '*/15 * * * *';
const DEFAULT_BATCH_LIMIT = 25;
const DEFAULT_BATCH_MAX_CHARS = 24_000;
const DEFAULT_DEBOUNCE_MS = 45_000;

function positiveInt(value: string | undefined, fallback: number, name: string): number {
  const text = value?.trim();
  if (!text) return fallback;
  const parsed = Number(text);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    console.warn(`[knowledge-base] ignoring invalid ${name}="${text}"; using ${fallback}`);
    return fallback;
  }
  return parsed;
}

/**
 * Read the module config from environment variables. Only the exact string `false`
 * disables the module; empty strings count as unset for every other variable.
 */
export function loadKnowledgeBaseConfig(overrides: KnowledgeBaseOverrides): KnowledgeBaseConfig {
  const { env = process.env } = overrides;

  const cron = (overrides.cron ?? env.MEMORY_PIPELINE_CRON)?.trim() || DEFAULT_CRON;
  const timezone = (overrides.timezone ?? env.MEMORY_PIPELINE_TZ)?.trim() || undefined;
  try {
    validateCron(cron, timezone);
  } catch (error) {
    throw new Error(
      `Invalid MEMORY_PIPELINE_CRON="${cron}"${timezone ? ` (timezone ${timezone})` : ''}: ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const triageCron = (overrides.triageCron ?? env.MEMORY_TRIAGE_CRON)?.trim() || DEFAULT_TRIAGE_CRON;
  try {
    validateCron(triageCron, timezone);
  } catch (error) {
    throw new Error(
      `Invalid MEMORY_TRIAGE_CRON="${triageCron}"${timezone ? ` (timezone ${timezone})` : ''}: ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const enabledValue = (overrides.enabled ?? (env.KNOWLEDGE_BASE_ENABLED ?? '').trim().toLowerCase() !== 'false');

  return {
    enabled: enabledValue,
    memoryDir: overrides.memoryDir ?? (env.MEMORY_DIR?.trim() || './memory'),
    feedDb: overrides.feedDb ?? (env.MEMORY_FEED_DB?.trim() || 'file:./memory-feed.db'),
    cron,
    triageCron,
    timezone,
    batchLimit: overrides.batchLimit ?? positiveInt(env.MEMORY_BATCH_LIMIT, DEFAULT_BATCH_LIMIT, 'MEMORY_BATCH_LIMIT'),
    batchMaxChars:
      overrides.batchMaxChars ??
      positiveInt(env.MEMORY_BATCH_MAX_CHARS, DEFAULT_BATCH_MAX_CHARS, 'MEMORY_BATCH_MAX_CHARS'),
    model: overrides.model,
    connectors: overrides.connectors ?? [],
    rememberDebounceMs:
      overrides.rememberDebounceMs ??
      positiveInt(env.MEMORY_REMEMBER_DEBOUNCE_MS, DEFAULT_DEBOUNCE_MS, 'MEMORY_REMEMBER_DEBOUNCE_MS'),
    editorPromptPath: overrides.editorPromptPath ?? (env.MEMORY_EDITOR_PROMPT?.trim() || undefined),
    storage: overrides.storage,
    store: overrides.store,
  };
}
