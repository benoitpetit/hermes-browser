import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createImportExportToolDefinitions } from '../src/import-export-tools.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { redactUrl } from '../extension/helpers.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

const browserAction = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

function fakeBroker(respond) {
  return {
    agentTabIds: new Set(),
    calls: [],
    status: () => ({ connected: false, attachedTabs: [] }),
    async request(method, params, timeoutMs, options) {
      this.calls.push({ method, params, timeoutMs, options });
      if (method === 'browser.tabs') return [];
      if (respond) return respond(method, params);
      return { method, params };
    },
  };
}

test('MAIN-01 import-export server slice preserves ordered schemas and annotations', () => {
  const broker = fakeBroker();
  const definitions = createImportExportToolDefinitions({ browserAction, broker, settings: { env: {} } });
  const names = ['browser_bookmarks_export', 'browser_bookmarks_import', 'browser_history_export', 'browser_history_import'];
  assert.deepEqual(definitions.map(([name]) => name), names);
  assert.deepEqual(definitions.map(([name]) => name), expectedTools.slice(88, 92));
  assert.deepEqual(names.map((name) => expectedTools.indexOf(name)), [88, 89, 90, 91]);
  const byName = new Map(definitions);
  for (const name of names) assert.equal(byName.get(name).annotations, browserAction, `${name} keeps the browserAction annotation identity`);

  const bookmarkExport = byName.get('browser_bookmarks_export').inputSchema;
  assert.equal(bookmarkExport.safeParse({ output: 'out.json' }).success, true);
  assert.equal(bookmarkExport.safeParse({}).success, false, 'output is required');
  assert.equal(bookmarkExport.safeParse({ output: '' }).success, false);
  assert.equal(bookmarkExport.safeParse({ output: 'x'.repeat(2001) }).success, false);
  assert.equal(bookmarkExport.safeParse({ output: 'out.json', query: 'x'.repeat(501) }).success, false);
  assert.equal(bookmarkExport.safeParse({ output: 'out.json', redact: 'yes' }).success, false);

  const bookmarkImport = byName.get('browser_bookmarks_import').inputSchema;
  assert.equal(bookmarkImport.safeParse({ input: 'in.json' }).success, true);
  assert.equal(bookmarkImport.safeParse({}).success, false, 'input is required');
  assert.equal(bookmarkImport.safeParse({ input: 'in.json', max_items: 0 }).success, false);
  assert.equal(bookmarkImport.safeParse({ input: 'in.json', max_items: 501 }).success, false);
  assert.equal(bookmarkImport.safeParse({ input: 'in.json', max_items: 1.5 }).success, false);

  const historyExport = byName.get('browser_history_export').inputSchema;
  assert.equal(historyExport.safeParse({ output: 'out.json' }).success, true);
  assert.equal(historyExport.safeParse({ output: 'out.json', max_results: 0 }).success, false);
  assert.equal(historyExport.safeParse({ output: 'out.json', max_results: 1001 }).success, false);
  assert.equal(historyExport.safeParse({ output: 'out.json', max_results: 1000, query: 'q', redact: false }).success, true);

  const historyImport = byName.get('browser_history_import').inputSchema;
  assert.equal(historyImport.safeParse({ input: 'in.json' }).success, true);
  assert.equal(historyImport.safeParse({ input: 'in.json', max_items: 501 }).success, false);
  assert.equal(historyImport.safeParse({}).success, false);
});

