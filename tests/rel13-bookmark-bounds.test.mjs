// REL-13 ratified bookmark bounds (docs/correction-plan.md section 2,
// "Bookmarks" row): 10,000 flattened/exported entries and an 8 MiB serialized
// export, enforced on the SERVER paths (browser_bookmarks_list in
// src/bookmark-tools.mjs and browser_bookmarks_export in
// src/import-export-tools.mjs) BEFORE unbounded
// allocation / bridge response, with structured errors.
//
// Extension-side flattening bounds live in extension/bookmarks.mjs; these tests
// exercise only the server-side enforcement with synthetic broker fixtures.
// No real user files, no real Chrome: every fixture lives in a
// registerIsolation root.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import * as browserToolsModule from '../src/browser-tools.mjs';
import { toolErrorResult } from '../src/errors.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

const { createBrowserTools } = browserToolsModule;

const RATIFIED_MAX_ENTRIES = 10000;
const RATIFIED_MAX_EXPORT_BYTES = 8 * 1024 * 1024;
// new Date().toISOString() is always 24 characters, so the serialized export
// size is time-invariant for a fixed set of rows.
const FIXED_ISO = '2025-06-01T12:00:00.000Z';

function bookmarkBroker(bookmarks) {
  const calls = [];
  return {
    agentTabIds: new Set(),
    calls,
    status: () => ({ connected: false, attachedTabs: [] }),
    request(method, params) {
      calls.push({ method, params });
      if (method === 'browser.bookmarks_list') return Promise.resolve({ bookmarks });
      return Promise.resolve({ method, params });
    },
  };
}

function makeBookmarks(count, urlFor = (index) => `https://example.test/${index}`) {
  return Array.from({ length: count }, (_, index) => ({
    id: `b${index}`,
    type: 'bookmark',
    title: `Bookmark ${index}`,
    url: urlFor(index),
    parent_id: '0',
  }));
}

// Replicates the export row/payload construction in src/browser-tools.mjs so
// byte-boundary fixtures can be computed exactly (redact:false keeps URLs
// byte-identical; the ISO timestamp is length-invariant).
function serializedExportBytes(items, { redact = false } = {}) {
  const rows = items
    .filter((item) => item && item.type !== 'folder' && typeof item.url === 'string' && item.url)
    .map((item) => ({
      title: String(item.title ?? '').slice(0, 300),
      url: item.url,
      ...(item.parent_id ? { parent_id: String(item.parent_id).slice(0, 255) } : {}),
    }));
  const payload = { kind: 'hermes-browser-bookmarks/1', exported_at: FIXED_ISO, redacted: redact, bookmarks: rows };
  return Buffer.byteLength(`${JSON.stringify(payload, null, 2)}\n`);
}

test('REL-13 bookmark bounds: ratified constants are exported with exact values', () => {
  assert.equal(browserToolsModule.BOOKMARK_MAX_ENTRIES, RATIFIED_MAX_ENTRIES);
  assert.equal(browserToolsModule.BOOKMARK_EXPORT_MAX_BYTES, RATIFIED_MAX_EXPORT_BYTES);
});

test('REL-13 browser_bookmarks_list allows exactly 10,000 flattened entries and rejects 10,001 with a structured error', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel13-bookmark-list-limit-' });

  const atLimit = iso.trackTools(createBrowserTools(bookmarkBroker(makeBookmarks(RATIFIED_MAX_ENTRIES)), iso.toolOptions({ audit: false })));
  const okResult = await atLimit.get('browser_bookmarks_list').handler({});
  assert.equal(okResult.bookmarks.length, RATIFIED_MAX_ENTRIES, 'exactly 10,000 flattened entries pass through');

  const overLimit = iso.trackTools(createBrowserTools(bookmarkBroker(makeBookmarks(RATIFIED_MAX_ENTRIES + 1)), iso.toolOptions({ audit: false })));
  await assert.rejects(
    () => overLimit.get('browser_bookmarks_list').handler({}),
    (error) => {
      assert.equal(error.code, 'BOOKMARK_ENTRY_LIMIT_EXCEEDED');
      assert.equal(error.details?.limit, RATIFIED_MAX_ENTRIES);
      assert.equal(error.details?.actual, RATIFIED_MAX_ENTRIES + 1);
      const structured = toolErrorResult(error);
      assert.equal(structured.isError, true);
      assert.equal(structured.structuredContent?.code, 'BOOKMARK_ENTRY_LIMIT_EXCEEDED');
      assert.equal(structured.structuredContent?.details?.limit, RATIFIED_MAX_ENTRIES);
      assert.equal(structured.structuredContent?.details?.actual, RATIFIED_MAX_ENTRIES + 1);
      return true;
    },
    '10,001 flattened entries must fail closed with a structured error before the bridge response is returned',
  );
});

test('REL-13 browser_bookmarks_list keeps redaction defaults and query passthrough under the limit', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel13-bookmark-list-passthrough-' });
  const broker = bookmarkBroker(makeBookmarks(3));
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));

  await tools.get('browser_bookmarks_list').handler({ query: 'Bookmark' });
  const call = broker.calls.find((entry) => entry.method === 'browser.bookmarks_list');
  assert.ok(call, 'the list request reached the broker');
  assert.equal(call.params.query, 'Bookmark');
  assert.equal(call.params.redact, true, 'redact defaults to true and is preserved');
});

