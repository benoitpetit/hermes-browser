import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { createWorkflowRunner } from '../src/workflow.mjs';

import { createBrowserTools } from '../src/browser-tools.mjs';
import { toolErrorResult } from '../src/errors.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';
import { testPosix } from './platform-boundary.mjs';

function fakeBroker(status = { connected: false, attachedTabs: [] }, tabs = null) {
  return {
    agentTabIds: new Set(),
    calls: [],
    status: () => status,
    request(method, params) {
      this.calls.push({ method, params });
      if (method === 'browser.tabs') {
        // SEC-09 inventory fixture: read-only tab list with attachment state
        // and stable target ids, matching the extension's getTabMetadata shape.
        return Promise.resolve(tabs ?? [
          { id: 7, attached: true, selected: true, url: 'https://example.test/', title: 'Example', target_id: 'TARGET-7' },
          { id: 8, attached: true, selected: false, url: 'https://example.test/2', title: 'Example 2', target_id: 'TARGET-8' },
          { id: 42, attached: true, selected: false, url: 'https://example.test/42', title: 'Example 42', target_id: 'TARGET-42' },
        ]);
      }
      return Promise.resolve({ method, params });
    },
  };
}

// Broker calls excluding the read-only SEC-09 tab-inventory fetches.
const operationCalls = (broker) => broker.calls.filter((call) => call.method !== 'browser.tabs');

test('Hermes exposes the full browser-control tool registry', (t) => {
  const iso = registerIsolation(t);
  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions()));
  assert.deepEqual([...tools.keys()], expectedTools);
});

test('browser_record documents encrypted persisted state and sensitive contents', (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-browser-recorder-description-' });
  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions({ audit: false })));
  const description = tools.get('browser_record').description;
  assert.match(description, /persisted.*encrypted.*server state/i);
  assert.match(description, /restored as stopped/i);
  assert.match(description, /filled text.*sensitive/i);
  assert.doesNotMatch(description, /live in server memory/i);
});

test('browser_tabs_detach asks the bridge to detach a tab', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker();
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  const result = await tools.get('browser_tabs_detach').handler({ tab_id: 42, confirm: true });
  assert.deepEqual(result, { method: 'browser.detach', params: { tab_id: 42, confirm: true } });
  assert.equal(tools.get('browser_tabs_detach').annotations.readOnlyHint, false);
});

test('browser_screenshot keeps include_overlay optional and defaults it to false', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker();
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  const tool = tools.get('browser_screenshot');
  const schema = z.object(tool.inputSchema);
  const exportedSchema = JSON.parse(await readFile(new URL('../docs/schemas/tools.schema.json', import.meta.url), 'utf8'));
  const exportedScreenshotSchema = exportedSchema.tools.find(({ name }) => name === 'browser_screenshot')?.inputSchema;

  assert.equal(schema.safeParse({}).success, true);
  assert.equal(exportedScreenshotSchema.required?.includes('include_overlay') ?? false, false);
  await tool.handler({});
  assert.deepEqual(operationCalls(broker), [{
    method: 'browser.screenshot',
    params: { tab_id: undefined, ref: undefined, full_page: false, format: 'png', quality: 85, max_width: undefined, include_overlay: false },
  }]);
});

test('read-only tools are marked for Hermes approval and actions are writes', (t) => {
  const iso = registerIsolation(t);
  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions()));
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

test('browser_setup reports extension/bridge state and next steps', async (t) => {
  const iso = registerIsolation(t);
  const tools = iso.trackTools(createBrowserTools(fakeBroker({ connected: true, attachedTabs: [{ id: 1 }] }), iso.toolOptions({
    extensionDir: '/opt/hermes-browser/extension',
    extensionId: 'fljmlgmegdhccacggimenpjgpghifmoh',
    port: 8766,
    tokenConfigured: true,
    detectExtension: () => ({ detected: true, profiles: [{ profile: '/tmp/Default' }], rootsScanned: 1, note: 'registered' }),
  })));
  const result = await tools.get('browser_setup').handler();
  assert.equal(result.ready, true);
  assert.equal(result.bridge.connected, true);
  assert.equal(result.bridge.attachedTabs, 1);
  assert.equal(result.extension.detected, true);
  assert.match(result.nextSteps.join(' '), /connected/i);
  assert.equal(typeof result.tokenPath, 'string');
  assert.ok(!result.tokenPath.includes('/'), 'browser_setup must not expose the absolute token path');
  assert.match(result.pairing.recovery, /rotate/i);
  // action:recover_state is destructive, so browser_setup is no longer read-only.
  assert.equal(tools.get('browser_setup').annotations.readOnlyHint, false);
  assert.equal(tools.get('browser_setup').annotations.destructiveHint, true);
  // The default action remains the read-only status check; recover_state is
  // schema-valid only as a confirmed, collection-scoped destructive action.
  const setupSchema = z.object(tools.get('browser_setup').inputSchema);
  assert.equal(setupSchema.parse({}).action, 'status', 'browser_setup defaults to action:status');
  assert.equal(setupSchema.safeParse({ action: 'recover_state', collection: 'jobs', confirm: true }).success, true, 'confirmed recover_state is schema-valid');
  assert.equal(setupSchema.safeParse({ action: 'recover_state', collection: 'jobs', confirm: false }).success, false, 'confirm must be the literal true');
  await assert.rejects(
    tools.get('browser_setup').handler({ action: 'recover_state', collection: 'jobs' }),
    /confirm/i,
    'recover_state without confirm:true is rejected before any state is touched',
  );
});

