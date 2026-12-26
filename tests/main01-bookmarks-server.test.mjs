import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BOOKMARK_EXPORT_MAX_BYTES,
  BOOKMARK_MAX_ENTRIES,
  assertBookmarkEntriesBounded,
  createBookmarkToolDefinitions,
} from '../src/bookmark-tools.mjs';
import * as browserToolsModule from '../src/browser-tools.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const browserAction = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const destructiveAction = { ...browserAction, destructiveHint: true };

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

test('MAIN-01 bookmark server slice preserves ordered schemas, bounds, and forwarding', async () => {
  const broker = fakeBroker();
  const definitions = createBookmarkToolDefinitions({ readOnly, browserAction, destructiveAction, broker });
  const names = ['browser_bookmarks_list', 'browser_bookmarks_create', 'browser_bookmarks_remove'];
  assert.deepEqual(definitions.map(([name]) => name), names);
  assert.deepEqual(definitions.map(([name]) => name), expectedTools.slice(82, 85));
  assert.deepEqual(names.map((name) => expectedTools.indexOf(name)), [82, 83, 84]);
  const byName = new Map(definitions);
  assert.equal(byName.get('browser_bookmarks_list').annotations, readOnly);
  assert.equal(byName.get('browser_bookmarks_create').annotations, browserAction);
  assert.equal(byName.get('browser_bookmarks_remove').annotations, destructiveAction);

  const listSchema = byName.get('browser_bookmarks_list').inputSchema;
  assert.equal(listSchema.safeParse({}).success, true);
  assert.equal(listSchema.safeParse({ query: 'x'.repeat(500), redact: false }).success, true);
  assert.equal(listSchema.safeParse({ query: 'x'.repeat(501) }).success, false);
  assert.equal(listSchema.safeParse({ redact: 'yes' }).success, false);

  const createSchema = byName.get('browser_bookmarks_create').inputSchema;
  assert.equal(createSchema.safeParse({ title: 'folder' }).success, true, 'omitted url creates a folder');
  assert.equal(createSchema.safeParse({ title: 't', url: 'https://example.com', parentId: 'p'.repeat(255) }).success, true);
  assert.equal(createSchema.safeParse({ title: '' }).success, false);
  assert.equal(createSchema.safeParse({ title: 'x'.repeat(501) }).success, false);
  assert.equal(createSchema.safeParse({ title: 't', url: 'file:///etc/passwd' }).success, false);
  assert.equal(createSchema.safeParse({ title: 't', url: 'javascript:alert(1)' }).success, false);
  assert.equal(createSchema.safeParse({ title: 't', parentId: 'p'.repeat(256) }).success, false);

  const removeSchema = byName.get('browser_bookmarks_remove').inputSchema;
  assert.equal(removeSchema.safeParse({ id: 'bm1' }).success, true);
  assert.equal(removeSchema.safeParse({ id: 'bm1', recursive: true }).success, true);
  assert.equal(removeSchema.safeParse({ id: '' }).success, false);
  assert.equal(removeSchema.safeParse({ id: 'x'.repeat(256) }).success, false);
  assert.equal(removeSchema.safeParse({}).success, false);

  await byName.get('browser_bookmarks_list').handler({ query: 'docs' });
  assert.deepEqual(broker.calls.at(-1), { method: 'browser.bookmarks_list', params: { query: 'docs', redact: true }, timeoutMs: undefined, options: undefined });
  await byName.get('browser_bookmarks_list').handler({ query: 'docs', redact: false });
  assert.deepEqual(broker.calls.at(-1).params, { query: 'docs', redact: false });

  const createArgs = { title: 't', url: 'https://example.com', parentId: 'folder1' };
  await byName.get('browser_bookmarks_create').handler(createArgs);
  assert.equal(broker.calls.at(-1).method, 'browser.bookmarks_create');
  assert.equal(broker.calls.at(-1).params, createArgs, 'create forwards the exact args object');

  await byName.get('browser_bookmarks_remove').handler({ id: 'bm1', recursive: true, ignored: true });
  assert.deepEqual(broker.calls.at(-1), { method: 'browser.bookmarks_remove', params: { id: 'bm1', recursive: true }, timeoutMs: undefined, options: undefined });
});

