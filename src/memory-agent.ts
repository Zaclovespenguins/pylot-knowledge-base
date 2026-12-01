import { Agent } from '@mastra/core/agent';
import { isValidationError } from '@mastra/core/tools';

import { KB_RUN_ID_KEY } from './tools.js';
import type { FeedStorage } from './types.js';

/** Stable agent id: Studio, the workflow, and the tool log all key off this. */
export const MEMORY_EDITOR_AGENT_ID = 'memory-editor';

const MEMORY_EDITOR_NAME = 'Memory Editor';

/** The editor makes many tool calls per batch; the agent default (5) is far too low. */
const MEMORY_EDITOR_MAX_STEPS = 100;

/**
 * A short identity line. The real instructions are the rendered prompt template passed as
 * the user message (§Phase 4): it carries the batch, the index, and the folder list, all of
 * which change per run.
 */
const MEMORY_EDITOR_INSTRUCTIONS =
  'You are the memory editor for a personal knowledge base. Follow the instructions in the ' +
  'user message exactly, and make every change to the knowledge base through the provided tools.';

/** Constructor argument types, taken from the installed Agent so they cannot drift. */
type AgentConfig = ConstructorParameters<typeof Agent>[0];

export interface MemoryEditorAgentDeps {
  /** The secondary model (see `src/mastra/models.ts`). */
  model: AgentConfig['model'];
  /** The editor tools from `createMemoryTools` (`{ ...memoryTools }`). */
  tools: AgentConfig['tools'];
  /** Used only for best-effort logging of tool-input validation failures. */
  storage: FeedStorage;
}

/** The editor agent; `Agent` itself, named for call sites that only need the type. */
export type MemoryEditorAgent = Agent;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The parts of the tool execution context the hook reads. */
interface ToolExecutionContextLike {
  requestContext?: { get(key: string): unknown };
}

/** Pipeline run id of the current tool call, when the call was made by a pipeline run. */
function runIdOf(context: unknown): string | undefined {
  const requestContext = (context as ToolExecutionContextLike | undefined)?.requestContext;
  const value = requestContext?.get(KB_RUN_ID_KEY);
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * The memory editor agent. Stateless per run: no memory, no workspace, no ToolSearch — the
 * whole context arrives in the rendered prompt.
 *
 * Successful tool calls already log themselves (`withLog` in `./tools`). The agent-level
 * `afterToolCall` hook covers the one case they cannot: input-validation failures, which
 * Mastra reports as `{ error: true, validationErrors }` (`isValidationError`) and never
 * passes to a tool's `execute`. The hook only observes, so its logging is best-effort — a
 * logging error must not fail the tool call.
 */
export function createMemoryEditorAgent({ model, tools, storage }: MemoryEditorAgentDeps): MemoryEditorAgent {
  return new Agent({
    id: MEMORY_EDITOR_AGENT_ID,
    name: MEMORY_EDITOR_NAME,
    instructions: MEMORY_EDITOR_INSTRUCTIONS,
    model,
    tools,
    defaultOptions: { maxSteps: MEMORY_EDITOR_MAX_STEPS },
    hooks: {
      // Hook context fields are `toolName`/`input`; the log wants `tool`/`arguments`.
      afterToolCall: async ({ toolName, input, output, context }) => {
        if (!isValidationError(output)) return;
        try {
          await storage.logToolCall({
            tool: toolName,
            arguments: input,
            output,
            runId: runIdOf(context),
          });
        } catch (error) {
          console.error(
            `[knowledge-base] failed to log tool validation failure for ${toolName}: ${errorMessage(error)}`,
          );
        }
      },
    },
  });
}
