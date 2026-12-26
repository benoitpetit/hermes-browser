import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { createPermissionToolDefinitions } from '../src/permission-tools.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

const browserAction = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const destructiveAction = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
const origin = 'https://example.test';

function fakeBroker() {
  return {
    agentTabIds: new Set(),
    calls: [],
    status: () => ({ connected: false, attachedTabs: [] }),
    async request(method, params) {
      this.calls.push({ method, params });
      if (method === 'browser.tabs') return [];
      return { method, params };
    },
  };
}

function directFixture() {
  const cdpCalls = [];
  const signalCalls = [];
  let response = {};
  const resolvedOptions = { endpoint: 'http://127.0.0.1:4001', credential: 'synthetic' };
  const definitions = createPermissionToolDefinitions({
    browserAction,
    destructiveAction,
    remoteCdpOptions: async (signal = null) => {
      signalCalls.push(signal);
      return { ...resolvedOptions, ...(signal ? { signal } : {}) };
    },
    callCdp: async (method, params, options) => {
      cdpCalls.push({ method, params, options });
      return response;
    },
  });
  return {
    definitions,
    cdpCalls,
    signalCalls,
    setResponse(value) { response = value; },
  };
}

function registryFixture(t, cdpCalls) {
  const iso = registerIsolation(t, { prefix: 'hermes-main01-permissions-' });
  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions({
    audit: false,
    remoteConfig: { endpoint: 'http://127.0.0.1:4001', credential: 'ab'.repeat(32), tokenFile: null },
    callBrowserCdp: async (method, params, options) => {
      cdpCalls.push({ method, params, options });
      return {};
    },
  })));
  return tools;
}

test('MAIN-01 permission server slice preserves ordered schemas, CDP mapping, and result spread', async () => {
  const f = directFixture();
  const [setDefinition, clearDefinition] = f.definitions;
  assert.deepEqual(f.definitions.map(([name]) => name), ['browser_set_permission', 'browser_clear_permissions']);
  assert.deepEqual(f.definitions.map(([name]) => name), expectedTools.slice(64, 66));
  assert.equal(expectedTools.indexOf('browser_set_permission'), 64);
  assert.equal(expectedTools.indexOf('browser_clear_permissions'), 65);
  assert.equal(setDefinition[1].annotations, browserAction);
  assert.equal(clearDefinition[1].annotations, destructiveAction);

  const setSchema = z.object(setDefinition[1].inputSchema);
  assert.equal(setSchema.parse({ origin, permission: 'geolocation' }).setting, 'grant');
  assert.equal(setSchema.safeParse({ origin, permission: 'geolocation', setting: 'grant' }).success, true);
  assert.equal(setSchema.safeParse({ origin, permission: 'not-a-permission' }).success, false);
  assert.equal(setSchema.safeParse({ origin: 'not-a-url', permission: 'geolocation' }).success, false);
  assert.equal(setSchema.safeParse({ origin, permission: 'geolocation', setting: 'invalid' }).success, false);
  const clearSchema = z.object(clearDefinition[1].inputSchema);
  assert.equal(clearSchema.safeParse({ origin, permission: 'x'.repeat(80) }).success, true);
  assert.equal(clearSchema.safeParse({ origin, permission: 'x'.repeat(81) }).success, false);
  assert.equal(clearSchema.safeParse({}).success, false);

  const controller = new AbortController();
  f.setResponse({ cdp_field: 'preserved' });
  const granted = await setDefinition[1].handler(
    { origin, permission: 'geolocation', setting: 'grant' },
    { signal: controller.signal },
  );
  assert.equal(f.signalCalls[0], controller.signal);
  assert.deepEqual(f.cdpCalls[0].method, 'Browser.setPermission');
  assert.deepEqual(f.cdpCalls[0].params, {
    origin,
    permission: { name: 'geolocation' },
    setting: 'granted',
  });
  assert.equal(f.cdpCalls[0].options.signal, controller.signal);
  assert.deepEqual(granted, {
    ok: true,
    origin,
    permission: 'geolocation',
    setting: 'grant',
    cdp_field: 'preserved',
  });

  for (const [setting, cdpSetting] of [['deny', 'denied'], ['prompt', 'prompt']]) {
    await setDefinition[1].handler({ origin, permission: 'geolocation', setting });
    assert.equal(f.cdpCalls.at(-1).params.setting, cdpSetting);
  }

  f.setResponse({ ok: false, origin: 'https://override.test', permission: 'override', setting: 'prompt', cdp_field: 7 });
  const overridden = await setDefinition[1].handler({ origin, permission: 'geolocation', setting: 'grant' });
  assert.deepEqual(overridden, {
    ok: false,
    origin: 'https://override.test',
    permission: 'override',
    setting: 'prompt',
    cdp_field: 7,
  });
});

