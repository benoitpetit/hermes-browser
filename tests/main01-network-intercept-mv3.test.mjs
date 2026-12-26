import assert from 'node:assert/strict';
import test from 'node:test';
import { createNetworkInterceptHandler } from '../extension/network-intercept.mjs';
import { EXTENSION_ALLOWLIST } from '../scripts/release-allowlists.mjs';
import { loadBackground } from './extension-background-harness.mjs';

const METHOD = 'browser.network_intercept';

function directFixture(overrides = {}) {
  const calls = {
    resolveRoutedTabId: [],
    requireAttached: [],
    redactWsEvent: [],
    normalizeInterceptRule: [],
    enableFetchInterception: [],
    disableFetchInterception: [],
    installWsInterceptor: [],
    uninstallWsInterceptor: [],
  };
  const wsIntercepts = overrides.wsIntercepts ?? new Map();
  const interceptRules = overrides.interceptRules ?? new Map();
  const interceptEnabled = overrides.interceptEnabled ?? new Set();
  const handler = createNetworkInterceptHandler({
    resolveRoutedTabId: async (method, params) => {
      calls.resolveRoutedTabId.push({ method, params });
      return { tabId: 1 };
    },
    requireAttached: (tabId) => {
      calls.requireAttached.push(tabId);
      return tabId;
    },
    wsIntercepts,
    interceptRules,
    interceptEnabled,
    maxWsEvents: 500,
    redactWsEvent: (event) => {
      calls.redactWsEvent.push(event);
      return { ...event, redacted: true };
    },
    normalizeInterceptRule: (rule, index) => {
      calls.normalizeInterceptRule.push({ rule, index });
      return { id: `rule_${index + 1}`, action: rule.action, protocol: 'auto', url_contains: rule.url_contains };
    },
    enableFetchInterception: async (tabId) => {
      calls.enableFetchInterception.push(tabId);
    },
    disableFetchInterception: async (tabId) => {
      calls.disableFetchInterception.push(tabId);
    },
    installWsInterceptor: async (tabId, rules) => {
      calls.installWsInterceptor.push({ tabId, rules });
      return overrides.installResult ?? null;
    },
    uninstallWsInterceptor: async (tabId) => {
      calls.uninstallWsInterceptor.push(tabId);
    },
  });
  return { calls, handler, wsIntercepts, interceptRules, interceptEnabled };
}

test('MAIN-01 network_intercept MV3 factory requires its state and lifecycle surfaces', () => {
  assert.throws(() => createNetworkInterceptHandler({}), TypeError);
  const base = directFixture();
  const deps = {
    resolveRoutedTabId: async () => ({ tabId: 1 }),
    requireAttached: (tabId) => tabId,
    wsIntercepts: new Map(),
    interceptRules: new Map(),
    interceptEnabled: new Set(),
    maxWsEvents: 500,
    redactWsEvent: (event) => event,
    normalizeInterceptRule: (rule) => rule,
    enableFetchInterception: async () => {},
    disableFetchInterception: async () => {},
    installWsInterceptor: async () => null,
    uninstallWsInterceptor: async () => {},
  };
  assert.equal(typeof base.handler.run, 'function');
  for (const name of ['resolveRoutedTabId', 'requireAttached', 'redactWsEvent', 'normalizeInterceptRule', 'enableFetchInterception', 'disableFetchInterception', 'installWsInterceptor', 'uninstallWsInterceptor']) {
    const broken = { ...deps, [name]: undefined };
    assert.throws(() => createNetworkInterceptHandler(broken), new RegExp(`${name} is required`), name);
  }
  for (const name of ['wsIntercepts', 'interceptRules']) {
    const broken = { ...deps, [name]: undefined };
    assert.throws(() => createNetworkInterceptHandler(broken), new RegExp(`${name} is required`), name);
  }
  assert.throws(() => createNetworkInterceptHandler({ ...deps, interceptEnabled: undefined }), /interceptEnabled is required/);
  assert.throws(() => createNetworkInterceptHandler({ ...deps, maxWsEvents: undefined }), /maxWsEvents is required/);
});

