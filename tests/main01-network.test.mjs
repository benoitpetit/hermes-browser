import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { createNetworkToolDefinitions } from '../src/network-tools.mjs';
import { createNetworkConditionsHandler } from '../extension/network-conditions.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';
import { EXTENSION_ALLOWLIST } from '../scripts/release-allowlists.mjs';
import { registerIsolation } from './test-isolation.mjs';
import { loadBackground } from './extension-background-harness.mjs';

const base = {
  tab_id: z.number().int().positive().optional(),
  foreground: z.boolean().optional().default(false),
};
const browserAction = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

function fakeBroker(tabs = []) {
  return {
    agentTabIds: new Set(),
    calls: [],
    status: () => ({ connected: false, attachedTabs: [] }),
    async request(method, params) {
      this.calls.push({ method, params });
      if (method === 'browser.tabs') return tabs;
      return { method, params };
    },
  };
}

test('MAIN-01 network server slice preserves ordered definitions, schemas, and forwarding', async () => {
  const broker = fakeBroker();
  const definitions = createNetworkToolDefinitions({ base, browserAction, broker });
  assert.deepEqual(definitions.map(([name]) => name), ['browser_network_conditions', 'browser_clear_network_conditions']);
  assert.deepEqual(definitions.map(([name]) => name), expectedTools.slice(68, 70));
  assert.equal(expectedTools.indexOf('browser_network_conditions'), 68);
  assert.equal(expectedTools.indexOf('browser_clear_network_conditions'), 69);
  assert.equal(definitions[0][1].annotations, browserAction);
  assert.equal(definitions[1][1].annotations, browserAction);

  const schema = z.object(definitions[0][1].inputSchema);
  const defaults = schema.parse({ tab_id: 7 });
  assert.equal(defaults.offline, false);
  assert.equal(defaults.latency_ms, 0);
  assert.equal(defaults.download_throughput_bps, -1);
  assert.equal(defaults.upload_throughput_bps, -1);
  assert.equal(defaults.foreground, false);
  assert.equal(schema.safeParse({ tab_id: 7, latency_ms: 120000 }).success, true);
  assert.equal(schema.safeParse({ tab_id: 7, latency_ms: 120001 }).success, false);
  assert.equal(schema.safeParse({ tab_id: 7, download_throughput_bps: -2 }).success, false);
  assert.equal(schema.safeParse({ tab_id: 7, upload_throughput_bps: 100000001 }).success, false);

  const args = { tab_id: 7, offline: true, latency_ms: 25, download_throughput_bps: 1000, upload_throughput_bps: 2000 };
  const setResult = await definitions[0][1].handler(args);
  assert.deepEqual(broker.calls.at(-1), { method: 'browser.network_conditions', params: args });
  assert.deepEqual(setResult, { method: 'browser.network_conditions', params: args });
  const clearArgs = { tab_id: 7 };
  await definitions[1][1].handler(clearArgs);
  assert.deepEqual(broker.calls.at(-1), { method: 'browser.clear_network_conditions', params: clearArgs });
});

