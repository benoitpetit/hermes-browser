// Synthetic SEC-13 controls for the owned live-E2E harness. No real Chrome,
// Hermes home, profile, credential, or external service is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { sec13ToolPolicy } from '../extension/sec13-policy.mjs';
import * as helpers from '../scripts/live-e2e-helpers.mjs';
import { registerIsolation, SYNTHETIC_TOKEN } from './test-isolation.mjs';

async function snapshotTree(root) {
  const snapshot = {};
  async function walk(directory, prefix = '') {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      const relative = path.join(prefix, entry.name);
      if (entry.isDirectory()) await walk(absolute, relative);
      else if (entry.isFile()) snapshot[relative] = (await readFile(absolute)).toString('base64');
      else snapshot[relative] = `other:${entry.isSymbolicLink() ? 'symlink' : 'unknown'}`;
    }
  }
  await walk(root);
  return snapshot;
}

async function fixture(t, { audit = false } = {}) {
  const iso = registerIsolation(t, { prefix: 'hermes-live-e2e-sec13-' });
  const calls = { broker: [], cdp: [], launch: [], rea: [], token: [] };
  const tabs = [{ id: 1, attached: true, selected: true, url: 'https://example.test/', title: 'Example', target_id: 'TARGET-1' }];
  const broker = {
    agentTabIds: new Set([1]),
    status: () => ({ connected: true, attachedTabs: [{ id: 1 }] }),
    async request(method, params = {}) {
      calls.broker.push({ method, params });
      if (method === 'browser.tabs') return tabs;
      if (method === 'browser.bookmarks_list') return { bookmarks: [] };
      if (method === 'browser.history_list') return { history: [] };
      return { ok: true, method, params };
    },
  };
  const launcher = {
    async start(args) { calls.launch.push({ action: 'start', args }); return { running: true }; },
    async stop() { calls.launch.push({ action: 'stop' }); return { running: false, stopped: true }; },
    status() { calls.launch.push({ action: 'status' }); return { running: false }; },
  };
  const rea = Object.fromEntries(['index', 'plan', 'run', 'report'].map((action) => [action, async (args) => {
    calls.rea.push({ action, args });
    return { ok: true, action };
  }]));
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({
    audit,
    launcher,
    rea,
    tokenConfigured: true,
    loadToken: () => { calls.token.push('load'); return SYNTHETIC_TOKEN; },
    remoteConfig: { endpoint: 'http://127.0.0.1:9222', credential: 'synthetic-sec13-credential' },
    callBrowserCdp: async (method, params) => { calls.cdp.push({ method, params }); return { ok: true }; },
    env: { HERMES_BROWSER_INPUT_ROOT: iso.root, HERMES_BROWSER_OUTPUT_ROOT: iso.root },
  })));
  await tools.ready;
  // Initialization is allowed to prepare synthetic state. Every denial below
  // is measured from this quiescent point.
  for (const entries of Object.values(calls)) entries.length = 0;
  const counts = () => Object.fromEntries(Object.entries(calls).map(([key, value]) => [key, value.length]));
  return { iso, tools, calls, counts };
}

async function assertUnchanged(f, before) {
  assert.deepEqual(f.counts(), before.counts, 'denial must not reach broker, CDP, launcher, REA, or token operations');
  assert.deepEqual(await snapshotTree(f.iso.root), before.tree, 'denial must not change synthetic files');
}

test('owned SEC-13 gate denies writes before send and preserves exceptions', () => {
  const writePolicy = sec13ToolPolicy('browser_tabs_open', {});
  let sends = 0;
  const send = () => { sends += 1; };
  assert.throws(() => {
    helpers.assertLiveSec13Confirmation(writePolicy, { confirm: false });
    send();
  }, (error) => error?.code === 'CONFIRM_REQUIRED');
  assert.equal(sends, 0, 'denial must happen before the operation');
  assert.equal(helpers.assertLiveSec13Confirmation(writePolicy, { confirm: true }).confirm_required, true);
  assert.equal(helpers.assertLiveSec13Confirmation(writePolicy, { dry_run: true }).confirm_required, true);
  const readPolicy = sec13ToolPolicy('browser_tabs', {});
  assert.equal(helpers.assertLiveSec13Confirmation(readPolicy, {}).confirm_required, false);
  const automationPolicy = sec13ToolPolicy('browser_workflow', {});
  assert.equal(helpers.assertLiveSec13Confirmation(automationPolicy, {}).confirm_required, false);
});

