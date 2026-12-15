import test from 'node:test';
import assert from 'node:assert/strict';

import { createBrowserTools } from '../src/browser-tools.mjs';

function fakeBroker() {
  return {
    calls: [],
    status: () => ({ connected: false, attachedTabs: [] }),
    request(method, params) {
      this.calls.push({ method, params });
      return Promise.resolve({ method, params });
    },
  };
}

test('Hermes tools expose only the compact browser-control surface', () => {
  const tools = createBrowserTools(fakeBroker());
  assert.deepEqual([...tools.keys()], [
    'browser_status', 'browser_tabs', 'browser_select_tab', 'browser_activate_tab',
    'browser_snapshot', 'browser_navigate', 'browser_click', 'browser_type',
    'browser_press', 'browser_scroll', 'browser_requests', 'browser_clear_requests',
  ]);
});

test('read-only tools are marked for Hermes approval and actions are writes', () => {
  const tools = createBrowserTools(fakeBroker());
  for (const name of ['browser_status', 'browser_tabs', 'browser_snapshot', 'browser_requests']) {
    assert.equal(tools.get(name).annotations.readOnlyHint, true);
  }
  for (const name of ['browser_select_tab', 'browser_activate_tab', 'browser_navigate', 'browser_click', 'browser_type', 'browser_press', 'browser_scroll', 'browser_clear_requests']) {
    assert.equal(tools.get(name).annotations.readOnlyHint, false);
  }
});

test('tab listing is available from the bridge status without requiring an active tab', async () => {
  const broker = fakeBroker();
  const tools = createBrowserTools(broker);
  assert.deepEqual(await tools.get('browser_tabs').handler(), []);
  assert.deepEqual(broker.calls, []);
});

test('agent can select an attached tab and activate it when asked', async () => {
  const broker = fakeBroker();
  const tools = createBrowserTools(broker);
  await tools.get('browser_select_tab').handler({ tab_id: 7 });
  await tools.get('browser_activate_tab').handler({ tab_id: 7 });
  assert.deepEqual(broker.calls, [
    { method: 'browser.select', params: { tab_id: 7 } },
    { method: 'browser.activate', params: { tab_id: 7 } },
  ]);
});

test('navigation tool rejects privileged schemes and forwards normalized web URLs', async () => {
  const broker = fakeBroker();
  const tools = createBrowserTools(broker);
  await assert.rejects(tools.get('browser_navigate').handler({ url: 'chrome://extensions' }), /http and https/i);
  await tools.get('browser_navigate').handler({ tab_id: 7, url: 'example.com/path' });
  assert.deepEqual(broker.calls.at(-1), {
    method: 'browser.navigate',
    params: { tab_id: 7, url: 'https://example.com/path' },
  });
});

test('request retrieval caps result count and filters by attached tab', async () => {
  const broker = fakeBroker();
  const tools = createBrowserTools(broker);
  await tools.get('browser_requests').handler({ tab_id: 7, limit: 5000 });
  assert.deepEqual(broker.calls[0], {
    method: 'browser.requests',
    params: { tab_id: 7, limit: 200 },
  });
  assert.equal(tools.has('browser_attach'), false, 'the extension action click is the only attach path');
});
