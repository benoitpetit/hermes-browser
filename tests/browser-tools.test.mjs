import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';

import { createBrowserTools } from '../src/browser-tools.mjs';

function fakeBroker(status = { connected: false, attachedTabs: [] }) {
  return {
    calls: [],
    status: () => status,
    request(method, params) {
      this.calls.push({ method, params });
      return Promise.resolve({ method, params });
    },
  };
}

test('Hermes exposes 49 browser-control tools covering OpenCode’s core workflows', () => {
  const tools = createBrowserTools(fakeBroker());
  assert.deepEqual([...tools.keys()], [
    'browser_status', 'browser_setup', 'browser_pair', 'browser_tabs', 'browser_select_tab', 'browser_activate_tab',
    'browser_tabs_open', 'browser_tabs_focus', 'browser_tabs_close', 'browser_tabs_pin', 'browser_tabs_unpin',
    'browser_tabs_duplicate', 'browser_tabs_move', 'browser_tabs_close_many', 'browser_tabs_group', 'browser_tabs_ungroup',
    'browser_snapshot', 'browser_navigate', 'browser_back', 'browser_forward', 'browser_reload', 'browser_stop',
    'browser_frames', 'browser_find', 'browser_evaluate', 'browser_accessibility_snapshot',
    'browser_click', 'browser_hover', 'browser_drag', 'browser_fill', 'browser_fill_form', 'browser_upload', 'browser_select', 'browser_check',
    'browser_type', 'browser_press', 'browser_scroll', 'browser_scroll_to', 'browser_wait', 'browser_screenshot', 'browser_dialog',
    'browser_requests', 'browser_network_list', 'browser_network_get', 'browser_clear_requests', 'browser_console', 'browser_capture_case', 'browser_downloads', 'browser_batch',
  ]);
});

test('read-only tools are marked for Hermes approval and actions are writes', () => {
  const tools = createBrowserTools(fakeBroker());
  for (const name of ['browser_status', 'browser_tabs', 'browser_snapshot', 'browser_frames', 'browser_find', 'browser_accessibility_snapshot', 'browser_screenshot', 'browser_requests', 'browser_network_list', 'browser_console', 'browser_downloads']) {
    assert.equal(tools.get(name).annotations.readOnlyHint, true);
  }
  for (const name of ['browser_select_tab', 'browser_activate_tab', 'browser_tabs_open', 'browser_tabs_focus', 'browser_tabs_close', 'browser_tabs_pin', 'browser_tabs_unpin', 'browser_tabs_duplicate', 'browser_tabs_move', 'browser_tabs_close_many', 'browser_tabs_group', 'browser_tabs_ungroup', 'browser_navigate', 'browser_back', 'browser_forward', 'browser_reload', 'browser_stop', 'browser_click', 'browser_hover', 'browser_drag', 'browser_fill', 'browser_fill_form', 'browser_upload', 'browser_select', 'browser_check', 'browser_type', 'browser_evaluate', 'browser_press', 'browser_scroll', 'browser_scroll_to', 'browser_wait', 'browser_dialog', 'browser_clear_requests', 'browser_capture_case', 'browser_batch']) {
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
  await tools.get('browser_tabs_group').handler({ tab_ids: [7, 8], title: 'Organize', color: 'blue' });
  assert.deepEqual(broker.calls, [
    { method: 'browser.tabs.pin', params: { tab_id: 7 } },
    { method: 'browser.tabs.unpin', params: { tab_id: 7 } },
    { method: 'browser.tabs.duplicate', params: { tab_id: 7 } },
    { method: 'browser.tabs.move', params: { tab_id: 7, window_id: 9, index: -1 } },
    { method: 'browser.tabs.close_many', params: { tab_ids: [7, 8] } },
    { method: 'browser.tabs.group', params: { tab_ids: [7, 8], title: 'Organize', color: 'blue' } },
  ]);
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

test('network and batch tools forward bounded structured actions', async () => {
  const broker = fakeBroker();
  const tools = createBrowserTools(broker);
  await tools.get('browser_network_get').handler({ tab_id: 7, request_id: 'req-1', include_body: true, max_body_chars: 1200 });
  await tools.get('browser_batch').handler({ tab_id: 7, steps: [{ action: 'click', ref: 'e1', modifiers: ['Control'] }, { action: 'press', key: 'Control+Enter' }, { action: 'drag', from_ref: 'e2', to_ref: 'e3' }] });
  assert.deepEqual(broker.calls, [
    { method: 'browser.network.get', params: { tab_id: 7, request_id: 'req-1', include_body: true, include_request_body: false, max_body_chars: 1200 } },
    { method: 'browser.batch', params: { tab_id: 7, steps: [{ action: 'click', ref: 'e1', modifiers: ['Control'] }, { action: 'press', key: 'Control+Enter' }, { action: 'drag', from_ref: 'e2', to_ref: 'e3' }] } },
  ]);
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