test('MAIN-01 import-export slice preserves bookmark/history export behavior through composition', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-main01-importexport-export-' });
  const rawUrl = 'https://app.example.test/page?token=secret-token-1234&safe=1';
  const broker = fakeBroker((method) => {
    if (method === 'browser.bookmarks_list') {
      return {
        bookmarks: [
          { id: 'f1', type: 'folder', title: 'Folder', url: null },
          { id: 'b1', type: 'bookmark', title: 'Bookmark', url: rawUrl, parent_id: 'f1' },
        ],
      };
    }
    if (method === 'browser.history_list') {
      return { history: [{ id: 'h1', title: 'Visit', url: rawUrl, visit_count: 3, last_visit_time: 123 }] };
    }
    return { method };
  });
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
  await tools.ready;

  const bookmarkOut = path.join(iso.root, 'bookmarks.json');
  const exported = await tools.get('browser_bookmarks_export').handler({ output: bookmarkOut, confirm: true });
  assert.equal(exported.path, bookmarkOut);
  assert.equal(exported.bookmarks, 1, 'folders are excluded from export rows');
  assert.equal(exported.redacted, true);
  const bookmarkPayload = JSON.parse(await readFile(bookmarkOut, 'utf8'));
  assert.equal(bookmarkPayload.kind, 'hermes-browser-bookmarks/1');
  assert.equal(bookmarkPayload.redacted, true);
  assert.equal(bookmarkPayload.bookmarks.length, 1);
  assert.equal(bookmarkPayload.bookmarks[0].url.includes('secret-token-1234'), false, 'exported URLs are redacted by default');
  assert.equal(bookmarkPayload.bookmarks[0].parent_id, 'f1');
  const listCall = broker.calls.find((entry) => entry.method === 'browser.bookmarks_list');
  assert.deepEqual(listCall.params, { redact: true }, 'export reads the broker with default redaction');

  const exactOut = path.join(iso.root, 'bookmarks-exact.json');
  await tools.get('browser_bookmarks_export').handler({ output: exactOut, redact: false, confirm: true });
  const exactPayload = JSON.parse(await readFile(exactOut, 'utf8'));
  assert.equal(exactPayload.bookmarks[0].url, rawUrl, 'redact:false exports exact URLs');

  const historyOut = path.join(iso.root, 'history.json');
  const historyExported = await tools.get('browser_history_export').handler({ output: historyOut, query: 'Visit', max_results: 5, confirm: true });
  assert.equal(historyExported.history, 1);
  const historyPayload = JSON.parse(await readFile(historyOut, 'utf8'));
  assert.equal(historyPayload.kind, 'hermes-browser-history/1');
  assert.deepEqual(historyPayload.history, [{ title: 'Visit', url: redactUrl(rawUrl), visit_count: 3, last_visit_time: 123 }]);
  assert.equal(historyPayload.history[0].url.includes('secret-token-1234'), false);
  const historyCall = broker.calls.find((entry) => entry.method === 'browser.history_list');
  assert.deepEqual(historyCall.params, { query: 'Visit', maxResults: 5, redact: true });

  const historyExactOut = path.join(iso.root, 'history-exact.json');
  await tools.get('browser_history_export').handler({ output: historyExactOut, redact: false, confirm: true });
  const historyExactPayload = JSON.parse(await readFile(historyExactOut, 'utf8'));
  assert.equal(historyExactPayload.redacted, false);
  assert.equal(historyExactPayload.history[0].url, rawUrl, 'redact:false exports the exact history URL');
});

