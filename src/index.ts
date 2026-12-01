/**
 * Barrel of the knowledge-base module, and the only file anything outside
 * `src/mastra/knowledge-base/` may import from. `createKnowledgeBase` wires the module's
 * parts together; `src/mastra/index.ts` calls it once at boot and registers the results.
 *
 * Nothing here touches disk or the database until `start()`: the main wiring file calls it
 * before building the agent, and tests leave it out to watch the seams.
 */
import type { Agent, ToolsInput } from '@mastra/core/agent';
import type { InputProcessorOrWorkflow } from '@mastra/core/processors';
import type { Workflow } from '@mastra/core/workflows';

import type { KnowledgeBaseConfig } from './config.js';
import { createDebouncedTrigger } from './debounce.js';
import { createSqliteFeedStorage } from './feed-db.js';
import { createMemoryEditorAgent } from './memory-agent.js';
import { createMemoryPipeline, type PipelineResult, type PipelineTrigger } from './pipeline.js';
import { createRecallProvider, createRecallTools } from './recall.js';
import { KnowledgeBaseRecallProcessor } from './recall-processor.js';
import { createRememberTool } from './remember-tool.js';
import { createFileSystemPageStore } from './store.js';
import { createMemoryTools } from './tools.js';
import { createTriageAgent } from './triage-agent.js';
import { createTriagePipeline, type TriagePipelineResult, type TriageTrigger } from './triage-pipeline.js';
import { createSqliteTriageStore } from './triage-store.js';
import { createTriageTools } from './triage-tools.js';
import { createTodoTools } from './todo-tools.js';
import { createTriagePipelineWorkflow } from './triage-workflow.js';
import type { RecallProvider } from './types.js';
import { createMemoryPipelineWorkflow } from './workflow.js';

export { loadKnowledgeBaseConfig } from './config.js';
export type { KnowledgeBaseConfig, KnowledgeBaseOverrides, ModelConfig } from './config.js';
export {
  createDefaultConnectors,
  createGmailClient,
  createGmailConnector,
  createIcloudCalendarConnector,
  createIcloudMailConnector,
} from './connectors/index.js';
export type {
  DefaultConnectorsOptions,
  GmailConnectorOptions,
  IcloudCalendarConnectorOptions,
  IcloudMailConnectorOptions,
  McpToolMap,
} from './connectors/index.js';
export type { MemoryPipeline, PipelineResult, PipelineTrigger } from './pipeline.js';
export type { TriagePipeline, TriagePipelineResult, TriageTrigger } from './triage-pipeline.js';
export { createSqliteTriageStore } from './triage-store.js';
export type { TriageItem, TriageKind, TriageStatus, TriageStore } from './triage-store.js';
export type {
  FeedConnector,
  FeedEvent,
  FeedRow,
  FeedStorage,
  IngestResult,
  Page,
  PageStore,
  PendingNote,
  RecallHit,
  RecallProvider,
} from './types.js';

/**
 * Added to the main agent's instructions only while the knowledge base is enabled. The
 * write half matters as much as the read half: an agent that saves guesses pollutes the
 * memory the editor then has to clean up.
 */
export const KB_AGENT_INSTRUCTIONS =
  "Use search_memory before answering questions about the user's people, plans, accounts, or " +
  'history, and read_memory to open a page. Use remember to save durable facts, preferences, or ' +
  "corrections the user states about themselves, their people, or their plans. Use list_todos when " +
  "asked what is on the user's plate, complete_todo when the user finishes something, and create_todo " +
  'to save a todo or reminder the user states in chat. Do not save your own guesses, small talk, or ' +
  'one-off task details; ask a clarifying question instead of saving something ambiguous.';

export interface KnowledgeBaseMainAgent {
  /** The subset of module tools the main agent may call: read, search, and save a note. */
  tools: ToolsInput;
  /** Recalls context before `ToolSearchProcessor`: the block must be in place for every step. */
  inputProcessors: InputProcessorOrWorkflow[];
  /** Appended to the agent's base instructions while enabled. */
  instructions: string;
}

/** Everything `src/mastra/index.ts` (and `agents/agent.ts`) needs, enabled or not. */
export interface KnowledgeBase {
  enabled: boolean;
  /** Registration records: empty when disabled. */
  agents: { memoryEditor?: Agent; triageAgent?: Agent };
  workflows: { memoryPipeline?: Workflow; triagePipeline?: Workflow };
  /** Every module tool, for Studio and the server API; empty when disabled. */
  tools: ToolsInput;
  mainAgent: KnowledgeBaseMainAgent;
  recall: RecallProvider;
  /** Run the pipeline directly; the debounced `remember` trigger uses the same path. */
  runMemoryPipeline(trigger: PipelineTrigger): Promise<PipelineResult>;
  /** Run the triage pass directly; the scheduled workflow uses the same path. */
  runTriagePipeline(trigger: TriageTrigger): Promise<TriagePipelineResult>;
  /** Create tables and the page tree. Idempotent; safe to call twice. */
  start(): Promise<void>;
  /** Cancel the pending debounced run and close the feed database. */
  stop(): Promise<void>;
}

