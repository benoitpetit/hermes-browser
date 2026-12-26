import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { redactUrl } from '../extension/helpers.mjs';
import { registerIsolation } from './test-isolation.mjs';

function fakeBroker() {
  const bookmarks = [{ id: 'b1', title: 'Example', url: 'https://example.com/?token=secret', parent_id: '0', type: 'bookmark' }];
  const history = [{ id: 'h1', url: 'https://example.com/path?token=secret', title: 'Example path', visit_count: 3, last_visit_time: 123 }];
  return {
    agentTabIds: new Set(),
    calls: [],
    status: () => ({ connected: false, attachedTabs: [] }),
    request(method, params) {
      this.calls.push({ method, params });
      if (method === 'browser.bookmarks_list') {
        const query = String(params.query ?? '').toLowerCase();
        const rows = bookmarks.filter((item) => !query || item.title.toLowerCase().includes(query) || item.url.toLowerCase().includes(query));
        return Promise.resolve({ bookmarks: params.redact === false ? rows : rows.map((item) => ({ ...item, url: redactUrl(item.url) })) });
      }
      if (method === 'browser.bookmarks_create') {
        bookmarks.push({ id: `b${bookmarks.length + 1}`, title: params.title, url: params.url, parent_id: '0', type: 'bookmark' });
        return Promise.resolve({ id: `b${bookmarks.length}` });
      }
      if (method === 'browser.history_list') {
        return Promise.resolve({ history: params.redact === false ? history : history.map((item) => ({ ...item, url: redactUrl(item.url) })) });
      }
      if (method === 'browser.history_add') {
        history.push({ id: `h${history.length + 1}`, url: params.url, title: params.title ?? '', visit_count: 1, last_visit_time: Date.now() });
        return Promise.resolve({ url: redactUrl(params.url), added: true });
      }
      return Promise.resolve({ method, params });
    },
  };
}

test('bookmarks and history export/import round-trip with redaction and dry-run', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker();
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  const dir = iso.root;

  const bookmarksOut = path.join(dir, 'bookmarks.json');
  const redactedExport = await tools.get('browser_bookmarks_export').handler({ output: bookmarksOut, confirm: true });
  assert.equal(redactedExport.redacted, true);
  assert.equal(redactedExport.bookmarks, 1);
  const redactedPayload = JSON.parse(await readFile(bookmarksOut, 'utf8'));
  assert.equal(redactedPayload.kind, 'hermes-browser-bookmarks/1');
  assert.ok(!redactedPayload.bookmarks[0].url.includes('secret'));

  const exactOut = path.join(dir, 'bookmarks-exact.json');
  await tools.get('browser_bookmarks_export').handler({ output: exactOut, redact: false, confirm: true });
  const exactPayload = JSON.parse(await readFile(exactOut, 'utf8'));
  assert.equal(exactPayload.bookmarks[0].url, 'https://example.com/?token=secret');

  const importFile = path.join(dir, 'import.json');
  await writeFile(importFile, JSON.stringify({
    bookmarks: [
      { title: 'Imported', url: 'https://example.com/new?token=secret' },
      { title: 'Bad scheme', url: 'javascript:alert(1)' },
      { title: 'File scheme', url: 'file:///tmp/page.html' },
      { title: 'No url' },
    ],
    history: [
      { title: 'Imported visit', url: 'https://example.com/visit?token=secret' },
      { title: 'File visit', url: 'file:///tmp/page.html' },
    ],
  }));
  const bookmarksDry = await tools.get('browser_bookmarks_import').handler({ input: importFile, dry_run: true });
  assert.equal(bookmarksDry.dry_run, true);
  assert.equal(bookmarksDry.confirm_required, true);
  assert.equal(bookmarksDry.planned.length, 1);
  assert.equal(bookmarksDry.skipped.length, 3);
  assert.ok(!JSON.stringify(bookmarksDry.planned).includes('secret'));
  const beforeCreates = broker.calls.filter((call) => call.method === 'browser.bookmarks_create').length;
  const bookmarksImport = await tools.get('browser_bookmarks_import').handler({ input: importFile, confirm: true });
  assert.equal(bookmarksImport.imported, 1);
  // SEC-11: file:/javascript: entries are rejected AT IMPORT (skipped), so they
  // never reach the extension and never surface later in failed[].
  assert.equal(bookmarksImport.failed.length, 0, 'no import entry may fail later during creation');
  assert.equal(bookmarksImport.skipped, 3);
  const createCalls = broker.calls.filter((call) => call.method === 'browser.bookmarks_create');
  assert.equal(createCalls.length, beforeCreates + 1);
  assert.equal(createCalls.at(-1).params.url, 'https://example.com/new?token=secret');

  const historyOut = path.join(dir, 'history.json');
  const historyExport = await tools.get('browser_history_export').handler({ output: historyOut, confirm: true });
  assert.equal(historyExport.redacted, true);
  const historyPayload = JSON.parse(await readFile(historyOut, 'utf8'));
  assert.equal(historyPayload.kind, 'hermes-browser-history/1');
  assert.ok(!historyPayload.history[0].url.includes('secret'));

  const historyDry = await tools.get('browser_history_import').handler({ input: importFile, dry_run: true });
  assert.equal(historyDry.confirm_required, true);
  assert.equal(historyDry.planned.length, 1);
  assert.equal(historyDry.skipped.length, 1);
  const historyImport = await tools.get('browser_history_import').handler({ input: importFile, confirm: true });
  assert.equal(historyImport.imported, 1);
  const addCalls = broker.calls.filter((call) => call.method === 'browser.history_add');
  assert.equal(addCalls.length, 1);
  assert.equal(addCalls[0].params.url, 'https://example.com/visit?token=secret');
});

test('imports are limited and reject files outside the allowed roots', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker();
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  const dir = iso.root;
  const importFile = path.join(dir, 'many.json');
  await writeFile(importFile, JSON.stringify({ bookmarks: Array.from({ length: 5 }, (_, index) => ({ title: `B${index}`, url: `https://example.com/${index}` })) }));
  const dry = await tools.get('browser_bookmarks_import').handler({ input: importFile, dry_run: true, max_items: 2 });
  assert.equal(dry.planned.length, 2);
  await assert.rejects(() => tools.get('browser_bookmarks_import').handler({ input: '/etc/hermes-browser-import.json', dry_run: true }), /allowed output roots/);
  await assert.rejects(() => tools.get('browser_history_import').handler({ input: path.join(dir, 'missing.json'), dry_run: true }), /does not exist/);
});