test('MAIN-01 network_intercept MV3 run preserves list/status/events shapes and redaction', async () => {
  // list/status: no interceptor installed; requireAttached is NOT called.
  {
    const f = directFixture();
    for (const action of ['list', 'status']) {
      const result = await f.handler.run(METHOD, { action });
      assert.deepEqual(result, {
        tab_id: 1,
        enabled: false,
        rules: [],
        interceptor: { installed: false, event_count: 0, rules: [] },
      });
    }
    assert.equal(f.calls.requireAttached.length, 0, 'list/status never require attachment beyond routing');
    assert.deepEqual(f.calls.resolveRoutedTabId[0], { method: METHOD, params: { action: 'list' } });
  }
  // list/status with interceptor state: camelCase state fields mapped to snake_case keys.
  {
    const rules = [{ id: 'r1', action: 'block' }];
    const wsIntercepts = new Map([[1, { sessionId: 's1', bindingName: 'b1', scriptId: 'sc1', events: [{ url: 'u1' }, { url: 'u2' }], rules }]]);
    const interceptRules = new Map([[1, rules]]);
    const interceptEnabled = new Set([1]);
    const f = directFixture({ wsIntercepts, interceptRules, interceptEnabled });
    const result = await f.handler.run(METHOD, { action: 'status' });
    assert.deepEqual(result, {
      tab_id: 1,
      enabled: true,
      rules,
      interceptor: { installed: true, session_id: 's1', binding_name: 'b1', script_id: 'sc1', event_count: 2, rules },
    });
  }
  // events: requireAttached fires; no interceptor → empty result.
  {
    const f = directFixture();
    const result = await f.handler.run(METHOD, { action: 'events' });
    assert.deepEqual(f.calls.requireAttached, [1]);
    assert.deepEqual(result, { tab_id: 1, count: 0, events: [] });
  }
  // events: redaction default, redact:false opt-out, limit clamping, total count.
  {
    const events = Array.from({ length: 5 }, (_, i) => ({ url: `u${i}` }));
    const wsIntercepts = new Map([[1, { sessionId: 's1', bindingName: 'b1', scriptId: 'sc1', events, rules: [] }]]);
    const f = directFixture({ wsIntercepts });
    const redacted = await f.handler.run(METHOD, { action: 'events' });
    assert.equal(f.calls.redactWsEvent.length, 5, 'every event is redacted by default');
    assert.deepEqual(redacted, {
      tab_id: 1,
      session_id: 's1',
      count: 5,
      events: events.map((event) => ({ ...event, redacted: true })),
    });
    const raw = await f.handler.run(METHOD, { action: 'events', redact: false });
    assert.deepEqual(raw.events, events, 'redact:false keeps raw events');
    const limited = await f.handler.run(METHOD, { action: 'events', limit: 2, redact: false });
    assert.deepEqual(limited.events, events.slice(-2), 'limit keeps the LAST N events');
    assert.equal(limited.count, 5, 'count is the total, not the sliced length');
    const clampedLow = await f.handler.run(METHOD, { action: 'events', limit: 0, redact: false });
    assert.deepEqual(clampedLow.events, events.slice(-1), 'limit clamps to at least 1');
    const clampedHigh = await f.handler.run(METHOD, { action: 'events', limit: 99999, redact: false });
    assert.equal(clampedHigh.events.length, 5, 'limit clamps to maxWsEvents (500) — all 5 fit');
    const nonInteger = await f.handler.run(METHOD, { action: 'events', limit: 2.5, redact: false });
    assert.equal(nonInteger.events.length, 5, 'a non-integer limit falls back to the default 100');
  }
});

