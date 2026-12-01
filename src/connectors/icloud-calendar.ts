import type { FeedConnector, FeedEvent } from '../types.js';
import { callMcpTool, listItems, toIsoUtc, type McpToolMap } from './types.js';

export const ICLOUD_LIST_EVENTS_TOOL = 'icloud_list-events';
export const ICLOUD_CALENDAR_REQUIRED_TOOLS = [ICLOUD_LIST_EVENTS_TOOL] as const;

/** `list-events` has no pagination; 50 is its maximum `count`. */
const LIST_COUNT = 50;

export interface IcloudCalendarConnectorOptions {
  tools: McpToolMap;
  /** Look-ahead window passed to `list-events` (1-365). */
  daysAhead?: number;
  now?: () => Date;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * `uid` names the series (occurrences of a recurring event share it), so the start
 * time makes the sourceid unique per occurrence. Never use `ref`: it is the CalDAV URL
 * in cloud mode.
 */
export function icloudEventSourceId(uid: string, startIso: string): string {
  return `icloud-cal:${uid}:${startIso}`;
}

function toEvent(item: Record<string, unknown>): FeedEvent | null {
  const uid = text(item.uid);
  const start = toIsoUtc(text(item.start));
  if (!uid || !start) return null;
  const summary = text(item.summary);
  const description = text(item.description);
  const calendarName = text(item.calendarName) || text(item.calendar);
  return {
    source: 'calendar',
    sourceid: icloudEventSourceId(uid, start),
    timestamp: start,
    title: summary || '(no title)',
    ...(description ? { content: description } : {}),
    calendarEventStartDate: start,
    calendarEventEndDate: toIsoUtc(text(item.end)),
    calendarEventLocation: text(item.location) || null,
    // Always false in the mock's local mode; only cloud mode reports the real value.
    calendarEventIsAllDay: item.isAllDay === true,
    ...(calendarName ? { calendarName } : {}),
    recurrenceRule: null,
    recurrenceOccurrenceDate: null,
  };
}

/**
 * Forward snapshot of upcoming events: `list-events` has no "since" filter, so the cursor
 * is only bookkeeping (last run time) and duplicates are absorbed by the per-occurrence
 * sourceid. Edits to already-ingested events are not picked up.
 */
export function createIcloudCalendarConnector(options: IcloudCalendarConnectorOptions): FeedConnector {
  const { tools, daysAhead = 30, now = () => new Date() } = options;
  return {
    id: 'icloud-calendar',
    source: 'calendar',
    async fetchSince() {
      const out = await callMcpTool(tools, ICLOUD_LIST_EVENTS_TOOL, { count: LIST_COUNT, daysAhead });
      const seen = new Set<string>();
      const events: FeedEvent[] = [];
      for (const item of listItems(out, ICLOUD_LIST_EVENTS_TOOL)) {
        const event = toEvent(item);
        if (!event || seen.has(event.sourceid)) continue;
        seen.add(event.sourceid);
        events.push(event);
      }
      return { events, nextCursor: toIsoUtc(now()) };
    },
  };
}