test('MAIN-01 network MV3 handler preserves clamping, result spread order, and clear semantics', async () => {
  const calls = [];
  let response = {};
  const handler = createNetworkConditionsHandler({
    sendCommand: async (tabId, method, params) => {
      calls.push({ tabId, method, params });
      return response;
    },
  });

  const result = await handler.setConditions(7, {
    offline: 1,
    latency_ms: 150000,
    download_throughput_bps: -9,
    upload_throughput_bps: 100000001,
  });
  const expectedConditions = {
    offline: true,
    latency: 120000,
    downloadThroughput: -1,
    uploadThroughput: 100000000,
  };
  assert.deepEqual(calls.at(-1), { tabId: 7, method: 'Network.emulateNetworkConditions', params: expectedConditions });
  assert.deepEqual(result, {
    tab_id: 7,
    offline: true,
    latency_ms: 120000,
    download_throughput_bps: -1,
    upload_throughput_bps: 100000000,
  });

  response = { tab_id: 999, latency_ms: 99, cdp_field: 'preserved' };
  const overridden = await handler.setConditions(7, { latency_ms: 10 });
  assert.equal(overridden.tab_id, 999, 'the CDP result spread must remain last');
  assert.equal(overridden.latency_ms, 99, 'the CDP result must retain its existing override behavior');
  assert.equal(overridden.cdp_field, 'preserved');

  response = { cleared: false, ignored: true };
  const cleared = await handler.clearConditions(7);
  assert.deepEqual(cleared, { tab_id: 7, cleared: true });
  assert.deepEqual(calls.at(-1), {
    tabId: 7,
    method: 'Network.emulateNetworkConditions',
    params: { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
  });
});

test('MAIN-01 real extension dispatch uses the extracted network handler', async () => {
  const env = await loadBackground({ tabs: [{ id: 1, url: 'https://app.example.test/', title: 'Synthetic' }] });
  await env.request('browser.select', { tab_id: 1, confirm: true });
  const set = await env.request('browser.network_conditions', {
    tab_id: 1,
    offline: true,
    latency_ms: 150000,
    download_throughput_bps: -9,
    upload_throughput_bps: 100000001,
  });
  assert.equal(set.offline, true);
  assert.equal(set.latency_ms, 120000);
  assert.equal(set.download_throughput_bps, -1);
  assert.equal(set.upload_throughput_bps, 100000000);
  const cleared = await env.request('browser.clear_network_conditions', { tab_id: 1 });
  assert.deepEqual(cleared, { tab_id: 1, cleared: true });
  const commands = env.state.commands.filter((command) => command.method === 'Network.emulateNetworkConditions');
  assert.deepEqual(commands.map((command) => command.params), [
    { offline: true, latency: 120000, downloadThroughput: -1, uploadThroughput: 100000000 },
    { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
  ]);
});

test('MAIN-01 network composition preserves all 107 slots and SEC-09 attach preflight', async (t) => {
  const broker = fakeBroker([
    { id: 7, attached: true, selected: true, url: 'https://app.example.test/', title: 'App', target_id: 'TARGET-7' },
    { id: 9, attached: false, selected: false, url: 'https://other.example.test/', title: 'Other', target_id: 'TARGET-9' },
  ]);
  const iso = registerIsolation(t, { prefix: 'hermes-main01-network-' });
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
  await tools.ready;
  assert.equal(tools.size, 107);
  assert.deepEqual([...tools.keys()], expectedTools);
  assert.deepEqual([...tools.keys()].slice(68, 70), ['browser_network_conditions', 'browser_clear_network_conditions']);

  await tools.get('browser_network_conditions').handler({ tab_id: 7, offline: true });
  assert.equal(broker.calls.at(-1).method, 'browser.network_conditions');
  await tools.get('browser_clear_network_conditions').handler({ tab_id: 7 });
  assert.equal(broker.calls.at(-1).method, 'browser.clear_network_conditions');
  const networkCallCount = () => broker.calls.filter((call) => call.method === 'browser.network_conditions').length;
  const callCount = networkCallCount();
  await assert.rejects(
    tools.get('browser_network_conditions').handler({ tab_id: 9, offline: true }),
    (error) => error?.code === 'TAB_ATTACH_REQUIRED' && error?.details?.method === 'browser.network_conditions',
  );
  assert.equal(networkCallCount(), callCount, 'an unattached network operation must not reach the broker; inventory preflight reads remain allowed');
});

test('MAIN-01 network broker calls preserve the caller AbortSignal', async (t) => {
  const calls = [];
  const tab = { id: 7, attached: true, selected: true, url: 'https://app.example.test/', title: 'App', target_id: 'TARGET-7' };
  const broker = {
    agentTabIds: new Set(),
    status: () => ({ connected: false, attachedTabs: [] }),
    request(method, params, timeoutMs, options) {
      calls.push({ method, params, timeoutMs, options });
      if (method === 'browser.tabs') return Promise.resolve([tab]);
      return Promise.resolve({ method, params });
    },
  };
  const iso = registerIsolation(t, { prefix: 'hermes-main01-network-signal-' });
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
  await tools.ready;
  const controller = new AbortController();

  await tools.get('browser_network_conditions').handler({ tab_id: 7, offline: true }, { signal: controller.signal });
  await tools.get('browser_clear_network_conditions').handler({ tab_id: 7 }, { signal: controller.signal });

  for (const method of ['browser.network_conditions', 'browser.clear_network_conditions']) {
    const call = calls.find((entry) => entry.method === method);
    assert.ok(call, `${method} reached the synthetic broker`);
    assert.equal(call.options?.signal, controller.signal, `${method} receives the exact caller signal`);
  }
  assert.equal(calls.filter((entry) => entry.method === 'browser.tabs').length > 0, true);
  assert.ok(calls.filter((entry) => entry.method === 'browser.tabs')
    .every((entry) => entry.options?.signal === controller.signal), 'network inventory preflights carry the same signal');
});

test('MAIN-01 network extension module is an explicit release input', () => {
  assert.equal(EXTENSION_ALLOWLIST.includes('network-conditions.mjs'), true);
});