/** A provider that answers every call with "nothing saved": the disabled module's recall. */
function emptyRecall(): RecallProvider {
  return {
    profile: async () => '',
    index: async () => '',
    search: async () => [],
    read: async () => null,
    pendingNotes: async () => [],
    contextBlock: async () => '',
  };
}

/**
 * Disabled modules must not touch disk or open a database: no storage or store is created
 * here, so a misconfigured path cannot create files on a machine that opted out.
 */
function disabledKnowledgeBase(): KnowledgeBase {
  return {
    enabled: false,
    agents: {},
    workflows: {},
    tools: {},
    mainAgent: { tools: {}, inputProcessors: [], instructions: '' },
    recall: emptyRecall(),
    runMemoryPipeline: async () => ({ status: 'skipped', processed: 0, reason: 'disabled' }),
    runTriagePipeline: async () => ({ status: 'skipped', triaged: 0, reason: 'disabled' }),
    start: async () => {},
    stop: async () => {},
  };
}

export function createKnowledgeBase(config: KnowledgeBaseConfig): KnowledgeBase {
  if (!config.enabled) return disabledKnowledgeBase();

  const storage = config.storage ?? createSqliteFeedStorage(config.feedDb);
  const store = config.store ?? createFileSystemPageStore(config.memoryDir);

  const editorTools = createMemoryTools({ storage, store });
  const recall = createRecallProvider({ store, storage });
  const { search_memory } = createRecallTools(recall);
  const memoryEditor = createMemoryEditorAgent({ model: config.model, tools: editorTools, storage });

  const pipeline = createMemoryPipeline({
    storage,
    store,
    agent: memoryEditor,
    connectors: config.connectors,
    batchLimit: config.batchLimit,
    batchMaxChars: config.batchMaxChars,
    editorPromptPath: config.editorPromptPath,
  });
  const memoryPipeline = createMemoryPipelineWorkflow({
    pipeline,
    cron: config.cron,
    timezone: config.timezone,
  });

  const triageStore = createSqliteTriageStore(config.feedDb);
  const triageTools = createTriageTools({ store: triageStore, storage });
  const todoTools = createTodoTools({ store: triageStore, storage });
  const triageAgent = createTriageAgent({ model: config.model, tools: triageTools, storage });
  const triagePipeline = createTriagePipeline({
    storage,
    triageStore,
    agent: triageAgent,
    batchLimit: config.batchLimit,
    batchMaxChars: config.batchMaxChars,
  });
  const triageWorkflow = createTriagePipelineWorkflow({
    pipeline: triagePipeline,
    cron: config.triageCron,
    timezone: config.timezone,
  });

  // One pending early run at a time: a burst of notes must not queue a pipeline run per note.
  const debouncedRun = createDebouncedTrigger(() => runMemoryPipeline('remember'), config.rememberDebounceMs);
  const remember = createRememberTool({ storage, onRemember: () => debouncedRun.trigger() });
  const recallProcessor = new KnowledgeBaseRecallProcessor({ recall });

  let started: Promise<void> | undefined;

  async function runMemoryPipeline(trigger: PipelineTrigger): Promise<PipelineResult> {
    return pipeline.run(trigger);
  }

  async function runTriagePipeline(trigger: TriageTrigger): Promise<TriagePipelineResult> {
    return triagePipeline.run(trigger);
  }

  return {
    enabled: true,
    agents: { memoryEditor, triageAgent },
    workflows: { memoryPipeline, triagePipeline: triageWorkflow },
    tools: { ...editorTools, search_memory, remember, ...triageTools, ...todoTools },
    mainAgent: {
      tools: { search_memory, read_memory: editorTools.read_memory, remember, ...todoTools },
      inputProcessors: [recallProcessor],
      instructions: KB_AGENT_INSTRUCTIONS,
    },
    recall,
    runMemoryPipeline,
    runTriagePipeline,

    async start() {
      // Memoized: a second call (e.g. a test calling it again) must not re-run init.
      started ??= (async () => {
        await storage.init();
        await store.init();
        await triageStore.init();
      })();
      await started;
    },

    async stop() {
      debouncedRun.cancel();
      await storage.close();
      await triageStore.close();
    },
  };
}
