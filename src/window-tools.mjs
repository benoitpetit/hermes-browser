import { z } from 'zod';
import { httpOnlyUrl } from './http-only-url.mjs';

/** Ordered Chrome-window definitions composed into the 107-tool registry. */
export function createWindowToolDefinitions({ readOnly, browserAction, destructiveAction, broker }) {
  return [
    ['browser_windows_list', {
      description: 'Lists Chrome windows with focus, incognito, state, and geometry. Read-only; it does not enumerate tabs.',
      annotations: readOnly,
      inputSchema: z.object({}),
      handler: async () => broker.request('browser.windows_list', {}),
    }],
    ['browser_windows_open', {
      description: 'Opens a new Chrome window, optionally with an HTTP(S) URL, size, position, incognito mode, or state. This creates browser state. Non-http(s) URL schemes are rejected.',
      annotations: browserAction,
      inputSchema: z.object({
        url: httpOnlyUrl('browser_windows_open url').optional(),
        incognito: z.boolean().optional(),
        width: z.number().int().min(1).max(10000).optional(),
        height: z.number().int().min(1).max(10000).optional(),
        left: z.number().int().min(0).max(10000).optional(),
        top: z.number().int().min(0).max(10000).optional(),
        state: z.enum(['normal', 'minimized', 'maximized', 'fullscreen']).optional(),
      }),
      handler: async (args) => broker.request('browser.windows_open', args),
    }],
    ['browser_windows_focus', {
      description: 'Focuses an existing Chrome window.',
      annotations: browserAction,
      inputSchema: z.object({ window_id: z.number().int().positive() }),
      handler: async ({ window_id }) => broker.request('browser.windows_focus', { window_id }),
    }],
    ['browser_windows_close', {
      description: 'Closes an existing Chrome window and its tabs. This is destructive; confirm with the user before calling it.',
      annotations: destructiveAction,
      inputSchema: z.object({ window_id: z.number().int().positive() }),
      handler: async ({ window_id }) => broker.request('browser.windows_close', { window_id }),
    }],
    ['browser_windows_set_bounds', {
      description: 'Moves/resizes a Chrome window and can set its state (normal/minimized/maximized/fullscreen) at runtime. This changes browser window state.',
      annotations: browserAction,
      inputSchema: z.object({
        window_id: z.number().int().positive(),
        width: z.number().int().min(1).max(10000).optional(),
        height: z.number().int().min(1).max(10000).optional(),
        left: z.number().int().min(0).max(10000).optional(),
        top: z.number().int().min(0).max(10000).optional(),
        state: z.enum(['normal', 'minimized', 'maximized', 'fullscreen']).optional(),
      }).refine((value) => value.width != null || value.height != null || value.left != null || value.top != null || value.state != null, {
        message: 'Provide at least one of width, height, left, top, or state.',
      }),
      handler: async (args) => broker.request('browser.windows_set_bounds', args),
    }],
  ];
}
