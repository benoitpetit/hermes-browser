import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { createNetworkInterceptToolDefinitions } from '../src/network-intercept-tools.mjs';
import { createCookieToolDefinitions } from '../src/cookie-tools.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const browserAction = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const destructiveAction = { ...browserAction, destructiveHint: true };
const base = { tab_id: z.number().int().positive().optional() };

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

const attachedInventory = [{ id: 1, attached: true, selected: true, url: 'https://app.example.test/', title: 'T', target_id: 'TARGET-1' }];
const stubFetchTabInventory = async () => attachedInventory;
const stubResolveAttachedOperationTab = async (method, params = {}, inventory = attachedInventory) => ({ tabId: 1, tab: inventory[0] });

function attachedBroker(respond) {
  const broker = fakeBroker(respond);
  broker.agentTabIds = new Set([1]);
  broker.status = () => ({ connected: true, attachedTabs: [{ id: 1 }] });
  const original = broker.request.bind(broker);
  broker.request = async (method, params, timeoutMs, options) => {
    if (method === 'browser.tabs') {
      broker.calls.push({ method, params, timeoutMs, options });
      return attachedInventory;
    }
    return original(method, params, timeoutMs, options);
  };
  return broker;
}

test('MAIN-01 policy server slice preserves ordered schemas, annotations, and forwarding', async () => {
  const broker = fakeBroker();
  const niDefs = createNetworkInterceptToolDefinitions({ base, browserAction, broker });
  assert.deepEqual(niDefs.map(([name]) => name), ['browser_network_intercept']);
  assert.equal(expectedTools.indexOf('browser_network_intercept'), 72);
  const ni = new Map(niDefs).get('browser_network_intercept');
  assert.equal(ni.annotations, browserAction);
  // inputSchema is a raw shape object whose values are zod schemas (the wrapper
  // normalizes shapes); assert the shape values and the base spread identity.
  assert.equal(ni.inputSchema.tab_id, base.tab_id, 'the base spread keeps the tab_id schema identity');
  assert.equal(ni.inputSchema.action.safeParse('status').success, true);
  assert.equal(ni.inputSchema.action.safeParse('unknown').success, false);
  assert.equal(ni.inputSchema.limit.safeParse(0).success, false);
  assert.equal(ni.inputSchema.limit.safeParse(501).success, false);
  assert.equal(ni.inputSchema.rules.safeParse([]).success, false);
  assert.equal(ni.inputSchema.rules.safeParse(new Array(21).fill({ action: 'block' })).success, false);
  assert.equal(ni.inputSchema.rules.safeParse([{ action: 'block', url_contains: 'x' }]).success, true);
  const niArgs = { tab_id: 1, action: 'status' };
  await ni.handler(niArgs);
  assert.equal(broker.calls.at(-1).method, 'browser.network_intercept');
  assert.equal(broker.calls.at(-1).params, niArgs, 'network_intercept forwards the exact args object');

  const cookieDefs = createCookieToolDefinitions({
    base, readOnly, browserAction, destructiveAction, broker,
    fetchTabInventory: stubFetchTabInventory,
    resolveAttachedOperationTab: stubResolveAttachedOperationTab,
  });
  const names = ['browser_cookies_list', 'browser_cookies_set', 'browser_cookies_clear'];
  assert.deepEqual(cookieDefs.map(([name]) => name), names);
  assert.deepEqual(names.map((name) => expectedTools.indexOf(name)), [74, 75, 76]);
  const byName = new Map(cookieDefs);
  assert.equal(byName.get('browser_cookies_list').annotations, readOnly);
  assert.equal(byName.get('browser_cookies_set').annotations, browserAction);
  assert.equal(byName.get('browser_cookies_clear').annotations, destructiveAction);

  const listSchema = byName.get('browser_cookies_list').inputSchema;
  assert.equal(listSchema.tab_id, base.tab_id);
  assert.equal(listSchema.domain.safeParse('x'.repeat(256)).success, false);
  assert.equal(listSchema.redact.safeParse('yes').success, false);
  assert.equal(listSchema.redact.safeParse(false).success, true);

  const setSchema = byName.get('browser_cookies_set').inputSchema;
  assert.equal(setSchema.cookie.safeParse({ name: 'c' }).success, true);
  assert.equal(setSchema.cookie.safeParse({}).success, false, 'cookie.name is required');
  assert.equal(setSchema.confirm.safeParse(false).success, false, 'confirm must be the literal true when provided');
  assert.equal(setSchema.confirm.safeParse(true).success, true);
  assert.equal(setSchema.cookie.safeParse({ name: 'c', sameSite: 'bad' }).success, false);

  const clearSchema = byName.get('browser_cookies_clear').inputSchema;
  assert.equal(clearSchema.all.safeParse(true).success, true);
  assert.equal(clearSchema.all.safeParse(false).success, false);
  assert.equal(clearSchema.origin.safeParse('file:///etc').success, false, 'origin is HTTP(S)-only');
  assert.equal(clearSchema.origin.safeParse('https://app.example.test').success, true);
  assert.equal(clearSchema.domain.safeParse('').success, false);

  await byName.get('browser_cookies_list').handler({ tab_id: 1 });
  assert.deepEqual(broker.calls.at(-1).params, { tab_id: 1, redact: true }, 'list defaults redact to true');
  await byName.get('browser_cookies_list').handler({ tab_id: 1, redact: false });
  assert.deepEqual(broker.calls.at(-1).params, { tab_id: 1, redact: false });

  await byName.get('browser_cookies_set').handler({ tab_id: 1, cookie: { name: 'c', value: 'v' }, confirm: true });
  assert.deepEqual(broker.calls.at(-1).params, { tab_id: 1, cookie: { name: 'c', value: 'v' }, confirm: true });

  await assert.rejects(
    () => byName.get('browser_cookies_set').handler({ tab_id: 1, cookie: { name: 'c', domain: 'other.example' }, confirm: false }),
    /cross-origin cookie writes require confirm: true/,
    'the handler enforces the cookie scope policy directly (defense in depth behind the wrapper gate)',
  );
  await assert.rejects(
    () => byName.get('browser_cookies_clear').handler({ tab_id: 1, all: true, confirm: false }),
    /profile-wide clear \(all: true\) is destructive and requires confirm: true/,
  );
  await byName.get('browser_cookies_clear').handler({ tab_id: 1, all: true, confirm: true });
  assert.deepEqual(broker.calls.at(-1).params, { tab_id: 1, all: true, origin: undefined, domain: undefined, confirm: true });
});