test('browser_pair returns the local token without putting it in browser_setup', async (t) => {
  const iso = registerIsolation(t);
  const token = 'a'.repeat(64);
  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions({
    loadToken: () => token,
    tokenPath: '/tmp/hermes-browser/bridge-token',
    tokenConfigured: true,
  })));
  const pair = await tools.get('browser_pair').handler({ confirm: true });
  assert.equal(pair.token, token);
  assert.equal(pair.tokenPath, '[LOCAL_TOKEN_PATH]', 'browser_pair must not expose the absolute token path');
  assert.ok(!JSON.stringify(pair).includes('/tmp/hermes-browser'));
  assert.match(pair.instructions, /Never share/i);
  assert.equal(tools.get('browser_pair').annotations.readOnlyHint, false);

  const setup = await tools.get('browser_setup').handler();
  assert.equal(setup.pairing.tokenConfigured, true);
  assert.ok(!('token' in setup));
});

testPosix('browser_rotate_token replaces the token without returning it', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-browser-rotate-' });
  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions({ tokenConfigured: false })));
  const first = await tools.get('browser_pair').handler({ confirm: true });
  assert.match(first.token, /^[0-9a-f]{64}$/);
  const rotated = await tools.get('browser_rotate_token').handler({ confirm: true });
  assert.equal(rotated.rotated, true);
  assert.equal('token' in rotated, false);
  assert.equal(rotated.tokenPath, '[LOCAL_TOKEN_PATH]', 'rotation must not expose the absolute token path');
  assert.equal(rotated.tokenPath, first.tokenPath);
  const second = await tools.get('browser_pair').handler({ confirm: true });
  assert.notEqual(second.token, first.token);
  assert.equal(second.tokenPath, first.tokenPath);
  assert.ok(!JSON.stringify(second).includes(iso.root), 'pair result must not leak the local token path');
  // The token file itself keeps private permissions; verify via the configured
  // location rather than a path leaked through a tool result.
  assert.equal((await stat(iso.tokenFile)).mode & 0o077, 0);
  assert.equal(tools.get('browser_rotate_token').annotations.destructiveHint, true);
});

test('browser_status describes bridge connectivity and attached tabs, not the full inventory', async (t) => {
  const iso = registerIsolation(t);
  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions()));
  const tool = tools.get('browser_status');
  const result = await tool.handler();
  assert.equal(result.connected, false);
  assert.deepEqual(result.attachedTabs, []);
  // browser_status additively reports encrypted state health and consumer health.
  assert.equal(result.state.ok, true);
  assert.equal(result.consumers.scheduler.ok, true);
  assert.equal(result.consumers.recorder.ok, true);
  assert.equal(result.consumers.watchers.ok, true);
  assert.match(tool.description, /bridge connectivity/i);
  assert.match(tool.description, /tabs currently attached to the extension/i);
  assert.match(tool.description, /browser_tabs/i);
  assert.doesNotMatch(tool.description, /current Chrome tab inventory/i);
});

test('find and accessibility descriptions match their supported result scopes', (t) => {
  const iso = registerIsolation(t);
  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions()));
  assert.match(tools.get('browser_find').description, /text/i);
  assert.doesNotMatch(tools.get('browser_find').description, /control references/i);
  assert.match(tools.get('browser_accessibility_snapshot').description, /selected page/i);
  assert.doesNotMatch(tools.get('browser_accessibility_snapshot').description, /frame/i);
});

test('tab listing is available from the bridge status without requiring an active tab', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker();
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  const tabs = await tools.get('browser_tabs').handler();
  assert.ok(Array.isArray(tabs), 'browser_tabs returns the read-only tab inventory array');
  assert.equal(tabs[0].id, 7);
  assert.deepEqual(broker.calls, [{ method: 'browser.tabs', params: undefined }]);
});

test('agent can select an attached tab and activate it when asked', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker();
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  // SEC-09: the explicit select/attach consent flow requires confirm: true.
  await assert.rejects(
    tools.get('browser_select_tab').handler({ tab_id: 7 }),
    (error) => error.code === 'CONFIRM_REQUIRED',
  );
  await tools.get('browser_select_tab').handler({ tab_id: 7, confirm: true });
  await tools.get('browser_activate_tab').handler({ tab_id: 7 });
  assert.deepEqual(operationCalls(broker), [
    { method: 'browser.select', params: { tab_id: 7, confirm: true } },
    { method: 'browser.tabs.focus', params: { tab_id: 7 } },
  ]);
});

test('tab organization tools forward pin, duplicate, move, close-many, and group color operations', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker();
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  await tools.get('browser_tabs_pin').handler({ tab_id: 7 });
  await tools.get('browser_tabs_unpin').handler({ tab_id: 7 });
  await tools.get('browser_tabs_duplicate').handler({ tab_id: 7, confirm: true });
  await tools.get('browser_tabs_move').handler({ tab_id: 7, window_id: 9, index: -1 });
  await tools.get('browser_tabs_close_many').handler({ tab_ids: [7, 8], confirm: true });
  broker.agentTabIds.add(7);
  broker.agentTabIds.add(8);
  await tools.get('browser_tabs_group').handler({ tab_ids: [7, 8], title: 'Organize', color: 'blue', confirm: true });
  assert.deepEqual(operationCalls(broker), [
    { method: 'browser.tabs.pin', params: { tab_id: 7 } },
    { method: 'browser.tabs.unpin', params: { tab_id: 7 } },
    { method: 'browser.tabs.duplicate', params: { tab_id: 7, confirm: true } },
    { method: 'browser.tabs.move', params: { tab_id: 7, window_id: 9, index: -1 } },
    { method: 'browser.tabs.close_many', params: { tab_ids: [7, 8], confirm: true } },
    { method: 'browser.tabs.group', params: { tab_ids: [7, 8], title: 'Organize', color: 'blue', collapsed: true, confirm: true } },
  ]);
});

