import { z } from 'zod';
import { toolError } from './errors.mjs';
import { httpOnlyUrl } from './http-only-url.mjs';

// REL-13 ratified bookmark bounds (docs/correction-plan.md section 2,
// "Bookmarks" row): 10,000 flattened/exported entries and an 8 MiB serialized
// export. These are enforced on the SERVER paths (browser_bookmarks_list and
// browser_bookmarks_export) before unbounded allocation or bridge response.
// Extension-side flattening bounds live in extension/bookmarks.mjs; the
// server never relies on them.
export const BOOKMARK_MAX_ENTRIES = 10000;
export const BOOKMARK_EXPORT_MAX_BYTES = 8 * 1024 * 1024;

function bookmarkEntryLimitError(tool, actual) {
  return toolError(
    'BOOKMARK_ENTRY_LIMIT_EXCEEDED',
    `${tool} received ${actual} flattened bookmark entries; the ratified limit is ${BOOKMARK_MAX_ENTRIES}. Narrow the query or reduce the bookmark tree before listing or exporting.`,
    { category: 'tool', recoveryRequired: false, transient: false, details: { limit: BOOKMARK_MAX_ENTRIES, actual } },
  );
}

export function bookmarkExportLimitError(actual, phase) {
  return toolError(
    'BOOKMARK_EXPORT_LIMIT_EXCEEDED',
    `The serialized bookmark export exceeds the ratified ${BOOKMARK_EXPORT_MAX_BYTES}-byte limit (measured ${actual} bytes during ${phase}). Narrow the query or reduce the bookmark tree before exporting.`,
    { category: 'tool', recoveryRequired: false, transient: false, details: { limit: BOOKMARK_EXPORT_MAX_BYTES, actual, phase } },
  );
}

/**
 * REL-13 entry bound for the flattened bookmark tree returned by the
 * extension. Runs BEFORE the response is returned for MCP serialization
 * (list) or before any row mapping/allocation (export). Returns the entry
 * count when within the bound; throws a structured error otherwise.
 */
export function assertBookmarkEntriesBounded(bookmarks, tool) {
  const actual = Array.isArray(bookmarks) ? bookmarks.length : 0;
  if (actual > BOOKMARK_MAX_ENTRIES) throw bookmarkEntryLimitError(tool, actual);
  return actual;
}

/** Ordered bookmark definitions composed into the 107-tool registry. */
export function createBookmarkToolDefinitions({ readOnly, browserAction, destructiveAction, broker }) {
  return [
    ['browser_bookmarks_list', {
      description: 'Lists bookmarks. With a query, returns matching bookmarks; without one, returns the full bookmark tree flattened with folder IDs. Bookmark URLs are redacted by default (secret query parameters and credentials); set redact:false to receive exact URLs. Bookmark data may include private pages.',
      annotations: readOnly,
      inputSchema: z.object({
        query: z.string().max(500).optional(),
        redact: z.boolean().optional().default(true),
      }),
      handler: async ({ query, redact }) => {
        const response = await broker.request('browser.bookmarks_list', { query, redact: redact ?? true });
        // REL-13: bound the flattened tree BEFORE it is returned for MCP
        // serialization, so an over-limit bridge response is never allocated
        // into a tool result.
        assertBookmarkEntriesBounded(response?.bookmarks, 'browser_bookmarks_list');
        return response;
      },
    }],
    ['browser_bookmarks_create', {
      description: 'Creates a bookmark or folder. Omit url for a folder; optionally parentId places it in a folder. Bookmark URLs are HTTP(S) only; other schemes are rejected. This changes bookmark state.',
      annotations: browserAction,
      inputSchema: z.object({
        title: z.string().min(1).max(500),
        url: httpOnlyUrl('browser_bookmarks_create url').optional(),
        parentId: z.string().max(255).optional(),
      }),
      handler: async (args) => broker.request('browser.bookmarks_create', args),
    }],
    ['browser_bookmarks_remove', {
      description: 'Removes a bookmark or folder. Set recursive to remove a folder and its children. This is destructive; confirm with the user before calling it.',
      annotations: destructiveAction,
      inputSchema: z.object({
        id: z.string().min(1).max(255),
        recursive: z.boolean().optional().default(false),
      }),
      handler: async ({ id, recursive }) => broker.request('browser.bookmarks_remove', { id, recursive }),
    }],
  ];
}