test('SEC-13 representative live writes deny without confirm and have zero side effects', async (t) => {
  const f = await fixture(t);
  const output = path.join(f.iso.root, 'denied-output');
  const rows = [
    ['browser_tabs_open', { url: 'https://example.test/new' }],
    ['browser_select_tab', { tab_id: 1 }],
    ['browser_tabs_duplicate', { tab_id: 1 }],
    ['browser_tabs_discard', { tab_ids: [1] }],
    ['browser_tabs_restore', { tab_ids: [1] }],
    ['browser_tabs_group', { tab_ids: [1] }],
    ['browser_tabs_ungroup', { tab_ids: [1] }],
    ['browser_tabs_detach', { tab_id: 1 }],
    ['browser_tabs_close', { tab_id: 1 }],
    ['browser_tabs_close_many', { tab_ids: [1] }],
    ['browser_windows_close', { window_id: 1 }],
    ['browser_downloads_clear', { all: true }],
    ['browser_downloads_cancel', { download_id: 'download-1' }],
    ['browser_downloads_pause', { download_id: 'download-1' }],
    ['browser_downloads_resume', { download_id: 'download-1' }],
    ['browser_bookmarks_create', { title: 'Denied', url: 'https://example.test/' }],
    ['browser_bookmarks_remove', { id: 'bookmark-1' }],
    ['browser_bookmarks_import', { input: path.join(f.iso.root, 'missing-bookmarks.json') }],
    ['browser_bookmarks_export', { output: path.join(output, 'bookmarks.json') }],
    ['browser_history_import', { input: path.join(f.iso.root, 'missing-history.json') }],
    ['browser_history_export', { output: path.join(output, 'history.json') }],
    ['browser_history_delete', { url: 'https://example.test/' }],
    ['browser_sessions', { action: 'restore', session_id: 'session-1' }],
    ['browser_set_permission', { origin: 'https://example.test', permission: 'geolocation', setting: 'grant' }],
    ['browser_clear_permissions', { origin: 'https://example.test', permission: 'geolocation' }],
    ['browser_network_intercept', { tab_id: 1, action: 'set', rules: [] }],
    ['browser_clear_requests', { tab_id: 1 }],
    ['browser_storage', { tab_id: 1, action: 'set', storage: 'local_storage', key: 'denied', value: 'value' }],
    ['browser_storage', { tab_id: 1, action: 'service_workers', origin: 'https://example.test', sw_action: 'update', scope_url: 'https://example.test/' }],
    ['browser_storage', { tab_id: 1, action: 'caches', origin: 'https://example.test', evict: true }],
    ['browser_cookies_set', { tab_id: 1, cookie: { name: 'denied', value: 'value', domain: 'example.test', path: '/' } }],
    ['browser_cookies_clear', { tab_id: 1, origin: 'https://example.test' }],
    ['browser_record', { action: 'start', tab_id: 1, name: 'denied' }],
    ['browser_record', { action: 'stop', tab_id: 1, recording_id: 'recording-1' }],
    ['browser_record', { action: 'delete', recording_id: 'recording-1' }],
    ['browser_record', { action: 'replay', recording_id: 'recording-1' }],
    ['browser_schedule', { action: 'create', tab_id: 1, steps: [{ action: 'browser_wait', params: {} }] }],
    ['browser_schedule', { action: 'cancel', job_id: 'job-1' }],
    ['browser_schedule', { action: 'resume', job_id: 'job-1' }],
    ['browser_schedule', { action: 'delete', job_id: 'job-1' }],
    ['browser_tab_groups', { action: 'save', group_id: 1 }],
    ['browser_tab_groups', { action: 'restore', saved_id: 'saved-1' }],
    ['browser_tab_groups', { action: 'update', saved_id: 'saved-1', name: 'denied' }],
    ['browser_tab_groups', { action: 'reorder', saved_id: 'saved-1', tab_order: ['https://example.test/'] }],
    ['browser_tab_groups', { action: 'delete', saved_id: 'saved-1' }],
    ['browser_extension', { action: 'reload' }],
    ['browser_extension', { action: 'open_page' }],
    ['browser_pdf', { tab_id: 1, output_dir: output }],
    ['browser_pdf_merge', { files: [path.join(output, 'a.pdf')], output: path.join(output, 'merged.pdf') }],
    ['browser_pdf_split', { pdf: path.join(output, 'merged.pdf'), ranges: ['1'], output_dir: output }],
    ['browser_pdf_bookmarks', { pdf: path.join(output, 'merged.pdf'), output: path.join(output, 'bookmarked.pdf'), outline: [{ title: 'Denied', page: 1 }] }],
    ['browser_pdf_attachments', { pdf: path.join(output, 'merged.pdf'), output: path.join(output, 'attached.pdf'), attachments: [{ name: 'a.txt', path: path.join(output, 'a.txt') }] }],
    ['browser_capture_case', { output_dir: output }],
    ['browser_rea', { action: 'index', capture_dir: output }],
    ['browser_rea', { action: 'plan', capture_dir: output }],
    ['browser_rea', { action: 'run', capture_dir: output, out_dir: path.join(output, 'rea-run') }],
    ['browser_rea', { action: 'report', capture_dir: output, out: path.join(output, 'rea-report.json') }],
    ['browser_upload', { ref: 'upload-ref', files: [path.join(output, 'upload.txt')] }],
    ['browser_visual_diff', { tab_id: 1, baseline_path: path.join(output, 'baseline.png'), update_baseline: true }],
    ['browser_visual_diff', { tab_id: 1, baseline_path: path.join(output, 'baseline.png'), annotations: true, annotation_path: path.join(output, 'annotation.png') }],
    ['browser_watch_start', { tab_id: 1, output_dir: output }],
    ['browser_watch_stop', { watcher_id: 'watch_1' }],
    ['browser_audit_log', { action: 'rotate' }],
    ['browser_pair', {}],
    ['browser_rotate_token', {}],
    ['browser_launch', { action: 'start', pair: false }],
    ['browser_launch', { action: 'stop' }],
    ['browser_setup', { action: 'recover_state', collection: 'artifacts' }],
    ['browser_setup', { action: 'prune_artifact_registry' }],
  ];
  for (const [name, args] of rows) {
    const before = { counts: f.counts(), tree: await snapshotTree(f.iso.root) };
    await assert.rejects(
      () => f.tools.get(name).handler({ ...args }),
      (error) => error?.code === 'CONFIRM_REQUIRED',
      `${name} must deny a real unconfirmed call with CONFIRM_REQUIRED`,
    );
    await assertUnchanged(f, before);
  }
});

