import { Agent } from '@mastra/core/agent';
import { isValidationError } from '@mastra/core/tools';

import { KB_RUN_ID_KEY } from './tools.js';
import type { createTriageTools } from './triage-tools.js';
import type { FeedStorage } from './types.js';

/** Stable agent id: Studio, the workflow, and the tool log all key off this. */
export const TRIAGE_AGENT_ID = 'triage-agent';

const TRIAGE_AGENT_NAME = 'Triage Agent';

/** Triage makes at most one tool call per item; the editor's 100 would be far too many. */
const TRIAGE_AGENT_MAX_STEPS = 25;

/**
 * A short identity line. The real instructions are the rendered triage prompt template
 * passed as the user message: it carries the untriaged rows and the page index.
 */
const TRIAGE_AGENT_INSTRUCTIONS = 'Files untriaged feed rows as structured items.';

/** Constructor argument types, taken from the installed Agent so they cannot drift. */
type AgentConfig = ConstructorParameters<typeof Agent>[0];

export interface TriageAgentDeps {
  /** The secondary model (see `src/mastra/models.ts`). */
  model: AgentConfig['model'];
  /** The triage tools from `createTriageTools`. */
  tools: ReturnType<typeof createTriageTools>;
  /** Used only for best-effort logging of tool-input validation failures. */
  storage: FeedStorage;
}

/** The triage agent; `Agent` itself, named for call sites that only need the type. */
export type TriageAgent = Agent;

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
 * The triage agent. Stateless per run: no memory, no workspace, no ToolSearch — the untriaged
 * rows and the index arrive in the rendered prompt.
 *
 * Successful tool calls already log themselves (`withLog` in `./tools`). The agent-level
 * `afterToolCall` hook covers the one case they cannot: input-validation failures, which
 * Mastra reports as `{ error: true, validationErrors }` (`isValidationError`) and never
 * passes to a tool's `execute`. The hook only observes, so its logging is best-effort — a
 * logging error must not fail the tool call.
 */
export function createTriageAgent({ model, tools, storage }: TriageAgentDeps): TriageAgent {
  return new Agent({
    id: TRIAGE_AGENT_ID,
    name: TRIAGE_AGENT_NAME,
    description: 'Turns untriaged feed rows into structured triage items.',
    instructions: TRIAGE_AGENT_INSTRUCTIONS,
    model,
    tools,
    defaultOptions: { maxSteps: TRIAGE_AGENT_MAX_STEPS },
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
            `[knowledge-base] failed to log triage tool validation failure for ${toolName}: ${errorMessage(error)}`,
          );
        }
      },
    },
  });
}
