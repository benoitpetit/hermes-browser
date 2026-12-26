import { z } from 'zod';
import { httpOnlyUrl } from './http-only-url.mjs';

/** Ordered history definitions composed into the 107-tool registry. */
export function createHistoryToolDefinitions({ readOnly, destructiveAction, broker }) {
  return [
    ['browser_history_list', {
      description: 'Lists browsing history, optionally filtered by text and a time range. History URLs are redacted by default (secret query parameters and credentials); set redact:false to receive exact URLs, which is required when deleting history by URL. History can include sensitive pages; bound the result with maxResults.',
      annotations: readOnly,
      inputSchema: z.object({
        query: z.string().max(500).optional(),
        startTime: z.number().int().optional(),
        endTime: z.number().int().optional(),
        maxResults: z.number().int().min(1).max(1000).optional().default(100),
        redact: z.boolean().optional().default(true),
      }),
      handler: async (args) => broker.request('browser.history_list', { ...args, redact: args.redact ?? true }),
    }],
    ['browser_history_delete', {
      description: 'Deletes all visits for one HTTP(S) URL, or a time range. Non-http(s) URL schemes are rejected. This is destructive; confirm with the user before calling it.',
      annotations: destructiveAction,
      inputSchema: z.object({
        url: httpOnlyUrl('browser_history_delete url').optional(),
        startTime: z.number().int().optional(),
        endTime: z.number().int().optional(),
        dry_run: z.boolean().optional().default(false),
      }).refine((value) => value.url !== undefined || (value.startTime !== undefined && value.endTime !== undefined), {
        message: 'Provide url or both startTime and endTime.',
      }),
      handler: async (args) => broker.request('browser.history_delete', args),
    }],
  ];
}
