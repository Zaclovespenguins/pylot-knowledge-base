import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { FeedConnector, FeedEvent } from '../types.js';

const execFileAsync = promisify(execFile);

export type RunScript = (cmd: string, args: string[]) => Promise<string>;

export interface AmazonOrdersConnectorOptions {
  /** Python interpreter with `amazon-orders` installed. */
  python?: string;
  /** Path to `scripts/amazon_orders.py`; relative paths resolve against the working directory. */
  script?: string;
  limit?: number;
  /** Test seam: returns the script's stdout. */
  run?: RunScript;
}

const defaultRun: RunScript = async (cmd, args) => {
  // Logins can hit MFA/CAPTCHA and hang, so bound the run.
  const { stdout } = await execFileAsync(cmd, args, { maxBuffer: 32 * 1024 * 1024, timeout: 5 * 60_000 });
  return stdout;
};

function isEvent(value: unknown): value is FeedEvent {
  const e = value as Record<string, unknown> | null;
  return (
    !!e &&
    typeof e.source === 'string' &&
    typeof e.sourceid === 'string' &&
    typeof e.timestamp === 'string' &&
    typeof e.title === 'string'
  );
}

/** Parse and validate the script's stdout; the script is a trust boundary. */
export function parseOrdersOutput(stdout: string): { events: FeedEvent[]; nextCursor: string | null } {
  const parsed = JSON.parse(stdout) as { events?: unknown; nextCursor?: unknown };
  if (!Array.isArray(parsed.events) || !parsed.events.every(isEvent)) {
    throw new Error('amazon_orders.py returned malformed events');
  }
  return { events: parsed.events, nextCursor: typeof parsed.nextCursor === 'string' ? parsed.nextCursor : null };
}

/** Recent Amazon orders via `scripts/amazon_orders.py`; duplicates are absorbed by the per-order sourceid. */
export function createAmazonOrdersConnector(options: AmazonOrdersConnectorOptions = {}): FeedConnector {
  const { python = 'python3', script = 'scripts/amazon_orders.py', limit = 5, run = defaultRun } = options;
  return {
    id: 'amazon-orders',
    source: 'order',
    async fetchSince(cursor) {
      return parseOrdersOutput(await run(python, [script, '--limit', String(limit), '--since', cursor ?? '']));
    },
  };
}
