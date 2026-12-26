import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { createStorageToolDefinitions } from '../src/storage-tools.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

const destructiveAction = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
const base = { tab_id: z.number().int().positive().optional() };

const tab = { id: 1, attached: true, selected: true, url: 'https://app.example.test/path', title: 'T', target_id: 'TARGET-1' };
const inventory = [tab];

function makeDeps(overrides = {}) {
  const calls = { evaluate: [], cdp: [], sessionOpen: [] };
  const session = {
    sent: [],
    closed: false,
    async send(method, params, options) {
      this.sent.push({ method, params, options });
      return overrides.sessionResult ?? { usage: 128, quota: 1024, overrideActive: false };
    },
    close() { this.closed = true; },
  };
  const broker = {
    agentTabIds: new Set([1]),
    calls: [],
    status: () => ({ connected: true, attachedTabs: [{ id: 1 }] }),
    async request(method, params, timeoutMs, options) {
      this.calls.push({ method, params, timeoutMs, options });
      if (method === 'browser.tabs') return inventory;
      if (method === 'browser.evaluate') {
        calls.evaluate.push({ params, options });
        return overrides.evaluateResult ?? { result: {} };
      }
      return { ok: true };
    },
  };
  const deps = {
    base,
    destructiveAction,
    broker,
    fetchTabInventory: async () => inventory,
    resolveAttachedOperationTab: async () => ({ tabId: 1, tab }),
    findSelectedAttachedTab: (tabs) => tabs.find((entry) => entry.selected && entry.attached) ?? null,
    requireTargetId: (entry) => entry.target_id,
    resolveRemoteOrThrow: async () => ({ endpoint: 'ws://synthetic.invalid', token: 'synthetic' }),
    remoteCdpOptions: async () => ({ synthetic: true }),
    openSession: async (args) => { calls.sessionOpen.push(args); return session; },
    callCdp: async (method, params, options) => {
      calls.cdp.push({ method, params, options });
      return overrides.cdpResult ?? { usage: 64, quota: 512, overrideActive: true };
    },
    ...overrides.deps,
  };
  return { deps, calls, session, broker };
}

test('MAIN-01 storage server slice preserves the ordered schema and annotations', () => {
  const { deps } = makeDeps();
  const definitions = createStorageToolDefinitions(deps);
  assert.deepEqual(definitions.map(([name]) => name), ['browser_storage']);
  assert.equal(expectedTools.indexOf('browser_storage'), 73);
  const def = new Map(definitions).get('browser_storage');
  assert.equal(def.annotations, destructiveAction);
  const schema = def.inputSchema;
  assert.equal(schema.tab_id, base.tab_id, 'base spread identity');
  assert.equal(schema.action.safeParse('quota').success, true);
  assert.equal(schema.action.safeParse('bogus').success, false);
  assert.equal(schema.storage.safeParse('indexeddb').success, true);
  assert.equal(schema.storage.safeParse('bogus').success, false);
  assert.equal(schema.storage_types.safeParse('cookies').success, true);
  assert.equal(schema.storage_types.safeParse('bogus').success, false);
  assert.equal(schema.sw_action.safeParse('skip_waiting').success, true);
  assert.equal(schema.sw_action.safeParse('bogus').success, false);
  assert.equal(schema.confirm.safeParse(true).success, true);
  assert.equal(schema.confirm.safeParse(false).success, false);
  assert.equal(schema.limit.safeParse(0).success, false);
  assert.equal(schema.limit.safeParse(1001).success, false);
  assert.equal(schema.max_chars.safeParse(200001).success, false);
  assert.equal(schema.evict.safeParse('yes').success, false);
  assert.equal(schema.all.safeParse(false).success, false);
  assert.equal(schema.origin.safeParse('file:///etc').success, false);
  assert.equal(schema.origin.safeParse('https://app.example.test').success, true);
  assert.equal(schema.scope_url.safeParse('javascript:alert(1)').success, false);
});

