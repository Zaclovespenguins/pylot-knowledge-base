import path from 'node:path';

import { RequestContext } from '@mastra/core/request-context';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createSqliteFeedStorage, type SqliteFeedStorage } from '../feed-db.js';
import { buildTriagePrompt, buildUntriagedBlock } from '../prompt.js';
import { createTriageAgent } from '../triage-agent.js';
import { createSqliteTriageStore, type SqliteTriageStore } from '../triage-store.js';
import { createTriageTools } from '../triage-tools.js';
import { KB_RUN_ID_KEY } from '../tools.js';
import type { FeedEvent } from '../types.js';
import { scriptedModel } from './helpers/scripted-model.js';
import { makeTempDir, removeTempDir } from './helpers/temp.js';

/** A time-bound action row for Sam Example; fake data, no real account or message. */
function actionEvent(overrides: Partial<FeedEvent> = {}): FeedEvent {
  return {
    source: 'email',
    sourceid: 'test:triage-action-0001',
    timestamp: '2026-11-20T09:00:00.000Z',
    title: 'Dentist appointment needs rescheduling',
    content: 'Reply to the dentist office to reschedule the cleaning. The appointment is on 2026-11-25.',
    from: 'office@example.com',
    ...overrides,
  };
}

function parseJson<T>(value: string): T {
  return JSON.parse(value) as T;
}

/** The real triage prompt for every untriaged row, as the pipeline builds it. */
async function triagePrompt(storage: SqliteFeedStorage, store: SqliteTriageStore): Promise<string> {
  return buildTriagePrompt({ triageStore: store }, { untriaged: await buildUntriagedBlock(storage, { limit: 10 }) });
}

describe('createTriageAgent', () => {
  let dir: string;
  let storage: SqliteFeedStorage;
  let store: SqliteTriageStore;

  beforeEach(async () => {
    dir = await makeTempDir('kb-triage-agent-');
    const url = `file:${path.join(dir, 'memory-feed.db')}`;
    storage = createSqliteFeedStorage(url);
    store = createSqliteTriageStore(url);
    await storage.init();
    await store.init();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await store.close();
    await storage.close();
    await removeTempDir(dir);
  });

  it('is the "triage-agent" with the triage tool and a 25-step budget', async () => {
    const agent = createTriageAgent({
      model: scriptedModel([{ text: 'nothing to do' }]),
      tools: createTriageTools({ store, storage }),
      storage,
    });

    expect(agent.id).toBe('triage-agent');
    expect(agent.name).toBe('Triage Agent');
    expect(Object.keys(await agent.listTools())).toEqual(['create_triage_item', 'edit_item']);
    expect((await agent.getDefaultOptions()).maxSteps).toBe(25);
  });

  it('logs create_triage_item under the run id and stores the item', async () => {
    await storage.ingestEvent(actionEvent());
    const [row] = await storage.getUntriaged(10);
    const model = scriptedModel([
      {
        toolCalls: [
          {
            toolName: 'create_triage_item',
            args: {
              kind: 'reminder',
              title: 'Reply to the dentist office to reschedule the cleaning',
              detail: 'The appointment is on 2026-11-25.',
              due_at: '2026-11-25',
              source_row_ids: [row!.id],
            },
          },
        ],
      },
      { text: 'Filed the rescheduling reminder.' },
    ]);
    const agent = createTriageAgent({ model, tools: createTriageTools({ store, storage }), storage });
    const requestContext = new RequestContext();
    requestContext.set(KB_RUN_ID_KEY, 'run-triage-action-1');

    const result = await agent.generate(await triagePrompt(storage, store), { maxSteps: 5, requestContext });

    expect(result.finishReason).toBe('stop');
    const items = await store.list();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'reminder',
      title: 'Reply to the dentist office to reschedule the cleaning',
      dueAt: '2026-11-25',
      status: 'open',
      sourceRowIds: [row!.id],
    });

    const logs = await storage.listToolCalls({ runId: 'run-triage-action-1' });
    expect(logs).toHaveLength(1);
    expect(logs[0]?.tool).toBe('create_triage_item');
    expect(logs[0]?.run_id).toBe('run-triage-action-1');
    const loggedInput = parseJson<{ kind: string; source_row_ids: string[] }>(logs[0]!.arguments);
    expect(loggedInput.kind).toBe('reminder');
    expect(loggedInput.source_row_ids).toEqual([row!.id]);
    const loggedOutput = parseJson<{ ok: boolean; id: string }>(logs[0]!.output);
    expect(loggedOutput.ok).toBe(true);
    expect(loggedOutput.id).toBe(items[0]!.id);
  });
});
