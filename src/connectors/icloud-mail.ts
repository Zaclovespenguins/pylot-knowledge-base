import type { FeedConnector, FeedEvent } from '../types.js';
import {
  callMcpTool,
  cursorMs,
  listItems,
  mcpResultText,
  parseAddress,
  parseAddressList,
  toIsoUtc,
  truncateText,
  type McpToolMap,
} from './types.js';

export const ICLOUD_LIST_EMAILS_TOOL = 'icloud_list-emails';
export const ICLOUD_READ_EMAIL_TOOL = 'icloud_read-email';
export const ICLOUD_MAIL_REQUIRED_TOOLS = [ICLOUD_LIST_EMAILS_TOOL, ICLOUD_READ_EMAIL_TOOL] as const;

/** `list-emails` has no pagination; 50 is its maximum `count`. */
const LIST_COUNT = 50;

/**
 * Mirror of the server's FOLDER_ALIASES, so display names (`Sent Messages`) and keys
 * (`sent`) share one sourceid space.
 */
const FOLDER_KEYS: Record<string, string> = {
  inbox: 'inbox',
  in: 'inbox',
  sent: 'sent',
  'sent messages': 'sent',
  drafts: 'drafts',
  trash: 'trash',
  'deleted messages': 'trash',
  archive: 'archive',
  junk: 'junk',
  spam: 'junk',
};

export interface IcloudMailConnectorOptions {
  tools: McpToolMap;
  /** Folder keys or display names; default `['inbox']`. */
  folders?: string[];
  maxBodyChars?: number;
}

export interface IcloudReadEmail {
  to: string;
  cc: string;
  body: string;
}

/** Canonical folder key (`inbox|sent|drafts|trash|archive|junk`); throws for an unknown folder. */
export function icloudFolderKey(folder: string): string {
  const key = FOLDER_KEYS[folder.trim().toLowerCase()];
  if (!key) throw new Error(`Unknown iCloud mail folder: ${folder}`);
  return key;
}

/** Split `read-email` text into To/CC headers and the body (attachments trailer removed). */
export function parseIcloudReadEmail(text: string): IcloudReadEmail {
  const separator = '\n\n---\n\n';
  const index = text.indexOf(separator);
  if (index < 0) return { to: '', cc: '', body: text.trim() };
  const head = text.slice(0, index);
  const body = text
    .slice(index + separator.length)
    .replace(/\n\nAttachments \(\d+\):\n(?:- .*(?:\n|$))+$/, '');
  const header = (name: string) => head.match(new RegExp(`^${name}: (.*)$`, 'm'))?.[1]?.trim() ?? '';
  return { to: header('To'), cc: header('CC'), body };
}

/** Read state across the local (`read`, `unread`) and cloud (`flags`, `unread`) item shapes. */
function isRead(item: Record<string, unknown>): boolean | null {
  if (typeof item.unread === 'boolean') return !item.unread;
  if (typeof item.read === 'boolean') return item.read;
  if (Array.isArray(item.flags)) return item.flags.includes('\\Seen');
  return null;
}

function itemUid(item: Record<string, unknown>): string | null {
  const uid = item.uid ?? item.id ?? item.ref;
  return typeof uid === 'string' || typeof uid === 'number' ? String(uid) : null;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function createIcloudMailConnector(options: IcloudMailConnectorOptions): FeedConnector {
  const { tools, folders = ['inbox'], maxBodyChars = 8000 } = options;
  const folderKeys = [...new Set(folders.map(icloudFolderKey))];

  async function toEvent(folder: string, uid: string, ms: number, item: Record<string, unknown>): Promise<FeedEvent> {
    const out = await callMcpTool(tools, ICLOUD_READ_EMAIL_TOOL, { uid, folder });
    const read = parseIcloudReadEmail(mcpResultText(out));
    const subject = text(item.subject);
    const sender = parseAddress(text(item.from));
    const account = text(item.account);
    return {
      source: 'email',
      sourceid: `icloud:${folder}:${uid}`,
      timestamp: toIsoUtc(ms) as string,
      title: subject || '(no subject)',
      content: truncateText(read.body, maxBodyChars),
      ...(account ? { emailAccount: account } : {}),
      emailFolderName: folder,
      emailIsRead: isRead(item),
      emailSenderAddress: sender?.address ?? null,
      emailSenderName: sender?.name ?? null,
      emailSubject: subject,
      emailToAddresses: parseAddressList(read.to || text(item.to)).map((addr) => addr.address),
    };
  }

  return {
    id: 'icloud-mail',
    source: 'email',
    async fetchSince(cursor) {
      const sinceMs = cursorMs(cursor);
      const events: FeedEvent[] = [];
      let newest: number | null = null;
      for (const folder of folderKeys) {
        const out = await callMcpTool(tools, ICLOUD_LIST_EMAILS_TOOL, { folder, count: LIST_COUNT });
        for (const item of listItems(out, ICLOUD_LIST_EMAILS_TOOL)) {
          const uid = itemUid(item);
          const ms = typeof item.date === 'string' ? Date.parse(item.date) : NaN;
          if (!uid || !Number.isFinite(ms)) continue;
          // No server-side date filter: keep items at or after the cursor; duplicates are ignored on insert.
          if (sinceMs !== null && ms < sinceMs) continue;
          events.push(await toEvent(folder, uid, ms, item));
          if (newest === null || ms > newest) newest = ms;
        }
      }
      return { events, nextCursor: newest !== null ? toIsoUtc(newest) : sinceMs !== null ? cursor : null };
    },
  };
}