test('MAIN-01 bookmark server slice enforces the ratified entry bound on list responses', async () => {
  const within = fakeBroker(() => ({ bookmarks: new Array(BOOKMARK_MAX_ENTRIES).fill({ id: 'bm' }) }));
  const withinDefs = new Map(createBookmarkToolDefinitions({ readOnly, browserAction, destructiveAction, broker: within }));
  const ok = await withinDefs.get('browser_bookmarks_list').handler({});
  assert.equal(ok.bookmarks.length, BOOKMARK_MAX_ENTRIES, 'exactly 10,000 entries pass');

  const over = fakeBroker(() => ({ bookmarks: new Array(BOOKMARK_MAX_ENTRIES + 1).fill({ id: 'bm' }) }));
  const overDefs = new Map(createBookmarkToolDefinitions({ readOnly, browserAction, destructiveAction, broker: over }));
  await assert.rejects(
    () => overDefs.get('browser_bookmarks_list').handler({}),
    (error) => {
      assert.equal(error.code, 'BOOKMARK_ENTRY_LIMIT_EXCEEDED');
      assert.equal(error.details?.limit, BOOKMARK_MAX_ENTRIES);
      assert.equal(error.details?.actual, BOOKMARK_MAX_ENTRIES + 1);
      return true;
    },
    '10,001 entries fail closed before the response is returned',
  );

  assert.equal(assertBookmarkEntriesBounded(new Array(3).fill({}), 'probe'), 3);
  assert.equal(assertBookmarkEntriesBounded(null, 'probe'), 0);
  assert.equal(assertBookmarkEntriesBounded(undefined, 'probe'), 0);
  assert.throws(() => assertBookmarkEntriesBounded(new Array(BOOKMARK_MAX_ENTRIES + 1).fill({}), 'probe'), /10000/);
});

test('MAIN-01 bookmark composition preserves 107 slots, module surface, SEC-13 gates, and exact signals', async (t) => {
  // The pre-existing rel13 namespace contract must survive the extraction.
  assert.equal(browserToolsModule.BOOKMARK_MAX_ENTRIES, BOOKMARK_MAX_ENTRIES);
  assert.equal(browserToolsModule.BOOKMARK_EXPORT_MAX_BYTES, BOOKMARK_EXPORT_MAX_BYTES);
  assert.equal(browserToolsModule.assertBookmarkEntriesBounded, assertBookmarkEntriesBounded);
  assert.equal(BOOKMARK_MAX_ENTRIES, 10000);
  assert.equal(BOOKMARK_EXPORT_MAX_BYTES, 8 * 1024 * 1024);

  const broker = fakeBroker();
  const iso = registerIsolation(t, { prefix: 'hermes-main01-bookmarks-server-' });
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
  await tools.ready;
  assert.equal(tools.size, 107);
  assert.deepEqual([...tools.keys()], expectedTools);
  assert.deepEqual([...tools.keys()].slice(82, 85), ['browser_bookmarks_list', 'browser_bookmarks_create', 'browser_bookmarks_remove']);

  const before = broker.calls.length;
  await assert.rejects(
    tools.get('browser_bookmarks_create').handler({ title: 't', url: 'https://example.com' }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  await assert.rejects(
    tools.get('browser_bookmarks_remove').handler({ id: 'bm1' }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  assert.equal(broker.calls.length, before, 'ungated calls never reach the broker');
  const plan = await tools.get('browser_bookmarks_remove').handler({ id: 'bm1', dry_run: true });
  assert.equal(plan.dry_run, true);
  assert.equal(plan.confirm_required, true);
  assert.equal(broker.calls.length, before, 'dry-run never reaches the broker');

  const controller = new AbortController();
  await tools.get('browser_bookmarks_list').handler({}, { signal: controller.signal });
  await tools.get('browser_bookmarks_create').handler({ title: 't', url: 'https://example.com', confirm: true }, { signal: controller.signal });
  await tools.get('browser_bookmarks_remove').handler({ id: 'bm1', confirm: true }, { signal: controller.signal });

  for (const method of ['browser.bookmarks_list', 'browser.bookmarks_create', 'browser.bookmarks_remove']) {
    const call = broker.calls.find((entry) => entry.method === method);
    assert.ok(call, `${method} reached the synthetic broker`);
    assert.equal(call.options?.signal, controller.signal, `${method} receives the exact caller signal`);
  }
});