test('MAIN-01 storage slice preserves handler branches with stubbed dependencies', async () => {
  // dry_run guard.
  {
    const { deps } = makeDeps();
    const def = new Map(createStorageToolDefinitions(deps)).get('browser_storage');
    await assert.rejects(() => def.handler({ action: 'quota', dry_run: true }), /dry_run supports clear\/set\/delete, cache eviction, or SW update\/unregister\/skip_waiting only\./);
  }
  // KV branch.
  {
    const { deps, broker } = makeDeps();
    const def = new Map(createStorageToolDefinitions(deps)).get('browser_storage');
    await assert.rejects(() => def.handler({ action: 'get', key: 'k' }), /KV actions require tab_id\./);
    await assert.rejects(() => def.handler({ action: 'set', tab_id: 1, key: 'k', value: 'v' }), /action set requires confirm: true\./);
    await assert.rejects(
      () => def.handler({ action: 'get', tab_id: 1, key: 'k', origin: 'https://other.example' }),
      /does not match the attached tab origin/,
      'cross-origin KV is rejected by the origin scope policy',
    );
    await def.handler({ action: 'get', tab_id: 1, storage: 'local_storage', key: 'k' });
    const call = broker.calls.find((entry) => entry.method === 'browser.storage_kv');
    assert.deepEqual(call.params, {
      tab_id: 1, action: 'get', storage: 'local_storage', store: undefined, key: 'k', value: undefined,
      limit: undefined, max_chars: undefined, redact: true, confirm: undefined,
    });
  }
  // clear branch: confirm guard, session path, browser-level CDP path, origin guard.
  {
    const { deps, session, calls } = makeDeps();
    const def = new Map(createStorageToolDefinitions(deps)).get('browser_storage');
    await assert.rejects(() => def.handler({ action: 'clear' }), /action clear is destructive and requires confirm: true\./);
    // Direct factory calls receive raw args (no zod defaults applied — characterized
    // pre-existing behavior), so storage_types is passed explicitly here.
    const cleared = await def.handler({ action: 'clear', confirm: true, storage_types: 'all' });
    assert.deepEqual(cleared, { origin: 'https://app.example.test', cleared: true, storage_types: 'all' });
    assert.deepEqual(session.sent[0].method, 'Storage.clearDataForOrigin');
    assert.deepEqual(session.sent[0].params, { origin: 'https://app.example.test', storageTypes: 'all' });
    assert.deepEqual(session.sent[0].options, { signal: null });
    assert.equal(session.closed, true, 'the CDP session is always closed');
    assert.deepEqual(calls.sessionOpen[0], {
      targetId: 'TARGET-1',
      config: { endpoint: 'ws://synthetic.invalid', token: 'synthetic' },
      signal: null,
    }, 'openSession receives the exact targetId/config/signal triple');

    const browserLevel = makeDeps({ deps: { findSelectedAttachedTab: () => null } });
    const browserDef = new Map(createStorageToolDefinitions(browserLevel.deps)).get('browser_storage');
    const clearedBrowser = await browserDef.handler({ action: 'clear', origin: 'https://cdn.example', storage_types: 'cookies', confirm: true });
    assert.deepEqual(clearedBrowser, { origin: 'https://cdn.example', cleared: true, storage_types: 'cookies' });
    assert.deepEqual(browserLevel.calls.cdp[0], {
      method: 'Storage.clearDataForOrigin',
      params: { origin: 'https://cdn.example', storageTypes: 'cookies' },
      options: { synthetic: true },
    });
    assert.equal(browserLevel.calls.sessionOpen.length, 0, 'the browser-level CDP path opens no session');

    const noOrigin = makeDeps({ deps: { findSelectedAttachedTab: () => null } });
    const noOriginDef = new Map(createStorageToolDefinitions(noOrigin.deps)).get('browser_storage');
    await assert.rejects(() => noOriginDef.handler({ action: 'clear', confirm: true }), /clear requires origin or a tab on an http\(s\) origin\./);
    await assert.rejects(() => noOriginDef.handler({ action: 'quota' }), /requires origin or a tab on an http\(s\) origin\./);
  }
  // quota branch: session path and browser-level CDP path.
  {
    const { deps, session, calls } = makeDeps();
    const def = new Map(createStorageToolDefinitions(deps)).get('browser_storage');
    const quota = await def.handler({ action: 'quota' });
    assert.deepEqual(quota, { origin: 'https://app.example.test', usage_bytes: 128, quota_bytes: 1024, override_active: false });
    assert.deepEqual(session.sent[0].params, { origin: 'https://app.example.test' });
    assert.equal(session.sent[0].method, 'Storage.getUsageAndQuota');
    assert.deepEqual(session.sent[0].options, { signal: null });
    assert.deepEqual(calls.sessionOpen[0], {
      targetId: 'TARGET-1',
      config: { endpoint: 'ws://synthetic.invalid', token: 'synthetic' },
      signal: null,
    }, 'openSession receives the exact targetId/config/signal triple');

    const browserLevel = makeDeps({ deps: { findSelectedAttachedTab: () => null } });
    const browserDef = new Map(createStorageToolDefinitions(browserLevel.deps)).get('browser_storage');
    const quotaBrowser = await browserDef.handler({ action: 'quota', origin: 'https://cdn.example' });
    assert.deepEqual(quotaBrowser, { origin: 'https://cdn.example', usage_bytes: 64, quota_bytes: 512, override_active: true });
    assert.deepEqual(browserLevel.calls.cdp[0], {
      method: 'Storage.getUsageAndQuota',
      params: { origin: 'https://cdn.example' },
      options: { synthetic: true },
    });
    assert.equal(browserLevel.calls.sessionOpen.length, 0, 'the browser-level CDP path opens no session');
  }
  // caches and service_workers branches (in-page scripts via browser.evaluate).
  {
    const noTab = makeDeps({ deps: { findSelectedAttachedTab: () => null } });
    const noTabDef = new Map(createStorageToolDefinitions(noTab.deps)).get('browser_storage');
    await assert.rejects(() => noTabDef.handler({ action: 'caches', origin: 'https://app.example.test' }), /caches requires a tab\./);
    await assert.rejects(() => noTabDef.handler({ action: 'service_workers', origin: 'https://app.example.test' }), /service_workers requires a tab\./);

    const { deps, broker, calls } = makeDeps({ evaluateResult: { result: { caches: ['a', 'b'] } } });
    const def = new Map(createStorageToolDefinitions(deps)).get('browser_storage');
    const caches = await def.handler({ action: 'caches' });
    assert.deepEqual(caches, { origin: 'https://app.example.test', caches: ['a', 'b'] });
    assert.equal(calls.evaluate.length, 1);
    assert.equal(calls.evaluate[0].params.tab_id, 1);
    assert.match(calls.evaluate[0].params.script, /caches\.keys\(\)/);

    const evictEmpty = makeDeps({ evaluateResult: { result: { caches: [], evicted: [] } } });
    const evictEmptyDef = new Map(createStorageToolDefinitions(evictEmpty.deps)).get('browser_storage');
    await assert.rejects(() => evictEmptyDef.handler({ action: 'caches', evict: true, cache_name: 'old' }), /No cache matched the eviction request\./);

    const evict = makeDeps({ evaluateResult: { result: { caches: ['remaining'], evicted: ['old'] } } });
    const evictDef = new Map(createStorageToolDefinitions(evict.deps)).get('browser_storage');
    const evicted = await evictDef.handler({ action: 'caches', evict: true, cache_name: 'old', confirm: true });
    assert.deepEqual(evicted, { origin: 'https://app.example.test', evicted: ['old'], remaining: ['remaining'] });
    assert.match(evict.calls.evaluate[0].params.script, /caches\.delete/);

    const sw = makeDeps({ evaluateResult: { result: { registrations: [{ scope: 'https://app.example.test/' }] } } });
    const swDef = new Map(createStorageToolDefinitions(sw.deps)).get('browser_storage');
    await assert.rejects(() => swDef.handler({ action: 'service_workers', sw_action: 'unregister' }), /SW unregister\/skip_waiting is destructive and requires confirm: true\./);
    await assert.rejects(() => swDef.handler({ action: 'service_workers', sw_action: 'unregister', confirm: true }), /service_workers control requires scope_url\./);
    const listed = await swDef.handler({ action: 'service_workers' });
    assert.deepEqual(listed, { origin: 'https://app.example.test', service_workers: [{ scope: 'https://app.example.test/' }] });
    assert.match(sw.calls.evaluate[0].params.script, /navigator\.serviceWorker\.getRegistrations\(\)/);
    assert.ok(broker.calls.some((entry) => entry.method === 'browser.evaluate'));
  }
});

