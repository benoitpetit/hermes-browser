import assert from 'node:assert/strict';
import test from 'node:test';
import { createBookmarkHandler } from '../extension/bookmarks.mjs';
import { redactBookmarkItem } from '../extension/helpers.mjs';
import { redactTitleText } from '../extension/metadata-policy.mjs';
import { MAX_BOOKMARK_LIST_ENTRIES } from '../extension/bridge-transport.mjs';
import { EXTENSION_ALLOWLIST } from '../scripts/release-allowlists.mjs';
import { loadBackground } from './extension-background-harness.mjs';

const rawUrl = 'https://app.example.test/bookmark?token=secret-token-1234&safe=1';
const rawTitle = 'Synthetic bookmark secret-token-1234';

function redactedEntry(item) {
  return { ...redactBookmarkItem(item), title: redactTitleText(String(item?.title ?? ''), 300) };
}

function directFixture() {
  const calls = [];
  const fixture = { calls, searchResult: [], tree: [], createResult: null, handler: null };
  const bookmarks = {
    async search(query) {
      calls.push({ method: 'search', query });
      return fixture.searchResult;
    },
    async getTree() {
      calls.push({ method: 'getTree' });
      return fixture.tree;
    },
    async create(props) {
      calls.push({ method: 'create', props });
      return fixture.createResult ?? { id: 'bm_1', ...props };
    },
    async remove(id) {
      calls.push({ method: 'remove', id });
    },
    async removeTree(id) {
      calls.push({ method: 'removeTree', id });
    },
  };
  fixture.handler = createBookmarkHandler({ bookmarks });
  return fixture;
}

test('MAIN-01 bookmarks MV3 factory requires the Chrome bookmarks surface', () => {
  assert.throws(() => createBookmarkHandler({}), TypeError);
  assert.throws(() => createBookmarkHandler({ bookmarks: {} }), /bookmarks\.search is required/);
});

test('MAIN-01 bookmarks MV3 list query path preserves search args, raw node shape, redaction, and bound', async () => {
  const f = directFixture();
  const node = { id: 'bm1', title: rawTitle, url: rawUrl, parentId: 'folder1' };
  f.searchResult = [node];

  const listed = await f.handler.list({ query: 'docs' });
  assert.deepEqual(f.calls[0], { method: 'search', query: 'docs' });
  assert.deepEqual(listed, { bookmarks: [redactedEntry(node)] }, 'query results keep the raw chrome node shape, redacted');

  const exact = await f.handler.list({ query: 'docs', redact: false });
  assert.deepEqual(exact, { bookmarks: [node] }, 'redact:false returns exact raw nodes');

  f.searchResult = new Array(MAX_BOOKMARK_LIST_ENTRIES + 1).fill(node);
  await assert.rejects(
    () => f.handler.list({ query: 'docs' }),
    (error) => error?.code === 'BOOKMARK_ENTRY_LIMIT_EXCEEDED',
  );
  assert.equal(f.calls.length, 3, 'over-limit search results fail closed');
});