test('MAIN-01 policy composition preserves 107 slots, SEC-13 gates, and exact signals', async (t) => {
  const broker = attachedBroker(() => ({ ok: true }));
  const iso = registerIsolation(t, { prefix: 'hermes-main01-policy-server-' });
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
  await tools.ready;
  assert.equal(tools.size, 107);
  assert.deepEqual([...tools.keys()], expectedTools);
  assert.deepEqual([...tools.keys()].slice(72, 73), ['browser_network_intercept']);
  assert.deepEqual([...tools.keys()].slice(74, 77), ['browser_cookies_list', 'browser_cookies_set', 'browser_cookies_clear']);

  const methodCalls = () => broker.calls.filter((entry) => entry.method !== 'browser.tabs');
  const before = methodCalls().length;
  await assert.rejects(
    tools.get('browser_network_intercept').handler({ tab_id: 1, action: 'set', rules: [{ action: 'block', url_contains: 'x' }] }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  await assert.rejects(
    tools.get('browser_cookies_set').handler({ tab_id: 1, cookie: { name: 'c', value: 'v' } }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  await assert.rejects(
    tools.get('browser_cookies_clear').handler({ tab_id: 1, all: true }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  assert.equal(methodCalls().length, before, 'ungated calls never reach the broker methods');
  const plan = await tools.get('browser_cookies_clear').handler({ tab_id: 1, all: true, dry_run: true });
  assert.equal(plan.dry_run, true);
  assert.equal(plan.confirm_required, true);
  assert.equal(methodCalls().length, before, 'dry-run never reaches the broker methods');

  await tools.get('browser_network_intercept').handler({ tab_id: 1, action: 'status' });
  await tools.get('browser_cookies_list').handler({ tab_id: 1 });
  assert.equal(methodCalls().length, before + 2, 'read-only status/list are ungated');

  // Characterized pre-existing behavior: createBrowserTools forwards RAW args
  // and does not parse/validate inputs against inputSchema (no zod defaults
  // applied, confirm not stripped — also observed in the PDF slice). Input
  // validation lives at the MCP server layer against the exported schemas;
  // the shape values themselves are asserted directly in the factory test above.
  // The invalid-action call is therefore forwarded like any other args object.
  const beforeInvalid = methodCalls().length;
  await tools.get('browser_network_intercept').handler({ tab_id: 1, action: 'unknown', confirm: true });
  const forwardedInvalid = broker.calls.find((entry) => entry.method === 'browser.network_intercept' && entry.params?.action === 'unknown');
  assert.ok(forwardedInvalid, 'raw args forwarding is preserved for any action value');
  assert.equal(methodCalls().length, beforeInvalid + 1);

  const controller = new AbortController();
  await tools.get('browser_network_intercept').handler({ tab_id: 1, action: 'set', rules: [{ action: 'block', url_contains: 'x' }], confirm: true }, { signal: controller.signal });
  await tools.get('browser_cookies_set').handler({ tab_id: 1, cookie: { name: 'c', value: 'v' }, confirm: true }, { signal: controller.signal });
  await tools.get('browser_cookies_clear').handler({ tab_id: 1, all: true, confirm: true }, { signal: controller.signal });
  for (const method of ['browser.network_intercept', 'browser.cookies_set', 'browser.cookies_clear']) {
    const call = broker.calls.find((entry) => entry.method === method && entry.options?.signal === controller.signal);
    assert.ok(call, `${method} reached the synthetic broker carrying the exact caller signal`);
  }
  const setCall = broker.calls.find((entry) => entry.method === 'browser.cookies_set');
  assert.deepEqual(setCall.params, { tab_id: 1, cookie: { name: 'c', value: 'v' }, confirm: true });
  const clearCall = broker.calls.find((entry) => entry.method === 'browser.cookies_clear');
  assert.deepEqual(clearCall.params, { tab_id: 1, all: true, origin: undefined, domain: undefined, confirm: true });
});