test('MAIN-01 network_intercept MV3 run preserves clear/remove/set lifecycles and errors', async () => {
  // clear: deletes rules, disables fetch interception, uninstalls; no requireAttached.
  {
    const interceptRules = new Map([[1, [{ id: 'r1' }]]]);
    const f = directFixture({ interceptRules });
    const result = await f.handler.run(METHOD, { action: 'clear' });
    assert.equal(interceptRules.has(1), false, 'rules are deleted');
    assert.deepEqual(f.calls.disableFetchInterception, [1]);
    assert.deepEqual(f.calls.uninstallWsInterceptor, [1]);
    assert.equal(f.calls.requireAttached.length, 0, 'clear does not call requireAttached');
    assert.deepEqual(result, { tab_id: 1, enabled: false, rules: [], cleared: true, interceptor: { installed: false } });
  }
  // remove: rule_id required (after routing, before requireAttached).
  {
    const f = directFixture();
    await assert.rejects(() => f.handler.run(METHOD, { action: 'remove' }), /^Error: remove requires rule_id\.$/);
    assert.equal(f.calls.requireAttached.length, 0);
    assert.equal(f.calls.installWsInterceptor.length, 0);
  }
  // remove: filters by String(rule_id), re-installs, disables fetch when empty.
  {
    const interceptRules = new Map([[1, [{ id: 'r1' }, { id: 'r2' }]]]);
    const interceptEnabled = new Set([1]);
    const f = directFixture({
      interceptRules,
      interceptEnabled,
      installResult: { session_id: 's9', rules: [{ id: 'r2' }] },
    });
    const result = await f.handler.run(METHOD, { action: 'remove', rule_id: 'r1' });
    assert.deepEqual(interceptRules.get(1), [{ id: 'r2' }], 'the remaining rules are stored');
    assert.deepEqual(f.calls.requireAttached, [1], 'requireAttached fires after the rules update');
    assert.deepEqual(f.calls.disableFetchInterception, [], 'non-empty remaining keeps fetch interception');
    assert.deepEqual(f.calls.installWsInterceptor, [{ tabId: 1, rules: [{ id: 'r2' }] }]);
    assert.deepEqual(result, {
      tab_id: 1,
      enabled: true,
      rules: [{ id: 'r2' }],
      removed: 'r1',
      interceptor: { installed: true, session_id: 's9', event_count: 0 },
    });
  }
  // remove: last rule removed → fetch interception disabled; falsy install result
  // shape. A numeric rule_id is coerced with String() for both the filter and
  // the removed echo.
  {
    const interceptRules = new Map([[1, [{ id: '7' }]]]);
    const f = directFixture({ interceptRules, installResult: null });
    const result = await f.handler.run(METHOD, { action: 'remove', rule_id: 7 });
    assert.deepEqual(interceptRules.get(1), [], 'the coerced id matches and the last rule is removed');
    assert.deepEqual(f.calls.disableFetchInterception, [1], 'empty remaining disables fetch interception');
    assert.deepEqual(result, {
      tab_id: 1,
      enabled: false,
      rules: [],
      removed: '7',
      interceptor: { installed: false, rule_count: 0 },
    });
  }
  // set: rule count bounds.
  {
    const f = directFixture();
    for (const rules of [[], 'nope', Array.from({ length: 21 }, (_, i) => ({ action: 'block', url_contains: `x${i}` }))]) {
      await assert.rejects(
        () => f.handler.run(METHOD, { action: 'set', rules }),
        /^Error: Provide between 1 and 20 intercept rules\.$/,
      );
    }
    assert.equal(f.calls.normalizeInterceptRule.length, 0);
    assert.equal(f.calls.enableFetchInterception.length, 0);
  }
  // set: normalize → store → requireAttached → enableFetch → install; result shapes.
  {
    const f = directFixture({
      installResult: { session_id: 's1', binding_name: 'b1', script_id: 'sc1', rules: [{ id: 'rule_1' }, { id: 'rule_2' }] },
    });
    const rules = [{ action: 'block', url_contains: 'a' }, { action: 'mock', url_contains: 'b' }];
    const result = await f.handler.run(METHOD, { action: 'set', rules });
    assert.deepEqual(f.calls.normalizeInterceptRule, [
      { rule: rules[0], index: 0 },
      { rule: rules[1], index: 1 },
    ]);
    const normalized = [
      { id: 'rule_1', action: 'block', protocol: 'auto', url_contains: 'a' },
      { id: 'rule_2', action: 'mock', protocol: 'auto', url_contains: 'b' },
    ];
    assert.deepEqual(f.interceptRules.get(1), normalized, 'normalized rules are stored');
    assert.deepEqual(f.calls.requireAttached, [1]);
    assert.deepEqual(f.calls.enableFetchInterception, [1]);
    assert.deepEqual(f.calls.installWsInterceptor, [{ tabId: 1, rules: normalized }]);
    assert.deepEqual(result, {
      tab_id: 1,
      enabled: true,
      rules: normalized,
      interceptor: { installed: true, session_id: 's1', binding_name: 'b1', script_id: 'sc1', rule_count: 2 },
    });
  }
  // set: falsy install result shape.
  {
    const f = directFixture({ installResult: null });
    const result = await f.handler.run(METHOD, { action: 'set', rules: [{ action: 'block', url_contains: 'a' }] });
    assert.deepEqual(result.interceptor, { installed: false, rule_count: 0 });
    assert.equal(result.enabled, true, 'enabled is true regardless of the install result');
  }
  // unknown action.
  {
    const f = directFixture();
    await assert.rejects(
      () => f.handler.run(METHOD, { action: 'bogus' }),
      /^Error: browser_network_intercept action must be list, status, events, set, clear, or remove\.$/,
    );
  }
});