test('polling watcher emits DOM/network/console events and writes JSONL', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-watch-' });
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
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  const directory = path.join(iso.root, 'watch-output');

  const started = await tools.get('browser_watch_start').handler({
    tab_id: 7,
    confirm: true,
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

  const stopped = await tools.get('browser_watch_stop').handler({ watcher_id: started.watcher_id, confirm: true });
  assert.equal(stopped.status, 'stopped');
  const log = await readFile(path.join(directory, 'watch.jsonl'), 'utf8');
  assert.match(log, /"kind":"dom"/);
  assert.match(log, /"kind":"network"/);
  assert.match(log, /"kind":"console"/);
});

test('event-stream watcher receives bounded CDP events and stops cleanly', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker();
  const listeners = new Set();
  broker.on = (event, listener) => { if (event === 'browser_event') listeners.add(listener); };
  broker.off = (event, listener) => { if (event === 'browser_event') listeners.delete(listener); };
  broker.request = async (method, params) => {
    broker.calls.push({ method, params });
    return { method, params };
  };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  const started = await tools.get('browser_watch_start').handler({ tab_id: 7, mode: 'events', max_events: 100, confirm: true });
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
  const stopped = await tools.get('browser_watch_stop').handler({ watcher_id: started.watcher_id, confirm: true });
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

test('device, permission, network, and cookie tools enforce their bounds', (t) => {
  const iso = registerIsolation(t);
  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions()));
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

test('navigation tool rejects privileged schemes and forwards normalized web URLs', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker();
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  await assert.rejects(tools.get('browser_navigate').handler({ url: 'chrome://extensions' }), /http, https, file, or about:blank/i);
  await tools.get('browser_navigate').handler({ tab_id: 7, url: 'example.com/path' });
  assert.deepEqual(broker.calls.at(-1), {
    method: 'browser.navigate',
    params: { tab_id: 7, url: 'https://example.com/path' },
  });
});

test('agent can open a task tab and focus or close a tab from the browser inventory', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker();
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  await tools.get('browser_tabs_open').handler({ url: 'example.com', focus: false, confirm: true });
  await tools.get('browser_tabs_focus').handler({ tab_id: 7 });
  await tools.get('browser_tabs_close').handler({ tab_id: 7, confirm: true });
  assert.deepEqual(operationCalls(broker), [
    { method: 'browser.tabs.open', params: { url: 'https://example.com/', focus: false, confirm: true } },
    { method: 'browser.tabs.focus', params: { tab_id: 7 } },
    { method: 'browser.tabs.close', params: { tab_id: 7, confirm: true } },
  ]);
  await assert.rejects(tools.get('browser_tabs_open').handler({ url: 'chrome://settings', confirm: true }), /http, https, file, or about:blank/i);
});

test('browser_tabs_group defaults to Hermes-created tabs and auto emoji/color', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker();
  broker.agentTabIds.add(7);
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  const result = await tools.get('browser_tabs_group').handler({ tab_ids: [7, 8], task: 'portfolio-next fix', confirm: true });
  assert.deepEqual(result.grouped_tab_ids, [7]);
  assert.deepEqual(result.skipped_tab_ids, [8]);
  assert.match(result.title, /^💻 /);
  assert.equal(result.color, 'blue');
  assert.equal(result.collapsed, true);
  const groupCall = operationCalls(broker).find((call) => call.method === 'browser.tabs.group');
  assert.deepEqual(groupCall.params.tab_ids, [7]);
  assert.equal(groupCall.params.title, result.title);
});

test('browser_tabs_group includes existing tabs only with agent_only:false', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker();
  broker.agentTabIds.add(7);
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  const result = await tools.get('browser_tabs_group').handler({ tab_ids: [7, 8], agent_only: false, confirm: true });
  assert.deepEqual(result.grouped_tab_ids, [7, 8]);
  assert.deepEqual(result.skipped_tab_ids, []);
  assert.equal(result.title, '🤖 Hermes');
  assert.equal(result.color, 'blue');
  assert.equal(result.collapsed, true);
});

test('browser_tabs_group rejects an empty agent-only selection', async (t) => {
  const iso = registerIsolation(t);
  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions()));
  await assert.rejects(tools.get('browser_tabs_group').handler({ tab_ids: [8], task: 'portfolio-next', confirm: true }), /No Hermes-created tabs/i);
});

test('network and batch tools forward bounded structured actions', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker();
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  await tools.get('browser_network_get').handler({ tab_id: 7, request_id: 'req-1', include_body: true, max_body_chars: 1200 });
  await tools.get('browser_batch').handler({ tab_id: 7, steps: [{ action: 'click', ref: 'e1', modifiers: ['Control'] }, { action: 'press', key: 'Control+Enter' }, { action: 'drag', from_ref: 'e2', to_ref: 'e3' }] });
  assert.deepEqual(operationCalls(broker), [
    { method: 'browser.network.get', params: { tab_id: 7, request_id: 'req-1', include_body: true, include_request_body: false, max_body_chars: 1200 } },
    { method: 'browser.batch', params: { tab_id: 7, steps: [{ action: 'click', ref: 'e1', modifiers: ['Control'] }, { action: 'press', key: 'Control+Enter' }, { action: 'drag', from_ref: 'e2', to_ref: 'e3' }], foreground: false } },
  ]);
});

