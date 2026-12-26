import { z } from 'zod';
import { normalizeBrowserUrl, redactUrl } from '../extension/helpers.mjs';
import { sanitizeErrorText } from '../extension/metadata-policy.mjs';
import {
  BOOKMARK_EXPORT_MAX_BYTES,
  assertBookmarkEntriesBounded,
  bookmarkExportLimitError,
} from './bookmark-tools.mjs';
import { configuredOutputRoots, resolveOutputPath, writeOutputFile } from './path-policy.mjs';

function normalizeImportUrl(value, { allowFile = true } = {}) {
  if (typeof value !== 'string' || !value.trim()) return null;
  let normalized;
  try {
    normalized = normalizeBrowserUrl(value.trim());
  } catch {
    return null;
  }
  try {
    const protocol = new URL(normalized).protocol;
    if (protocol === 'http:' || protocol === 'https:') return normalized;
    if (allowFile && protocol === 'file:') return normalized;
    return null;
  } catch {
    return null;
  }
}

function importEntriesFromPayload(payload, key) {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === 'object' && Array.isArray(payload[key])) return payload[key];
  throw new Error(`Import file must be a JSON array or an object with a "${key}" array.`);
}

/** Ordered import/export definitions composed into the 107-tool registry. */
export function createImportExportToolDefinitions({ browserAction, broker, settings }) {
  return [
    ['browser_bookmarks_export', {
      description: 'Exports bookmarks (bookmark entries with a URL) to a JSON file inside the allowed output roots (current directory, temp, or HERMES_BROWSER_OUTPUT_ROOT). URLs are redacted by default (secret query parameters and credentials); set redact:false to export exact URLs. Optional query filters by title/URL. This writes a file and always requires confirm:true; dry_run plans without reading the broker or writing output.',
      annotations: browserAction,
      inputSchema: z.object({
        output: z.string().min(1).max(2000),
        query: z.string().max(500).optional(),
        redact: z.boolean().optional().default(true),
      }),
      handler: async ({ output, query, redact = true }) => {
        const fs = await import('node:fs/promises');
        const roots = configuredOutputRoots({ env: settings.env });
        const resolved = await resolveOutputPath(output, { roots, allowDirectory: false, overwrite: true, label: 'bookmarks export file' });
        const response = await broker.request('browser.bookmarks_list', { ...(query ? { query } : {}), redact });
        // REL-13: reject an over-limit flattened tree BEFORE any row mapping or
        // payload allocation.
        assertBookmarkEntriesBounded(response?.bookmarks, 'browser_bookmarks_export');
        // Early lower-bound guard: JSON serialization never shrinks content, so
        // cumulative raw field characters above the byte limit guarantee an
        // over-limit payload. This aborts grossly oversized exports during
        // mapping, before the full payload string is allocated. It can never
        // reject a payload whose exact serialized size is within the limit.
        let mappedChars = 0;
        const rows = (Array.isArray(response?.bookmarks) ? response.bookmarks : [])
          .filter((item) => item && item.type !== 'folder' && typeof item.url === 'string' && item.url)
          .map((item) => {
            const row = { title: String(item.title ?? '').slice(0, 300), url: redact ? redactUrl(item.url) : item.url, ...(item.parent_id ? { parent_id: String(item.parent_id).slice(0, 255) } : {}) };
            mappedChars += row.title.length + row.url.length + (row.parent_id?.length ?? 0);
            if (mappedChars > BOOKMARK_EXPORT_MAX_BYTES) throw bookmarkExportLimitError(mappedChars, 'mapping');
            return row;
          });
        const payload = { kind: 'hermes-browser-bookmarks/1', exported_at: new Date().toISOString(), redacted: redact, bookmarks: rows };
        const bytes = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`);
        // REL-13: exact serialized-byte gate BEFORE the file is written.
        if (bytes.byteLength > BOOKMARK_EXPORT_MAX_BYTES) throw bookmarkExportLimitError(bytes.byteLength, 'serialized');
        await writeOutputFile(resolved.realPath, bytes, { roots });
        return { path: resolved.realPath, bytes: bytes.byteLength, bookmarks: rows.length, redacted: redact };
      },
    }],
    ['browser_bookmarks_import', {
      description: 'Imports bookmarks from a JSON file (array or { bookmarks: [...] }) inside the allowed output roots. Each entry needs a title and an HTTP(S) URL; file: and other schemes are rejected at import (matching the extension\'s HTTP-only bookmark surface) so entries never fail later during creation. Nothing is executed and at most max_items (default 100) entries are imported. dry_run returns the planned entries with redacted URLs without creating bookmarks. This writes bookmarks; confirm with the user.',
      annotations: browserAction,
      inputSchema: z.object({
        input: z.string().min(1).max(2000),
        dry_run: z.boolean().optional().default(false),
        max_items: z.number().int().min(1).max(500).optional().default(100),
      }),
      handler: async ({ input, dry_run = false, max_items = 100 }) => {
        const fs = await import('node:fs/promises');
        const roots = configuredOutputRoots({ env: settings.env });
        const resolved = await resolveOutputPath(input, { roots, allowDirectory: false, overwrite: true, label: 'bookmarks import file' });
        if (!resolved.exists) throw new Error('Bookmarks import file does not exist.');
        const payload = JSON.parse(await fs.readFile(resolved.realPath, 'utf8'));
        const raw = importEntriesFromPayload(payload, 'bookmarks');
        const skipped = [];
        const valid = [];
        for (const [index, entry] of raw.entries()) {
          if (valid.length >= max_items) break;
          // SEC-11: HTTP(S)-only, matching the extension bookmark surface; file:
          // entries are skipped here instead of failing later in failed[].
          const url = normalizeImportUrl(entry?.url, { allowFile: false });
          if (!url) { skipped.push({ index, reason: 'invalid-or-unsupported-url' }); continue; }
          const title = String(entry?.title ?? '').trim().slice(0, 300) || url;
          valid.push({ title, url });
        }
        if (dry_run) {
          return { dry_run: true, total: raw.length, planned: valid.map((entry) => ({ title: entry.title, url: redactUrl(entry.url) })), skipped };
        }
        const failed = [];
        let imported = 0;
        for (const [index, entry] of valid.entries()) {
          try {
            await broker.request('browser.bookmarks_create', { title: entry.title, url: entry.url });
            imported += 1;
          } catch (error) {
            failed.push({ index, error: sanitizeErrorText(error instanceof Error ? error.message : String(error), 200) });
          }
        }
        return { imported, total: raw.length, skipped: skipped.length, failed };
      },
    }],
    ['browser_history_export', {
      description: 'Exports browsing history to a JSON file inside the allowed output roots. URLs are redacted by default (secret query parameters and credentials); set redact:false to export exact URLs. Optionally filters by query text and bounds with max_results. This writes a file and always requires confirm:true; dry_run plans without reading the broker or writing output.',
      annotations: browserAction,
      inputSchema: z.object({
        output: z.string().min(1).max(2000),
        query: z.string().max(500).optional(),
        max_results: z.number().int().min(1).max(1000).optional().default(100),
        redact: z.boolean().optional().default(true),
      }),
      handler: async ({ output, query, max_results = 100, redact = true }) => {
        const fs = await import('node:fs/promises');
        const roots = configuredOutputRoots({ env: settings.env });
        const resolved = await resolveOutputPath(output, { roots, allowDirectory: false, overwrite: true, label: 'history export file' });
        const response = await broker.request('browser.history_list', { ...(query ? { query } : {}), maxResults: max_results, redact });
        const rows = (Array.isArray(response?.history) ? response.history : []).map((item) => ({
          title: String(item.title ?? '').slice(0, 300),
          url: redact ? redactUrl(String(item.url ?? '')) : String(item.url ?? ''),
          visit_count: Number(item.visit_count ?? 0),
          last_visit_time: Number(item.last_visit_time ?? 0),
        }));
        const payload = { kind: 'hermes-browser-history/1', exported_at: new Date().toISOString(), redacted: redact, history: rows };
        const bytes = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`);
        await writeOutputFile(resolved.realPath, bytes, { roots });
        return { path: resolved.realPath, bytes: bytes.byteLength, history: rows.length, redacted: redact };
      },
    }],
    ['browser_history_import', {
      description: 'Imports browsing history entries from a JSON file (array or { history: [...] }) inside the allowed output roots. Each entry needs an http(s) URL; nothing is executed and at most max_items (default 100) entries are imported. dry_run returns the planned entries with redacted URLs without adding history. This writes history; confirm with the user.',
      annotations: browserAction,
      inputSchema: z.object({
        input: z.string().min(1).max(2000),
        dry_run: z.boolean().optional().default(false),
        max_items: z.number().int().min(1).max(500).optional().default(100),
      }),
      handler: async ({ input, dry_run = false, max_items = 100 }) => {
        const fs = await import('node:fs/promises');
        const roots = configuredOutputRoots({ env: settings.env });
        const resolved = await resolveOutputPath(input, { roots, allowDirectory: false, overwrite: true, label: 'history import file' });
        if (!resolved.exists) throw new Error('History import file does not exist.');
        const payload = JSON.parse(await fs.readFile(resolved.realPath, 'utf8'));
        const raw = importEntriesFromPayload(payload, 'history');
        const skipped = [];
        const valid = [];
        for (const [index, entry] of raw.entries()) {
          if (valid.length >= max_items) break;
          const url = normalizeImportUrl(entry?.url, { allowFile: false });
          if (!url) { skipped.push({ index, reason: 'invalid-or-unsupported-url' }); continue; }
          const title = String(entry?.title ?? '').trim().slice(0, 300);
          valid.push({ title, url });
        }
        if (dry_run) {
          return { dry_run: true, total: raw.length, planned: valid.map((entry) => ({ title: entry.title, url: redactUrl(entry.url) })), skipped };
        }
        const failed = [];
        let imported = 0;
        for (const [index, entry] of valid.entries()) {
          try {
            await broker.request('browser.history_add', { url: entry.url, ...(entry.title ? { title: entry.title } : {}) });
            imported += 1;
          } catch (error) {
            failed.push({ index, error: sanitizeErrorText(error instanceof Error ? error.message : String(error), 200) });
          }
        }
        return { imported, total: raw.length, skipped: skipped.length, failed };
      },
    }],
  ];
}
