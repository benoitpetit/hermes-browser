import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadBackground } from './extension-background-harness.mjs';
import { registerIsolation } from './test-isolation.mjs';

function instrument(env) {
  const calls = [];
  const wrap = (owner, key, label) => {
    const original = owner?.[key];
    if (typeof original !== 'function') return;
    owner[key] = function (...args) {
      calls.push({ label, args });
      return original.apply(this, args);
    };
  };
  for (const key of ['query', 'get', 'create', 'update', 'remove', 'duplicate', 'move', 'group', 'ungroup', 'discard']) wrap(env.chrome.tabs, key, `tabs.${key}`);
  for (const key of ['attach', 'detach', 'sendCommand', 'getTargets']) wrap(env.chrome.debugger, key, `debugger.${key}`);
  for (const key of ['search', 'cancel', 'erase', 'pause', 'resume', 'show']) wrap(env.chrome.downloads, key, `downloads.${key}`);
  for (const key of ['getTree', 'search', 'create', 'remove', 'removeTree']) wrap(env.chrome.bookmarks, key, `bookmarks.${key}`);
  for (const key of ['search', 'addUrl', 'deleteUrl', 'deleteRange']) wrap(env.chrome.history, key, `history.${key}`);
  for (const key of ['get', 'getAll', 'create', 'update', 'remove']) wrap(env.chrome.windows, key, `windows.${key}`);
  for (const key of ['get', 'update']) wrap(env.chrome.tabGroups, key, `tabGroups.${key}`);
  for (const key of ['getRecentlyClosed', 'restore']) wrap(env.chrome.sessions, key, `sessions.${key}`);
  for (const key of ['get', 'set', 'remove']) wrap(env.chrome.storage.local, key, `storage.local.${key}`);
  wrap(env.chrome.runtime, 'reload', 'runtime.reload');
  return calls;
}

async function fixture(options = {}) {
  const env = await loadBackground({
    tabs: [{ id: 1, url: 'https://app.example.com/', title: 'Fixture', groupId: options.groupId ?? -1 }],
    downloads: [{ id: 1, state: 'in_progress', paused: false, bytesReceived: 0, totalBytes: 10 }],
    bookmarks: options.bookmarks ?? [],
    history: options.history ?? [],
    storageLocal: options.storageLocal ?? {},
    seedLocalStorage: options.seedLocalStorage ?? {},
    controls: options.controls ?? {},
  });
  if (options.attach !== false) await env.request('browser.select', { tab_id: 1, confirm: true });
  const calls = instrument(env);
  return { env, calls };
}

