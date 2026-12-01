import type { Tool } from '@mastra/core/tools';
import { isValidationError } from '@mastra/core/tools';
import { getMcpCallToolContent } from '@mastra/mcp';

/** Tools as returned by `MCPClient.listTools()`, keyed `<server>_<tool>`. */
export type McpToolMap = Record<string, Tool<any, any, any, any>>;

/** A parsed `Name <addr>` or bare address. */
export interface ParsedAddress {
  name: string | null;
  address: string;
}

/**
 * Call an MCP tool directly (no LLM). Server-side errors throw (MastraError); invalid
 * arguments or an output that fails the tool's schema resolve to a ValidationError,
 * which is turned into a throw here so callers only have one failure path.
 */
export async function callMcpTool(
  tools: McpToolMap,
  name: string,
  args: Record<string, unknown>,
  abortSignal?: AbortSignal,
): Promise<unknown> {
  const tool = tools[name];
  if (!tool?.execute) throw new Error(`MCP tool not available: ${name}`);
  const out = await tool.execute(args, abortSignal ? { abortSignal } : undefined);
  if (isValidationError(out)) throw new Error(`MCP tool ${name} failed validation: ${out.message}`);
  return out;
}

/** Names from `names` that are missing (or not executable) in `tools`. */
export function missingTools(tools: McpToolMap | undefined, names: readonly string[]): string[] {
  return names.filter((name) => !tools?.[name]?.execute);
}

type TextBlock = { type?: unknown; text?: unknown };

function blocksText(blocks: unknown): string | null {
  if (!Array.isArray(blocks)) return null;
  return (blocks as TextBlock[])
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text as string)
    .join('\n');
}

/**
 * Text of any MCP success shape: FastMCP-wrapped `{ result: string }` (Gmail), a raw
 * CallToolResult `{ content: [...] }` (iCloud tools without an output schema), or a
 * structured value such as `{ items, total }` whose text is on the hidden content symbol.
 */
export function mcpResultText(out: unknown): string {
  if (typeof out === 'string') return out;
  if (!out || typeof out !== 'object') return '';
  const value = out as { result?: unknown; content?: unknown };
  if (typeof value.result === 'string') return value.result;
  if (value.result && typeof value.result === 'object') {
    const inner = (value.result as { content?: unknown }).content;
    if (typeof inner === 'string') return inner;
  }
  return blocksText(value.content) ?? blocksText(getMcpCallToolContent(out)) ?? '';
}

/** `{ items }` of an iCloud list tool, or a clear error when the shape is unexpected. */
export function listItems(out: unknown, toolName: string): Array<Record<string, unknown>> {
  const items = (out as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) throw new Error(`Unexpected output from ${toolName}: no items array`);
  return items.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object');
}

/** ISO 8601 UTC with seconds and no milliseconds (`2026-01-01T00:00:00Z`); null if unparseable. */
export function toIsoUtc(value: string | number | Date | null | undefined): string | null {
  if (value === null || value === undefined || value === '') return null;
  const ms = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Cursor as epoch ms, or null for a missing or unparseable cursor (treated as a first run). */
export function cursorMs(cursor: string | null): number | null {
  if (!cursor) return null;
  const ms = Date.parse(cursor);
  return Number.isFinite(ms) ? ms : null;
}

export function truncationMarker(omittedChars: number): string {
  return `\n… [truncated ${omittedChars} chars]`;
}

/** Cut `text` to `maxChars`, appending a marker that says how much was dropped. */
export function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars) + truncationMarker(text.length - maxChars);
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\(.)/g, '$1').trim();
  }
  return trimmed;
}

/** Parse `Display Name <addr>`, `"Last, First" <addr>`, `<addr>`, or a bare address. */
export function parseAddress(raw: string | null | undefined): ParsedAddress | null {
  const text = (raw ?? '').trim();
  if (!text) return null;
  const match = text.match(/^(.*?)\s*<([^<>]+)>\s*$/);
  if (match) {
    const name = unquote(match[1]);
    return { name: name || null, address: match[2].trim() };
  }
  return { name: null, address: text };
}

/** Split a header address list on commas that are outside quotes and angle brackets. */
export function splitAddressList(raw: string): string[] {
  const parts: string[] = [];
  let current = '';
  let inQuotes = false;
  let inAngle = false;
  for (const ch of raw) {
    if (ch === '"' && !inAngle) inQuotes = !inQuotes;
    else if (ch === '<' && !inQuotes) inAngle = true;
    else if (ch === '>' && !inQuotes) inAngle = false;
    if (ch === ',' && !inQuotes && !inAngle) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
}

/** Parsed addresses of a `To`/`Cc` header; placeholders such as `[not present ...]` yield `[]`. */
export function parseAddressList(raw: string | null | undefined): ParsedAddress[] {
  const text = (raw ?? '').trim();
  if (!text || /^\[.*\]$/.test(text)) return [];
  return splitAddressList(text)
    .map((part) => parseAddress(part))
    .filter((addr): addr is ParsedAddress => addr !== null);
}
