import { Agent } from '@mastra/core/agent';
import { createTool } from '@mastra/core/tools';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { promptText, scriptedModel, toolFailures } from './helpers/scripted-model.js';

function makeLookupTool(execute: (input: { name: string }) => Promise<{ ok: true; email: string }>) {
  return createTool({
    id: 'lookup_contact',
    description: 'Look up a contact email by name',
    inputSchema: z.object({ name: z.string() }),
    outputSchema: z.object({ ok: z.literal(true), email: z.string() }),
    execute,
  });
}

function makeAgent(model: ReturnType<typeof scriptedModel>, tool: ReturnType<typeof makeLookupTool>) {
  // No memory: a standalone Agent with Memory and no storage rejects every generate().
  return new Agent({
    id: 'scripted-model-test',
    name: 'Scripted Model Test',
    instructions: 'You look up contacts.',
    model,
    tools: { lookup_contact: tool },
  });
}

describe('scriptedModel', () => {
  it('drives a real tool call, then final text', async () => {
    const execute = vi.fn(async ({ name }: { name: string }) => ({
      ok: true as const,
      email: `${name.toLowerCase().replace(' ', '.')}@example.com`,
    }));
    const model = scriptedModel([
      { toolCalls: [{ toolName: 'lookup_contact', args: { name: 'Jane Doe' } }] },
      { text: 'Jane Doe is jane.doe@example.com.' },
    ]);

    const result = await makeAgent(model, makeLookupTool(execute)).generate('Find Jane Doe', { maxSteps: 5 });

    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[0]).toEqual({ name: 'Jane Doe' });
    expect(result.text).toBe('Jane Doe is jane.doe@example.com.');
    expect(result.finishReason).toBe('stop');
    expect(toolFailures(result)).toEqual([]);

    expect(model.calls).toHaveLength(2);
    expect(model.remaining).toBe(0);
    expect(model.calls[0]?.tools?.map((t) => t.name)).toEqual(['lookup_contact']);
    expect(promptText(model.calls[0]!)).toContain('Find Jane Doe');
    expect(model.calls[1]?.prompt.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool']);
    expect(promptText(model.calls[1]!)).toContain('jane.doe@example.com');
  });

  it('counts a thrown tool error as a failure while generate still resolves', async () => {
    const execute = vi.fn(async (): Promise<{ ok: true; email: string }> => {
      throw new Error('contact service unavailable');
    });
    const model = scriptedModel([
      { toolCalls: [{ toolName: 'lookup_contact', args: { name: 'Sam Example' } }] },
      { text: 'I could not look that up.' },
    ]);

    const result = await makeAgent(model, makeLookupTool(execute)).generate('Find Sam Example', { maxSteps: 5 });

    expect(execute).toHaveBeenCalledTimes(1);
    expect(result.text).toBe('I could not look that up.');
    const failures = toolFailures(result);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.output.type).toBe('error-text');
    expect(JSON.stringify(failures[0]?.output.value)).toContain('contact service unavailable');
  });

  it('counts input-validation and unknown-tool failures', async () => {
    const execute = vi.fn(async ({ name }: { name: string }) => ({ ok: true as const, email: `${name}@example.com` }));
    const model = scriptedModel([
      {
        toolCalls: [
          { toolName: 'lookup_contact', args: { name: 42 } },
          { toolName: 'no_such_tool', args: {} },
        ],
      },
      { text: 'Done.' },
    ]);

    const result = await makeAgent(model, makeLookupTool(execute)).generate('go', { maxSteps: 5 });

    expect(execute).not.toHaveBeenCalled();
    expect(toolFailures(result).map((f) => f.output.type).sort()).toEqual(['error-text', 'json']);
  });

  it('fails with a readable error when the script runs out', async () => {
    const model = scriptedModel([{ toolCalls: [{ toolName: 'lookup_contact', args: { name: 'Jane Doe' } }] }]);
    const agent = makeAgent(model, makeLookupTool(async () => ({ ok: true, email: 'jane.doe@example.com' })));

    await expect(agent.generate('go', { maxSteps: 5 })).rejects.toThrow(/no scripted step/);
  });

  it('makes generate reject on an error step', async () => {
    const model = scriptedModel([{ error: 'model server unreachable' }]);
    const agent = makeAgent(model, makeLookupTool(async () => ({ ok: true, email: 'jane.doe@example.com' })));

    await expect(agent.generate('go', { maxSteps: 5 })).rejects.toThrow(/model server unreachable/);
    expect(model.calls).toHaveLength(1); // Mastra does not retry the failed call by default
  });
});
