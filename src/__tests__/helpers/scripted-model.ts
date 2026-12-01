import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';

// Types derived from the mock so this helper does not import ai-sdk internals.
type MockConfig = ConstructorParameters<typeof MastraLanguageModelV2Mock>[0];
type GenerateFn = Extract<NonNullable<MockConfig['doGenerate']>, (...args: never[]) => unknown>;
type GenerateResult = Awaited<ReturnType<GenerateFn>>;
type StreamFn = Extract<NonNullable<MockConfig['doStream']>, (...args: never[]) => unknown>;
type StreamResult = Awaited<ReturnType<StreamFn>>;
type StreamPart = StreamResult['stream'] extends ReadableStream<infer P> ? P : never;
type FinishReason = GenerateResult['finishReason'];

/** What the model received on one call; `prompt` holds the messages for that agent step. */
export type ModelCallOptions = MastraLanguageModelV2Mock['doGenerateCalls'][number];
type PromptMessage = ModelCallOptions['prompt'][number];
type PromptPart = Exclude<PromptMessage['content'], string>[number];

export interface ScriptedToolCall {
  /** The key in the agent's `tools` record (the name the model is offered). */
  toolName: string;
  /** Tool arguments. A string is sent verbatim, e.g. to script malformed JSON. */
  args: Record<string, unknown> | string;
}

/**
 * One model call. Tool calls finish with `tool-calls`, anything else with `stop`, unless
 * `finishReason` overrides it. An `error` step makes that model call throw.
 */
export type ScriptedStep =
  | { text?: string; toolCalls?: ScriptedToolCall[]; finishReason?: FinishReason }
  | { error: Error | string };

export type ScriptedModel = MastraLanguageModelV2Mock & {
  /** Options of every model call (generate and stream), in order: `calls[n].prompt` is step n's input. */
  readonly calls: ModelCallOptions[];
  /** Scripted steps not consumed yet. */
  readonly remaining: number;
};

const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };

/**
 * Deterministic model for agent tests: model call N returns `steps[N]`, whether the agent
 * uses `generate()` (doGenerate) or `stream()` (doStream). Running out of steps throws a
 * readable error instead of the mock's array-form TypeError.
 */
export function scriptedModel(steps: ScriptedStep[]): ScriptedModel {
  const calls: ModelCallOptions[] = [];
  let next = 0;

  const take = (method: 'doGenerate' | 'doStream', options: ModelCallOptions) => {
    calls.push(options);
    const index = next++;
    const step = steps[index];
    if (!step) {
      throw new Error(
        `scriptedModel: model call #${index + 1} (${method}) has no scripted step; ` +
          `only ${steps.length} step(s) were scripted`,
      );
    }
    if ('error' in step) throw typeof step.error === 'string' ? new Error(step.error) : step.error;
    return { step, index };
  };

  const model = new MastraLanguageModelV2Mock({
    provider: 'scripted',
    modelId: 'scripted-model',
    doGenerate: async (options) => {
      const { step, index } = take('doGenerate', options);
      return toGenerateResult(step, index);
    },
    doStream: async (options) => {
      const { step, index } = take('doStream', options);
      return toStreamResult(step, index);
    },
  });

  return Object.defineProperties(model, {
    calls: { get: () => calls },
    remaining: { get: () => Math.max(0, steps.length - next) },
  }) as ScriptedModel;
}

type ContentStep = Exclude<ScriptedStep, { error: unknown }>;

function toolCallParts(step: ContentStep, index: number) {
  return (step.toolCalls ?? []).map((call, j) => ({
    type: 'tool-call' as const,
    toolCallId: `call-${index}-${j}`,
    toolName: call.toolName,
    input: typeof call.args === 'string' ? call.args : JSON.stringify(call.args),
  }));
}

function finishReasonOf(step: ContentStep): FinishReason {
  return step.finishReason ?? (step.toolCalls?.length ? 'tool-calls' : 'stop');
}

function toGenerateResult(step: ContentStep, index: number): GenerateResult {
  return {
    content: [
      ...(step.text ? [{ type: 'text' as const, text: step.text }] : []),
      ...toolCallParts(step, index),
    ],
    finishReason: finishReasonOf(step),
    usage,
    warnings: [],
  };
}

function toStreamResult(step: ContentStep, index: number): StreamResult {
  const textId = `text-${index}`;
  const parts: StreamPart[] = [
    { type: 'stream-start', warnings: [] },
    ...(step.text
      ? [
          { type: 'text-start' as const, id: textId },
          { type: 'text-delta' as const, id: textId, delta: step.text },
          { type: 'text-end' as const, id: textId },
        ]
      : []),
    ...toolCallParts(step, index),
    { type: 'finish', finishReason: finishReasonOf(step), usage },
  ];
  return {
    stream: new ReadableStream<StreamPart>({
      start(controller) {
        for (const part of parts) controller.enqueue(part);
        controller.close();
      },
    }),
  };
}

/** Flattens a call's prompt to `role: text` lines (tool calls/results as JSON) for `toContain` checks. */
export function promptText(call: ModelCallOptions): string {
  return call.prompt.map((message) => `${message.role}: ${messageText(message)}`).join('\n\n');
}

function messageText(message: PromptMessage): string {
  if (typeof message.content === 'string') return message.content;
  return (message.content as PromptPart[]).map(partText).join('\n');
}

function partText(part: PromptPart): string {
  switch (part.type) {
    case 'text':
    case 'reasoning':
      return part.text;
    case 'tool-call':
      return `[tool-call ${part.toolName}] ${JSON.stringify(part.input)}`;
    case 'tool-result':
      return `[tool-result ${part.toolName}] ${JSON.stringify(part.output)}`;
    default:
      return `[${part.type}]`;
  }
}

/** A step content part that reports a failed tool call. */
export interface ToolFailure {
  type: 'tool-result';
  toolCallId?: string;
  toolName?: string;
  output: { type: string; value?: unknown };
}

type StepContentPart = { type?: unknown; output?: { type?: unknown; value?: unknown } };

/**
 * Tool failures from an agent result. They never reject `generate()`: thrown errors and
 * unknown tool names come back as `error-text` (or `error-json`) tool results, input
 * validation failures as `json` with `value.error === true`. Only `result.steps[].content`
 * holds all of them (`result.toolResults` misses the first two).
 */
export function toolFailures(result: { steps: ReadonlyArray<{ content: readonly unknown[] }> }): ToolFailure[] {
  return result.steps.flatMap((step) => step.content).filter(isToolFailure);
}

function isToolFailure(part: unknown): part is ToolFailure {
  const { type, output } = (part ?? {}) as StepContentPart;
  if (type !== 'tool-result' || !output) return false;
  if (output.type === 'error-text' || output.type === 'error-json') return true;
  const value = output.value as { error?: unknown } | null | undefined;
  return output.type === 'json' && typeof value === 'object' && value !== null && value.error === true;
}