test('MAIN-01 clear-permissions slice preserves both CDP branches and result spread', async () => {
  const f = directFixture();
  const clear = f.definitions[1][1];
  const controller = new AbortController();
  f.setResponse({ cdp_field: 'preserved' });

  const one = await clear.handler(
    { origin, permission: 'geolocation' },
    { signal: controller.signal },
  );
  assert.equal(f.signalCalls[0], controller.signal);
  assert.deepEqual(f.cdpCalls[0], {
    method: 'Browser.setPermission',
    params: { origin, permission: { name: 'geolocation' }, setting: 'prompt' },
    options: f.cdpCalls[0].options,
  });
  assert.equal(f.cdpCalls[0].options.signal, controller.signal);
  assert.deepEqual(one, {
    ok: true,
    origin,
    permission: 'geolocation',
    cleared: true,
    cdp_field: 'preserved',
  });

  const all = await clear.handler({ origin });
  assert.deepEqual(f.cdpCalls[1].method, 'Browser.resetPermissions');
  assert.deepEqual(f.cdpCalls[1].params, {});
  assert.deepEqual(all, {
    ok: true,
    origin,
    permission: null,
    cleared: true,
    cdp_field: 'preserved',
  });

  f.setResponse({ ok: false, cleared: false, permission: 'override' });
  const overridden = await clear.handler({ origin });
  assert.deepEqual(overridden, {
    ok: false,
    origin,
    permission: 'override',
    cleared: false,
  });
});

test('MAIN-01 permission composition preserves all 107 slots and SEC-13 gates', async (t) => {
  const cdpCalls = [];
  const tools = registryFixture(t, cdpCalls);
  await tools.ready;
  assert.equal(tools.size, 107);
  assert.deepEqual([...tools.keys()], expectedTools);
  assert.deepEqual([...tools.keys()].slice(64, 66), ['browser_set_permission', 'browser_clear_permissions']);

  const setArgs = { origin, permission: 'geolocation', setting: 'grant' };
  await assert.rejects(
    tools.get('browser_set_permission').handler(setArgs),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  assert.equal(cdpCalls.length, 0);
  const setPlan = await tools.get('browser_set_permission').handler({ ...setArgs, dry_run: true });
  assert.equal(setPlan.dry_run, true);
  assert.equal(setPlan.confirm_required, true);
  const clearPlan = await tools.get('browser_clear_permissions').handler({ origin, dry_run: true });
  assert.equal(clearPlan.dry_run, true);
  assert.equal(clearPlan.confirm_required, true);
  assert.equal(cdpCalls.length, 0);

  await tools.get('browser_set_permission').handler({ ...setArgs, confirm: true });
  await tools.get('browser_clear_permissions').handler({ origin, confirm: true });
  assert.deepEqual(cdpCalls.map((call) => call.method), ['Browser.setPermission', 'Browser.resetPermissions']);
});

test('MAIN-01 permission CDP calls preserve the exact caller AbortSignal', async (t) => {
  const cdpCalls = [];
  const tools = registryFixture(t, cdpCalls);
  await tools.ready;
  const controller = new AbortController();

  await tools.get('browser_set_permission').handler(
    { origin, permission: 'geolocation', setting: 'grant', confirm: true },
    { signal: controller.signal },
  );
  await tools.get('browser_clear_permissions').handler(
    { origin, confirm: true },
    { signal: controller.signal },
  );

  assert.equal(cdpCalls.length, 2);
  assert.ok(cdpCalls.every((call) => call.options?.signal === controller.signal));
});