test('browser batch defaults to background and forwards explicit foreground', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker();
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  await tools.get('browser_batch').handler({ tab_id: 7, steps: [{ action: 'click', ref: 'e1' }] });
  assert.equal(operationCalls(broker)[0].params.foreground, false);
  await tools.get('browser_batch').handler({ tab_id: 7, steps: [{ action: 'click', ref: 'e1' }], foreground: true });
  assert.equal(operationCalls(broker)[1].params.foreground, true);
});

test('form action schemas require explicit values before changing page state', (t) => {
  const iso = registerIsolation(t);
  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions()));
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

test('batch action schemas require operation-specific inputs and enforce the action limit', (t) => {
  const iso = registerIsolation(t);
  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions()));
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

test('request retrieval caps result count and filters by attached tab', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker();
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  await tools.get('browser_requests').handler({ tab_id: 7, limit: 5000 });
  assert.deepEqual(operationCalls(broker)[0], {
    method: 'browser.requests',
    params: { tab_id: 7, limit: 500 },
  });
  assert.equal(tools.has('browser_attach'), false, 'tab selection attaches the chosen tab; a separate manual attach tool is unnecessary');
});

// ---------------------------------------------------------------------------
// SEC-09 server-side attach enforcement (ratified v3)
// ---------------------------------------------------------------------------

const attachedTabs = [
  { id: 7, attached: true, selected: true, url: 'https://app.example.test/', title: 'App', target_id: 'TARGET-7' },
  { id: 8, attached: true, selected: false, url: 'https://app.example.test/2', title: 'App 2', target_id: 'TARGET-8' },
];

test('SEC-09 an unattached tab fails closed with structured TAB_ATTACH_REQUIRED before broker side effects', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker(undefined, [
    { id: 7, attached: true, selected: true, url: 'https://app.example.test/', title: 'App', target_id: 'TARGET-7' },
    { id: 9, attached: false, selected: false, url: 'https://other.example.test/', title: 'Other', target_id: 'TARGET-9' },
  ]);
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  await assert.rejects(
    tools.get('browser_click').handler({ tab_id: 9, ref: 'e1' }),
    (error) => {
      assert.equal(error.code, 'TAB_ATTACH_REQUIRED');
      assert.match(error.message, /browser_select_tab/);
      assert.equal(error.details.method, 'browser.click');
      return true;
    },
  );
  assert.deepEqual(operationCalls(broker), [], 'no operation reached the broker');
});

test('SEC-09 ambiguous attached tabs with no selection fail closed', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker(undefined, [
    { id: 7, attached: true, selected: false, url: 'https://a.example.test/', title: 'A', target_id: 'TARGET-7' },
    { id: 8, attached: true, selected: false, url: 'https://b.example.test/', title: 'B', target_id: 'TARGET-8' },
  ]);
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  await assert.rejects(
    tools.get('browser_snapshot').handler({}),
    (error) => error.code === 'TAB_ATTACH_REQUIRED',
  );
  assert.deepEqual(operationCalls(broker), []);
});

test('SEC-09 duplicate tab IDs fail closed and are never resolved by URL or title', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker(undefined, [
    { id: 7, attached: true, selected: true, url: 'https://dup.example.test/', title: 'Dup', target_id: 'TARGET-7' },
    { id: 7, attached: true, selected: false, url: 'https://dup.example.test/', title: 'Dup', target_id: 'TARGET-7' },
  ]);
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  await assert.rejects(
    tools.get('browser_evaluate').handler({ tab_id: 7, script: '1+1' }),
    (error) => error.code === 'TAB_ATTACH_REQUIRED' && /duplicate/i.test(error.message),
  );
  assert.deepEqual(operationCalls(broker), []);
});

test('SEC-09 multi-tab operations reject when any target tab is unattached', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker(undefined, attachedTabs);
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  await assert.rejects(
    tools.get('browser_tabs_close_many').handler({ tab_ids: [7, 9], confirm: true }),
    (error) => error.code === 'TAB_ATTACH_REQUIRED',
  );
  assert.deepEqual(operationCalls(broker), []);
});

test('SEC-09 restore accepts a detached discarded tab but later control still requires select', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker(undefined, [
    { id: 7, attached: true, selected: true, url: 'https://app.example.test/', title: 'App', target_id: 'TARGET-7' },
    { id: 9, attached: false, selected: false, discarded: true, url: 'https://other.example.test/', title: 'Other', target_id: 'TARGET-9' },
  ]);
  const request = broker.request.bind(broker);
  broker.request = async (method, params, ...rest) => {
    const result = await request(method, params, ...rest);
    if (method === 'browser.tabs.restore') return { restored: 1, tab_ids: [9], attached: false };
    return result;
  };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));

  await assert.rejects(
    tools.get('browser_tabs_restore').handler({ tab_id: 9 }),
    (error) => error.code === 'CONFIRM_REQUIRED',
  );
  assert.deepEqual(broker.calls, [], 'unconfirmed restore must not even fetch inventory');

  const restored = await tools.get('browser_tabs_restore').handler({ tab_id: 9, confirm: true });
  assert.equal(restored.restored, 1);
  assert.equal(restored.attached, false);
  assert.deepEqual(operationCalls(broker), [{
    method: 'browser.tabs.restore',
    params: { tab_id: 9, tab_ids: undefined, confirm: true },
  }]);
  assert.equal(broker.calls.some((call) => call.method === 'browser.tabs'), false, 'restore must not require an attach-inventory preflight');

  await assert.rejects(
    tools.get('browser_evaluate').handler({ tab_id: 9, script: '1+1' }),
    (error) => error.code === 'TAB_ATTACH_REQUIRED',
  );
  assert.equal(operationCalls(broker).length, 1, 'post-restore control must not reach the broker before confirmed select');
});