test('MAIN-01 bookmarks MV3 list tree path preserves flattening, folder IDs, bound during walk, and redaction', async () => {
  const f = directFixture();
  f.tree = [
    {
      id: 'root',
      title: 'Root',
      children: [
        { id: 'folder1', title: 'Folder', parentId: 'root', children: [
          { id: 'bm1', title: rawTitle, url: rawUrl, parentId: 'folder1' },
        ] },
        { id: 'bm2', title: 'Second', url: 'https://example.com/b', parentId: 'root' },
      ],
    },
  ];
  const flattened = [
    { id: 'root', title: 'Root', url: null, parent_id: null, type: 'folder' },
    { id: 'folder1', title: 'Folder', url: null, parent_id: 'root', type: 'folder' },
    { id: 'bm1', title: rawTitle, url: rawUrl, parent_id: 'folder1', type: 'bookmark' },
    { id: 'bm2', title: 'Second', url: 'https://example.com/b', parent_id: 'root', type: 'bookmark' },
  ];

  const listed = await f.handler.list({});
  assert.deepEqual(f.calls[0], { method: 'getTree' });
  assert.deepEqual(listed, { bookmarks: flattened.map(redactedEntry) });
  assert.equal(JSON.stringify(listed).includes('secret-token-1234'), false, 'raw secrets never leave the handler');

  const exact = await f.handler.list({ redact: false });
  assert.deepEqual(exact, { bookmarks: flattened });

  // Bound is enforced WHILE flattening: root + 9,999 children = 10,000 passes;
  // root + 10,000 children = 10,001 throws at the over-limit push.
  const withinTree = [{ id: 'root', title: '', children: new Array(MAX_BOOKMARK_LIST_ENTRIES - 1).fill({ id: 'bm', title: '', url: 'https://example.com' }) }];
  f.tree = withinTree;
  const within = await f.handler.list({ redact: false });
  assert.equal(within.bookmarks.length, MAX_BOOKMARK_LIST_ENTRIES);

  // The over-limit node carries a throwing `id` getter: pre-push enforcement
  // throws BOOKMARK_ENTRY_LIMIT_EXCEEDED before any property of that node is
  // read, while a post-walk check would visit it and raise OVER_LIMIT_NODE_VISITED.
  const children = new Array(MAX_BOOKMARK_LIST_ENTRIES).fill(null).map((_, index) => ({ id: `bm${index}`, title: '', url: 'https://example.com' }));
  Object.defineProperty(children[children.length - 1], 'id', {
    get() { throw new Error('OVER_LIMIT_NODE_VISITED'); },
  });
  f.tree = [{ id: 'root', title: '', children }];
  await assert.rejects(
    () => f.handler.list({}),
    (error) => error?.code === 'BOOKMARK_ENTRY_LIMIT_EXCEEDED',
    'the bound is enforced BEFORE the over-limit node is read or pushed',
  );
});

test('MAIN-01 bookmarks MV3 create/remove preserve URL policy, API branches, and result shapes', async () => {
  const f = directFixture();
  f.createResult = { id: 'bm_9', title: 'T', url: rawUrl, parentId: 'folder1' };
  const created = await f.handler.create({ title: 'T', url: rawUrl, parentId: 'folder1' });
  assert.deepEqual(f.calls[0], { method: 'create', props: { title: 'T', url: rawUrl, parentId: 'folder1' } });
  assert.deepEqual(created, { id: 'bm_9', title: 'T', url: rawUrl, parent_id: 'folder1' });

  f.createResult = { id: 'bm_10', title: 'folder2' };
  const folder = await f.handler.create({ title: 'folder2' });
  assert.deepEqual(f.calls[1], { method: 'create', props: { title: 'folder2' } }, 'omitted url and parentId stay omitted');
  assert.deepEqual(folder, { id: 'bm_10', title: 'folder2', url: null, parent_id: null });

  for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,hi']) {
    await assert.rejects(f.handler.create({ title: 't', url: bad }), /http and https/i);
  }
  assert.equal(f.calls.length, 2, 'invalid create URLs never reach chrome.bookmarks.create');

  const removed = await f.handler.remove({ id: 'bm1' });
  assert.deepEqual(f.calls[2], { method: 'remove', id: 'bm1' });
  assert.deepEqual(removed, { id: 'bm1', removed: true, recursive: false });

  const recursive = await f.handler.remove({ id: 'folder1', recursive: true });
  assert.deepEqual(f.calls[3], { method: 'removeTree', id: 'folder1' });
  assert.deepEqual(recursive, { id: 'folder1', removed: true, recursive: true });

  f.createResult = { id: 'bm_11', title: rawTitle, url: 'https://example.com/t' };
  const rawTitleResult = await f.handler.create({ title: rawTitle, url: 'https://example.com/t' });
  assert.equal(rawTitleResult.title, rawTitle, 'handler-level create results preserve the raw node title (characterized bridge behavior; MCP redaction is applied server-side)');
});

