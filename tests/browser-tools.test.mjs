import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { createWorkflowRunner } from '../src/workflow.mjs';

import { createBrowserTools } from '../src/browser-tools.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';

function fakeBroker(status = { connected: false, attachedTabs: [] }) {
  return {
    agentTabIds: new Set(),
    calls: [],
    status: () => status,
    request(method, params) {
      this.calls.push({ method, params });
      return Promise.resolve({ method, params });
    },
  };
}

test('Hermes exposes the full browser-control tool registry', () => {
  const tools = createBrowserTools(fakeBroker());
  assert.deepEqual([...tools.keys()], expectedTools);
});

test('browser_record documents encrypted persisted state and sensitive contents', async (t) => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'hermes-browser-recorder-description-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const tools = createBrowserTools(fakeBroker(), { stateDir, audit: false });
  const description = tools.get('browser_record').description;
  assert.match(description, /persisted.*encrypted.*server state/i);
  assert.match(description, /restored as stopped/i);
  assert.match(description, /filled text.*sensitive/i);
  assert.doesNotMatch(description, /live in server memory/i);
});

test('browser_tabs_detach asks the bridge to detach a tab', async () => {
  const broker = fakeBroker();
  const tools = createBrowserTools(broker);
  const result = await tools.get('browser_tabs_detach').handler({ tab_id: 42 });
  assert.deepEqual(result, { method: 'browser.detach', params: { tab_id: 42 } });
  assert.equal(tools.get('browser_tabs_detach').annotations.readOnlyHint, false);
});

test('browser_screenshot keeps include_overlay optional and defaults it to false', async () => {
  const broker = fakeBroker();
  const tool = createBrowserTools(broker).get('browser_screenshot');
  const schema = z.object(tool.inputSchema);
  const exportedSchema = JSON.parse(await readFile(new URL('../docs/schemas/tools.schema.json', import.meta.url), 'utf8'));
  const exportedScreenshotSchema = exportedSchema.tools.find(({ name }) => name === 'browser_screenshot')?.inputSchema;

  assert.equal(schema.safeParse({}).success, true);
  assert.equal(exportedScreenshotSchema.required?.includes('include_overlay') ?? false, false);
  await tool.handler({});
  assert.deepEqual(broker.calls, [{
    method: 'browser.screenshot',
    params: { tab_id: undefined, ref: undefined, full_page: false, format: 'png', quality: 85, max_width: undefined, include_overlay: false },
  }]);
});

test('background implements the detach bridge method', async () => {
  const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8');
  assert.match(source, /case 'browser\.detach'/);
  assert.match(source, /await detachTab\(tabId\)/);
});

test('read-only tools are marked for Hermes approval and actions are writes', () => {
  const tools = createBrowserTools(fakeBroker());
  for (const name of ['browser_status', 'browser_tabs', 'browser_snapshot', 'browser_frames', 'browser_find', 'browser_accessibility_snapshot', 'browser_screenshot', 'browser_requests', 'browser_network_list', 'browser_console', 'browser_downloads', 'browser_downloads_wait', 'browser_watch_events', 'browser_watch_status', 'browser_cookies_list', 'browser_windows_list', 'browser_bookmarks_list', 'browser_history_list', 'browser_performance', 'browser_accessibility_audit']) {
    assert.equal(tools.get(name).annotations.readOnlyHint, true);
  }
  for (const name of ['browser_select_tab', 'browser_activate_tab', 'browser_tabs_open', 'browser_tabs_focus', 'browser_tabs_close', 'browser_tabs_pin', 'browser_tabs_unpin', 'browser_tabs_duplicate', 'browser_tabs_move', 'browser_tabs_close_many', 'browser_tabs_group', 'browser_tabs_ungroup', 'browser_sessions', 'browser_navigate', 'browser_back', 'browser_forward', 'browser_reload', 'browser_stop', 'browser_click', 'browser_hover', 'browser_drag', 'browser_fill', 'browser_fill_form', 'browser_upload', 'browser_select', 'browser_check', 'browser_type', 'browser_evaluate', 'browser_press', 'browser_scroll', 'browser_scroll_to', 'browser_wait', 'browser_dialog', 'browser_clear_requests', 'browser_capture_case', 'browser_batch', 'browser_watch_start', 'browser_watch_stop', 'browser_workflow', 'browser_set_permission', 'browser_clear_permissions', 'browser_emulate', 'browser_clear_emulation', 'browser_network_conditions', 'browser_clear_network_conditions', 'browser_trace', 'browser_visual_diff', 'browser_cookies_set', 'browser_cookies_clear',
    'browser_windows_open', 'browser_windows_focus', 'browser_windows_close', 'browser_bookmarks_create', 'browser_bookmarks_remove', 'browser_history_delete', 'browser_bookmarks_export', 'browser_bookmarks_import', 'browser_history_export', 'browser_history_import',
    'browser_rotate_token',
    'browser_pdf', 'browser_pdf_merge', 'browser_pdf_split', 'browser_pdf_bookmarks', 'browser_pdf_attachments', 'browser_downloads_pause', 'browser_downloads_resume', 'browser_downloads_cancel', 'browser_downloads_show', 'browser_downloads_clear', 'browser_launch']) {
    assert.equal(tools.get(name).annotations.readOnlyHint, false);
  }
});

