/**
 * Phase 8: injects the knowledge-base context block (profile, unfiled notes, index) into
 * every model step of the main agent as a tagged system message. Tagged, so it never
 * collides with the agent's own instructions or other processors' system messages, and so
 * it can be replaced in place when the memory changes mid-run (e.g. after `remember`).
 */
import type { MessageList } from '@mastra/core/agent';
import type { ProcessInputStepArgs, ProcessInputStepResult, Processor } from '@mastra/core/processors';

import type { RecallProvider } from './types.js';

/** Tag of the system message this processor owns. Only it may clear or replace that message. */
export const KB_RECALL_SYSTEM_TAG = 'knowledge-base-recall';

/** Processor id, as used in traces and in the agent's `inputProcessors` list. */
export const KB_RECALL_PROCESSOR_ID = 'knowledge-base-recall';

/** Tool whose calls invalidate the cached block: a note saved in this step must show up next step. */
const REMEMBER_TOOL_ID = 'remember';

const CONTEXT_KEY = 'knowledgeBaseRecallContext';
const REMEMBER_SEEN_KEY = 'knowledgeBaseRecallRememberCalls';

export interface KnowledgeBaseRecallProcessorOptions {
  recall: RecallProvider;
  /** Character cap forwarded to `recall.contextBlock()`; the provider default applies when omitted. */
  maxChars?: number;
}

function textOfPart(part: unknown): string {
  if (typeof part === 'object' && part !== null && 'text' in part) {
    const text = (part as { text?: unknown }).text;
    if (typeof text === 'string') return text;
  }
  return '';
}

/** The text of a system message, whether its content is a string or a list of parts. */
function systemText(message: { content: unknown }): string {
  const { content } = message;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(textOfPart).join('');
  return '';
}

function toolNameOf(entry: unknown): string | undefined {
  if (typeof entry !== 'object' || entry === null) return undefined;
  const name = (entry as { toolName?: unknown }).toolName;
  return typeof name === 'string' ? name : undefined;
}

/** How many completed steps called the `remember` tool so far in this run. */
function rememberCallsIn(steps: readonly unknown[]): number {
  let count = 0;
  for (const step of steps) {
    if (typeof step !== 'object' || step === null) continue;
    const { toolCalls, toolResults } = step as { toolCalls?: unknown; toolResults?: unknown };
    const entries = Array.isArray(toolCalls) && toolCalls.length > 0 ? toolCalls : toolResults;
    if (!Array.isArray(entries)) continue;
    count += entries.filter((entry) => toolNameOf(entry) === REMEMBER_TOOL_ID).length;
  }
  return count;
}

/**
 * Installs `recall.contextBlock()` as the single tagged system message it owns.
 *
 * The block is cached in the per-request `state`, so it is built once per request and
 * re-built only after a step that called `remember`. The clear/add pair is skipped when
 * the tagged message already carries exactly this block.
 */
export class KnowledgeBaseRecallProcessor implements Processor<typeof KB_RECALL_PROCESSOR_ID> {
  readonly id = KB_RECALL_PROCESSOR_ID;
  readonly name = 'Knowledge Base Recall';

  private readonly recall: RecallProvider;
  private readonly maxChars: number | undefined;

  constructor({ recall, maxChars }: KnowledgeBaseRecallProcessorOptions) {
    this.recall = recall;
    this.maxChars = maxChars;
  }

  async processInputStep({ messageList, state, steps }: ProcessInputStepArgs): Promise<ProcessInputStepResult> {
    const rememberCalls = rememberCallsIn(steps);
    const seenRememberCalls = typeof state[REMEMBER_SEEN_KEY] === 'number' ? state[REMEMBER_SEEN_KEY] : 0;
    const cached = state[CONTEXT_KEY];
    const needsBlock = typeof cached !== 'string' || rememberCalls > seenRememberCalls;

    let block = typeof cached === 'string' ? cached : '';
    if (needsBlock) {
      block = await this.readBlock();
      state[CONTEXT_KEY] = block;
    }
    state[REMEMBER_SEEN_KEY] = Math.max(seenRememberCalls, rememberCalls);

    if (!this.isInstalled(messageList, block)) {
      messageList.clearSystemMessages(KB_RECALL_SYSTEM_TAG);
      messageList.addSystem(block, KB_RECALL_SYSTEM_TAG);
    }
    return { messageList };
  }

  private readBlock(): Promise<string> {
    return this.maxChars === undefined ? this.recall.contextBlock() : this.recall.contextBlock({ maxChars: this.maxChars });
  }

  /** True when this processor's tag holds exactly one message whose text is already `block`. */
  private isInstalled(messageList: MessageList, block: string): boolean {
    const installed = messageList.getSystemMessages(KB_RECALL_SYSTEM_TAG);
    return installed.length === 1 && systemText(installed[0]) === block;
  }
}
