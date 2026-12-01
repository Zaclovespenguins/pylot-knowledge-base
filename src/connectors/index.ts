import type { FeedConnector } from '../types.js';
import type { gmail_v1 } from '@googleapis/gmail';
import { createGmailClient, createGmailConnector } from './gmail.js';
import { createAmazonOrdersConnector } from './amazon-orders.js';
import { createIcloudCalendarConnector, ICLOUD_CALENDAR_REQUIRED_TOOLS } from './icloud-calendar.js';
import { createIcloudMailConnector, ICLOUD_MAIL_REQUIRED_TOOLS } from './icloud-mail.js';
import { missingTools, type McpToolMap } from './types.js';

export { createAmazonOrdersConnector, parseOrdersOutput } from './amazon-orders.js';
export type { AmazonOrdersConnectorOptions } from './amazon-orders.js';
export { createGmailClient, createGmailConnector, gmailBody, gmailFolder, GMAIL_SCOPE } from './gmail.js';
export type { GmailClientConfig, GmailConnectorOptions } from './gmail.js';
export {
  createIcloudMailConnector,
  icloudFolderKey,
  parseIcloudReadEmail,
  ICLOUD_MAIL_REQUIRED_TOOLS,
} from './icloud-mail.js';
export type { IcloudMailConnectorOptions, IcloudReadEmail } from './icloud-mail.js';
export {
  createIcloudCalendarConnector,
  icloudEventSourceId,
  ICLOUD_CALENDAR_REQUIRED_TOOLS,
} from './icloud-calendar.js';
export type { IcloudCalendarConnectorOptions } from './icloud-calendar.js';
export { callMcpTool, mcpResultText, missingTools } from './types.js';
export type { McpToolMap, ParsedAddress } from './types.js';

/** Opt-in connectors: scrape a third-party site, so enable via `MEMORY_CONNECTORS=...,amazon-orders`. */
export const OPT_IN_CONNECTOR_IDS = ['amazon-orders'] as const;

/** Connector ids in their default (and run) order. */
export const DEFAULT_CONNECTOR_IDS = ['gmail', 'icloud-mail', 'icloud-calendar'] as const;

export interface DefaultConnectorsOptions {
  /** Gmail API client; built from the `GMAIL_*` environment variables when omitted. */
  gmailClient?: gmail_v1.Gmail;
  /** `icloudTools` from `src/mastra/mcp/icloud.ts`. */
  icloudTools?: McpToolMap;
  /** Connector ids to enable; defaults to `MEMORY_CONNECTORS`, else all of `DEFAULT_CONNECTOR_IDS`. */
  enabled?: string[];
  /** Defaults to `GMAIL_USER_EMAIL`. Gmail is skipped (with a warning) when it or the credentials are unset. */
  gmailUserEmail?: string;
  /** Environment to read defaults from; `process.env` by default. */
  env?: Record<string, string | undefined>;
}

/** Comma list of connector ids. Unset means all defaults; an empty string means none. */
export function parseEnabledConnectors(value: string | undefined): string[] {
  if (value === undefined) return [...DEFAULT_CONNECTOR_IDS];
  return value
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
}

function warnSkip(id: string, reason: string): void {
  console.warn(`[knowledge-base] connector ${id} skipped: ${reason}`);
}

function hasTools(id: string, tools: McpToolMap | undefined, required: readonly string[]): boolean {
  const missing = missingTools(tools, required);
  if (missing.length > 0) warnSkip(id, `MCP tools not available: ${missing.join(', ')}`);
  return missing.length === 0;
}

/** Build the enabled connectors, skipping any whose configuration or MCP tools are missing. */
export function createDefaultConnectors(options: DefaultConnectorsOptions = {}): FeedConnector[] {
  const env = options.env ?? process.env;
  const enabled = [...new Set(options.enabled ?? parseEnabledConnectors(env.MEMORY_CONNECTORS))];
  const connectors: FeedConnector[] = [];

  for (const id of enabled) {
    if (id === 'gmail') {
      const userEmail = (options.gmailUserEmail ?? env.GMAIL_USER_EMAIL ?? '').trim();
      const credentialVars = options.gmailClient ? [] : ['GMAIL_CLIENT_ID', 'GMAIL_CLIENT_SECRET', 'GMAIL_REFRESH_TOKEN'];
      const missing = [...(userEmail ? [] : ['GMAIL_USER_EMAIL']), ...credentialVars.filter((name) => !env[name]?.trim())];
      if (missing.length > 0) {
        warnSkip(id, `${missing.join(', ')} not set`);
        continue;
      }
      const gmail =
        options.gmailClient ??
        createGmailClient({
          clientId: env.GMAIL_CLIENT_ID as string,
          clientSecret: env.GMAIL_CLIENT_SECRET as string,
          redirectUri: env.GMAIL_REDIRECT_URI,
          refreshToken: env.GMAIL_REFRESH_TOKEN as string,
        });
      connectors.push(createGmailConnector({ gmail, userEmail }));
    } else if (id === 'icloud-mail') {
      if (hasTools(id, options.icloudTools, ICLOUD_MAIL_REQUIRED_TOOLS)) {
        connectors.push(createIcloudMailConnector({ tools: options.icloudTools as McpToolMap }));
      }
    } else if (id === 'icloud-calendar') {
      if (hasTools(id, options.icloudTools, ICLOUD_CALENDAR_REQUIRED_TOOLS)) {
        connectors.push(createIcloudCalendarConnector({ tools: options.icloudTools as McpToolMap }));
      }
    } else if (id === 'amazon-orders') {
      connectors.push(
        createAmazonOrdersConnector({ python: env.AMAZON_ORDERS_PYTHON, script: env.AMAZON_ORDERS_SCRIPT }),
      );
    } else {
      warnSkip(id, `unknown connector (known: ${[...DEFAULT_CONNECTOR_IDS, ...OPT_IN_CONNECTOR_IDS].join(', ')})`);
    }
  }
  return connectors;
}
