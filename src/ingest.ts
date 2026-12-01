import { toIsoUtc } from './connectors/types.js';
import type { ConnectorState, FeedConnector, FeedStorage } from './types.js';

export interface ConnectorIngestResult {
  /** The connector's `id`. */
  connector: string;
  /** Events returned by `fetchSince`. */
  fetched: number;
  /** Events that were new rows (duplicates are ignored by the feed). */
  inserted: number;
  error?: string;
}

export interface RunIngestOptions {
  now?: () => Date;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Record a failure without letting a state-write error stop the remaining connectors. */
async function saveFailure(
  storage: FeedStorage,
  connector: string,
  previous: ConnectorState | null,
  message: string,
): Promise<void> {
  try {
    await storage.setConnectorState({
      connector,
      cursor: previous?.cursor ?? null,
      last_run: previous?.last_run ?? null,
      last_error: message,
    });
  } catch (err) {
    console.error(`[knowledge-base] could not record ingest error for ${connector}: ${errorMessage(err)}`);
  }
}

async function ingestConnector(
  storage: FeedStorage,
  connector: FeedConnector,
  now: () => Date,
): Promise<ConnectorIngestResult> {
  const result: ConnectorIngestResult = { connector: connector.id, fetched: 0, inserted: 0 };
  const fail = (err: unknown) => {
    result.error = errorMessage(err);
    console.warn(`[knowledge-base] ingest failed for connector ${connector.id}: ${result.error}`);
  };

  let previous: ConnectorState | null;
  try {
    previous = await storage.getConnectorState(connector.id);
  } catch (err) {
    // The stored cursor is unknown, so write nothing: saving now would reset it to null.
    fail(err);
    return result;
  }

  try {
    const cursor = previous?.cursor ?? null;
    const { events, nextCursor } = await connector.fetchSince(cursor);
    result.fetched = events.length;
    for (const event of events) {
      const { inserted } = await storage.ingestEvent({ ...event, source: event.source || connector.source });
      if (inserted) result.inserted += 1;
    }
    // The cursor advances only after every event is stored, so a failed batch is re-fetched.
    await storage.setConnectorState({
      connector: connector.id,
      cursor: nextCursor ?? cursor,
      last_run: toIsoUtc(now()),
      last_error: null,
    });
  } catch (err) {
    fail(err);
    await saveFailure(storage, connector.id, previous, errorMessage(err));
  }
  return result;
}

/**
 * Poll each connector in order and insert its events into the feed. A failing connector
 * keeps its previous cursor, records `last_error`, and does not stop the others.
 */
export async function runIngest(
  storage: FeedStorage,
  connectors: FeedConnector[],
  opts: RunIngestOptions = {},
): Promise<ConnectorIngestResult[]> {
  const now = opts.now ?? (() => new Date());
  const results: ConnectorIngestResult[] = [];
  for (const connector of connectors) {
    results.push(await ingestConnector(storage, connector, now));
  }
  return results;
}