test('MAIN-01 import-export slice preserves import validation, dry-run, caps, and failure collection', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-main01-importexport-import-' });
  const rawUrl = 'https://app.example.test/page?token=secret-token-1234&safe=1';
  const broker = fakeBroker((method, params) => {
    if (method === 'browser.bookmarks_create' && params?.title === 'Fail') throw new Error('synthetic create failure with /sensitive/path');
    return { ok: true };
  });
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
  await tools.ready;

  const bookmarkInput = path.join(iso.root, 'bookmarks-in.json');
  await writeFile(bookmarkInput, JSON.stringify({ bookmarks: [
    { title: 'Good', url: rawUrl },
    { title: 'Bad scheme', url: 'file:///etc/passwd' },
    { title: 'Js scheme', url: 'javascript:alert(1)' },
    { title: 'No url' },
    { title: 'Fail', url: 'https://example.test/fail' },
  ] }));

  const plan = await tools.get('browser_bookmarks_import').handler({ input: bookmarkInput, dry_run: true, confirm: true });
  assert.equal(plan.dry_run, true);
  assert.equal(plan.total, 5);
  assert.equal(plan.planned.length, 2, 'Good and Fail are the valid entries');
  assert.equal(plan.planned[0].url.includes('secret-token-1234'), false, 'dry-run planned URLs are redacted');
  assert.equal(plan.skipped.length, 3, 'file:, javascript:, and missing-url entries are skipped');
  assert.equal(broker.calls.length, 0, 'dry-run never reaches the broker');

  const imported = await tools.get('browser_bookmarks_import').handler({ input: bookmarkInput, confirm: true });
  assert.equal(imported.imported, 1, 'only Good succeeds; Fail is collected in failed');
  assert.equal(imported.total, 5);
  assert.equal(imported.skipped, 3);
  assert.equal(imported.failed.length, 1);
  assert.equal(imported.failed[0].index, 1, 'failed index is the position within the valid entries');
  assert.equal(imported.failed[0].error.includes('/sensitive/path'), false, 'failure errors are sanitized');
  const createCalls = broker.calls.filter((entry) => entry.method === 'browser.bookmarks_create');
  assert.equal(createCalls.length, 2, 'each valid entry attempts creation');
  assert.deepEqual(createCalls[0].params, { title: 'Good', url: rawUrl, confirm: true }, 'the SEC-13 facade propagates the confirmed parent context to nested browser.* requests (pre-existing nested-call policy)');

  const cappedInput = path.join(iso.root, 'bookmarks-capped.json');
  await writeFile(cappedInput, JSON.stringify([
    { title: 'A', url: 'https://example.test/a' },
    { title: 'B', url: 'https://example.test/b' },
    { title: 'C', url: 'https://example.test/c' },
  ]));
  const capped = await tools.get('browser_bookmarks_import').handler({ input: cappedInput, max_items: 2, confirm: true });
  assert.equal(capped.imported, 2, 'max_items caps the import count');

  const historyInput = path.join(iso.root, 'history-in.json');
  await writeFile(historyInput, JSON.stringify({ history: [
    { title: 'Visit', url: rawUrl },
    { url: 'https://example.test/notitle' },
    { title: 'Bad', url: 'file:///etc/passwd' },
  ] }));
  const historyImported = await tools.get('browser_history_import').handler({ input: historyInput, confirm: true });
  assert.equal(historyImported.imported, 2);
  assert.equal(historyImported.skipped, 1);
  const addCalls = broker.calls.filter((entry) => entry.method === 'browser.history_add');
  assert.deepEqual(addCalls[0].params, { url: rawUrl, title: 'Visit', confirm: true });
  assert.deepEqual(addCalls[1].params, { url: 'https://example.test/notitle', confirm: true }, 'title is omitted when empty');

  await assert.rejects(
    () => tools.get('browser_bookmarks_import').handler({ input: path.join(iso.root, 'missing.json'), confirm: true }),
    /Bookmarks import file does not exist\./,
  );
  await assert.rejects(
    () => tools.get('browser_history_import').handler({ input: path.join(iso.root, 'missing.json'), confirm: true }),
    /History import file does not exist\./,
  );
  const badShape = path.join(iso.root, 'bad-shape.json');
  await writeFile(badShape, JSON.stringify({ unexpected: [] }));
  await assert.rejects(
    () => tools.get('browser_bookmarks_import').handler({ input: badShape, confirm: true }),
    /Import file must be a JSON array or an object with a "bookmarks" array\./,
  );
});

test('MAIN-01 import-export composition preserves 107 slots, SEC-13 gates, and exact signals', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-main01-importexport-composition-' });
  const broker = fakeBroker(() => ({ bookmarks: [], history: [] }));
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
  await tools.ready;
  assert.equal(tools.size, 107);
  assert.deepEqual([...tools.keys()], expectedTools);
  assert.deepEqual([...tools.keys()].slice(88, 92), ['browser_bookmarks_export', 'browser_bookmarks_import', 'browser_history_export', 'browser_history_import']);

  const inputFile = path.join(iso.root, 'in.json');
  await writeFile(inputFile, JSON.stringify([{ title: 'A', url: 'https://example.test/a' }]));
  const cases = [
    ['browser_bookmarks_export', { output: path.join(iso.root, 'out.json') }],
    ['browser_bookmarks_import', { input: inputFile }],
    ['browser_history_export', { output: path.join(iso.root, 'out-history.json') }],
    ['browser_history_import', { input: inputFile }],
  ];
  const before = broker.calls.length;
  for (const [name, args] of cases) {
    await assert.rejects(tools.get(name).handler(args), (error) => error?.code === 'CONFIRM_REQUIRED', `${name} requires confirmation`);
  }
  assert.equal(broker.calls.length, before, 'ungated calls never reach the broker');
  const plan = await tools.get('browser_bookmarks_export').handler({ output: path.join(iso.root, 'plan.json'), dry_run: true });
  assert.equal(plan.dry_run, true);
  assert.equal(plan.confirm_required, true);
  assert.equal(broker.calls.length, before, 'dry-run never reaches the broker');
  assert.equal(existsSync(path.join(iso.root, 'plan.json')), false, 'dry-run writes no file');

  const controller = new AbortController();
  for (const [name, args] of cases) {
    await tools.get(name).handler({ ...args, confirm: true }, { signal: controller.signal });
  }
  for (const method of ['browser.bookmarks_list', 'browser.bookmarks_create', 'browser.history_list', 'browser.history_add']) {
    const call = broker.calls.find((entry) => entry.method === method);
    assert.ok(call, `${method} reached the synthetic broker`);
    assert.equal(call.options?.signal, controller.signal, `${method} receives the exact caller signal`);
  }
});
