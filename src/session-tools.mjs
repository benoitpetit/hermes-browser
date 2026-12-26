import { z } from 'zod';

/** Ordered session-restore definitions composed into the 107-tool registry. */
export function createSessionToolDefinitions({ browserAction, broker }) {
  return [
    ['browser_sessions', {
      description: 'Lists or restores recently closed Chrome tabs/windows (session restore). action:list returns bounded metadata with redacted URLs and session ids and is read-only/ungated. action:restore reopens the tab/window identified by a session_id and requires confirm:true with dry_run planning; restored tabs still need a fresh confirmed browser_select_tab before control.',
      annotations: browserAction,
      inputSchema: z.object({
        action: z.enum(['list', 'restore']).optional().default('list'),
        session_id: z.string().min(1).max(200).optional(),
        max_results: z.number().int().min(1).max(25).optional().default(10),
      }).refine((value) => value.action === 'list' || Boolean(value.session_id), {
        message: 'Provide session_id to restore.',
      }),
      handler: async (args) => broker.request('browser.sessions', args),
    }],
  ];
}