test('SEC-09 discard remaps tracked ids only from explicit replacement records', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker(undefined, attachedTabs);
  broker.agentTabIds.add(7);
  broker.agentTabIds.add(8);
  broker.agentTabIds.add(42);
  const request = broker.request.bind(broker);
  broker.request = async (method, params, ...rest) => {
    const result = await request(method, params, ...rest);
    if (method === 'browser.tabs.discard') {
      return {
        discarded: 2,
        tab_ids: [70, 8],
        requested_tab_ids: [7, 8],
        replaced: [{ from: 7, to: 70 }, { from: 999, to: 1000 }],
        attached: false,
      };
    }
    return result;
  };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  await tools.get('browser_tabs_discard').handler({ tab_ids: [7, 8], confirm: true });
  assert.deepEqual([...broker.agentTabIds].sort((a, b) => a - b), [8, 42, 70]);
  assert.equal(broker.agentTabIds.has(7), false);
  assert.equal(broker.agentTabIds.has(1000), false, 'an untracked source id must not inject a new tracked id');
});

test('SEC-09 nested workflow steps on unattached tabs fail closed before execution', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker(undefined, [
    { id: 7, attached: true, selected: true, url: 'https://app.example.test/', title: 'App', target_id: 'TARGET-7' },
  ]);
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  const result = await tools.get('browser_workflow').handler({
    tab_id: 9,
    steps: [{ action: 'browser_click', params: { ref: 'e1' } }],
  });
  assert.equal(result.ok, false);
  assert.match(String(result.error ?? result.results?.[0]?.error), /TAB_ATTACH_REQUIRED|attached tab/i);
  assert.deepEqual(operationCalls(broker), [], 'no nested step reached the broker');
});

test('SEC-09 nested workflow/recording/scheduler cannot smuggle the select/attach flow', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker(undefined, attachedTabs);
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  for (const action of ['browser_select_tab', 'browser_tabs_open', 'browser_tabs_detach']) {
    // The nested allowlists reject control-plane/attach actions during plan
    // validation, before any step executes.
    await assert.rejects(
      tools.get('browser_workflow').handler({
        tab_id: 7,
        steps: [{ action, params: { tab_id: 7, confirm: true } }],
      }),
      /not allowed|not allowed for|Recursive/i,
    );
  }
  assert.deepEqual(operationCalls(broker), [], 'no attach-side-effect call reached the broker');
});

test('SEC-09 read-only inventory and browser-level operations are NOT blanket-banned', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker(undefined, []);
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  // No tabs attached at all: inventory/status/browser-level tools still work.
  assert.ok(Array.isArray(await tools.get('browser_tabs').handler()));
  await tools.get('browser_windows_list').handler({});
  await tools.get('browser_bookmarks_list').handler({});
  await tools.get('browser_history_list').handler({});
  await tools.get('browser_status').handler();
  assert.deepEqual(operationCalls(broker).map((call) => call.method), [
    'browser.windows_list',
    'browser.bookmarks_list',
    'browser.history_list',
  ]);
});

test('SEC-09 browser_select_tab schema parses confirm through real zod validation', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker(undefined, attachedTabs);
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  const schema = z.object(tools.get('browser_select_tab').inputSchema);
  assert.equal(schema.safeParse({ tab_id: 7 }).success, true, 'confirm stays optional at the schema layer');
  assert.equal(schema.safeParse({ tab_id: 7, confirm: true }).success, true);
  assert.equal(schema.safeParse({ tab_id: 7, confirm: false }).success, false, 'confirm must be the literal true');
  // The handler gate enforces what the schema makes optional.
  await assert.rejects(tools.get('browser_select_tab').handler(schema.parse({ tab_id: 7 })), (error) => error.code === 'CONFIRM_REQUIRED');
  await tools.get('browser_select_tab').handler(schema.parse({ tab_id: 7, confirm: true }));
  assert.deepEqual(operationCalls(broker), [{ method: 'browser.select', params: { tab_id: 7, confirm: true } }]);
});

// ---------------------------------------------------------------------------
// SEC-11 cookie/storage origin policy + HTTP-only URL surfaces
// ---------------------------------------------------------------------------

test('SEC-11/SEC-13 cookies_set requires confirmation for same-origin and cross-origin writes and forwards it', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker(undefined, attachedTabs);
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  const tool = tools.get('browser_cookies_set');
  const schema = z.object(tool.inputSchema);
  const sameOriginArgs = { tab_id: 7, cookie: { name: 'a', value: '1', domain: 'app.example.test' } };
  const crossOriginArgs = { tab_id: 7, cookie: { name: 'a', value: '1', domain: 'other.example.test' } };

  await assert.rejects(tool.handler(schema.parse(sameOriginArgs)), (error) => error.code === 'CONFIRM_REQUIRED');
  await assert.rejects(tool.handler(schema.parse(crossOriginArgs)), (error) => error.code === 'CONFIRM_REQUIRED');
  assert.deepEqual(operationCalls(broker), [], 'every unconfirmed cookie set is rejected BEFORE the broker');

  await tool.handler(schema.parse({ ...sameOriginArgs, confirm: true }));
  assert.deepEqual(operationCalls(broker).at(-1), {
    method: 'browser.cookies_set',
    params: { ...sameOriginArgs, confirm: true },
  });
  await tool.handler(schema.parse({ ...crossOriginArgs, confirm: true }));
  assert.deepEqual(operationCalls(broker).at(-1), {
    method: 'browser.cookies_set',
    params: { ...crossOriginArgs, confirm: true },
  });
});