test('REL-13 browser_bookmarks_export allows exactly 10,000 entries and rejects 10,001 before writing any file', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel13-bookmark-export-count-' });

  const atLimitOut = path.join(iso.root, 'at-limit.json');
  const atLimit = iso.trackTools(createBrowserTools(bookmarkBroker(makeBookmarks(RATIFIED_MAX_ENTRIES)), iso.toolOptions({ audit: false })));
  const okResult = await atLimit.get('browser_bookmarks_export').handler({ output: atLimitOut, redact: false, confirm: true });
  assert.equal(okResult.bookmarks, RATIFIED_MAX_ENTRIES);
  assert.equal(existsSync(atLimitOut), true, 'the at-limit export is written');
  const payload = JSON.parse(await readFile(atLimitOut, 'utf8'));
  assert.equal(payload.kind, 'hermes-browser-bookmarks/1');
  assert.equal(payload.bookmarks.length, RATIFIED_MAX_ENTRIES);

  const overLimitOut = path.join(iso.root, 'over-limit.json');
  const overLimit = iso.trackTools(createBrowserTools(bookmarkBroker(makeBookmarks(RATIFIED_MAX_ENTRIES + 1)), iso.toolOptions({ audit: false })));
  await assert.rejects(
    () => overLimit.get('browser_bookmarks_export').handler({ output: overLimitOut, redact: false, confirm: true }),
    (error) => {
      assert.equal(error.code, 'BOOKMARK_ENTRY_LIMIT_EXCEEDED');
      assert.equal(error.details?.limit, RATIFIED_MAX_ENTRIES);
      assert.equal(error.details?.actual, RATIFIED_MAX_ENTRIES + 1);
      return true;
    },
    '10,001 entries must be rejected before row mapping/allocation',
  );
  assert.equal(existsSync(overLimitOut), false, 'no export file is written for an over-limit tree');
});

test('REL-13 browser_bookmarks_export enforces the 8 MiB serialized bound at the exact byte boundary', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel13-bookmark-export-bytes-' });
  const target = RATIFIED_MAX_EXPORT_BYTES;

  // One bookmark whose URL padding makes the serialized export EXACTLY
  // 8 MiB. URL characters are plain ASCII ('a'), so each added character
  // grows the serialized payload by exactly one byte.
  const baseItem = { id: 'b0', type: 'bookmark', title: 'B', url: 'https://example.test/', parent_id: '0' };
  const baseBytes = serializedExportBytes([baseItem]);
  const padding = target - baseBytes;
  assert.ok(padding > 0, 'the fixed payload overhead must be smaller than 8 MiB');
  const exactItem = { ...baseItem, url: `${baseItem.url}${'a'.repeat(padding)}` };
  assert.equal(serializedExportBytes([exactItem]), target, 'fixture serializes to exactly 8 MiB');
  const overItem = { ...baseItem, url: `${baseItem.url}${'a'.repeat(padding + 1)}` };
  assert.equal(serializedExportBytes([overItem]), target + 1, 'fixture serializes to exactly 8 MiB + 1');

  const exactOut = path.join(iso.root, 'exact-8mib.json');
  const exact = iso.trackTools(createBrowserTools(bookmarkBroker([exactItem]), iso.toolOptions({ audit: false })));
  const okResult = await exact.get('browser_bookmarks_export').handler({ output: exactOut, redact: false, confirm: true });
  assert.equal(okResult.bytes, target, 'exactly 8 MiB serialized export is allowed');
  assert.equal(existsSync(exactOut), true);

  const overOut = path.join(iso.root, 'over-8mib.json');
  const over = iso.trackTools(createBrowserTools(bookmarkBroker([overItem]), iso.toolOptions({ audit: false })));
  await assert.rejects(
    () => over.get('browser_bookmarks_export').handler({ output: overOut, redact: false, confirm: true }),
    (error) => {
      assert.equal(error.code, 'BOOKMARK_EXPORT_LIMIT_EXCEEDED');
      assert.equal(error.details?.limit, target);
      assert.equal(error.details?.actual, target + 1);
      const structured = toolErrorResult(error);
      assert.equal(structured.structuredContent?.code, 'BOOKMARK_EXPORT_LIMIT_EXCEEDED');
      return true;
    },
    '8 MiB + 1 serialized export must be rejected before the file is written',
  );
  assert.equal(existsSync(overOut), false, 'no export file is written when the serialized bound is exceeded');
});

test('REL-13 bookmark bounds preserve export redaction and the 107-tool registry', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel13-bookmark-registry-' });
  const secretBookmarks = [{ id: 'b1', type: 'bookmark', title: 'Example', url: 'https://example.com/?token=secret', parent_id: '0' }];
  const tools = iso.trackTools(createBrowserTools(bookmarkBroker(secretBookmarks), iso.toolOptions({ audit: false })));

  assert.deepEqual([...tools.keys()], expectedTools, 'the tool registry is unchanged (107 tools)');
  assert.equal(expectedTools.length, 107);

  const out = path.join(iso.root, 'redacted.json');
  const result = await tools.get('browser_bookmarks_export').handler({ output: out, confirm: true });
  assert.equal(result.redacted, true, 'redaction remains the default');
  const payload = JSON.parse(await readFile(out, 'utf8'));
  assert.equal(payload.bookmarks.length, 1);
  assert.equal(JSON.stringify(payload).includes('secret'), false, 'exported URLs stay redacted by default');
});