test('MAIN-01 storage composition preserves 107 slots, characterized gates, and exact signals', async (t) => {
  const inventory = [tab];
  const broker = {
    agentTabIds: new Set([1]),
    calls: [],
    status: () => ({ connected: true, attachedTabs: [{ id: 1 }] }),
    async request(method, params, timeoutMs, options) {
      this.calls.push({ method, params, timeoutMs, options });
      if (method === 'browser.tabs') return inventory;
      if (method === 'browser.evaluate') return { result: { caches: ['a'] } };
      return { ok: true };
    },
  };
  const iso = registerIsolation(t, { prefix: 'hermes-main01-storage-server-' });
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
  await tools.ready;
  assert.equal(tools.size, 107);
  assert.deepEqual([...tools.keys()], expectedTools);
  assert.deepEqual([...tools.keys()].slice(73, 74), ['browser_storage']);

  const methodCalls = () => broker.calls.filter((entry) => entry.method !== 'browser.tabs');
  const before = methodCalls().length;
  await assert.rejects(
    tools.get('browser_storage').handler({ action: 'set', tab_id: 1, key: 'k', value: 'v' }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  await assert.rejects(
    tools.get('browser_storage').handler({ action: 'clear' }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  assert.equal(methodCalls().length, before, 'ungated writes never reach the broker methods');

  // Characterized with this synthetic broker (no active CDP remote configured).
  await assert.rejects(
    tools.get('browser_storage').handler({ action: 'quota' }),
    (error) => error?.code === 'CDP_REMOTE_NOT_ACTIVE',
  );

  const get = await tools.get('browser_storage').handler({ action: 'get', tab_id: 1, key: 'k' });
  assert.deepEqual(get, { ok: true });
  const caches = await tools.get('browser_storage').handler({ action: 'caches' });
  assert.deepEqual(caches, { origin: 'https://app.example.test/path'.replace('/path', ''), caches: ['a'] });

  const controller = new AbortController();
  await tools.get('browser_storage').handler({ action: 'get', tab_id: 1, key: 'k' }, { signal: controller.signal });
  await tools.get('browser_storage').handler({ action: 'set', tab_id: 1, key: 'k', value: 'v', confirm: true }, { signal: controller.signal });
  for (const method of ['browser.storage_kv']) {
    const signed = broker.calls.filter((entry) => entry.method === method && entry.options?.signal === controller.signal);
    assert.equal(signed.length, 2, `${method} receives the exact caller signal on both confirmed calls`);
  }
});