test('SEC-11/SEC-13 cookies_clear requires confirmation for every scope and forwards it', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker(undefined, attachedTabs);
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  const tool = tools.get('browser_cookies_clear');
  const schema = z.object(tool.inputSchema);

  for (const args of [
    { tab_id: 7, all: true },
    { tab_id: 7, origin: 'https://other.example.test' },
    { tab_id: 7, origin: 'https://app.example.test' },
  ]) {
    await assert.rejects(tool.handler(schema.parse(args)), (error) => error.code === 'CONFIRM_REQUIRED');
  }
  assert.deepEqual(operationCalls(broker), [], 'unconfirmed clears never reach the broker');

  await tool.handler(schema.parse({ tab_id: 7, all: true, confirm: true }));
  assert.deepEqual(operationCalls(broker).at(-1), {
    method: 'browser.cookies_clear',
    params: { tab_id: 7, all: true, origin: undefined, domain: undefined, confirm: true },
  });
  await tool.handler(schema.parse({ tab_id: 7, origin: 'https://other.example.test', confirm: true }));
  assert.equal(operationCalls(broker).at(-1).params.confirm, true);
  await tool.handler(schema.parse({ tab_id: 7, origin: 'https://app.example.test', confirm: true }));
  assert.equal(operationCalls(broker).at(-1).params.confirm, true);
});

test('SEC-11 storage KV cross-origin is rejected outright; same-origin passes', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker(undefined, attachedTabs);
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  await assert.rejects(
    tools.get('browser_storage').handler({ tab_id: 7, action: 'get', storage: 'local_storage', key: 'k', origin: 'https://other.example.test' }),
    /does not match the attached tab origin/i,
  );
  assert.deepEqual(operationCalls(broker), []);
  await tools.get('browser_storage').handler({ tab_id: 7, action: 'get', storage: 'local_storage', key: 'k', origin: 'https://app.example.test' });
  assert.equal(operationCalls(broker).at(-1).method, 'browser.storage_kv');
});

test('SEC-11 storage KV on an unattached tab fails closed with TAB_ATTACH_REQUIRED', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker(undefined, [
    { id: 7, attached: false, selected: true, url: 'https://app.example.test/', title: 'App', target_id: 'TARGET-7' },
  ]);
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  await assert.rejects(
    tools.get('browser_storage').handler({ tab_id: 7, action: 'get', storage: 'local_storage', key: 'k' }),
    (error) => error.code === 'TAB_ATTACH_REQUIRED',
  );
  assert.deepEqual(operationCalls(broker), []);
});

test('SEC-11 bookmark/window/history/cookie URL fields reject non-http(s) schemes at the schema layer', async (t) => {
  const iso = registerIsolation(t);
  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions()));
  const accepts = (name, payload) => {
    const schema = tools.get(name).inputSchema;
    return (schema instanceof z.ZodType ? schema : z.object(schema)).safeParse(payload).success;
  };
  for (const bad of ['javascript:alert(1)', 'data:text/html,<script>1</script>', 'file:///etc/passwd', 'chrome://settings', 'about:blank']) {
    assert.equal(accepts('browser_windows_open', { url: bad }), false, `windows_open rejects ${bad}`);
    assert.equal(accepts('browser_bookmarks_create', { title: 'x', url: bad }), false, `bookmarks_create rejects ${bad}`);
    assert.equal(accepts('browser_history_delete', { url: bad }), false, `history_delete rejects ${bad}`);
    assert.equal(accepts('browser_cookies_clear', { tab_id: 7, origin: bad }), false, `cookies_clear rejects ${bad}`);
    assert.equal(accepts('browser_storage', { action: 'quota', origin: bad }), false, `storage origin rejects ${bad}`);
  }
  assert.equal(accepts('browser_windows_open', { url: 'https://example.com' }), true);
  assert.equal(accepts('browser_bookmarks_create', { title: 'x', url: 'http://example.com' }), true);
  assert.equal(accepts('browser_history_delete', { url: 'https://example.com' }), true);
  assert.equal(accepts('browser_cookies_clear', { tab_id: 7, origin: 'https://example.com' }), true);
  // Nested calls parse the same schemas, so the refinement covers them too.
  const browser = iso.trackTools(createBrowserTools(fakeBroker(undefined, attachedTabs), iso.toolOptions()));
  const nested = await browser.get('browser_workflow').handler({
    tab_id: 7,
    steps: [{ action: 'browser_navigate', params: { url: 'https://example.com' } }],
    dry_run: true,
  });
  assert.equal(nested.ok !== false, true);
});

// ---------------------------------------------------------------------------
// SEC-08 browser-tools wiring: lazy remoteConfig per call, fail closed
// ---------------------------------------------------------------------------

test('SEC-08 CDP-backed tools fail closed when the lazy provider returns null', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker(undefined, attachedTabs);
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({
    remoteConfig: () => null,
  })));
  await assert.rejects(
    tools.get('browser_set_permission').handler({ origin: 'https://example.com', permission: 'geolocation', setting: 'grant', confirm: true }),
    (error) => error.code === 'CDP_REMOTE_NOT_ACTIVE',
  );
});