async function exercise(t, row) {
  let upload = null;
  if (row.method === 'browser.upload') {
    const isolation = registerIsolation(t, { prefix: 'sec13-upload-matrix-' });
    const inputRoot = path.join(isolation.root, 'inputs');
    await mkdir(inputRoot, { recursive: true });
    const filePath = path.join(inputRoot, 'sec13-upload.txt');
    const contents = 'sec13-upload\n';
    await writeFile(filePath, contents);
    upload = { name: 'sec13-upload.txt', size: Buffer.byteLength(contents) };
    row = {
      ...row,
      controls: { 1: [{ id: 'matrix-upload', type: 'file', label: 'Matrix upload' }] },
      params: { ...row.params, files: [filePath], input_roots: [inputRoot] },
    };
  }

  const { env, calls } = await fixture(row);
  const before = calls.length;
  await assert.rejects(
    () => env.request(row.method, { ...row.params }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
    `${row.method} must deny real execution before any Chrome API call`,
  );
  assert.equal(calls.length, before, `${row.method} denial has zero Chrome side effects`);

  const plan = await env.request(row.method, { ...row.params, dry_run: true });
  assert.equal(plan.dry_run, true, `${row.method} supports extension dry-run`);
  assert.equal(plan.confirm_required, true, `${row.method} dry-run reports confirmation accurately`);
  assert.equal(calls.length, before, `${row.method} dry-run has zero Chrome side effects`);

  if (upload) {
    const snapshot = await env.request('browser.snapshot', { tab_id: 1 });
    assert.equal(snapshot.elements[0]?.ref, row.params.ref);
    assert.equal(snapshot.elements[0]?.type, 'file');
  }
  const result = await env.request(row.method, { ...row.params, confirm: true });
  assert.ok(result !== undefined, `${row.method} allows its confirmed control`);
  if (upload) {
    assert.deepEqual(result, {
      tab_id: 1,
      ref: row.params.ref,
      uploaded: 1,
      files: [upload],
    });
    assert.deepEqual(env.pageShared(1).controls[0].events, ['input', 'change']);
    assert.equal(env.commands.filter((call) => call.method === 'DOM.setFileInputFiles').length, 1);
    assert.equal(env.commands.filter((call) => call.method === 'Runtime.releaseObject').length, 1);
  }
  if (row.method === 'browser.extension' && row.params.action === 'reload') {
    await new Promise((resolve) => setTimeout(resolve, 550));
    assert.equal(calls.filter((call) => call.label === 'runtime.reload').length, 1);
  }
}

const savedGroup = {
  id: 'g1', name: 'Saved', color: 'blue', createdAt: 1,
  tabs: [{ url: 'https://app.example.com/', title: 'Fixture' }],
};

const rows = [
  { method: 'browser.tabs.open', params: { url: 'https://app.example.com/new' }, attach: false },
  { method: 'browser.detach', params: { tab_id: 1 } },
  { method: 'browser.tabs.close', params: { tab_id: 1 } },
  { method: 'browser.tabs.close_many', params: { tab_ids: [1] } },
  { method: 'browser.tabs.duplicate', params: { tab_id: 1 } },
  { method: 'browser.tabs.group', params: { tab_ids: [1], title: 'Fixture' } },
  { method: 'browser.tabs.ungroup', params: { tab_ids: [1] } },
  { method: 'browser.tabs.discard', params: { tab_id: 1 } },
  { method: 'browser.tabs.restore', params: { tab_id: 1 } },
  { method: 'browser.downloads_cancel', params: { download_id: 1 }, attach: false },
  { method: 'browser.downloads_pause', params: { download_id: 1 }, attach: false },
  { method: 'browser.downloads_resume', params: { download_id: 1 }, attach: false },
  { method: 'browser.downloads_show', params: { download_id: 1 }, attach: false },
  { method: 'browser.downloads_clear', params: { all: true }, attach: false },
  { method: 'browser.watch.events_start', params: { tab_id: 1 } },
  { method: 'browser.watch.events_stop', params: { tab_id: 1 } },
  { method: 'browser.network_intercept', params: { tab_id: 1, action: 'clear' } },
  { method: 'browser.cookies_set', params: { tab_id: 1, cookie: { name: 'fixture', value: 'one', domain: 'app.example.com' } } },
  { method: 'browser.cookies_clear', params: { tab_id: 1, origin: 'https://app.example.com' } },
  { method: 'browser.storage_kv', params: { tab_id: 1, action: 'set', storage: 'local_storage', key: 'k', value: 'v' } },
  { method: 'browser.storage_kv', params: { tab_id: 1, action: 'delete', storage: 'local_storage', key: 'k' } },
  { method: 'browser.windows_close', params: { window_id: 1 }, attach: false },
  { method: 'browser.bookmarks_create', params: { title: 'Fixture', url: 'https://app.example.com/' }, attach: false },
  { method: 'browser.bookmarks_remove', params: { id: 'bm_1' }, bookmarks: [{ id: 'bm_1', title: 'Fixture', url: 'https://app.example.com/' }], attach: false },
  { method: 'browser.history_add', params: { url: 'https://app.example.com/new' }, attach: false },
  { method: 'browser.history_delete', params: { url: 'https://app.example.com/' }, history: [{ id: 'h1', url: 'https://app.example.com/', title: 'Fixture' }], attach: false },
  { method: 'browser.sessions', params: { action: 'restore', session_id: 's1' }, attach: false },
  { method: 'browser.pdf', params: { tab_id: 1 } },
  { method: 'browser.clear_requests', params: { tab_id: 1 } },
  { method: 'browser.tab_groups', params: { action: 'save', tab_id: 1 }, groupId: 5 },
  { method: 'browser.tab_groups', params: { action: 'restore', saved_id: 'g1' }, storageLocal: { savedTabGroups: [savedGroup] }, attach: false },
  { method: 'browser.tab_groups', params: { action: 'delete', saved_id: 'g1' }, storageLocal: { savedTabGroups: [savedGroup] }, attach: false },
  { method: 'browser.tab_groups', params: { action: 'update', saved_id: 'g1', name: 'Updated' }, storageLocal: { savedTabGroups: [savedGroup] }, attach: false },
  { method: 'browser.tab_groups', params: { action: 'reorder', saved_id: 'g1', tab_order: ['https://app.example.com/'] }, storageLocal: { savedTabGroups: [savedGroup] }, attach: false },
  { method: 'browser.extension', params: { action: 'open_page' }, attach: false },
  { method: 'browser.extension', params: { action: 'reload' }, attach: false },
  { method: 'browser.upload', params: { tab_id: 1, ref: 'e1' } },
];

for (const row of rows) {
  test(`SEC-13 extension ${row.method} ${row.params.action ?? ''} denies before Chrome and allows confirmation`, async (t) => {
    await exercise(t, row);
  });
}

test('SEC-13 extension batch preflights every nested write before the first transient step', async () => {
  const { env, calls } = await fixture();
  const steps = [{ action: 'press', key: 'Enter' }, { action: 'downloads_clear', all: true }];
  const before = calls.length;
  await assert.rejects(
    () => env.request('browser.batch', { tab_id: 1, steps }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  assert.equal(calls.length, before, 'an unconfirmed later write prevents the earlier transient step too');

  const plan = await env.request('browser.batch', { tab_id: 1, steps, dry_run: true });
  assert.equal(plan.dry_run, true);
  assert.equal(plan.confirm_required, false, 'browser_batch itself remains an automation exception');
  assert.equal(plan.planned[1].confirm_required, true, 'the nested downloads_clear gate remains visible');
  assert.equal(calls.length, before);

  const result = await env.request('browser.batch', {
    tab_id: 1,
    steps: [steps[0], { ...steps[1], confirm: true }],
  });
  assert.equal(result.completed, 2);
  assert.equal(calls.filter((call) => call.label === 'downloads.erase').length, 1);
});

test('SEC-13 extension action-level read-only exceptions and transient trace remain ungated', async () => {
  const { env } = await fixture({ storageLocal: { savedTabGroups: [savedGroup] }, seedLocalStorage: { plain: 'value' } });
  const readOnlyCalls = [
    ['browser.extension', { action: 'status' }],
    ['browser.tab_groups', { action: 'list' }],
    ['browser.network_intercept', { tab_id: 1, action: 'list' }],
    ['browser.network_intercept', { tab_id: 1, action: 'status' }],
    ['browser.network_intercept', { tab_id: 1, action: 'events' }],
    ['browser.sessions', { action: 'list' }],
    ['browser.downloads', { limit: 5 }],
    ['browser.downloads.file', { download_id: 1 }],
    ['browser.storage_kv', { tab_id: 1, action: 'get', storage: 'local_storage', key: 'plain' }],
    ['browser.storage_kv', { tab_id: 1, action: 'keys', storage: 'local_storage' }],
    ['browser.cookies_list', { tab_id: 1 }],
    ['browser.bookmarks_list', {}],
    ['browser.history_list', {}],
    ['browser.tabs', {}],
    ['browser.tabs.search', { query: 'Fixture' }],
    ['browser.windows_list', {}],
  ];
  for (const [method, params] of readOnlyCalls) {
    const result = await env.request(method, params);
    assert.ok(result !== undefined, `${method} ${params.action ?? ''} remains available without confirmation`);
  }

  const started = await env.request('browser.trace', { tab_id: 1, action: 'start', mode: 'cpu' });
  assert.equal(started.active, true, 'trace start remains a transient exception');
  const stopped = await env.request('browser.trace', { tab_id: 1, action: 'stop' });
  assert.equal(stopped.active, false, 'trace stop remains a transient exception');
});

test('V3 extension watcher preflight rejects ephemeral output_dir before attach/Chrome and allows memory-only or persistent watchers', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-sec13-extension-watch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const outputDir = path.join(root, 'forbidden');
  const { env, calls } = await fixture({ attach: false });
  const args = { tab_id: 1, persist: false, output_dir: outputDir };
  for (const candidate of [args, { ...args, confirm: true }, { ...args, dry_run: true }]) {
    const before = calls.length;
    await assert.rejects(
      () => env.request('browser.watch.events_start', candidate),
      (error) => error?.code === 'EPHEMERAL_OUTPUT_DIR_FORBIDDEN',
    );
    assert.equal(calls.length, before, 'rejection precedes tab inventory/attach and every Chrome API');
    await assert.rejects(() => stat(outputDir), { code: 'ENOENT' });
  }

  // Only the allowed controls below may attach/inventory the synthetic tab.
  await env.request('browser.select', { tab_id: 1, confirm: true });
  const memoryOnly = await env.request('browser.watch.events_start', { tab_id: 1, persist: false, confirm: true });
  assert.equal(memoryOnly.streaming, true);
  await env.request('browser.watch.events_stop', { tab_id: 1, confirm: true });
  const persistent = await env.request('browser.watch.events_start', { tab_id: 1, persist: true, output_dir: outputDir, confirm: true });
  assert.equal(persistent.streaming, true);
  await env.request('browser.watch.events_stop', { tab_id: 1, confirm: true });
});