test('browser_setup reports extension/bridge state and next steps', async () => {
  const tools = createBrowserTools(fakeBroker({ connected: true, attachedTabs: [{ id: 1 }] }), {
    extensionDir: '/opt/hermes-browser/extension',
    extensionId: 'fljmlgmegdhccacggimenpjgpghifmoh',
    port: 8766,
    tokenConfigured: true,
    detectExtension: () => ({ detected: true, profiles: [{ profile: '/tmp/Default' }], rootsScanned: 1, note: 'registered' }),
  });
  const result = await tools.get('browser_setup').handler();
  assert.equal(result.ready, true);
  assert.equal(result.bridge.connected, true);
  assert.equal(result.bridge.attachedTabs, 1);
  assert.equal(result.extension.detected, true);
  assert.match(result.nextSteps.join(' '), /connected/i);
  assert.equal(typeof result.tokenPath, 'string');
  assert.match(result.pairing.recovery, /rotate/i);
  assert.equal(tools.get('browser_setup').annotations.readOnlyHint, true);
});

test('browser_pair returns the local token without putting it in browser_setup', async () => {
  const token = 'a'.repeat(64);
  const tools = createBrowserTools(fakeBroker(), {
    loadToken: () => token,
    tokenPath: '/tmp/hermes-browser/bridge-token',
    tokenConfigured: true,
  });
  const pair = await tools.get('browser_pair').handler();
  assert.equal(pair.token, token);
  assert.equal(pair.tokenPath, '/tmp/hermes-browser/bridge-token');
  assert.match(pair.instructions, /Never share/i);
  assert.equal(tools.get('browser_pair').annotations.readOnlyHint, false);

  const setup = await tools.get('browser_setup').handler();
  assert.equal(setup.pairing.tokenConfigured, true);
  assert.ok(!('token' in setup));
});

test('browser_rotate_token replaces the token without returning it', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'hermes-browser-rotate-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { ...process.env };
  delete env.HERMES_BROWSER_TOKEN;
  env.HERMES_BROWSER_TOKEN_FILE = path.join(home, 'bridge-token');
  const tools = createBrowserTools(fakeBroker(), { homeDirectory: home, env, tokenConfigured: false });
  const first = await tools.get('browser_pair').handler();
  assert.match(first.token, /^[0-9a-f]{64}$/);
  const rotated = await tools.get('browser_rotate_token').handler();
  assert.equal(rotated.rotated, true);
  assert.equal('token' in rotated, false);
  assert.equal(rotated.tokenPath, first.tokenPath);
  const second = await tools.get('browser_pair').handler();
  assert.notEqual(second.token, first.token);
  assert.equal(second.tokenPath, first.tokenPath);
  assert.equal((await stat(second.tokenPath)).mode & 0o077, 0);
  assert.equal(tools.get('browser_rotate_token').annotations.destructiveHint, true);
});

