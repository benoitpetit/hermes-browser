import { z } from 'zod';

/** Ordered download-control definitions composed into the 107-tool registry. */
export function createDownloadToolDefinitions({ browserAction, destructiveAction, broker }) {
  return [
    ['browser_downloads_cancel', {
      description: 'Cancels an active download by id. Completed downloads cannot be cancelled.',
      annotations: browserAction,
      inputSchema: z.object({ download_id: z.string().min(1).max(255) }),
      handler: async ({ download_id }) => broker.request('browser.downloads_cancel', { download_id }),
    }],
    ['browser_downloads_show', {
      description: 'Shows a download in the operating system file manager.',
      annotations: browserAction,
      inputSchema: z.object({ download_id: z.string().min(1).max(255) }),
      handler: async ({ download_id }) => broker.request('browser.downloads_show', { download_id }),
    }],
    ['browser_downloads_clear', {
      description: 'Clears all download history. This is destructive; requires all: true and user confirmation.',
      annotations: destructiveAction,
      inputSchema: z.object({ all: z.literal(true) }),
      handler: async ({ all }) => {
        if (all !== true) throw new Error('browser_downloads_clear requires all: true.');
        return broker.request('browser.downloads_clear', { all });
      },
    }],
  ];
}
