import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { PDFDocument } from 'pdf-lib';
import { PNG } from 'pngjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { createStateStore } from '../src/state-store.mjs';
import { toolErrorResult } from '../src/errors.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';
import { registerIsolation, SYNTHETIC_TOKEN } from './test-isolation.mjs';

const TRANSIENT = `browser_navigate browser_back browser_forward browser_reload browser_stop browser_click browser_hover browser_drag browser_fill browser_fill_form browser_select browser_check browser_type browser_press browser_scroll browser_scroll_to browser_wait browser_dialog browser_tabs_focus browser_activate_tab browser_tabs_pin browser_tabs_unpin browser_tabs_move browser_emulate browser_clear_emulation browser_network_conditions browser_clear_network_conditions browser_trace browser_windows_open browser_windows_focus browser_windows_set_bounds`.split(' ');
const READ_ONLY = `browser_status browser_tabs browser_tabs_search browser_snapshot browser_frames browser_find browser_accessibility_snapshot browser_accessibility_audit browser_screenshot browser_requests browser_network_list browser_network_get browser_console browser_downloads browser_downloads_wait browser_watch_events browser_watch_status browser_windows_list browser_bookmarks_list browser_history_list browser_cookies_list browser_performance`.split(' ');
const AUTOMATION_EXCEPTIONS = ['browser_evaluate', 'browser_batch', 'browser_workflow'];
const MANAGED = expectedTools.filter((name) => !TRANSIENT.includes(name) && !READ_ONLY.includes(name) && !AUTOMATION_EXCEPTIONS.includes(name));

const DISABLED_CAPTURE = {
  include_network: false,
  include_console: false,
  include_dom: false,
  include_frames: false,
  include_scripts: false,
  include_screenshots: false,
};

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

async function fixture(t, options = {}) {
  const iso = registerIsolation(t, { prefix: 'hermes-sec13-matrix-' });
  if (options.seedJobs || options.seedRecordings || options.seedWatchers) {
    const state = createStateStore({ dir: iso.stateDir, env: iso.env });
    await state.ready;
    if (options.seedJobs) await state.jobs.write(options.seedJobs);
    if (options.seedRecordings) await state.recordings.write(options.seedRecordings);
    if (options.seedWatchers) await state.watchers.write(options.seedWatchers);
    await state.close();
  }
  const calls = [];
  const cdpCalls = [];
  const launcherCalls = [];
  const reaCalls = [];
  const tokenCalls = [];
  const tracerCalls = [];
  const tabs = options.tabs ?? [{ id: 1, attached: true, selected: true, url: 'https://example.test/', title: 'Example', target_id: 'TARGET-1' }];
  let pdfPromise = null;
  const pdfBytes = () => pdfPromise ??= (async () => {
    const pdf = await PDFDocument.create();
    pdf.addPage([200, 200]);
    return Buffer.from(await pdf.save());
  })();
  const broker = {
    agentTabIds: new Set([1]),
    status: () => ({ connected: true, attachedTabs: tabs.map((tab) => ({ id: tab.id })) }),
    async request(method, params = {}) {
      calls.push({ method, params });
      if (method === 'browser.tabs') return tabs;
      if (method === 'browser.upload') {
        return { files: (params.files ?? []).map((file, index) => ({ name: `fixture-${index}.txt`, size: 1 })) };
      }
      if (method === 'browser.tabs.open') return { id: 2, tab_id: 2, url: params.url ?? 'about:blank' };
      if (method === 'browser.tabs.duplicate') return { new_tab_id: 2, tab: { id: 2 } };
      if (method === 'browser.pdf') return { base64: (await pdfBytes()).toString('base64'), tab_id: params.tab_id };
      if (method === 'browser.bookmarks_list') return { bookmarks: [] };
      if (method === 'browser.history_list') return { history: [] };
      if (method === 'browser.downloads') return [{ id: 1, state: 'complete', received_bytes: 0, total_bytes: 0, paused: false }];
      if (method === 'browser.evaluate') {
        const script = String(params.script ?? '');
        if (script.includes('navigator.serviceWorker')) {
          if (script.includes('const action = "list"')) return { result: { registrations: [] } };
          const action = ['update', 'unregister', 'skip_waiting'].find((candidate) => script.includes(`const action = "${candidate}"`)) ?? 'update';
          return { result: { ok: true, action, scope: 'https://example.test/' } };
        }
        if (script.includes('caches.keys')) {
          if (script.includes('const targets')) return { result: { evicted: ['fixture-cache'], caches: [] } };
          return { result: { caches: [] } };
        }
        if (script.includes('PerformanceObserver')) {
          return { result: { duration_ms: 100, longTasks: [], resources: [], vitals: {}, memory: {} } };
        }
        return { result: { ok: true } };
      }
      return { ok: true, method, params };
    },
  };
  const launcher = {
    async start(args) { launcherCalls.push({ action: 'start', args }); return { started: true }; },
    async stop() { launcherCalls.push({ action: 'stop' }); return { running: false, stopped: true }; },
    status() { launcherCalls.push({ action: 'status' }); return { running: false }; },
  };
  const rea = Object.fromEntries(['index', 'plan', 'run', 'report'].map((action) => [action, async (args) => {
    reaCalls.push({ action, args });
    return { ok: true, action };
  }]));
  const tracer = {
    async start(args) { tracerCalls.push({ action: 'start', args }); return { active: true }; },
    async stop(args) { tracerCalls.push({ action: 'stop', args }); return { active: false }; },
    async status(args) { tracerCalls.push({ action: 'status', args }); return { active: false }; },
    async dispose() {},
  };
  const recorderReplayCalls = [];
  let recorderOverride = options.recorder;
  if (options.traceRecorderReplay) {
    const recording = {
      id: 'rec_dry_run_canary', tab_id: 1, name: 'dry-run canary', overflow: false,
      steps: [{ action: 'browser_press', params: { key: 'Enter' } }], startedAt: 1, stoppedAt: 2,
    };
    recorderOverride = {
      ready: Promise.resolve(),
      health: async () => ({ ok: true }),
      status: async () => ({ active: false }),
      list: async () => [],
      get: async (id) => id === recording.id ? recording : null,
      start: async () => { throw new Error('unexpected recorder.start'); },
      stop: async () => { throw new Error('unexpected recorder.stop'); },
      remove: async () => { throw new Error('unexpected recorder.remove'); },
      record: async () => {},
      replay: async (id, run) => { recorderReplayCalls.push(id); return run(recording); },
      suppress: async (run) => run(),
      flush: async () => {},
      close: async () => {},
      dispose: async () => {},
    };
  }
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({
    audit: options.audit === true,
    ...(recorderOverride ? { recorder: recorderOverride } : {}),
    env: { HERMES_BROWSER_INPUT_ROOT: iso.root, ...(options.env ?? {}) },
    launcher,
    rea,
    tracer,
    loadToken: () => { tokenCalls.push('load'); return SYNTHETIC_TOKEN; },
    remoteConfig: { endpoint: 'http://127.0.0.1:9222', credential: 'sec13-synthetic-credential' },
    callBrowserCdp: async (method, params) => { cdpCalls.push({ method, params }); return { ok: true }; },
    openPageSession: async () => ({
      async send(method, params) {
        cdpCalls.push({ method, params });
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'FRAME-1' } } };
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 77 };
        if (method === 'Runtime.evaluate') return { result: { value: { violations: [], passes: [], incomplete: [], inapplicable: [] } } };
        if (method === 'Storage.getUsageAndQuota') return { usage: 1, quota: 2 };
        return { ok: true };
      },
      close() {},
    }),
    detectExtension: () => ({ detected: true, profiles: [], rootsScanned: 0, note: 'synthetic' }),
    tokenConfigured: true,
  })));
  await tools.ready;
  return {
    iso, tools, broker, calls, cdpCalls, launcherCalls, reaCalls, tokenCalls, tracerCalls, pdfBytes, recorderReplayCalls,
    operationCalls: () => calls.filter((call) => call.method !== 'browser.tabs'),
    sideEffectCounts: () => [calls.length, cdpCalls.length, launcherCalls.length, reaCalls.length, tokenCalls.length, tracerCalls.length],
  };
}