test('browser_status describes bridge connectivity and attached tabs, not the full inventory', async () => {
  const tool = createBrowserTools(fakeBroker()).get('browser_status');
  assert.deepEqual(await tool.handler(), { connected: false, attachedTabs: [] });
  assert.match(tool.description, /bridge connectivity/i);
  assert.match(tool.description, /tabs currently attached to the extension/i);
  assert.match(tool.description, /browser_tabs/i);
  assert.doesNotMatch(tool.description, /current Chrome tab inventory/i);
});

test('README browser_status contract distinguishes attached tabs from the full inventory', async () => {
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  const statusRow = readme.split('\n').find((line) => line.startsWith('| `browser_status` |'));
  assert.ok(statusRow, 'README includes a browser_status row');
  assert.match(statusRow, /tabs currently attached to the extension/i);
  assert.match(statusRow, /`browser_tabs` to list all open tabs/i);
  assert.doesNotMatch(statusRow, /browser tab inventory/i);
});

test('find and accessibility descriptions match their supported result scopes', () => {
  const tools = createBrowserTools(fakeBroker());
  assert.match(tools.get('browser_find').description, /text/i);
  assert.doesNotMatch(tools.get('browser_find').description, /control references/i);
  assert.match(tools.get('browser_accessibility_snapshot').description, /selected page/i);
  assert.doesNotMatch(tools.get('browser_accessibility_snapshot').description, /frame/i);
});

test('tab listing is available from the bridge status without requiring an active tab', async () => {
  const broker = fakeBroker();
  const tools = createBrowserTools(broker);
  assert.deepEqual(await tools.get('browser_tabs').handler(), { method: 'browser.tabs', params: undefined });
  assert.deepEqual(broker.calls, [{ method: 'browser.tabs', params: undefined }]);
});

test('agent can select an attached tab and activate it when asked', async () => {
  const broker = fakeBroker();
  const tools = createBrowserTools(broker);
  await tools.get('browser_select_tab').handler({ tab_id: 7 });
  await tools.get('browser_activate_tab').handler({ tab_id: 7 });
  assert.deepEqual(broker.calls, [
    { method: 'browser.select', params: { tab_id: 7 } },
    { method: 'browser.tabs.focus', params: { tab_id: 7 } },
  ]);
});

test('tab organization tools forward pin, duplicate, move, close-many, and group color operations', async () => {
  const broker = fakeBroker();
  const tools = createBrowserTools(broker);
  await tools.get('browser_tabs_pin').handler({ tab_id: 7 });
  await tools.get('browser_tabs_unpin').handler({ tab_id: 7 });
  await tools.get('browser_tabs_duplicate').handler({ tab_id: 7 });
  await tools.get('browser_tabs_move').handler({ tab_id: 7, window_id: 9, index: -1 });
  await tools.get('browser_tabs_close_many').handler({ tab_ids: [7, 8] });
  broker.agentTabIds.add(7);
  broker.agentTabIds.add(8);
  await tools.get('browser_tabs_group').handler({ tab_ids: [7, 8], title: 'Organize', color: 'blue' });
  assert.deepEqual(broker.calls, [
    { method: 'browser.tabs.pin', params: { tab_id: 7 } },
    { method: 'browser.tabs.unpin', params: { tab_id: 7 } },
    { method: 'browser.tabs.duplicate', params: { tab_id: 7 } },
    { method: 'browser.tabs.move', params: { tab_id: 7, window_id: 9, index: -1 } },
    { method: 'browser.tabs.close_many', params: { tab_ids: [7, 8] } },
    { method: 'browser.tabs.group', params: { tab_ids: [7, 8], title: 'Organize', color: 'blue', collapsed: true } },
  ]);
});

