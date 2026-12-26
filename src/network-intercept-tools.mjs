import { z } from 'zod';

/** Ordered network-interception definition composed into the 107-tool registry. */
export function createNetworkInterceptToolDefinitions({ base, browserAction, broker }) {
  return [
    ['browser_network_intercept', {
      description: 'Manages per-tab interception rules for HTTP (CDP Fetch) and WebSocket/WebTransport (in-page wrapping). list/status/events inspection is read-only and ungated; set/clear/remove require confirm:true and support dry_run. WS/WebTransport rules support mock (scripted messages), block, redirect, continue, and modify (rewrite/drop frames); HTTP mock/redirect/block/continue supports status, headers, body, and redirects. WS handshake headers cannot be set by page-script wrapping (browser limitation). Events are capped at 500 per tab and redacted by default; redact:false returns raw data and must be treated as sensitive.',
      annotations: browserAction,
      inputSchema: {
        ...base,
        action: z.enum(['list', 'status', 'events', 'set', 'clear', 'remove']).optional().default('status'),
        rule_id: z.string().min(1).max(80).optional(),
        limit: z.number().int().min(1).max(500).optional().default(100),
        redact: z.boolean().optional().default(true),
        rules: z.array(z.object({
          id: z.string().min(1).max(80).optional(),
          url_contains: z.string().min(1).max(2000).optional(),
          url_regex: z.string().min(1).max(2000).optional(),
          method: z.string().min(1).max(20).optional(),
          protocol: z.enum(['auto', 'http', 'websocket', 'webtransport', 'both']).optional().default('auto'),
          action: z.enum(['mock', 'block', 'redirect', 'continue']),
          status: z.number().int().min(100).max(599).optional(),
          content_type: z.string().max(120).optional(),
          body: z.string().max(200000).optional(),
          headers: z.record(z.string()).optional(),
          redirect_url: z.string().min(1).max(4000).optional(),
          messages: z.array(z.object({
            data: z.string().max(10000).optional(),
            delay_ms: z.number().int().min(0).max(60000).optional(),
          })).max(100).optional(),
          close_after_ms: z.number().int().min(0).max(86400000).optional(),
          modify: z.object({
            data: z.string().max(10000).nullable().optional(),
            drop_incoming: z.boolean().optional(),
          }).optional(),
        })).min(1).max(20).optional(),
      },
      handler: async (args) => broker.request('browser.network_intercept', args),
    }],
  ];
}