test('MAIN-01 real extension dispatch preserves bookmarks tools, SEC-13 gates, and release input', async () => {
  assert.equal(EXTENSION_ALLOWLIST.includes('bookmarks.mjs'), true);
  const env = await loadBackground({
    bookmarks: [
      { id: 'folder1', title: 'Folder', parentId: 'root' },
      { id: 'bm1', title: rawTitle, url: rawUrl, parentId: 'folder1' },
    ],
  });

  const listed = await env.request('browser.bookmarks_list', {});
  assert.deepEqual(listed, {
    bookmarks: [
      { id: 'folder1', title: 'Folder', url: null, parent_id: 'root', type: 'folder' },
      redactedEntry({ id: 'bm1', title: rawTitle, url: rawUrl, parent_id: 'folder1', type: 'bookmark' }),
    ],
  });

  const queried = await env.request('browser.bookmarks_list', { query: 'bookmark' });
  assert.deepEqual(queried, { bookmarks: [redactedEntry({ id: 'bm1', title: rawTitle, url: rawUrl, parentId: 'folder1' })] });

  const exact = await env.request('browser.bookmarks_list', { redact: false });
  assert.equal(exact.bookmarks[1].url, rawUrl);
  assert.equal(exact.bookmarks[1].title, rawTitle);

  await assert.rejects(
    env.request('browser.bookmarks_create', { title: 't', url: 'https://example.com/new' }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  await assert.rejects(
    env.request('browser.bookmarks_remove', { id: 'bm1' }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  assert.equal(env.state.bookmarks.length, 2, 'ungated calls never reach chrome.bookmarks');
  const plan = await env.request('browser.bookmarks_remove', { id: 'bm1', dry_run: true });
  assert.equal(plan.dry_run, true);
  assert.equal(plan.confirm_required, true);
  assert.equal(env.state.bookmarks.length, 2);

  const created = await env.request('browser.bookmarks_create', { title: 't', url: rawUrl, confirm: true });
  assert.deepEqual(created, { id: 'bm_3', title: 't', url: rawUrl, parent_id: null });
  assert.equal(env.state.bookmarks.length, 3);

  await assert.rejects(
    env.request('browser.bookmarks_create', { title: 't', url: 'file:///etc/passwd', confirm: true }),
    /http and https/i,
  );
  assert.equal(env.state.bookmarks.length, 3, 'invalid create URL never creates a bookmark');

  const removed = await env.request('browser.bookmarks_remove', { id: 'bm1', confirm: true });
  assert.deepEqual(removed, { id: 'bm1', removed: true, recursive: false });
  assert.equal(env.state.bookmarks.some((node) => node.id === 'bm1'), false);
});

test('MAIN-01 bookmarks production adapter preserves Chrome API receivers', async () => {
  const env = await loadBackground({
    bookmarks: [
      { id: 'folder1', title: 'Folder', parentId: 'root' },
      { id: 'bm1', title: rawTitle, url: rawUrl, parentId: 'folder1' },
    ],
  });
  const calls = [];
  for (const method of ['search', 'getTree', 'create', 'remove', 'removeTree']) {
    const original = env.chrome.bookmarks[method];
    env.chrome.bookmarks[method] = function (...args) {
      calls.push({ method, receiver: this, args });
      return original.apply(this, args);
    };
  }

  await env.request('browser.bookmarks_list', { query: 'bookmark' });
  await env.request('browser.bookmarks_list', {});
  await env.request('browser.bookmarks_create', { title: 't', url: 'https://example.com/new', confirm: true });
  await env.request('browser.bookmarks_remove', { id: 'bm1', confirm: true });
  await env.request('browser.bookmarks_remove', { id: 'folder1', recursive: true, confirm: true });

  assert.deepEqual(calls.map((call) => call.method), ['search', 'getTree', 'create', 'remove', 'removeTree']);
  for (const call of calls) {
    assert.equal(call.receiver, env.chrome.bookmarks, `${call.method} must retain the chrome.bookmarks receiver`);
  }
});