test('polling watcher emits DOM/network/console events and writes JSONL', async (t) => {
  const broker = fakeBroker();
  let snapshots = 0;
  let networks = 0;
  let consoles = 0;
  broker.request = async (method) => {
    if (method === 'browser.snapshot') {
      snapshots += 1;
      return { url: 'https://example.test/', title: 'Watch', text: `dom-${snapshots}` };
    }
    if (method === 'browser.network.list') {
      networks += 1;
      return [{ requestId: `r-${networks}`, url: '/api', method: 'GET', status: 200 }];
    }
    if (method === 'browser.console') {
      consoles += 1;
      return [{ timestamp: consoles, level: 'log', text: `log-${consoles}` }];
    }
    return { method };
  };
  const tools = createBrowserTools(broker);
  const directory = await mkdtemp(path.join(tmpdir(), 'hermes-watch-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const started = await tools.get('browser_watch_start').handler({
    tab_id: 7,
    interval_ms: 250,
    duration_ms: 2000,
    output_dir: directory,
    max_events: 100,
  });
  assert.equal(started.status, 'running');

  const deadline = Date.now() + 2000;
  let events = { events: [] };
  while (Date.now() < deadline) {
    events = await tools.get('browser_watch_events').handler({ watcher_id: started.watcher_id, limit: 100 });
    if (events.events.some((event) => event.kind === 'dom')
      && events.events.some((event) => event.kind === 'network')
      && events.events.some((event) => event.kind === 'console')) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(events.events.some((event) => event.kind === 'dom'), 'watcher did not emit a DOM event.');
  assert.ok(events.events.some((event) => event.kind === 'network'), 'watcher did not emit a network event.');
  assert.ok(events.events.some((event) => event.kind === 'console'), 'watcher did not emit a console event.');

  const stopped = await tools.get('browser_watch_stop').handler({ watcher_id: started.watcher_id });
  assert.equal(stopped.status, 'stopped');
  const log = await readFile(path.join(directory, 'watch.jsonl'), 'utf8');
  assert.match(log, /"kind":"dom"/);
  assert.match(log, /"kind":"network"/);
  assert.match(log, /"kind":"console"/);
});

test('event-stream watcher receives bounded CDP events and stops cleanly', async () => {
  const broker = fakeBroker();
  const listeners = new Set();
  broker.on = (event, listener) => { if (event === 'browser_event') listeners.add(listener); };
  broker.off = (event, listener) => { if (event === 'browser_event') listeners.delete(listener); };
  broker.request = async (method, params) => {
    broker.calls.push({ method, params });
    return { method, params };
  };
  const tools = createBrowserTools(broker);
  const started = await tools.get('browser_watch_start').handler({ tab_id: 7, mode: 'events', max_events: 100 });
  assert.equal(started.status, 'running');
  assert.equal(started.mode, 'events');
  for (const listener of listeners) {
    listener({ tab_id: 7, method: 'Runtime.consoleAPICalled', event: { type: 'log', text: 'streamed log' } });
    listener({ tab_id: 7, method: 'Network.requestWillBeSent', event: { requestId: 'req-1', url: '/api', method: 'GET' } });
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  const events = await tools.get('browser_watch_events').handler({ watcher_id: started.watcher_id, limit: 100 });
  assert.ok(events.events.some((event) => event.kind === 'console' && event.method === 'Runtime.consoleAPICalled'));
  assert.ok(events.events.some((event) => event.kind === 'network' && event.method === 'Network.requestWillBeSent'));
  const stopped = await tools.get('browser_watch_stop').handler({ watcher_id: started.watcher_id });
  assert.equal(stopped.status, 'stopped');
  assert.ok(broker.calls.some((call) => call.method === 'browser.watch.events_start'));
  assert.ok(broker.calls.some((call) => call.method === 'browser.watch.events_stop'));
  assert.equal(listeners.size, 0);
});

test('workflow runner stops, continues, and retries steps', async () => {
  let attempts = 0;
  const runner = createWorkflowRunner({
    runStep: async ({ action, params }) => {
      if (action === 'flaky') {
        attempts += 1;
        if (attempts < 2) throw new Error('transient');
        return 'ok';
      }
      if (action === 'fail') throw new Error('boom');
      return `${action}:${params.value ?? ''}`;
    },
  });

  const stopped = await runner.run({ tab_id: 3, steps: [{ action: 'a', params: { value: 1 } }, { action: 'fail' }] });
  assert.equal(stopped.ok, false);
  assert.equal(stopped.completed, 1);
  assert.equal(stopped.stoppedAt, 1);
  assert.match(stopped.error, /boom/);

  const continued = await runner.run({
    tab_id: 3,
    steps: [{ action: 'flaky', retries: 2 }, { action: 'b', params: { value: 2 } }],
    continueOnError: true,
  });
  assert.equal(continued.ok, true);
  assert.equal(continued.completed, 2);
  assert.equal(continued.results[0].result, 'ok');

  const invalid = await runner.run({ tab_id: 3, steps: [{ action: '' }], continueOnError: true });
  assert.equal(invalid.ok, true);
  assert.equal(invalid.completed, 0);
  assert.equal(invalid.results[0].ok, false);
});

test('device, permission, network, and cookie tools enforce their bounds', () => {
  const tools = createBrowserTools(fakeBroker());
  const accepts = (tool, payload) => {
    const schema = tool.inputSchema;
    return (schema instanceof z.ZodType ? schema : z.object(schema)).safeParse(payload).success;
  };
  assert.equal(accepts(tools.get('browser_emulate'), { tab_id: 1 }), false);
  assert.equal(accepts(tools.get('browser_emulate'), { tab_id: 1, width: 400, height: 800, touch: true }), true);
  assert.equal(accepts(tools.get('browser_performance'), { tab_id: 1, action: 'metrics', duration_ms: 200, include: ['resources', 'vitals'], format: 'summary' }), true);
  assert.equal(accepts(tools.get('browser_performance'), { tab_id: 1, action: 'profile', duration_ms: 10000, format: 'json' }), true);
  assert.equal(accepts(tools.get('browser_performance'), { tab_id: 1, duration_ms: 99 }), false);
  assert.equal(accepts(tools.get('browser_performance'), { tab_id: 1, duration_ms: 10001 }), false);
  assert.equal(accepts(tools.get('browser_performance'), { tab_id: 1, format: 'xml' }), false);
  assert.equal(accepts(tools.get('browser_accessibility_audit'), { tab_id: 1, rules: ['image-alt'], exclude: ['color-contrast'], max_nodes: 50, format: 'json' }), true);
  assert.equal(accepts(tools.get('browser_accessibility_audit'), { tab_id: 1, max_nodes: 501 }), false);
  assert.equal(accepts(tools.get('browser_accessibility_audit'), { tab_id: 1, format: 'xml' }), false);
  assert.equal(accepts(tools.get('browser_visual_diff'), { tab_id: 1, baseline_path: '/tmp/baseline.png', tolerance: 0.01, update_baseline: true, annotations: true }), true);
  assert.equal(accepts(tools.get('browser_visual_diff'), { tab_id: 1, baseline_path: '/tmp/baseline.png', tolerance: 1.01 }), false);
  assert.equal(accepts(tools.get('browser_visual_diff'), { tab_id: 1, baseline_path: '/tmp/baseline.png', tolerance: 0 }), true);
  assert.equal(accepts(tools.get('browser_visual_diff'), { tab_id: 1 }), false);
  assert.equal(accepts(tools.get('browser_set_permission'), { origin: 'http://127.0.0.1:8799', permission: 'geolocation', setting: 'grant' }), true);
  assert.equal(accepts(tools.get('browser_set_permission'), { origin: 'http://127.0.0.1:8799', permission: 'not-a-permission' }), false);
  assert.equal(accepts(tools.get('browser_clear_permissions'), { origin: 'http://127.0.0.1:8799', permission: 'geolocation' }), true);
  assert.equal(accepts(tools.get('browser_cookies_set'), { tab_id: 1, cookie: { value: 'x' } }), false);
  assert.equal(accepts(tools.get('browser_cookies_set'), { tab_id: 1, cookie: { name: 'test', value: 'x' } }), true);
  assert.equal(accepts(tools.get('browser_cookies_clear'), { tab_id: 1, all: false }), false);
  assert.equal(accepts(tools.get('browser_network_conditions'), { tab_id: 1, offline: true, latency_ms: 1000 }), true);
  assert.equal(accepts(tools.get('browser_windows_open'), { url: 'https://example.com', width: 900 }), true);
  assert.equal(accepts(tools.get('browser_bookmarks_create'), { title: 'Example' }), true);
  assert.equal(accepts(tools.get('browser_history_delete'), { url: 'https://example.com' }), true);
  assert.equal(accepts(tools.get('browser_history_delete'), {}), false);
});

test('navigation tool rejects privileged schemes and forwards normalized web URLs', async () => {
  const broker = fakeBroker();
  const tools = createBrowserTools(broker);
  await assert.rejects(tools.get('browser_navigate').handler({ url: 'chrome://extensions' }), /http, https, file, or about:blank/i);
  await tools.get('browser_navigate').handler({ tab_id: 7, url: 'example.com/path' });
  assert.deepEqual(broker.calls.at(-1), {
    method: 'browser.navigate',
    params: { tab_id: 7, url: 'https://example.com/path' },
  });
});

test('agent can open a task tab and focus or close a tab from the browser inventory', async () => {
  const broker = fakeBroker();
  const tools = createBrowserTools(broker);
  await tools.get('browser_tabs_open').handler({ url: 'example.com', focus: false });
  await tools.get('browser_tabs_focus').handler({ tab_id: 7 });
  await tools.get('browser_tabs_close').handler({ tab_id: 7 });
  assert.deepEqual(broker.calls, [
    { method: 'browser.tabs.open', params: { url: 'https://example.com/', focus: false } },
    { method: 'browser.tabs.focus', params: { tab_id: 7 } },
    { method: 'browser.tabs.close', params: { tab_id: 7 } },
  ]);
  await assert.rejects(tools.get('browser_tabs_open').handler({ url: 'chrome://settings' }), /http, https, file, or about:blank/i);
});

test('browser_tabs_group defaults to Hermes-created tabs and auto emoji/color', async () => {
  const broker = fakeBroker();
  broker.agentTabIds.add(7);
  const tools = createBrowserTools(broker);
  const result = await tools.get('browser_tabs_group').handler({ tab_ids: [7, 8], task: 'portfolio-next fix' });
  assert.deepEqual(result.grouped_tab_ids, [7]);
  assert.deepEqual(result.skipped_tab_ids, [8]);
  assert.match(result.title, /^💻 /);
  assert.equal(result.color, 'blue');
  assert.equal(result.collapsed, true);
  assert.deepEqual(broker.calls[0].params.tab_ids, [7]);
  assert.equal(broker.calls[0].params.title, result.title);
});

test('browser_tabs_group includes existing tabs only with agent_only:false', async () => {
  const broker = fakeBroker();
  broker.agentTabIds.add(7);
  const tools = createBrowserTools(broker);
  const result = await tools.get('browser_tabs_group').handler({ tab_ids: [7, 8], agent_only: false });
  assert.deepEqual(result.grouped_tab_ids, [7, 8]);
  assert.deepEqual(result.skipped_tab_ids, []);
  assert.equal(result.title, '🤖 Hermes');
  assert.equal(result.color, 'blue');
  assert.equal(result.collapsed, true);
});

test('browser_tabs_group rejects an empty agent-only selection', async () => {
  const tools = createBrowserTools(fakeBroker());
  await assert.rejects(tools.get('browser_tabs_group').handler({ tab_ids: [8], task: 'portfolio-next' }), /No Hermes-created tabs/i);
});

test('network and batch tools forward bounded structured actions', async () => {
  const broker = fakeBroker();
  const tools = createBrowserTools(broker);
  await tools.get('browser_network_get').handler({ tab_id: 7, request_id: 'req-1', include_body: true, max_body_chars: 1200 });
  await tools.get('browser_batch').handler({ tab_id: 7, steps: [{ action: 'click', ref: 'e1', modifiers: ['Control'] }, { action: 'press', key: 'Control+Enter' }, { action: 'drag', from_ref: 'e2', to_ref: 'e3' }] });
  assert.deepEqual(broker.calls, [
    { method: 'browser.network.get', params: { tab_id: 7, request_id: 'req-1', include_body: true, include_request_body: false, max_body_chars: 1200 } },
    { method: 'browser.batch', params: { tab_id: 7, steps: [{ action: 'click', ref: 'e1', modifiers: ['Control'] }, { action: 'press', key: 'Control+Enter' }, { action: 'drag', from_ref: 'e2', to_ref: 'e3' }], foreground: false } },
  ]);
});

test('browser batch defaults to background and forwards explicit foreground', async () => {
  const broker = fakeBroker();
  const tools = createBrowserTools(broker);
  await tools.get('browser_batch').handler({ tab_id: 7, steps: [{ action: 'click', ref: 'e1' }] });
  assert.equal(broker.calls[0].params.foreground, false);
  await tools.get('browser_batch').handler({ tab_id: 7, steps: [{ action: 'click', ref: 'e1' }], foreground: true });
  assert.equal(broker.calls[1].params.foreground, true);
});

test('form action schemas require explicit values before changing page state', () => {
  const tools = createBrowserTools(fakeBroker());
  const schema = z.object(tools.get('browser_fill_form').inputSchema);

  assert.equal(schema.safeParse({ fields: [{ ref: 'e1', type: 'text' }] }).success, false);
  assert.equal(schema.safeParse({ fields: [{ ref: 'e1', type: 'select' }] }).success, false);
  assert.equal(schema.safeParse({ fields: [{ ref: 'e1', type: 'check' }] }).success, false);

  assert.equal(schema.safeParse({ fields: [
    { ref: 'e1', type: 'text', value: '' },
    { ref: 'e2', type: 'select', values: [] },
    { ref: 'e3', type: 'check', checked: false },
  ] }).success, true);
});

test('batch action schemas require operation-specific inputs and enforce the action limit', () => {
  const tools = createBrowserTools(fakeBroker());
  const schema = z.object(tools.get('browser_batch').inputSchema);
  const invalidSteps = [
    { action: 'navigate' },
    { action: 'click' },
    { action: 'fill', ref: 'e1' },
    { action: 'press' },
    { action: 'scroll' },
    { action: 'scroll_to' },
    { action: 'hover' },
    { action: 'drag', from_ref: 'e1' },
    { action: 'select', ref: 'e1' },
    { action: 'check', ref: 'e1' },
    { action: 'scroll', direction: 'down', amount: 99 },
  ];
  for (const step of invalidSteps) {
    assert.equal(schema.safeParse({ steps: [step] }).success, false, `${step.action} rejects missing or invalid parameters`);
  }

  const validSteps = [
    { action: 'navigate', url: 'https://example.test/' },
    { action: 'click', ref: 'e1' },
    { action: 'fill', ref: 'e1', text: '' },
    { action: 'press', key: 'Tab' },
    { action: 'scroll', direction: 'down' },
    { action: 'scroll_to', ref: 'e1' },
    { action: 'hover', ref: 'e1' },
    { action: 'drag', from_ref: 'e1', to_ref: 'e2' },
    { action: 'select', ref: 'e1', values: [] },
    { action: 'check', ref: 'e1', checked: false },
    { action: 'back' },
    { action: 'forward' },
    { action: 'reload' },
  ];
  assert.equal(schema.safeParse({ steps: validSteps }).success, true);
  assert.equal(schema.safeParse({ steps: Array(20).fill({ action: 'back' }) }).success, true);
  assert.equal(schema.safeParse({ steps: Array(21).fill({ action: 'back' }) }).success, false);
});

test('request retrieval caps result count and filters by attached tab', async () => {
  const broker = fakeBroker();
  const tools = createBrowserTools(broker);
  await tools.get('browser_requests').handler({ tab_id: 7, limit: 5000 });
  assert.deepEqual(broker.calls[0], {
    method: 'browser.requests',
    params: { tab_id: 7, limit: 500 },
  });
  assert.equal(tools.has('browser_attach'), false, 'tab selection attaches the chosen tab; a separate manual attach tool is unnecessary');
});