test('SEC-08 the lazy provider is resolved per call and endpoint/credential reach every CDP call', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker(undefined, attachedTabs);
  const cdpCalls = [];
  let current = { endpoint: 'http://127.0.0.1:4001', credential: 'ab'.repeat(32), tokenFile: null };
  let providerCalls = 0;
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({
    remoteConfig: () => { providerCalls += 1; return current; },
    callBrowserCdp: async (method, params, options) => {
      cdpCalls.push({ method, params, options });
      return { ok: true };
    },
  })));
  await tools.get('browser_set_permission').handler({ origin: 'https://example.com', permission: 'geolocation', setting: 'grant', confirm: true });
  assert.equal(cdpCalls[0].options.endpoint, 'http://127.0.0.1:4001');
  assert.equal(cdpCalls[0].options.credential, 'ab'.repeat(32));
  // A relaunched browser changes the endpoint; the next call picks it up.
  current = { endpoint: 'http://127.0.0.1:4002', credential: 'cd'.repeat(32), tokenFile: null };
  await tools.get('browser_set_permission').handler({ origin: 'https://example.com', permission: 'geolocation', setting: 'grant', confirm: true });
  assert.equal(cdpCalls[1].options.endpoint, 'http://127.0.0.1:4002');
  assert.equal(cdpCalls[1].options.credential, 'cd'.repeat(32));
  assert.equal(providerCalls, 2, 'no startup snapshot is cached');
  // A stopped browser fails the next call closed.
  current = null;
  await assert.rejects(
    tools.get('browser_set_permission').handler({ origin: 'https://example.com', permission: 'geolocation', setting: 'grant', confirm: true }),
    (error) => error.code === 'CDP_REMOTE_NOT_ACTIVE',
  );
});

test('SEC-08 axe/storage page sessions receive the exact target_id and resolved config', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker(undefined, attachedTabs);
  const sessions = [];
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({
    remoteConfig: { endpoint: 'http://127.0.0.1:4001', credential: 'ab'.repeat(32), tokenFile: null },
    openPageSession: async (options) => {
      sessions.push(options);
      return {
        sent: [],
        async send(method, params) {
          this.sent.push({ method, params });
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'FRAME-1' } } };
          if (method === 'Page.createIsolatedWorld') return { executionContextId: 77 };
          if (method === 'Runtime.evaluate') return { result: { value: { violations: [], passes: [], incomplete: [], inapplicable: [] } } };
          return {};
        },
        close() { this.closed = true; },
      };
    },
  })));
  await tools.get('browser_accessibility_audit').handler({ tab_id: 7 });
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].targetId, 'TARGET-7', 'the exact stable target_id is passed; no URL/title fallback');
  assert.equal(sessions[0].config.endpoint, 'http://127.0.0.1:4001');
  assert.equal(sessions[0].config.credential, 'ab'.repeat(32));
});

test('SEC-08 axe fails closed when the attached tab has no stable target_id', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker(undefined, [
    { id: 7, attached: true, selected: true, url: 'https://app.example.test/', title: 'App' },
  ]);
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({
    remoteConfig: { endpoint: 'http://127.0.0.1:4001', credential: 'ab'.repeat(32), tokenFile: null },
  })));
  await assert.rejects(
    tools.get('browser_accessibility_audit').handler({ tab_id: 7 }),
    (error) => error.code === 'TARGET_ID_REQUIRED',
  );
});

// ---------------------------------------------------------------------------
// SEC-12 server-side axe runs inside an isolated world
// ---------------------------------------------------------------------------

test('SEC-12 browser_accessibility_audit injects, runs, and cleans up in ONE isolated world', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker(undefined, attachedTabs);
  const evaluateCalls = [];
  let closed = 0;
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({
    remoteConfig: { endpoint: 'http://127.0.0.1:4001', credential: 'ab'.repeat(32), tokenFile: null },
    openPageSession: async () => ({
      async send(method, params) {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'FRAME-1' } } };
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 77 };
        if (method === 'Runtime.evaluate') {
          evaluateCalls.push(params);
          // Model a monkey-patched MAIN world: without a contextId the page
          // forges the result; the isolated world returns the real one.
          const isolated = Number.isInteger(params.contextId);
          return { result: { value: isolated ? { violations: [], passes: [], incomplete: [], inapplicable: [] } : { forged: true } } };
        }
        return {};
      },
      close() { closed += 1; },
    }),
  })));
  const result = await tools.get('browser_accessibility_audit').handler({ tab_id: 7 });
  assert.equal(result.tab_id, 7);
  assert.equal(result.summary.violations, 0);
  assert.ok(!('forged' in result), 'a main-world forged result must not appear');
  assert.equal(evaluateCalls.length, 3, 'inject + run + cleanup');
  for (const call of evaluateCalls) {
    assert.equal(call.contextId, 77, 'every axe evaluation carries the isolated-world contextId');
  }
  assert.match(evaluateCalls[2].expression, /delete window\.axe/, 'cleanup runs in the same isolated world');
  assert.equal(closed, 1, 'the session is closed exactly once');
});

// ---------------------------------------------------------------------------
// SEC-10 browser_rea confirmation + structured REA_NODE_UNSUPPORTED
// ---------------------------------------------------------------------------

test('SEC-10/SEC-13 browser_rea actions require confirm:true and run forwards it', async (t) => {
  const iso = registerIsolation(t);
  const reaCalls = [];
  const fakeRea = {
    async index(args) { reaCalls.push({ action: 'index', args }); return { ok: true }; },
    async plan(args) { reaCalls.push({ action: 'plan', args }); return { ok: true }; },
    async run(args) { reaCalls.push({ action: 'run', args }); return { ok: true }; },
    async report(args) { reaCalls.push({ action: 'report', args }); return { ok: true }; },
  };
  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions({ rea: fakeRea })));
  await assert.rejects(
    tools.get('browser_rea').handler({ action: 'run', capture_dir: '/tmp/capture' }),
    (error) => error.code === 'CONFIRM_REQUIRED',
  );
  assert.equal(reaCalls.length, 0, 'unconfirmed run never reaches the REA tools');
  await tools.get('browser_rea').handler({ action: 'run', capture_dir: '/tmp/capture', confirm: true });
  assert.equal(reaCalls[0].action, 'run');
  assert.equal(reaCalls[0].args.confirm, true, 'confirm:true is forwarded');
  assert.equal(reaCalls[0].args.capture_dir, '/tmp/capture', 'raw user paths are preserved');
  // SEC-13 also gates index/plan/report; confirmation is checked before REA.
  await assert.rejects(
    tools.get('browser_rea').handler({ action: 'index', capture_dir: '/tmp/capture' }),
    (error) => error.code === 'CONFIRM_REQUIRED',
  );
  assert.equal(reaCalls.length, 1, 'unconfirmed index never reaches REA');
  await tools.get('browser_rea').handler({ action: 'index', capture_dir: '/tmp/capture', confirm: true });
  assert.equal(reaCalls[1].action, 'index');
});