test('MAIN-01 real extension dispatch preserves network_intercept gates, lifecycles, and release input', async () => {
  assert.equal(EXTENSION_ALLOWLIST.includes('network-intercept.mjs'), true);
  const env = await loadBackground({
    tabs: [{ id: 1, url: 'https://app.example.test/', active: true }],
  });
  await env.request('browser.select', { tab_id: 1, confirm: true });

  // Read-only actions are ungated (SEC-13 exceptions).
  for (const action of ['list', 'status']) {
    const result = await env.request(METHOD, { tab_id: 1, action });
    assert.deepEqual(result, {
      tab_id: 1,
      enabled: false,
      rules: [],
      interceptor: { installed: false, event_count: 0, rules: [] },
    });
  }
  const emptyEvents = await env.request(METHOD, { tab_id: 1, action: 'events' });
  assert.deepEqual(emptyEvents, { tab_id: 1, count: 0, events: [] });

  // Writes are SEC-13 gated before the handler.
  for (const params of [
    { tab_id: 1, action: 'set', rules: [{ action: 'block', url_contains: 'example' }] },
    { tab_id: 1, action: 'clear' },
    { tab_id: 1, action: 'remove', rule_id: 'r1' },
  ]) {
    await assert.rejects(
      env.request(METHOD, params),
      (error) => error?.code === 'CONFIRM_REQUIRED',
      `${params.action} requires confirmation`,
    );
  }

  // Confirmed set: normalized rules + installed interceptor; status/events reflect it.
  const set = await env.request(METHOD, {
    tab_id: 1,
    action: 'set',
    rules: [{ action: 'block', url_contains: 'example' }],
    confirm: true,
  });
  assert.equal(set.enabled, true);
  assert.equal(set.rules.length, 1);
  assert.equal(set.rules[0].action, 'block');
  assert.equal(set.rules[0].protocol, 'auto');
  assert.equal(set.rules[0].url_contains, 'example');
  assert.match(set.rules[0].id, /^rule_/);
  assert.equal(set.interceptor.installed, true);
  assert.equal(set.interceptor.rule_count, 1);
  assert.ok(set.interceptor.session_id);
  assert.ok(set.interceptor.binding_name);
  assert.ok(set.interceptor.script_id);

  const status = await env.request(METHOD, { tab_id: 1, action: 'status' });
  assert.equal(status.enabled, true);
  assert.deepEqual(status.rules, set.rules);
  assert.equal(status.interceptor.installed, true);
  assert.equal(status.interceptor.event_count, 0);
  assert.deepEqual(status.interceptor.rules, set.rules);

  const events = await env.request(METHOD, { tab_id: 1, action: 'events' });
  assert.deepEqual(events, { tab_id: 1, session_id: set.interceptor.session_id, count: 0, events: [] });

  // Confirmed remove of the last rule: fetch interception disabled, install falsy shape.
  const removed = await env.request(METHOD, { tab_id: 1, action: 'remove', rule_id: set.rules[0].id, confirm: true });
  assert.equal(removed.removed, set.rules[0].id);
  assert.deepEqual(removed.rules, []);
  assert.equal(removed.enabled, false);

  // Confirmed clear.
  const cleared = await env.request(METHOD, { tab_id: 1, action: 'clear', confirm: true });
  assert.deepEqual(cleared, { tab_id: 1, enabled: false, rules: [], cleared: true, interceptor: { installed: false } });

  // Handler-level errors (with confirm to pass the SEC-13 gate).
  await assert.rejects(
    env.request(METHOD, { tab_id: 1, action: 'remove', confirm: true }),
    /^Error: remove requires rule_id\.$/,
  );
  await assert.rejects(
    env.request(METHOD, { tab_id: 1, action: 'bogus', confirm: true }),
    /action must be list, status, events, set, clear, or remove\./,
  );
  await assert.rejects(
    env.request(METHOD, { tab_id: 1, action: 'set', rules: [], confirm: true }),
    /Provide between 1 and 20 intercept rules\./,
  );
  await assert.rejects(
    env.request(METHOD, { tab_id: 1, action: 'set', rules: [{ action: 'explode', url_contains: 'x' }], confirm: true }),
    /Intercept rule action must be mock, block, redirect, or continue\./,
  );
  await assert.rejects(
    env.request(METHOD, { tab_id: 1, action: 'set', rules: [{ action: 'block' }], confirm: true }),
    /Each intercept rule needs url_contains or url_regex\./,
  );

  // Unattached tab: the router rejects before any handler logic.
  const env2 = await loadBackground({ tabs: [{ id: 1, url: 'https://app.example.test/', active: true }] });
  await assert.rejects(
    env2.request(METHOD, { tab_id: 1, action: 'list' }),
    /not attached/i,
  );
});
