import { z } from 'zod';

/** Ordered network-condition definitions composed into the 107-tool registry. */
export function createNetworkToolDefinitions({ base, browserAction, broker }) {
  return [
    ['browser_network_conditions', {
      description: 'Emulates offline mode, latency, and download/upload throughput for the tab. Use browser_clear_network_conditions to reset. Network metadata may be sensitive.',
      annotations: browserAction,
      inputSchema: {
        ...base,
        offline: z.boolean().optional().default(false),
        latency_ms: z.number().int().min(0).max(120000).optional().default(0),
        download_throughput_bps: z.number().int().min(-1).max(100000000).optional().default(-1),
        upload_throughput_bps: z.number().int().min(-1).max(100000000).optional().default(-1),
      },
      handler: async (args) => broker.request('browser.network_conditions', args),
    }],
    ['browser_clear_network_conditions', {
      description: 'Clears offline/latency/throughput emulation for the tab.',
      annotations: browserAction,
      inputSchema: { ...base },
      handler: async (args) => broker.request('browser.clear_network_conditions', args),
    }],
  ];
}
