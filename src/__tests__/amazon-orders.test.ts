import { describe, expect, it } from 'vitest';
import { createAmazonOrdersConnector, createDefaultConnectors } from '../connectors/index.js';

const event = { source: 'order', sourceid: 'amazon-order:000-0000000-0000000', timestamp: '2026-11-20T00:00:00Z', title: 'Amazon order: Widget' };

describe('amazon-orders connector', () => {
  it('passes limit/cursor to the script and returns validated events', async () => {
    let args: string[] = [];
    const c = createAmazonOrdersConnector({
      run: async (_cmd, a) => ((args = a), JSON.stringify({ events: [event], nextCursor: 'c1' })),
    });
    expect(await c.fetchSince(null)).toEqual({ events: [event], nextCursor: 'c1' });
    expect(args).toContain('5');
  });

  it('rejects malformed output', async () => {
    const c = createAmazonOrdersConnector({ run: async () => JSON.stringify({ events: [{ source: 'order' }] }) });
    await expect(c.fetchSince(null)).rejects.toThrow('malformed');
  });

  it('is opt-in', () => {
    expect(createDefaultConnectors({ enabled: ['amazon-orders'], env: {} }).map((c) => c.id)).toEqual(['amazon-orders']);
  });
});