test('SEC-10 REA_NODE_UNSUPPORTED code and details survive toolErrorResult serialization', async (t) => {
  const iso = registerIsolation(t);
  const unsupported = Object.assign(new Error('capture-rea-run.mjs failed (exit 2): Unsupported Node.js runtime'), {
    code: 'REA_NODE_UNSUPPORTED',
    nodeVersion: 'v20.19.0',
    requiredNode: '^22.23.4 || ^24.22.1 || >=26.12.1',
    reaVersion: '7.2.0',
    reaError: { code: 'REA_NODE_UNSUPPORTED', message: 'Unsupported Node.js runtime', nodeVersion: 'v20.19.0', requiredNode: '^22.23.4 || ^24.22.1 || >=26.12.1', reaVersion: '7.2.0' },
  });
  const fakeRea = {
    async index() { return { ok: true }; },
    async plan() { return { ok: true }; },
    async run() { throw unsupported; },
    async report() { return { ok: true }; },
  };
  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions({ rea: fakeRea, audit: false })));
  let serialized;
  try {
    await tools.get('browser_rea').handler({ action: 'run', capture_dir: '/tmp/capture', confirm: true });
    assert.fail('expected REA_NODE_UNSUPPORTED');
  } catch (error) {
    serialized = toolErrorResult(error);
  }
  assert.equal(serialized.isError, true);
  assert.equal(serialized.structuredContent.code, 'REA_NODE_UNSUPPORTED');
  assert.equal(serialized.structuredContent.details.nodeVersion, 'v20.19.0');
  assert.equal(serialized.structuredContent.details.requiredNode, '^22.23.4 || ^24.22.1 || >=26.12.1');
  assert.equal(serialized.structuredContent.details.reaVersion, '7.2.0');
  assert.equal(serialized.structuredContent.details.reaError.code, 'REA_NODE_UNSUPPORTED');
});

test('SEC-10 REA_DEPENDENCIES_MISSING code and safe details survive toolErrorResult serialization', async (t) => {
  const iso = registerIsolation(t);
  const remediation = 'Run the reviewed installer, then restart Hermes.';
  const missing = Object.assign(new Error('capture-rea-run.mjs failed (exit 2): Local REA dependencies are missing or invalid.'), {
    code: 'REA_DEPENDENCIES_MISSING',
    reason: 'missing',
    packageName: 'rea-agents',
    packageVersion: '7.2.0',
    reaVersion: '7.2.0',
    remediation,
    localPath: '/synthetic/private/must-not-leak',
    reaError: {
      code: 'REA_DEPENDENCIES_MISSING',
      message: 'Local REA dependencies are missing or invalid.',
      reason: 'missing',
      packageName: 'rea-agents',
      packageVersion: '7.2.0',
      reaVersion: '7.2.0',
      remediation,
      localPath: '/synthetic/private/must-not-leak',
    },
  });
  const fakeRea = {
    async index() { return { ok: true }; },
    async plan() { return { ok: true }; },
    async run() { throw missing; },
    async report() { return { ok: true }; },
  };
  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions({ rea: fakeRea, audit: false })));
  let serialized;
  try {
    await tools.get('browser_rea').handler({ action: 'run', capture_dir: '/tmp/capture', confirm: true });
    assert.fail('expected REA_DEPENDENCIES_MISSING');
  } catch (error) {
    serialized = toolErrorResult(error);
  }
  assert.equal(serialized.isError, true);
  assert.equal(serialized.structuredContent.code, 'REA_DEPENDENCIES_MISSING');
  assert.equal(serialized.structuredContent.details.reason, 'missing');
  assert.equal(serialized.structuredContent.details.packageName, 'rea-agents');
  assert.equal(serialized.structuredContent.details.packageVersion, '7.2.0');
  assert.equal(serialized.structuredContent.details.reaVersion, '7.2.0');
  assert.equal(serialized.structuredContent.details.remediation, remediation);
  assert.deepEqual(serialized.structuredContent.details.reaError, {
    code: 'REA_DEPENDENCIES_MISSING',
    message: 'Local REA dependencies are missing or invalid.',
    reason: 'missing',
    packageName: 'rea-agents',
    packageVersion: '7.2.0',
    reaVersion: '7.2.0',
    remediation,
  });
  assert.equal(JSON.stringify(serialized).includes('/synthetic/private'), false);
});

test('SEC-10 browser_rea report preserves raw .. segments until path-policy validation', async (t) => {
  const iso = registerIsolation(t);
  const reaCalls = [];
  const fakeRea = {
    async index() { return { ok: true }; },
    async plan() { return { ok: true }; },
    async run() { return { ok: true }; },
    async report(args) { reaCalls.push(args); return { ok: true }; },
  };
  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions({ rea: fakeRea })));
  await tools.get('browser_rea').handler({ action: 'report', capture_dir: '/tmp/a/../b', confirm: true });
  assert.equal(reaCalls[0].rea_dir, '/tmp/a/../b/rea', 'path.join must not normalize away .. before policy validation');
});