async function assertUnchanged(f, before) {
  assert.deepEqual(f.sideEffectCounts(), before.counts, 'denial/dry-run must not reach broker, CDP, launcher, REA, token, or tracer side effects');
  assert.deepEqual(await snapshotTree(f.iso.root), before.tree, 'denial/dry-run must not change synthetic files');
}

async function exerciseConfirmedRow(t, row) {
  const f = await fixture(t, row);
  const args = await row.args(f);
  const tool = f.tools.get(row.name);
  assert.ok(tool, `${row.name} remains registered`);
  const schema = tool.inputSchema;
  const parser = schema && typeof schema.safeParse === 'function' ? schema : z.object(schema ?? {});
  assert.equal(parser.safeParse({ ...args, dry_run: true }).success, true, `${row.name} schema accepts dry-run without confirmation`);

  const before = { counts: f.sideEffectCounts(), tree: await snapshotTree(f.iso.root) };
  await assert.rejects(
    () => tool.handler({ ...args }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
    `${row.name} real execution without confirm:true fails with CONFIRM_REQUIRED`,
  );
  await assertUnchanged(f, before);

  const plan = await tool.handler({ ...args, dry_run: true });
  assert.equal(plan[row.planKey ?? 'dry_run'], true, `${row.name} dry-run plans without real execution`);
  assert.equal(plan.confirm_required, true, `${row.name} dry-run reports the real gate truthfully`);
  await assertUnchanged(f, before);

  const confirmed = await tool.handler({ ...args, confirm: true });
  assert.ok(confirmed !== undefined, `${row.name} allows the confirmed control`);
}

const pausedJob = () => [{
  id: 'sched_paused', name: 'paused', tab_id: 1,
  steps: [{ action: 'browser_wait', params: { condition: 'load' } }],
  status: 'scheduled', runs: 0, maxRuns: 1, intervalMs: 0,
  createdAt: Date.now(), nextRunAt: Date.now() + 60000, persist: true,
}];

const rows = [
  { name: 'browser_setup', args: () => ({ action: 'recover_state', collection: 'jobs' }) },
  { name: 'browser_rotate_token', args: () => ({}) },
  { name: 'browser_pair', args: () => ({}) },
  { name: 'browser_select_tab', args: () => ({ tab_id: 1 }) },
  { name: 'browser_tabs_detach', args: () => ({ tab_id: 1 }) },
  { name: 'browser_tabs_open', args: () => ({ url: 'https://example.test/new' }) },
  { name: 'browser_tabs_close', args: () => ({ tab_id: 1 }) },
  { name: 'browser_tabs_duplicate', args: () => ({ tab_id: 1 }) },
  { name: 'browser_tabs_close_many', args: () => ({ tab_ids: [1] }) },
  { name: 'browser_tabs_group', args: () => ({ tab_ids: [1], title: 'Fixture' }) },
  { name: 'browser_tabs_ungroup', args: () => ({ tab_ids: [1] }) },
  { name: 'browser_tabs_discard', args: () => ({ tab_id: 1 }) },
  { name: 'browser_tabs_restore', args: () => ({ tab_id: 1 }) },
  {
    name: 'browser_upload',
    args: async (f) => {
      const file = path.join(f.iso.root, 'upload.txt');
      await writeFile(file, 'x');
      return { tab_id: 1, ref: 'e1', files: [file] };
    },
  },
  {
    name: 'browser_visual_diff',
    args: async (f) => {
      const current = path.join(f.iso.root, 'current.png');
      const image = new PNG({ width: 2, height: 2 });
      image.data.fill(255);
      await writeFile(current, PNG.sync.write(image));
      return { baseline_path: path.join(f.iso.root, 'new-baseline.png'), current_path: current };
    },
  },
  { name: 'browser_clear_requests', args: () => ({ tab_id: 1 }) },
  { name: 'browser_capture_case', args: (f) => ({ tab_id: 1, output_dir: path.join(f.iso.root, 'capture'), ...DISABLED_CAPTURE }) },
  { name: 'browser_downloads_pause', args: () => ({ download_id: '1' }) },
  { name: 'browser_downloads_resume', args: () => ({ download_id: '1' }) },
  { name: 'browser_watch_start', args: () => ({ tab_id: 1, mode: 'polling', include_dom: false, include_network: false, include_console: false, include_screenshots: false, persist: false, duration_ms: 60000 }) },
  {
    name: 'browser_watch_stop',
    args: async (f) => {
      const started = await f.tools.get('browser_watch_start').handler({ tab_id: 1, mode: 'polling', include_dom: false, include_network: false, include_console: false, include_screenshots: false, persist: false, duration_ms: 60000, confirm: true });
      return { watcher_id: started.watcher_id };
    },
  },
  { name: 'browser_set_permission', args: () => ({ origin: 'https://example.test', permission: 'geolocation', setting: 'grant' }) },
  { name: 'browser_clear_permissions', args: () => ({ origin: 'https://example.test' }) },
  { name: 'browser_network_intercept', args: () => ({ tab_id: 1, action: 'set', rules: [{ action: 'block', url_contains: 'example' }] }) },
  { name: 'browser_network_intercept', args: () => ({ tab_id: 1, action: 'clear' }) },
  { name: 'browser_network_intercept', args: () => ({ tab_id: 1, action: 'remove', rule_id: 'r1' }) },
  { name: 'browser_storage', args: () => ({ tab_id: 1, action: 'set', storage: 'local_storage', key: 'k', value: 'v' }) },
  { name: 'browser_storage', args: () => ({ tab_id: 1, action: 'delete', storage: 'local_storage', key: 'k' }) },
  { name: 'browser_storage', tabs: [], args: () => ({ action: 'clear', origin: 'https://example.test' }) },
  { name: 'browser_storage', args: () => ({ tab_id: 1, action: 'caches', evict: true, cache_name: 'fixture-cache' }) },
  ...['update', 'unregister', 'skip_waiting'].map((action) => ({
    name: 'browser_storage',
    args: () => ({ tab_id: 1, action: 'service_workers', sw_action: action, scope_url: 'https://example.test/' }),
  })),
  { name: 'browser_cookies_set', args: () => ({ tab_id: 1, cookie: { name: 'fixture', value: 'one' } }) },
  { name: 'browser_cookies_clear', args: () => ({ tab_id: 1, origin: 'https://example.test' }) },
  { name: 'browser_cookies_clear', args: () => ({ tab_id: 1, all: true }) },
  { name: 'browser_windows_close', args: () => ({ window_id: 1 }) },
  { name: 'browser_bookmarks_create', args: () => ({ title: 'Fixture', url: 'https://example.test/' }) },
  { name: 'browser_bookmarks_remove', args: () => ({ id: 'b1' }) },
  { name: 'browser_history_delete', args: () => ({ url: 'https://example.test/old' }) },
  { name: 'browser_sessions', args: () => ({ action: 'restore', session_id: 's1' }) },
  { name: 'browser_bookmarks_export', args: (f) => ({ output: path.join(f.iso.root, 'bookmarks.json') }) },
  {
    name: 'browser_bookmarks_import',
    args: async (f) => {
      const input = path.join(f.iso.root, 'bookmarks-import.json');
      await writeFile(input, JSON.stringify([{ title: 'One', url: 'https://example.test/one' }]));
      return { input };
    },
  },
  { name: 'browser_history_export', args: (f) => ({ output: path.join(f.iso.root, 'history.json') }) },
  {
    name: 'browser_history_import',
    args: async (f) => {
      const input = path.join(f.iso.root, 'history-import.json');
      await writeFile(input, JSON.stringify([{ title: 'One', url: 'https://example.test/one' }]));
      return { input };
    },
  },
  { name: 'browser_pdf', args: (f) => ({ tab_id: 1, output_dir: f.iso.root }) },
  {
    name: 'browser_pdf_merge',
    args: async (f) => {
      const input = path.join(f.iso.root, 'source.pdf');
      await writeFile(input, await f.pdfBytes());
      return { files: [input], output: path.join(f.iso.root, 'merged.pdf') };
    },
  },
  {
    name: 'browser_pdf_split',
    args: async (f) => {
      const input = path.join(f.iso.root, 'source.pdf');
      await writeFile(input, await f.pdfBytes());
      return { pdf: input, ranges: ['1'], output_dir: path.join(f.iso.root, 'split') };
    },
  },
  {
    name: 'browser_pdf_bookmarks',
    args: async (f) => {
      const input = path.join(f.iso.root, 'source.pdf');
      await writeFile(input, await f.pdfBytes());
      return { pdf: input, output: path.join(f.iso.root, 'outline.pdf'), outline: [{ title: 'One', page: 1 }] };
    },
  },
  {
    name: 'browser_pdf_attachments',
    args: async (f) => {
      const input = path.join(f.iso.root, 'source.pdf');
      const attachment = path.join(f.iso.root, 'attachment.txt');
      await writeFile(input, await f.pdfBytes());
      await writeFile(attachment, 'attachment');
      return { pdf: input, output: path.join(f.iso.root, 'attached.pdf'), attachments: [{ name: 'a.txt', path: attachment, mime_type: 'text/plain' }] };
    },
  },
  { name: 'browser_downloads_cancel', args: () => ({ download_id: '1' }) },
  { name: 'browser_downloads_show', args: () => ({ download_id: '1' }) },
  { name: 'browser_downloads_clear', args: () => ({ all: true }) },
  { name: 'browser_launch', args: () => ({ action: 'start' }) },
  { name: 'browser_launch', args: () => ({ action: 'stop' }) },
  { name: 'browser_record', args: () => ({ action: 'start', tab_id: 1, name: 'fixture' }) },
  {
    name: 'browser_record',
    args: async (f) => {
      const started = await f.tools.get('browser_record').handler({ action: 'start', tab_id: 1, confirm: true });
      return { action: 'stop', recording_id: started.recording_id };
    },
  },
  {
    name: 'browser_record',
    args: async (f) => {
      const started = await f.tools.get('browser_record').handler({ action: 'start', tab_id: 1, confirm: true });
      const stopped = await f.tools.get('browser_record').handler({ action: 'stop', recording_id: started.recording_id, confirm: true });
      return { action: 'delete', recording_id: stopped.recording_id };
    },
  },
  {
    name: 'browser_record', planKey: 'dryRun',
    args: async (f) => {
      const started = await f.tools.get('browser_record').handler({ action: 'start', tab_id: 1, confirm: true });
      await f.tools.get('browser_press').handler({ tab_id: 1, key: 'Enter' });
      const stopped = await f.tools.get('browser_record').handler({ action: 'stop', recording_id: started.recording_id, confirm: true });
      return { action: 'replay', recording_id: stopped.recording_id };
    },
  },
  { name: 'browser_schedule', args: () => ({ action: 'create', tab_id: 1, delay_ms: 60000, steps: [{ action: 'browser_wait', params: { condition: 'load' } }] }) },
  {
    name: 'browser_schedule',
    args: async (f) => {
      const created = await f.tools.get('browser_schedule').handler({ action: 'create', tab_id: 1, delay_ms: 60000, confirm: true, steps: [{ action: 'browser_wait', params: { condition: 'load' } }] });
      return { action: 'cancel', job_id: created.job_id };
    },
  },
  {
    name: 'browser_schedule',
    args: async (f) => {
      const created = await f.tools.get('browser_schedule').handler({ action: 'create', tab_id: 1, delay_ms: 60000, confirm: true, steps: [{ action: 'browser_wait', params: { condition: 'load' } }] });
      return { action: 'delete', job_id: created.job_id };
    },
  },
  {
    name: 'browser_schedule',
    args: async (f) => {
      await f.tools.get('browser_schedule').handler({ action: 'create', tab_id: 1, delay_ms: 60000, confirm: true, steps: [{ action: 'browser_wait', params: { condition: 'load' } }] });
      return { action: 'purge' };
    },
  },
  { name: 'browser_schedule', seedJobs: pausedJob(), args: () => ({ action: 'resume', job_id: 'sched_paused' }) },
  { name: 'browser_tab_groups', args: () => ({ action: 'save', tab_id: 1 }) },
  { name: 'browser_tab_groups', args: () => ({ action: 'restore', saved_id: 'g1' }) },
  { name: 'browser_tab_groups', args: () => ({ action: 'delete', saved_id: 'g1' }) },
  { name: 'browser_tab_groups', args: () => ({ action: 'update', saved_id: 'g1', name: 'new name' }) },
  { name: 'browser_tab_groups', args: () => ({ action: 'reorder', saved_id: 'g1', tab_order: ['https://example.test/'] }) },
  { name: 'browser_extension', args: () => ({ action: 'open_page' }) },
  { name: 'browser_extension', args: () => ({ action: 'reload' }) },
  ...['index', 'plan', 'run', 'report'].map((action) => ({
    name: 'browser_rea',
    args: () => ({ action, capture_dir: '/synthetic/capture', rea_dir: '/synthetic/rea' }),
  })),
  { name: 'browser_audit_log', audit: true, args: () => ({ action: 'rotate' }) },
];

for (const [index, row] of rows.entries()) {
  const action = row.args.length === 0 ? '' : '';
  test(`SEC-13 row ${index + 1}: ${row.name} denial, truthful dry-run, and confirmed control ${action}`, async (t) => {
    await exerciseConfirmedRow(t, row);
  });
}

test('SEC-13 registry and exact exception inventories remain ordered and complete', (t) => {
  const iso = registerIsolation(t);
  const broker = { agentTabIds: new Set(), status: () => ({ connected: false }), request: async () => ({}) };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
  assert.deepEqual([...tools.keys()], expectedTools);
  assert.equal(TRANSIENT.length, 31);
  assert.equal(READ_ONLY.length, 22);
  assert.equal(MANAGED.length, 51);
  assert.equal(new Set([...TRANSIENT, ...READ_ONLY, ...AUTOMATION_EXCEPTIONS, ...MANAGED]).size, 107);
  for (const name of MANAGED) assert.equal(tools.get(name).annotations.readOnlyHint, false, `${name} uses worst-case readOnlyHint:false`);
  for (const name of READ_ONLY) {
    assert.equal(tools.get(name).annotations.readOnlyHint, true, `${name} remains read-only`);
    assert.equal(tools.get(name).annotations.destructiveHint, false, `${name} remains non-destructive`);
  }
  for (const name of ['browser_setup', 'browser_visual_diff', 'browser_network_intercept', 'browser_launch', 'browser_record', 'browser_tab_groups', 'browser_extension', 'browser_rea', 'browser_audit_log']) {
    assert.equal(tools.get(name).annotations.destructiveHint, true, `${name} annotates its worst-case write`);
  }
});

test('V3 watcher preflight rejects persist:false + output_dir before inventory, files, store, audit, or watcher insertion', async (t) => {
  const f = await fixture(t, { audit: true });
  const outputDir = path.join(f.iso.root, 'forbidden-ephemeral-output');
  const args = {
    tab_id: 1,
    mode: 'polling',
    persist: false,
    output_dir: outputDir,
    include_dom: false,
    include_network: false,
    include_console: false,
    include_screenshots: false,
    confirm: true,
  };
  const before = { counts: f.sideEffectCounts(), tree: await snapshotTree(f.iso.root) };
  for (const candidate of [args, { ...args, confirm: undefined }, { ...args, dry_run: true }]) {
    await assert.rejects(
      () => f.tools.get('browser_watch_start').handler(candidate),
      (error) => {
        assert.equal(error?.code, 'EPHEMERAL_OUTPUT_DIR_FORBIDDEN');
        assert.equal(toolErrorResult(error).structuredContent?.code, 'EPHEMERAL_OUTPUT_DIR_FORBIDDEN');
        return true;
      },
    );
    await assertUnchanged(f, before);
    await assert.rejects(() => readFile(outputDir), { code: 'ENOENT' });
  }

  const memoryOnly = await f.tools.get('browser_watch_start').handler({
    tab_id: 1,
    mode: 'polling',
    persist: false,
    include_dom: false,
    include_network: false,
    include_console: false,
    include_screenshots: false,
    duration_ms: 60000,
    confirm: true,
  });
  assert.equal(memoryOnly.watcher_id, 'watch_1', 'rejection does not consume a watcher id or insert earlier state');
  assert.equal(memoryOnly.output_dir, null);
  await f.tools.get('browser_watch_stop').handler({ watcher_id: memoryOnly.watcher_id, confirm: true });

  const persistent = await f.tools.get('browser_watch_start').handler({
    tab_id: 1,
    mode: 'polling',
    persist: true,
    output_dir: outputDir,
    include_dom: false,
    include_network: false,
    include_console: false,
    include_screenshots: false,
    duration_ms: 60000,
    confirm: true,
  });
  assert.equal(persistent.status, 'running');
  assert.equal(persistent.output_dir, outputDir);
  await f.tools.get('browser_watch_stop').handler({ watcher_id: persistent.watcher_id, confirm: true });
});

function toolParser(tool) {
  return tool.inputSchema && typeof tool.inputSchema.safeParse === 'function'
    ? tool.inputSchema
    : z.object(tool.inputSchema ?? {});
}

async function exerciseUngatedRow(t, row) {
  const f = await fixture(t, row);
  const rawArgs = typeof row.args === 'function' ? await row.args(f) : { ...(row.args ?? {}) };
  const tool = f.tools.get(row.name);
  assert.ok(tool, `${row.name} remains registered`);
  const args = toolParser(tool).parse(rawArgs);
  const beforeTree = await snapshotTree(f.iso.root);
  const result = await tool.handler(args);
  assert.ok(result !== undefined, `${row.name} ${row.label ?? ''} allows a real call without confirm:true`);
  if (row.readOnly) {
    assert.deepEqual(await snapshotTree(f.iso.root), beforeTree, `${row.name} ${row.label ?? ''} read-only control changes no files`);
  }
  if (row.verify) row.verify({ f, args, result });
  if (row.cleanup) await row.cleanup(f, args, result);
}

const transientExceptionRows = [
  { name: 'browser_navigate', args: { tab_id: 1, url: 'https://example.test/next' } },
  { name: 'browser_back', args: { tab_id: 1 } },
  { name: 'browser_forward', args: { tab_id: 1 } },
  { name: 'browser_reload', args: { tab_id: 1 } },
  { name: 'browser_stop', args: { tab_id: 1 } },
  { name: 'browser_click', args: { tab_id: 1, ref: 'e1' } },
  { name: 'browser_hover', args: { tab_id: 1, ref: 'e1' } },
  { name: 'browser_drag', args: { tab_id: 1, from_ref: 'e1', to_ref: 'e2' } },
  { name: 'browser_fill', args: { tab_id: 1, ref: 'e1', text: 'fixture' } },
  { name: 'browser_fill_form', args: { tab_id: 1, fields: [{ ref: 'e1', type: 'text', value: 'fixture' }] } },
  { name: 'browser_select', args: { tab_id: 1, ref: 'e1', values: ['one'] } },
  { name: 'browser_check', args: { tab_id: 1, ref: 'e1', checked: true } },
  { name: 'browser_type', args: { tab_id: 1, ref: 'e1', text: 'fixture' } },
  { name: 'browser_press', args: { tab_id: 1, key: 'Enter' } },
  { name: 'browser_scroll', args: { tab_id: 1, direction: 'down' } },
  { name: 'browser_scroll_to', args: { tab_id: 1, ref: 'e1' } },
  { name: 'browser_wait', args: { tab_id: 1, condition: 'delay', delay_ms: 0 } },
  { name: 'browser_dialog', args: { tab_id: 1, action: 'get' } },
  { name: 'browser_tabs_focus', args: { tab_id: 1 } },
  { name: 'browser_activate_tab', args: { tab_id: 1 } },
  { name: 'browser_tabs_pin', args: { tab_id: 1 } },
  { name: 'browser_tabs_unpin', args: { tab_id: 1 } },
  { name: 'browser_tabs_move', args: { tab_id: 1, index: 0 } },
  { name: 'browser_emulate', args: { tab_id: 1, preset: 'desktop_1080p' } },
  { name: 'browser_clear_emulation', args: { tab_id: 1 } },
  { name: 'browser_network_conditions', args: { tab_id: 1, offline: false } },
  { name: 'browser_clear_network_conditions', args: { tab_id: 1 } },
  { name: 'browser_trace', label: 'start', args: { tab_id: 1, action: 'start', mode: 'cpu' } },
  { name: 'browser_trace', label: 'stop', args: { tab_id: 1, action: 'stop' } },
  { name: 'browser_trace', label: 'status', args: { tab_id: 1, action: 'status' } },
  { name: 'browser_windows_open', args: { url: 'https://example.test/' } },
  { name: 'browser_windows_focus', args: { window_id: 1 } },
  { name: 'browser_windows_set_bounds', args: { window_id: 1, width: 800 } },
];

for (const row of transientExceptionRows) {
  test(`SEC-13 transient exception ${row.name} ${row.label ?? ''} allows a real unconfirmed control`, async (t) => {
    await exerciseUngatedRow(t, row);
  });
}

async function memoryWatcherArgs(f) {
  const started = await f.tools.get('browser_watch_start').handler({
    tab_id: 1, mode: 'polling', persist: false, duration_ms: 60000,
    include_dom: false, include_network: false, include_console: false, include_screenshots: false,
    confirm: true,
  });
  return { watcher_id: started.watcher_id, limit: 10 };
}

async function stopMemoryWatcher(f, args) {
  await f.tools.get('browser_watch_stop').handler({ watcher_id: args.watcher_id, confirm: true });
}

const readOnlyExceptionRows = [
  { name: 'browser_status', args: {} },
  { name: 'browser_tabs', args: {} },
  { name: 'browser_tabs_search', args: { query: 'Example' } },
  { name: 'browser_snapshot', args: { tab_id: 1 } },
  { name: 'browser_frames', args: { tab_id: 1 } },
  { name: 'browser_find', args: { tab_id: 1, query: 'Example' } },
  { name: 'browser_accessibility_snapshot', args: { tab_id: 1 } },
  { name: 'browser_accessibility_audit', args: { tab_id: 1 } },
  { name: 'browser_screenshot', args: { tab_id: 1 } },
  { name: 'browser_requests', args: { tab_id: 1 } },
  { name: 'browser_network_list', args: { tab_id: 1 } },
  { name: 'browser_network_get', args: { tab_id: 1, request_id: 'r1' } },
  { name: 'browser_console', args: { tab_id: 1 } },
  { name: 'browser_downloads', args: { limit: 5 } },
  { name: 'browser_downloads_wait', args: { download_id: '1', timeout_ms: 1000, interval_ms: 100 } },
  { name: 'browser_watch_events', args: memoryWatcherArgs, cleanup: stopMemoryWatcher },
  { name: 'browser_watch_status', args: memoryWatcherArgs, cleanup: stopMemoryWatcher },
  { name: 'browser_windows_list', args: {} },
  { name: 'browser_bookmarks_list', args: {} },
  { name: 'browser_history_list', args: {} },
  { name: 'browser_cookies_list', args: { tab_id: 1 } },
  { name: 'browser_performance', label: 'metrics', args: { tab_id: 1, action: 'metrics', duration_ms: 100, limit: 10 } },
  { name: 'browser_performance', label: 'profile', args: { tab_id: 1, action: 'profile', duration_ms: 100 } },
  { name: 'browser_performance', label: 'trace', args: { tab_id: 1, action: 'trace', duration_ms: 100 } },
  { name: 'browser_performance', label: 'stop', args: { tab_id: 1, action: 'stop' } },
].map((row) => ({ ...row, readOnly: true }));

for (const row of readOnlyExceptionRows) {
  test(`SEC-13 read-only exception ${row.name} ${row.label ?? ''} allows inspection without confirmation or writes`, async (t) => {
    await exerciseUngatedRow(t, row);
  });
}

const automationExceptionRows = [
  { name: 'browser_evaluate', args: { tab_id: 1, script: '1+1' } },
  { name: 'browser_batch', args: { tab_id: 1, steps: [{ action: 'press', key: 'Enter' }] } },
  { name: 'browser_workflow', args: { tab_id: 1, steps: [{ action: 'browser_press', params: { key: 'Enter' } }] } },
];
for (const row of automationExceptionRows) {
  test(`SEC-13 automation exception ${row.name} allows its real unconfirmed outer control`, async (t) => {
    await exerciseUngatedRow(t, row);
  });
}

async function stoppedRecordingArgs(f) {
  const started = await f.tools.get('browser_record').handler({ action: 'start', tab_id: 1, confirm: true });
  const stopped = await f.tools.get('browser_record').handler({ action: 'stop', recording_id: started.recording_id, confirm: true });
  return { recording_id: stopped.recording_id };
}

async function removeRecording(f, args) {
  await f.tools.get('browser_record').handler({ action: 'delete', recording_id: args.recording_id, confirm: true });
}

async function existingVisualComparisonArgs(f) {
  const baseline = path.join(f.iso.root, 'existing-baseline.png');
  const current = path.join(f.iso.root, 'existing-current.png');
  const image = new PNG({ width: 2, height: 2 });
  image.data.fill(255);
  const bytes = PNG.sync.write(image);
  await writeFile(baseline, bytes);
  await writeFile(current, bytes);
  return { baseline_path: baseline, current_path: current, update_baseline: false, annotations: false };
}

const mixedReadOnlyRows = [
  { name: 'browser_setup', args: { action: 'status' } },
  { name: 'browser_extension', args: { action: 'status' } },
  { name: 'browser_launch', args: { action: 'status' } },
  { name: 'browser_record', label: 'list', args: { action: 'list' } },
  { name: 'browser_record', label: 'status', args: async (f) => ({ action: 'status', ...(await stoppedRecordingArgs(f)) }), cleanup: removeRecording },
  { name: 'browser_record', label: 'get', args: async (f) => ({ action: 'get', ...(await stoppedRecordingArgs(f)) }), cleanup: removeRecording },
  { name: 'browser_schedule', label: 'list', seedJobs: pausedJob(), args: { action: 'list' } },
  { name: 'browser_schedule', label: 'status/get inspection', seedJobs: pausedJob(), args: { action: 'status', job_id: 'sched_paused' } },
  { name: 'browser_sessions', args: { action: 'list' } },
  { name: 'browser_network_intercept', label: 'list', args: { tab_id: 1, action: 'list' } },
  { name: 'browser_network_intercept', label: 'status', args: { tab_id: 1, action: 'status' } },
  { name: 'browser_network_intercept', label: 'events', args: { tab_id: 1, action: 'events' } },
  { name: 'browser_storage', label: 'quota', args: { tab_id: 1, action: 'quota' } },
  { name: 'browser_storage', label: 'keys', args: { tab_id: 1, action: 'keys', storage: 'local_storage' } },
  { name: 'browser_storage', label: 'get', args: { tab_id: 1, action: 'get', storage: 'local_storage', key: 'plain' } },
  { name: 'browser_storage', label: 'caches list', args: { tab_id: 1, action: 'caches', evict: false } },
  { name: 'browser_storage', label: 'service workers list', args: { tab_id: 1, action: 'service_workers', sw_action: 'list' } },
  { name: 'browser_visual_diff', label: 'existing comparison', args: existingVisualComparisonArgs },
  { name: 'browser_tab_groups', args: { action: 'list' } },
  { name: 'browser_audit_log', label: 'status', audit: true, args: { action: 'status' } },
  { name: 'browser_audit_log', label: 'list', audit: true, args: { action: 'list' } },
  { name: 'browser_audit_log', label: 'verify', audit: true, args: { action: 'verify' } },
  { name: 'browser_audit_log', label: 'export', audit: true, args: { action: 'export' } },
  { name: 'browser_audit_log', label: 'stream', audit: true, args: { action: 'stream' } },
].map((row) => ({ ...row, readOnly: true }));

for (const row of mixedReadOnlyRows) {
  test(`SEC-13 mixed read-only ${row.name} ${row.label ?? ''} remains ungated and side-effect-free`, async (t) => {
    await exerciseUngatedRow(t, row);
  });
}

for (const name of ['browser_batch', 'browser_workflow']) {
  test(`SEC-13 ${name} preflights a later nested write before earlier steps and lends no outer approval`, async (t) => {
    const f = await fixture(t, { audit: true });
    const batch = name === 'browser_batch';
    const steps = batch
      ? [{ action: 'press', key: 'Enter' }, { action: 'downloads_clear', all: true }]
      : [{ action: 'browser_press', params: { key: 'Enter' } }, { action: 'browser_downloads_clear', params: { all: true } }];
    const args = { tab_id: 1, steps, confirm: true };
    const before = { counts: f.sideEffectCounts(), tree: await snapshotTree(f.iso.root) };
    await assert.rejects(
      () => f.tools.get(name).handler(args),
      (error) => error?.code === 'CONFIRM_REQUIRED',
    );
    await assertUnchanged(f, before);

    const plan = await f.tools.get(name).handler({ tab_id: 1, steps, dry_run: true });
    assert.equal(plan.confirm_required, false, 'the automation container itself remains excepted');
    const nestedPlan = plan.planned?.at(-1) ?? plan.results?.at(-1);
    assert.equal(nestedPlan.confirm_required, true, 'the nested write keeps its own truthful gate');
    await assertUnchanged(f, before);

    const confirmedSteps = batch
      ? [steps[0], { ...steps[1], confirm: true }]
      : [steps[0], { ...steps[1], params: { ...steps[1].params, confirm: true } }];
    const result = await f.tools.get(name).handler({ tab_id: 1, steps: confirmedSteps });
    assert.ok(result !== undefined);
    assert.ok(f.operationCalls().some((call) => call.method === (batch ? 'browser.batch' : 'browser.downloads_clear')));
  });
}

test('SEC-13 schedule creation preflight consumes no job id or state on nested denial', async (t) => {
  const f = await fixture(t, { audit: true });
  const steps = [
    { action: 'browser_press', params: { key: 'Enter' } },
    { action: 'browser_downloads_clear', params: { all: true } },
  ];
  const args = { action: 'create', tab_id: 1, delay_ms: 60000, steps, confirm: true };
  const before = { counts: f.sideEffectCounts(), tree: await snapshotTree(f.iso.root) };
  await assert.rejects(
    () => f.tools.get('browser_schedule').handler(args),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  await assertUnchanged(f, before);

  const plan = await f.tools.get('browser_schedule').handler({ ...args, confirm: undefined, dry_run: true });
  assert.equal(plan.confirm_required, true);
  assert.deepEqual(plan.normalized_steps.map((step) => step.confirm_required), [false, true]);
  await assertUnchanged(f, before);

  const confirmed = await f.tools.get('browser_schedule').handler({
    ...args,
    steps: [steps[0], { ...steps[1], params: { ...steps[1].params, confirm: true } }],
  });
  assert.equal(confirmed.job_id, 'sched_1', 'the denied creation did not consume a scheduler sequence/id');
  await f.tools.get('browser_schedule').handler({ action: 'cancel', job_id: confirmed.job_id, confirm: true });
});

const restoredRecording = (params) => [{
  id: 'rec_restored', tab_id: 1, name: 'restored', overflow: false,
  steps: [{ action: 'browser_downloads_clear', params }], startedAt: 1, stoppedAt: 2,
}];

test('SEC-13 restored recording with an unconfirmed nested write stays inspectable and plans truthfully', async (t) => {
  const f = await fixture(t, { seedRecordings: restoredRecording({ all: true }) });
  const listed = await f.tools.get('browser_record').handler({ action: 'list' });
  assert.deepEqual(listed.recordings.map((recording) => recording.recording_id), ['rec_restored']);
  const before = { counts: f.sideEffectCounts(), tree: await snapshotTree(f.iso.root) };
  const plan = await f.tools.get('browser_record').handler({ action: 'replay', recording_id: 'rec_restored', dry_run: true });
  assert.equal(plan.dryRun, true);
  assert.equal(plan.results[0].confirm_required, true);
  await assertUnchanged(f, before);
});

test('SEC-13 restored recording replay denies an unconfirmed nested write with zero side effects', async (t) => {
  const f = await fixture(t, { seedRecordings: restoredRecording({ all: true }), audit: true });
  const before = { counts: f.sideEffectCounts(), tree: await snapshotTree(f.iso.root) };
  let denial;
  try {
    await f.tools.get('browser_record').handler({ action: 'replay', recording_id: 'rec_restored', confirm: true });
  } catch (error) {
    denial = error;
  }
  await assertUnchanged(f, before);
  assert.equal(denial?.code, 'CONFIRM_REQUIRED');
});

test('SEC-13 restored confirmed recording still requires fresh outer confirmation before replay', async (t) => {
  const f = await fixture(t, { seedRecordings: restoredRecording({ all: true, confirm: true }), audit: true });
  const before = { counts: f.sideEffectCounts(), tree: await snapshotTree(f.iso.root) };
  await assert.rejects(
    () => f.tools.get('browser_record').handler({ action: 'replay', recording_id: 'rec_restored' }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  await assertUnchanged(f, before);
  const replayed = await f.tools.get('browser_record').handler({ action: 'replay', recording_id: 'rec_restored', confirm: true });
  assert.equal(replayed.ok, true);
  assert.ok(f.operationCalls().some((call) => call.method === 'browser.downloads_clear'));
});

const restoredJob = (params) => [{
  ...pausedJob()[0], id: 'sched_restored', name: 'restored write',
  steps: [{ action: 'browser_downloads_clear', params }],
}];

test('SEC-13 restored scheduled write stays paused and inspectable rather than auto-arming', async (t) => {
  const f = await fixture(t, { seedJobs: restoredJob({ all: true }) });
  const status = await f.tools.get('browser_schedule').handler({ action: 'status', job_id: 'sched_restored' });
  assert.equal(status.status, 'paused');
  assert.equal(status.runs, 0);
  const before = { counts: f.sideEffectCounts(), tree: await snapshotTree(f.iso.root) };
  const plan = await f.tools.get('browser_schedule').handler({ action: 'resume', job_id: 'sched_restored', dry_run: true });
  assert.equal(plan.confirm_required, true);
  await assertUnchanged(f, before);
  assert.equal((await f.tools.get('browser_schedule').handler({ action: 'status', job_id: 'sched_restored' })).status, 'paused');
});

test('SEC-13 restored scheduled write denial leaves state paused with zero side effects', async (t) => {
  const f = await fixture(t, { seedJobs: restoredJob({ all: true }), audit: true });
  const before = { counts: f.sideEffectCounts(), tree: await snapshotTree(f.iso.root) };
  let denial;
  try {
    await f.tools.get('browser_schedule').handler({ action: 'resume', job_id: 'sched_restored', confirm: true });
  } catch (error) {
    denial = error;
  }
  await assertUnchanged(f, before);
  assert.equal(denial?.code, 'CONFIRM_REQUIRED');
});

test('SEC-13 restored confirmed scheduled write requires fresh resume confirmation', async (t) => {
  const f = await fixture(t, { seedJobs: restoredJob({ all: true, confirm: true }), audit: true });
  const before = { counts: f.sideEffectCounts(), tree: await snapshotTree(f.iso.root) };
  await assert.rejects(
    () => f.tools.get('browser_schedule').handler({ action: 'resume', job_id: 'sched_restored' }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  await assertUnchanged(f, before);
  const resumed = await f.tools.get('browser_schedule').handler({ action: 'resume', job_id: 'sched_restored', confirm: true });
  assert.equal(resumed.status, 'scheduled');
  await f.tools.get('browser_schedule').handler({ action: 'cancel', job_id: 'sched_restored', confirm: true });
});

async function visualWriteArgs(f, mode) {
  const baseline = path.join(f.iso.root, `${mode}-baseline.png`);
  const current = path.join(f.iso.root, `${mode}-current.png`);
  const baselineImage = new PNG({ width: 2, height: 2 });
  baselineImage.data.fill(255);
  const currentImage = new PNG({ width: 2, height: 2 });
  currentImage.data.fill(0);
  await writeFile(baseline, PNG.sync.write(baselineImage));
  await writeFile(current, PNG.sync.write(currentImage));
  return {
    baseline_path: baseline,
    current_path: current,
    update_baseline: mode === 'update',
    annotations: mode === 'annotations',
    annotation_path: mode === 'annotations' ? path.join(f.iso.root, 'annotation.png') : undefined,
  };
}

for (const mode of ['update', 'annotations']) {
  test(`SEC-13 visual_diff ${mode} write denial, dry-run, and confirmed control`, async (t) => {
    await exerciseConfirmedRow(t, { name: 'browser_visual_diff', args: (f) => visualWriteArgs(f, mode) });
  });
}

for (const row of [
  { name: 'browser_cookies_set', label: 'cross-origin', args: () => ({ tab_id: 1, cookie: { name: 'fixture', value: 'one', domain: 'other.example' } }) },
  { name: 'browser_cookies_clear', label: 'cross-origin', args: () => ({ tab_id: 1, origin: 'https://other.example' }) },
]) {
  test(`SEC-13 ${row.name} ${row.label} denial, dry-run, and confirmed control`, async (t) => {
    await exerciseConfirmedRow(t, row);
  });
}

test('SEC-13 recording replay dry-run plans without entering the manager replay path', async (t) => {
  const f = await fixture(t, { traceRecorderReplay: true, audit: true });
  const before = { counts: f.sideEffectCounts(), tree: await snapshotTree(f.iso.root) };
  const plan = await f.tools.get('browser_record').handler({ action: 'replay', recording_id: 'rec_dry_run_canary', dry_run: true });
  assert.equal(plan.ok, true);
  assert.equal(plan.confirm_required, true);
  assert.equal(plan.results[0].confirm_required, false);
  assert.deepEqual(f.recorderReplayCalls, [], 'dry-run must not increment the manager active-replay counter');
  await assertUnchanged(f, before);
});