test('SEC-13 watcher rejects ephemeral output before side effects and accepts persist:true file output', async (t) => {
  const f = await fixture(t, { audit: true });
  const outputDir = path.join(f.iso.root, 'forbidden-ephemeral-output');
  const base = {
    tab_id: 1,
    mode: 'polling',
    persist: false,
    output_dir: outputDir,
    include_dom: false,
    include_network: false,
    include_console: false,
    include_screenshots: false,
  };
  const before = { counts: f.counts(), tree: await snapshotTree(f.iso.root) };
  for (const candidate of [base, { ...base, confirm: true }, { ...base, dry_run: true }]) {
    await assert.rejects(
      () => f.tools.get('browser_watch_start').handler(candidate),
      (error) => error?.code === 'EPHEMERAL_OUTPUT_DIR_FORBIDDEN',
    );
    await assertUnchanged(f, before);
  }
  const { output_dir: _omitted, ...memoryArgs } = base;
  const memory = await f.tools.get('browser_watch_start').handler({ ...memoryArgs, confirm: true });
  assert.equal(memory.watcher_id, 'watch_1', 'denied preflight must not consume a watcher id');
  assert.equal(memory.output_dir, null);
  await f.tools.get('browser_watch_stop').handler({ watcher_id: memory.watcher_id, confirm: true });

  const persistent = await f.tools.get('browser_watch_start').handler({
    ...base,
    persist: true,
    confirm: true,
  });
  assert.equal(persistent.status, 'running');
  assert.equal(persistent.output_dir, outputDir);
  await f.tools.get('browser_watch_stop').handler({ watcher_id: persistent.watcher_id, confirm: true });
});

test('browser_extension open_page enforces current-contract args (confirm retained, no legacy consent)', async (t) => {
  const f = await fixture(t);
  const emitted = { action: 'open_page', confirm: true };

  // Current public contract: confirm:true retained, no legacy consent property.
  assert.equal(emitted.action, 'open_page');
  assert.equal(emitted.confirm, true, 'confirm:true must be retained for the SEC-13 gate');
  assert.ok(!('consent' in emitted), 'legacy consent property must not be emitted');

  // Every emitted key must exist in the real browser_extension input contract,
  // and the contract must not define a consent property at all.
  const tool = f.tools.get('browser_extension');
  const allowed = new Set(Object.keys(tool.inputSchema ?? {}));
  assert.ok(!allowed.has('consent'), 'browser_extension contract must not define a consent property');
  for (const key of Object.keys(emitted)) {
    assert.ok(allowed.has(key), `emitted arg "${key}" is not in the browser_extension contract (${[...allowed].join(', ')})`);
  }

  // SEC-13 is not weakened: open_page still requires confirm:true, and the
  // emitted args satisfy the gate and reach the broker with confirm:true.
  const policy = sec13ToolPolicy('browser_extension', { action: 'open_page' });
  assert.equal(policy.confirmationRequired, true, 'open_page must remain confirmation-gated');
  await assert.rejects(
    () => f.tools.get('browser_extension').handler({ action: 'open_page' }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
    'open_page without confirm must still be denied',
  );
  const before = f.calls.broker.length;
  await f.tools.get('browser_extension').handler({ ...emitted });
  const sent = f.calls.broker.slice(before);
  assert.equal(sent.length, 1, 'confirmed open_page must reach the broker exactly once');
  assert.equal(sent[0].method, 'browser.extension');
  assert.equal(sent[0].params.action, 'open_page');
  assert.equal(sent[0].params.confirm, true, 'broker must receive confirm:true');
  assert.ok(!('consent' in sent[0].params), 'broker must not receive a legacy consent property');
});
