import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { createTabsNavToolDefinitions } from '../src/tabs-nav-tools.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

const browserAction = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const destructiveAction = { ...browserAction, destructiveHint: true };

const TABS_NAV_NAMES = [
  'browser_tabs', 'browser_select_tab', 'browser_tabs_detach', 'browser_activate_tab',
  'browser_tabs_open', 'browser_tabs_focus', 'browser_tabs_close', 'browser_tabs_pin',
  'browser_tabs_unpin', 'browser_tabs_duplicate', 'browser_tabs_move',
  'browser_tabs_close_many', 'browser_tabs_group', 'browser_tabs_ungroup',
  'browser_tabs_discard', 'browser_tabs_restore', 'browser_tabs_search',
  'browser_snapshot', 'browser_navigate', 'browser_back', 'browser_forward',
  'browser_reload', 'browser_stop', 'browser_frames', 'browser_find',
  'browser_evaluate', 'browser_accessibility_snapshot',
];

const attachedTabs = [
  { id: 7, attached: true, selected: true, url: 'https://app.example.test/', title: 'App', target_id: 'TARGET-7' },
  { id: 8, attached: false, selected: false, url: 'https://other.example.test/', title: 'Other', target_id: 'TARGET-8' },
];

function makeBroker(overrides = {}) {
  const calls = [];
  const broker = {
    agentTabIds: new Set(overrides.agentTabIds ?? []),
    calls,
    status: () => ({ connected: true, attachedTabs }),
    request(method, params, timeoutMs) {
      calls.push({ method, params, timeoutMs });
      if (method === 'browser.tabs') return Promise.resolve(attachedTabs);
      if (method === 'browser.tabs.open') return Promise.resolve(overrides.openResult ?? { id: 42 });
      if (method === 'browser.tabs.duplicate') return Promise.resolve(overrides.duplicateResult ?? { new_tab_id: 99 });
      if (method === 'browser.tabs.discard') return Promise.resolve(overrides.discardResult ?? { replaced: [{ from: 7, to: 70 }] });
      if (method === 'browser.tabs.group') return Promise.resolve({ group_id: 'G1' });
      return Promise.resolve({ ok: true, echo: method });
    },
  };
  return broker;
}

function tabsNavFixture(overrides = {}) {
  const depCalls = { stopForTab: [], resolveTabGroupStyle: [] };
  const broker = overrides.broker ?? makeBroker(overrides);
  const base = overrides.base ?? {
    tab_id: z.number().int().positive().optional(),
    foreground: z.boolean().optional().default(false),
  };
  const definitions = createTabsNavToolDefinitions({
    base,
    browserAction,
    readOnly,
    destructiveAction,
    broker,
    watchers: overrides.watchers ?? {
      stopForTab: async (...args) => { depCalls.stopForTab.push(args); },
    },
    resolveTabGroupStyle: overrides.resolveTabGroupStyle ?? ((args) => {
      depCalls.resolveTabGroupStyle.push(args);
      return { title: 'STYLED', color: 'green' };
    }),
  });
  const byName = new Map(definitions);
  return { depCalls, broker, base, definitions, byName };
}

test('MAIN-01 tabs/nav slice preserves factory validation, schemas, annotations, and handler branches', async () => {
  // Factory validation.
  {
    const f = tabsNavFixture();
    const valid = {
      base: f.base, browserAction, readOnly, destructiveAction,
      broker: { agentTabIds: new Set(), async request() {} },
      watchers: { stopForTab: async () => {} },
      resolveTabGroupStyle: () => ({ title: 't', color: 'blue' }),
    };
    assert.throws(() => createTabsNavToolDefinitions({}), /base is required/);
    assert.throws(() => createTabsNavToolDefinitions({ base: valid.base }), /browserAction is required/);
    assert.throws(() => createTabsNavToolDefinitions({ base: valid.base, browserAction }), /readOnly is required/);
    assert.throws(() => createTabsNavToolDefinitions({ base: valid.base, browserAction, readOnly }), /destructiveAction is required/);
    assert.throws(() => createTabsNavToolDefinitions({ base: valid.base, browserAction, readOnly, destructiveAction }), /broker is required/);
    assert.throws(() => createTabsNavToolDefinitions({ base: valid.base, browserAction, readOnly, destructiveAction, broker: {} }), /broker\.request is required/);
    assert.throws(() => createTabsNavToolDefinitions({ ...valid, broker: undefined }), /broker is required/);
    assert.throws(() => createTabsNavToolDefinitions({ ...valid, watchers: undefined }), /watchers is required/);
    assert.throws(() => createTabsNavToolDefinitions({ ...valid, watchers: {} }), /watchers\.stopForTab is required/);
    assert.throws(() => createTabsNavToolDefinitions({ ...valid, resolveTabGroupStyle: undefined }), /resolveTabGroupStyle is required/);
  }

  const { byName, definitions, depCalls, broker, base } = tabsNavFixture();
  assert.deepEqual(definitions.map(([name]) => name), TABS_NAV_NAMES);
  TABS_NAV_NAMES.forEach((name, i) => assert.equal(expectedTools.indexOf(name), 4 + i, `${name} at index ${4 + i}`));

  // Annotations (identity for shared consts; inline spread for select_tab/detach).
  assert.equal(byName.get('browser_tabs').annotations, readOnly);
  assert.equal(byName.get('browser_tabs_search').annotations, readOnly);
  assert.equal(byName.get('browser_snapshot').annotations, readOnly);
  assert.equal(byName.get('browser_frames').annotations, readOnly);
  assert.equal(byName.get('browser_find').annotations, readOnly);
  assert.equal(byName.get('browser_accessibility_snapshot').annotations, readOnly);
  for (const name of ['browser_activate_tab', 'browser_tabs_open', 'browser_tabs_focus', 'browser_tabs_pin', 'browser_tabs_unpin', 'browser_tabs_duplicate', 'browser_tabs_move', 'browser_tabs_group', 'browser_tabs_ungroup', 'browser_tabs_discard', 'browser_tabs_restore', 'browser_navigate', 'browser_back', 'browser_forward', 'browser_reload', 'browser_stop']) {
    assert.equal(byName.get(name).annotations, browserAction, `${name} annotations identity`);
  }
  for (const name of ['browser_tabs_close', 'browser_tabs_close_many', 'browser_evaluate']) {
    assert.equal(byName.get(name).annotations, destructiveAction, `${name} annotations identity`);
  }
  for (const name of ['browser_select_tab', 'browser_tabs_detach']) {
    assert.deepEqual(byName.get(name).annotations, { ...browserAction, idempotentHint: true, openWorldHint: false }, `${name} inline annotations`);
  }

  // Schemas (direct factory level: raw, no SEC-13 wrapper extension).
  assert.deepEqual(byName.get('browser_tabs').inputSchema, {});
  assert.deepEqual(Object.keys(byName.get('browser_select_tab').inputSchema), ['tab_id', 'confirm']);
  assert.deepEqual(Object.keys(byName.get('browser_activate_tab').inputSchema), Object.keys(base));
  assert.deepEqual(Object.keys(byName.get('browser_snapshot').inputSchema), [...Object.keys(base), 'full', 'frame_id', 'max_chars']);
  assert.deepEqual(Object.keys(byName.get('browser_navigate').inputSchema), [...Object.keys(base), 'url']);
  assert.deepEqual(Object.keys(byName.get('browser_reload').inputSchema), [...Object.keys(base), 'ignore_cache']);
  assert.deepEqual(Object.keys(byName.get('browser_find').inputSchema), [...Object.keys(base), 'query', 'frame_id', 'limit']);
  assert.deepEqual(Object.keys(byName.get('browser_evaluate').inputSchema), [...Object.keys(base), 'script', 'frame_id', 'dry_run']);
  assert.deepEqual(Object.keys(byName.get('browser_accessibility_snapshot').inputSchema), [...Object.keys(base), 'max_nodes']);
  // zod-object schemas keep their refine/defaults at direct level.
  const discardSchema = byName.get('browser_tabs_discard').inputSchema;
  assert.equal(typeof discardSchema.safeParse, 'function');
  assert.equal(discardSchema.safeParse({}).success, false);
  assert.deepEqual(discardSchema.safeParse({}).error.issues.map((issue) => issue.message), ['Provide tab_id or tab_ids.']);
  assert.equal(discardSchema.safeParse({ tab_id: 7 }).success, true);
  assert.equal(discardSchema.safeParse({ tab_ids: [7, 8] }).success, true);
  const restoreSchema = byName.get('browser_tabs_restore').inputSchema;
  assert.equal(restoreSchema.safeParse({}).success, false);
  assert.equal(restoreSchema.safeParse({ tab_id: 7 }).success, true);
  const searchSchema = byName.get('browser_tabs_search').inputSchema;
  assert.equal(typeof searchSchema.safeParse, 'function');
  assert.equal(searchSchema.safeParse({}).success, true);
  assert.equal(searchSchema.safeParse({}).data.limit, 50, 'search limit default 50 applies at parse level');

  // --- direct handler branches (raw args, no wrappers) ---
  // browser_tabs: one-arg broker request, inventory passthrough.
  {
    const f = tabsNavFixture();
    const result = await f.byName.get('browser_tabs').handler({});
    assert.deepEqual(result, attachedTabs);
    assert.deepEqual(f.broker.calls, [{ method: 'browser.tabs', params: undefined, timeoutMs: undefined }]);
  }

  // browser_select_tab: own handler-level gate (distinct message from the wrapper gate).
  {
    const f = tabsNavFixture();
    const h = f.byName.get('browser_select_tab').handler;
    await assert.rejects(
      () => h({ tab_id: 7 }),
      (error) => error?.code === 'CONFIRM_REQUIRED'
        && error.message === 'browser_select_tab is the explicit attach/select consent flow and requires confirm: true.',
    );
    await assert.rejects(
      () => h({ tab_id: 7, confirm: false }),
      (error) => error?.code === 'CONFIRM_REQUIRED'
        && error.message === 'browser_select_tab is the explicit attach/select consent flow and requires confirm: true.',
    );
    assert.deepEqual(f.broker.calls, [], 'own gate fires before any broker call');
    const result = await h({ tab_id: 7, confirm: true });
    assert.deepEqual(result, { ok: true, echo: 'browser.select' });
    assert.deepEqual(f.broker.calls, [{ method: 'browser.select', params: { tab_id: 7, confirm: true }, timeoutMs: undefined }]);
  }

  // browser_tabs_detach: broker result + watchers.stopForTab(tab_id, 'tab_detached', context).
  {
    const f = tabsNavFixture();
    const context = { kind: 'direct', signal: null };
    const result = await f.byName.get('browser_tabs_detach').handler({ tab_id: 7 }, context);
    assert.deepEqual(result, { ok: true, echo: 'browser.detach' });
    assert.deepEqual(f.broker.calls, [{ method: 'browser.detach', params: { tab_id: 7 }, timeoutMs: undefined }]);
    assert.equal(f.depCalls.stopForTab.length, 1);
    assert.deepEqual(f.depCalls.stopForTab[0].slice(0, 2), [7, 'tab_detached']);
    assert.equal(f.depCalls.stopForTab[0][2], context, 'context passed through by identity');
  }

  // Managed handlers never forward confirm themselves at direct level: the
  // confirm:true seen by the broker at composition is facade-injected, not
  // handler-forwarded (review turn 31 observation 1 closure).
  {
    const f = tabsNavFixture({ agentTabIds: [7] });
    const cases = [
      ['browser_tabs_detach', { tab_id: 7, confirm: true }, 'browser.detach', { tab_id: 7 }],
      ['browser_tabs_close', { tab_id: 7, confirm: true }, 'browser.tabs.close', { tab_id: 7 }],
      ['browser_tabs_duplicate', { tab_id: 7, confirm: true }, 'browser.tabs.duplicate', { tab_id: 7 }],
      ['browser_tabs_close_many', { tab_ids: [7], confirm: true }, 'browser.tabs.close_many', { tab_ids: [7] }],
      ['browser_tabs_ungroup', { tab_ids: [7], confirm: true }, 'browser.tabs.ungroup', { tab_ids: [7] }],
      ['browser_tabs_discard', { tab_id: 7, confirm: true }, 'browser.tabs.discard', { tab_id: 7, tab_ids: undefined }],
      ['browser_tabs_restore', { tab_id: 7, confirm: true }, 'browser.tabs.restore', { tab_id: 7, tab_ids: undefined }],
      ['browser_tabs_open', { url: 'https://example.test/', confirm: true }, 'browser.tabs.open', { url: 'https://example.test/', focus: true }],
    ];
    for (const [name, args, method, expectedParams] of cases) {
      f.broker.calls.length = 0;
      await f.byName.get(name).handler(args);
      assert.equal(f.broker.calls.length, 1, name);
      assert.equal(f.broker.calls[0].method, method, name);
      assert.deepEqual(f.broker.calls[0].params, expectedParams, `${name}: raw handler params`);
      assert.ok(!('confirm' in f.broker.calls[0].params), `${name}: handler must not forward confirm at direct level`);
    }
    // tabs_group builds its own params through the style dep — also no confirm.
    // Fresh fixture: the discard case above swapped agentTabIds (7 -> 70).
    const f2 = tabsNavFixture({ agentTabIds: [7] });
    await f2.byName.get('browser_tabs_group').handler({ tab_ids: [7], confirm: true });
    assert.deepEqual(f2.broker.calls[0].params, { tab_ids: [7], title: 'STYLED', color: 'green', collapsed: true });
    assert.ok(!('confirm' in f2.broker.calls[0].params), 'browser_tabs_group: no confirm at direct level');
  }

  // browser_activate_tab: default-arg destructuring keeps tab_id undefined key.
  {
    const f = tabsNavFixture();
    const h = f.byName.get('browser_activate_tab').handler;
    await h({ tab_id: 7 });
    await h({});
    assert.deepEqual(f.broker.calls, [
      { method: 'browser.tabs.focus', params: { tab_id: 7 }, timeoutMs: undefined },
      { method: 'browser.tabs.focus', params: { tab_id: undefined }, timeoutMs: undefined },
    ]);
  }

  // browser_tabs_open: normalizeBrowserUrl + focus default + agentTabIds.add(id ?? tab_id).
  {
    const f = tabsNavFixture();
    const h = f.byName.get('browser_tabs_open').handler;
    const result = await h({ url: 'HTTPS://Example.TEST/Path?q=1' });
    assert.deepEqual(result, { id: 42 });
    assert.deepEqual(f.broker.calls, [
      { method: 'browser.tabs.open', params: { url: 'https://example.test/Path?q=1', focus: true }, timeoutMs: undefined },
    ]);
    assert.deepEqual([...f.broker.agentTabIds], [42]);
    await h({});
    assert.deepEqual(f.broker.calls[1], { method: 'browser.tabs.open', params: { url: 'about:blank', focus: true }, timeoutMs: undefined });
    await h({ focus: false });
    assert.deepEqual(f.broker.calls[2], { method: 'browser.tabs.open', params: { url: 'about:blank', focus: false }, timeoutMs: undefined });
    // tab_id fallback shape.
    const f2 = tabsNavFixture({ openResult: { tab_id: 43 } });
    await f2.byName.get('browser_tabs_open').handler({});
    assert.deepEqual([...f2.broker.agentTabIds], [43]);
  }

  // tabs_focus / tabs_close / tabs_pin / tabs_unpin passthroughs.
  {
    const f = tabsNavFixture();
    for (const [name, method] of [
      ['browser_tabs_focus', 'browser.tabs.focus'],
      ['browser_tabs_close', 'browser.tabs.close'],
      ['browser_tabs_pin', 'browser.tabs.pin'],
      ['browser_tabs_unpin', 'browser.tabs.unpin'],
    ]) {
      f.broker.calls.length = 0;
      await f.byName.get(name).handler({ tab_id: 7 });
      assert.deepEqual(f.broker.calls, [{ method, params: { tab_id: 7 }, timeoutMs: undefined }], name);
    }
  }

  // browser_tabs_duplicate: agentTabIds.add(new_tab_id) only when present.
  {
    const f = tabsNavFixture();
    const result = await f.byName.get('browser_tabs_duplicate').handler({ tab_id: 7 });
    assert.deepEqual(result, { new_tab_id: 99 });
    assert.deepEqual([...f.broker.agentTabIds], [99]);
    const f2 = tabsNavFixture({ duplicateResult: { ok: true } });
    await f2.byName.get('browser_tabs_duplicate').handler({ tab_id: 7 });
    assert.deepEqual([...f2.broker.agentTabIds], [], 'no new_tab_id -> no add');
  }

  // browser_tabs_move: undefined keys preserved.
  {
    const f = tabsNavFixture();
    const h = f.byName.get('browser_tabs_move').handler;
    await h({ tab_id: 7, window_id: 2, index: -1 });
    await h({ tab_id: 7 });
    assert.deepEqual(f.broker.calls, [
      { method: 'browser.tabs.move', params: { tab_id: 7, window_id: 2, index: -1 }, timeoutMs: undefined },
      { method: 'browser.tabs.move', params: { tab_id: 7, window_id: undefined, index: undefined }, timeoutMs: undefined },
    ]);
  }

  // browser_tabs_close_many passthrough.
  {
    const f = tabsNavFixture();
    await f.byName.get('browser_tabs_close_many').handler({ tab_ids: [7, 8] });
    assert.deepEqual(f.broker.calls, [{ method: 'browser.tabs.close_many', params: { tab_ids: [7, 8] }, timeoutMs: undefined }]);
  }

  // browser_tabs_group: agent_only filter, resolveTabGroupStyle dep, result merge, error branch.
  {
    const f = tabsNavFixture({ agentTabIds: [7] });
    const h = f.byName.get('browser_tabs_group').handler;
    const result = await h({ tab_ids: [7, 8] });
    assert.deepEqual(result, {
      group_id: 'G1', grouped_tab_ids: [7], skipped_tab_ids: [8],
      title: 'STYLED', color: 'green', collapsed: true,
    });
    assert.deepEqual(f.depCalls.resolveTabGroupStyle, [{ task: undefined, title: undefined, color: undefined }]);
    assert.deepEqual(f.broker.calls, [
      { method: 'browser.tabs.group', params: { tab_ids: [7], title: 'STYLED', color: 'green', collapsed: true }, timeoutMs: undefined },
    ]);
    // agent_only:false groups everything, skips nothing.
    f.broker.calls.length = 0;
    f.depCalls.resolveTabGroupStyle.length = 0;
    const result2 = await h({ tab_ids: [7, 8], agent_only: false, task: 'research', title: 'T', color: 'red', collapsed: false });
    assert.deepEqual(result2, {
      group_id: 'G1', grouped_tab_ids: [7, 8], skipped_tab_ids: [],
      title: 'STYLED', color: 'green', collapsed: false,
    });
    assert.deepEqual(f.depCalls.resolveTabGroupStyle, [{ task: 'research', title: 'T', color: 'red' }]);
    assert.deepEqual(f.broker.calls, [
      { method: 'browser.tabs.group', params: { tab_ids: [7, 8], title: 'STYLED', color: 'green', collapsed: false }, timeoutMs: undefined },
    ]);
    // No Hermes-created tabs -> handler error before style/broker.
    const f2 = tabsNavFixture({ agentTabIds: [] });
    await assert.rejects(
      () => f2.byName.get('browser_tabs_group').handler({ tab_ids: [7] }),
      (error) => error instanceof Error
        && error.message === 'No Hermes-created tabs in this session to group. Open a tab with browser_tabs_open first, or set agent_only:false to group an existing tab explicitly.',
    );
    assert.deepEqual(f2.broker.calls, [], 'error fires before any broker call');
    assert.deepEqual(f2.depCalls.resolveTabGroupStyle, [], 'error fires before style resolution');
  }

  // browser_tabs_ungroup passthrough.
  {
    const f = tabsNavFixture();
    await f.byName.get('browser_tabs_ungroup').handler({ tab_ids: [7] });
    assert.deepEqual(f.broker.calls, [{ method: 'browser.tabs.ungroup', params: { tab_ids: [7] }, timeoutMs: undefined }]);
  }

  // browser_tabs_discard: agentTabIds swap via result.replaced.
  {
    const f = tabsNavFixture({ agentTabIds: [7, 8] });
    const h = f.byName.get('browser_tabs_discard').handler;
    const result = await h({ tab_id: 7 });
    assert.deepEqual(result, { replaced: [{ from: 7, to: 70 }] });
    assert.deepEqual(f.broker.calls, [
      { method: 'browser.tabs.discard', params: { tab_id: 7, tab_ids: undefined }, timeoutMs: undefined },
    ]);
    assert.deepEqual([...f.broker.agentTabIds].sort((a, b) => a - b), [8, 70], 'from deleted, to added');
    // replaced entry whose from is not an agent tab -> no swap.
    const f2 = tabsNavFixture({ agentTabIds: [7], discardResult: { replaced: [{ from: 9, to: 90 }] } });
    await f2.byName.get('browser_tabs_discard').handler({ tab_id: 7 });
    assert.deepEqual([...f2.broker.agentTabIds], [7], 'non-agent from untouched');
    // tab_ids shape.
    const f3 = tabsNavFixture({ agentTabIds: [] });
    await f3.byName.get('browser_tabs_discard').handler({ tab_ids: [7, 8] });
    assert.deepEqual(f3.broker.calls, [
      { method: 'browser.tabs.discard', params: { tab_id: undefined, tab_ids: [7, 8] }, timeoutMs: undefined },
    ]);
  }

  // browser_tabs_restore passthrough (undefined keys preserved).
  {
    const f = tabsNavFixture();
    await f.byName.get('browser_tabs_restore').handler({ tab_id: 7 });
    assert.deepEqual(f.broker.calls, [
      { method: 'browser.tabs.restore', params: { tab_id: 7, tab_ids: undefined }, timeoutMs: undefined },
    ]);
  }

  // browser_tabs_search: RAW args passthrough (identity).
  {
    const f = tabsNavFixture();
    const args = { query: 'app', limit: 5 };
    await f.byName.get('browser_tabs_search').handler(args);
    assert.equal(f.broker.calls.length, 1);
    assert.equal(f.broker.calls[0].method, 'browser.tabs.search');
    assert.equal(f.broker.calls[0].params, args, 'raw args object passed by identity');
  }

  // browser_snapshot: defaults + undefined keys.
  {
    const f = tabsNavFixture();
    const h = f.byName.get('browser_snapshot').handler;
    await h({ tab_id: 7 });
    await h({ tab_id: 7, full: true, frame_id: 'F1', max_chars: 5000 });
    assert.deepEqual(f.broker.calls, [
      { method: 'browser.snapshot', params: { tab_id: 7, full: false, frame_id: undefined, max_chars: undefined }, timeoutMs: undefined },
      { method: 'browser.snapshot', params: { tab_id: 7, full: true, frame_id: 'F1', max_chars: 5000 }, timeoutMs: undefined },
    ]);
  }

  // browser_navigate: normalizeBrowserUrl.
  {
    const f = tabsNavFixture();
    await f.byName.get('browser_navigate').handler({ tab_id: 7, url: 'HTTPS://Example.TEST/Path' });
    assert.deepEqual(f.broker.calls, [
      { method: 'browser.navigate', params: { tab_id: 7, url: 'https://example.test/Path' }, timeoutMs: undefined },
    ]);
  }

  // back / forward / stop: default-arg destructuring.
  {
    const f = tabsNavFixture();
    for (const [name, method] of [['browser_back', 'browser.back'], ['browser_forward', 'browser.forward'], ['browser_stop', 'browser.stop']]) {
      f.broker.calls.length = 0;
      const h = f.byName.get(name).handler;
      await h({ tab_id: 7 });
      await h({});
      assert.deepEqual(f.broker.calls, [
        { method, params: { tab_id: 7 }, timeoutMs: undefined },
        { method, params: { tab_id: undefined }, timeoutMs: undefined },
      ], name);
    }
  }

  // browser_reload: ignore_cache default false.
  {
    const f = tabsNavFixture();
    const h = f.byName.get('browser_reload').handler;
    await h({ tab_id: 7 });
    await h({ tab_id: 7, ignore_cache: true });
    assert.deepEqual(f.broker.calls, [
      { method: 'browser.reload', params: { tab_id: 7, ignore_cache: false }, timeoutMs: undefined },
      { method: 'browser.reload', params: { tab_id: 7, ignore_cache: true }, timeoutMs: undefined },
    ]);
  }

  // browser_frames passthrough.
  {
    const f = tabsNavFixture();
    await f.byName.get('browser_frames').handler({ tab_id: 7 });
    assert.deepEqual(f.broker.calls, [{ method: 'browser.frames', params: { tab_id: 7 }, timeoutMs: undefined }]);
  }

  // browser_find: limit default 20, frame_id undefined key.
  {
    const f = tabsNavFixture();
    const h = f.byName.get('browser_find').handler;
    await h({ tab_id: 7, query: 'hello' });
    await h({ tab_id: 7, query: 'hello', frame_id: 'F1', limit: 5 });
    assert.deepEqual(f.broker.calls, [
      { method: 'browser.find', params: { tab_id: 7, query: 'hello', frame_id: undefined, limit: 20 }, timeoutMs: undefined },
      { method: 'browser.find', params: { tab_id: 7, query: 'hello', frame_id: 'F1', limit: 5 }, timeoutMs: undefined },
    ]);
  }

  // browser_evaluate: own dry_run plan (no broker), real passthrough otherwise.
  {
    const f = tabsNavFixture();
    const h = f.byName.get('browser_evaluate').handler;
    const plan = await h({ tab_id: 7, script: '1+1', dry_run: true });
    assert.deepEqual(plan, {
      ok: true,
      dry_run: true,
      tool: 'browser_evaluate',
      action: null,
      target: { tab_id: 7 },
      confirm_required: false,
      effects: 'Executes JavaScript in the selected page or frame; not executed.',
      planned: true,
      note: 'No script was executed and the script body was not echoed.',
    });
    const planFrame = await h({ tab_id: 7, script: '1+1', frame_id: 'F1', dry_run: true });
    assert.deepEqual(planFrame.target, { tab_id: 7, frame_id: 'F1' });
    assert.deepEqual(f.broker.calls, [], 'dry_run plan is broker-free');
    await h({ tab_id: 7, script: '1+1' });
    await h({ tab_id: 7, script: '1+1', dry_run: false });
    assert.deepEqual(f.broker.calls, [
      { method: 'browser.evaluate', params: { tab_id: 7, script: '1+1', frame_id: undefined }, timeoutMs: undefined },
      { method: 'browser.evaluate', params: { tab_id: 7, script: '1+1', frame_id: undefined }, timeoutMs: undefined },
    ]);
  }

  // browser_accessibility_snapshot: max_nodes default 500.
  {
    const f = tabsNavFixture();
    const h = f.byName.get('browser_accessibility_snapshot').handler;
    await h({ tab_id: 7 });
    await h({ tab_id: 7, max_nodes: 100 });
    assert.deepEqual(f.broker.calls, [
      { method: 'browser.accessibility_snapshot', params: { tab_id: 7, max_nodes: 500 }, timeoutMs: undefined },
      { method: 'browser.accessibility_snapshot', params: { tab_id: 7, max_nodes: 100 }, timeoutMs: undefined },
    ]);
  }
});

// ---------------------------------------------------------------------------
// Composition through createBrowserTools (SEC-09 mirror + facade + SEC-13
// wrapper included; all stay in browser-tools.mjs)
// ---------------------------------------------------------------------------

test('MAIN-01 tabs/nav composition preserves 107 slots, positions, gates, attach matrix, and real flows', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-main01-tabsnav-composed-' });

  // Order and registry shape.
  {
    const broker = makeBroker();
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
    await tools.ready;
    assert.equal(tools.size, 107);
    assert.deepEqual([...tools.keys()], expectedTools);
    assert.deepEqual([...tools.keys()].slice(4, 31), TABS_NAV_NAMES);
  }

  // browser_tabs: read-only, one-arg request, no preflight, schema not extended.
  {
    const broker = makeBroker();
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
    await tools.ready;
    const result = await tools.get('browser_tabs').handler({});
    assert.deepEqual(result, attachedTabs);
    assert.deepEqual(broker.calls, [{ method: 'browser.tabs', params: undefined, timeoutMs: undefined }]);
    assert.deepEqual(tools.get('browser_tabs').inputSchema, {});
    assert.deepEqual(tools.get('browser_tabs').annotations, readOnly);
  }

  // browser_select_tab: wrapper gate precedes the handler own gate; confirmed flow;
  // generic dry-run plan; composed schema/annotations.
  {
    const broker = makeBroker();
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
    await tools.ready;
    const h = tools.get('browser_select_tab').handler;
    await assert.rejects(
      () => h({ tab_id: 7 }),
      (error) => error?.code === 'CONFIRM_REQUIRED'
        && error.message === 'browser_select_tab requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.'
        && JSON.stringify(error.details) === JSON.stringify({ confirm_required: true }),
      'wrapper gate message (not the handler own gate)',
    );
    assert.deepEqual(broker.calls, [], 'gate fires before any broker call');
    const result = await h({ tab_id: 7, confirm: true });
    assert.deepEqual(result, { ok: true, echo: 'browser.select' });
    assert.deepEqual(broker.calls, [{ method: 'browser.select', params: { tab_id: 7, confirm: true }, timeoutMs: undefined }]);
    broker.calls.length = 0;
    const plan = await h({ tab_id: 7, dry_run: true });
    assert.deepEqual(plan, {
      ok: true,
      dry_run: true,
      tool: 'browser_select_tab',
      action: null,
      target: { tab_id: 7 },
      confirm: null,
      confirm_required: true,
      effects: 'Destructive browser/extension/storage operation not executed.',
      planned: true,
      note: 'No browser, extension, filesystem, process, token, or state change was made.',
    });
    assert.deepEqual(broker.calls, [], 'dry-run plan is broker-free');
    assert.deepEqual(Object.keys(tools.get('browser_select_tab').inputSchema), ['tab_id', 'confirm', 'dry_run']);
    assert.equal(
      tools.get('browser_select_tab').inputSchema.confirm.description,
      'Required for every non-excepted write action; omit for dry_run planning.',
      'wrapper replaced the confirm field description',
    );
    assert.deepEqual(tools.get('browser_select_tab').annotations, {
      readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
  }

  // browser_tabs_detach: wrapper gate; facade injects confirm:true into broker params.
  {
    const broker = makeBroker();
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
    await tools.ready;
    const h = tools.get('browser_tabs_detach').handler;
    await assert.rejects(
      () => h({ tab_id: 7 }),
      (error) => error?.code === 'CONFIRM_REQUIRED'
        && error.message === 'browser_tabs_detach requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.',
    );
    broker.calls.length = 0;
    const result = await h({ tab_id: 7, confirm: true });
    assert.deepEqual(result, { ok: true, echo: 'browser.detach' });
    assert.deepEqual(broker.calls, [
      { method: 'browser.detach', params: { tab_id: 7, confirm: true }, timeoutMs: undefined },
    ]);
  }

  // browser_activate_tab: transient (no gate, no injection) + SEC-09 attach matrix.
  {
    const broker = makeBroker();
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
    await tools.ready;
    const h = tools.get('browser_activate_tab').handler;
    await h({ tab_id: 7 });
    assert.deepEqual(broker.calls, [
      { method: 'browser.tabs', params: {}, timeoutMs: undefined },
      { method: 'browser.tabs.focus', params: { tab_id: 7 }, timeoutMs: undefined },
    ]);
    broker.calls.length = 0;
    await assert.rejects(
      () => h({ tab_id: 1 }),
      (error) => error?.code === 'TAB_ATTACH_REQUIRED'
        && error.message === 'browser.tabs.focus requires an explicitly attached tab. This tab is not attached. Click the Hermes Browser toolbar icon in Chrome, then try again. Call browser_tabs to list tabs, then browser_select_tab with confirm: true to attach the intended tab; arbitrary operations never attach on demand.'
        && JSON.stringify(error.details) === JSON.stringify({ method: 'browser.tabs.focus', tab_id: 1 }),
    );
    assert.deepEqual(broker.calls, [{ method: 'browser.tabs', params: {}, timeoutMs: undefined }], 'inventory fetched, action never sent');
    broker.calls.length = 0;
    await h({});
    assert.deepEqual(broker.calls, [
      { method: 'browser.tabs', params: {}, timeoutMs: undefined },
      { method: 'browser.tabs.focus', params: { tab_id: undefined }, timeoutMs: undefined },
    ]);
  }

  // browser_tabs_open: wrapper gate; normalization; facade confirm injection; agentTabIds.
  {
    const broker = makeBroker();
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
    await tools.ready;
    const h = tools.get('browser_tabs_open').handler;
    await assert.rejects(
      () => h({ url: 'https://example.test/' }),
      (error) => error?.code === 'CONFIRM_REQUIRED'
        && error.message === 'browser_tabs_open requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.',
    );
    broker.calls.length = 0;
    const result = await h({ url: 'HTTPS://Example.TEST/Path?q=1', confirm: true });
    assert.deepEqual(result, { id: 42 });
    assert.deepEqual(broker.calls, [
      { method: 'browser.tabs.open', params: { url: 'https://example.test/Path?q=1', focus: true, confirm: true }, timeoutMs: undefined },
    ]);
    assert.deepEqual([...broker.agentTabIds], [42]);
    broker.calls.length = 0;
    await h({ confirm: true });
    assert.deepEqual(broker.calls, [
      { method: 'browser.tabs.open', params: { url: 'about:blank', focus: true, confirm: true }, timeoutMs: undefined },
    ]);
    const broker2 = makeBroker({ openResult: { tab_id: 43 } });
    const tools2 = iso.trackTools(createBrowserTools(broker2, iso.toolOptions({ audit: false })));
    await tools2.ready;
    await tools2.get('browser_tabs_open').handler({ confirm: true });
    assert.deepEqual([...broker2.agentTabIds], [43]);
  }

  // tabs_focus / pin / unpin: transient + attach matrix.
  {
    const broker = makeBroker();
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
    await tools.ready;
    for (const [name, method] of [
      ['browser_tabs_focus', 'browser.tabs.focus'],
      ['browser_tabs_pin', 'browser.tabs.pin'],
      ['browser_tabs_unpin', 'browser.tabs.unpin'],
    ]) {
      broker.calls.length = 0;
      await tools.get(name).handler({ tab_id: 7 });
      assert.deepEqual(broker.calls, [
        { method: 'browser.tabs', params: {}, timeoutMs: undefined },
        { method, params: { tab_id: 7 }, timeoutMs: undefined },
      ], name);
      broker.calls.length = 0;
      await assert.rejects(
        () => tools.get(name).handler({ tab_id: 1 }),
        (error) => error?.code === 'TAB_ATTACH_REQUIRED'
          && error.message.startsWith(`${method} requires an explicitly attached tab. This tab is not attached.`),
        name,
      );
      assert.deepEqual(broker.calls, [{ method: 'browser.tabs', params: {}, timeoutMs: undefined }], name);
    }
  }

  // browser_tabs_close: managed gate; facade injection; attach matrix; dry-run plan
  // with the DRY_RUN_EFFECTS entry; composed annotations/schema.
  {
    const broker = makeBroker();
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
    await tools.ready;
    const h = tools.get('browser_tabs_close').handler;
    await assert.rejects(
      () => h({ tab_id: 7 }),
      (error) => error?.code === 'CONFIRM_REQUIRED'
        && error.message === 'browser_tabs_close requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.',
    );
    broker.calls.length = 0;
    await h({ tab_id: 7, confirm: true });
    assert.deepEqual(broker.calls, [
      { method: 'browser.tabs', params: {}, timeoutMs: undefined },
      { method: 'browser.tabs.close', params: { tab_id: 7, confirm: true }, timeoutMs: undefined },
    ]);
    broker.calls.length = 0;
    await assert.rejects(
      () => h({ tab_id: 1, confirm: true }),
      (error) => error?.code === 'TAB_ATTACH_REQUIRED'
        && JSON.stringify(error.details) === JSON.stringify({ method: 'browser.tabs.close', tab_id: 1 }),
    );
    assert.deepEqual(broker.calls, [{ method: 'browser.tabs', params: {}, timeoutMs: undefined }]);
    broker.calls.length = 0;
    const plan = await h({ tab_id: 7, dry_run: true });
    assert.deepEqual(plan, {
      ok: true,
      dry_run: true,
      tool: 'browser_tabs_close',
      action: null,
      target: { tab_id: 7 },
      confirm: null,
      confirm_required: true,
      effects: 'Closes the selected tab and discards its page state.',
      planned: true,
      note: 'No browser, extension, filesystem, process, token, or state change was made.',
    });
    assert.deepEqual(broker.calls, [], 'dry-run plan is broker-free');
    assert.deepEqual(tools.get('browser_tabs_close').annotations, {
      readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true,
    });
    assert.deepEqual(Object.keys(tools.get('browser_tabs_close').inputSchema), ['tab_id', 'confirm', 'dry_run']);
  }

  // browser_tabs_duplicate: facade injection + agentTabIds.add(new_tab_id).
  {
    const broker = makeBroker();
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
    await tools.ready;
    const result = await tools.get('browser_tabs_duplicate').handler({ tab_id: 7, confirm: true });
    assert.deepEqual(result, { new_tab_id: 99 });
    assert.deepEqual(broker.calls, [
      { method: 'browser.tabs', params: {}, timeoutMs: undefined },
      { method: 'browser.tabs.duplicate', params: { tab_id: 7, confirm: true }, timeoutMs: undefined },
    ]);
    assert.deepEqual([...broker.agentTabIds], [99]);
  }

  // browser_tabs_move: transient, no injection, undefined keys preserved.
  {
    const broker = makeBroker();
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
    await tools.ready;
    await tools.get('browser_tabs_move').handler({ tab_id: 7, window_id: 2, index: -1 });
    assert.deepEqual(broker.calls, [
      { method: 'browser.tabs', params: {}, timeoutMs: undefined },
      { method: 'browser.tabs.move', params: { tab_id: 7, window_id: 2, index: -1 }, timeoutMs: undefined },
    ]);
  }

  // browser_tabs_close_many: ids-row attach matrix (ids-path message variant).
  {
    const broker = makeBroker();
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
    await tools.ready;
    const h = tools.get('browser_tabs_close_many').handler;
    await h({ tab_ids: [7], confirm: true });
    assert.deepEqual(broker.calls, [
      { method: 'browser.tabs', params: {}, timeoutMs: undefined },
      { method: 'browser.tabs.close_many', params: { tab_ids: [7], confirm: true }, timeoutMs: undefined },
    ]);
    broker.calls.length = 0;
    await assert.rejects(
      () => h({ tab_ids: [1], confirm: true }),
      (error) => error?.code === 'TAB_ATTACH_REQUIRED'
        && error.message === 'browser.tabs.close_many requires an explicitly attached tab. Tab 1 is not attached. Call browser_tabs to list tabs, then browser_select_tab with confirm: true to attach the intended tab; arbitrary operations never attach on demand.'
        && JSON.stringify(error.details) === JSON.stringify({ method: 'browser.tabs.close_many', tab_id: 1 }),
    );
    assert.deepEqual(broker.calls, [{ method: 'browser.tabs', params: {}, timeoutMs: undefined }]);
  }

  // browser_tabs_group: agent_only mirror in SEC-09 ids + handler; style resolution;
  // result merge; no-agent error before any broker call; agent_only:false attach row.
  {
    const broker = makeBroker({ agentTabIds: [7] });
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
    await tools.ready;
    const h = tools.get('browser_tabs_group').handler;
    const result = await h({ tab_ids: [7, 8], confirm: true });
    assert.deepEqual(result, {
      group_id: 'G1', grouped_tab_ids: [7], skipped_tab_ids: [8],
      title: '🤖 Hermes', color: 'blue', collapsed: true,
    });
    assert.deepEqual(broker.calls, [
      { method: 'browser.tabs', params: {}, timeoutMs: undefined },
      { method: 'browser.tabs.group', params: { tab_ids: [7], title: '🤖 Hermes', color: 'blue', collapsed: true, confirm: true }, timeoutMs: undefined },
    ]);
    broker.calls.length = 0;
    const taskResult = await h({ tab_ids: [7], task: 'research docs', confirm: true });
    assert.deepEqual(taskResult, {
      group_id: 'G1', grouped_tab_ids: [7], skipped_tab_ids: [],
      title: '🔍 research docs', color: 'purple', collapsed: true,
    });
    broker.calls.length = 0;
    const titleResult = await h({ tab_ids: [7], title: 'My Group', color: 'red', collapsed: false, confirm: true });
    assert.deepEqual(titleResult, {
      group_id: 'G1', grouped_tab_ids: [7], skipped_tab_ids: [],
      title: 'My Group', color: 'red', collapsed: false,
    });
    assert.deepEqual(broker.calls, [
      { method: 'browser.tabs', params: {}, timeoutMs: undefined },
      { method: 'browser.tabs.group', params: { tab_ids: [7], title: 'My Group', color: 'red', collapsed: false, confirm: true }, timeoutMs: undefined },
    ]);
    // No agent tabs: handler error, ZERO broker calls (ids mirror empties the preflight).
    const broker2 = makeBroker({ agentTabIds: [] });
    const tools2 = iso.trackTools(createBrowserTools(broker2, iso.toolOptions({ audit: false })));
    await tools2.ready;
    await assert.rejects(
      () => tools2.get('browser_tabs_group').handler({ tab_ids: [7], confirm: true }),
      (error) => error instanceof Error
        && error.message === 'No Hermes-created tabs in this session to group. Open a tab with browser_tabs_open first, or set agent_only:false to group an existing tab explicitly.',
    );
    assert.deepEqual(broker2.calls, [], 'no inventory fetch and no group call');
    // agent_only:false sends every id to the attach check.
    broker.calls.length = 0;
    await assert.rejects(
      () => h({ tab_ids: [7, 8], agent_only: false, confirm: true }),
      (error) => error?.code === 'TAB_ATTACH_REQUIRED'
        && error.message === 'browser.tabs.group requires an explicitly attached tab. Tab 8 is not attached. Call browser_tabs to list tabs, then browser_select_tab with confirm: true to attach the intended tab; arbitrary operations never attach on demand.'
        && JSON.stringify(error.details) === JSON.stringify({ method: 'browser.tabs.group', tab_id: 8 }),
    );
    assert.deepEqual(broker.calls, [{ method: 'browser.tabs', params: {}, timeoutMs: undefined }]);
    // Wrapper gate.
    await assert.rejects(
      () => h({ tab_ids: [7] }),
      (error) => error?.code === 'CONFIRM_REQUIRED'
        && error.message === 'browser_tabs_group requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.',
    );
  }

  // browser_tabs_ungroup: managed gate + injection.
  {
    const broker = makeBroker();
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
    await tools.ready;
    await tools.get('browser_tabs_ungroup').handler({ tab_ids: [7], confirm: true });
    assert.deepEqual(broker.calls, [
      { method: 'browser.tabs', params: {}, timeoutMs: undefined },
      { method: 'browser.tabs.ungroup', params: { tab_ids: [7], confirm: true }, timeoutMs: undefined },
    ]);
  }

  // browser_tabs_discard: facade injection keeps tab_ids undefined key; agentTabIds
  // swap; generic dry-run plan; composed schema is the extended zod object.
  {
    const broker = makeBroker({ agentTabIds: [7, 8] });
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
    await tools.ready;
    const h = tools.get('browser_tabs_discard').handler;
    const result = await h({ tab_id: 7, confirm: true });
    assert.deepEqual(result, { replaced: [{ from: 7, to: 70 }] });
    assert.deepEqual(broker.calls, [
      { method: 'browser.tabs', params: {}, timeoutMs: undefined },
      { method: 'browser.tabs.discard', params: { tab_id: 7, tab_ids: undefined, confirm: true }, timeoutMs: undefined },
    ]);
    assert.deepEqual([...broker.agentTabIds].sort((a, b) => a - b), [8, 70]);
    broker.calls.length = 0;
    const plan = await h({ tab_id: 7, dry_run: true });
    assert.deepEqual(plan, {
      ok: true,
      dry_run: true,
      tool: 'browser_tabs_discard',
      action: null,
      target: { tab_id: 7 },
      confirm: null,
      confirm_required: true,
      effects: 'Destructive browser/extension/storage operation not executed.',
      planned: true,
      note: 'No browser, extension, filesystem, process, token, or state change was made.',
    });
    assert.deepEqual(broker.calls, []);
    // Composed schema: safeExtend added confirm/dry_run to the refined zod object.
    const schema = tools.get('browser_tabs_discard').inputSchema;
    assert.equal(typeof schema.safeParse, 'function');
    assert.equal(schema.safeParse({ tab_id: 7, confirm: false }).success, false, 'confirm literal(true) enforced -> wrapper extended the schema');
    assert.equal(schema.safeParse({ tab_id: 7, confirm: true }).success, true);
    assert.equal(schema.safeParse({}).success, false, 'refine still enforced');
    assert.deepEqual(schema.safeParse({}).error.issues.map((issue) => issue.message), ['Provide tab_id or tab_ids.']);
  }

  // browser_tabs_restore: managed gate; SEC-09 row is browser-level -> NO inventory
  // preflight; facade injection; generic dry-run plan.
  {
    const broker = makeBroker();
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
    await tools.ready;
    const h = tools.get('browser_tabs_restore').handler;
    await assert.rejects(
      () => h({ tab_id: 7 }),
      (error) => error?.code === 'CONFIRM_REQUIRED'
        && error.message === 'browser_tabs_restore requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.',
    );
    broker.calls.length = 0;
    await h({ tab_id: 7, confirm: true });
    assert.deepEqual(broker.calls, [
      { method: 'browser.tabs.restore', params: { tab_id: 7, tab_ids: undefined, confirm: true }, timeoutMs: undefined },
    ], 'no browser.tabs inventory fetch before restore');
    broker.calls.length = 0;
    const plan = await h({ tab_id: 7, dry_run: true });
    assert.equal(plan.dry_run, true);
    assert.equal(plan.confirm_required, true);
    assert.deepEqual(broker.calls, []);
  }

  // browser_tabs_search: read-only raw passthrough, no preflight, schema NOT extended.
  {
    const broker = makeBroker();
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
    await tools.ready;
    const h = tools.get('browser_tabs_search').handler;
    const args = { query: 'app', limit: 5 };
    await h(args);
    assert.equal(broker.calls.length, 1);
    assert.equal(broker.calls[0].method, 'browser.tabs.search');
    assert.equal(broker.calls[0].params, args, 'raw args identity preserved through the facade');
    broker.calls.length = 0;
    await h({});
    assert.deepEqual(broker.calls, [{ method: 'browser.tabs.search', params: {}, timeoutMs: undefined }]);
    const schema = tools.get('browser_tabs_search').inputSchema;
    assert.equal(schema.safeParse({ query: 'x', confirm: false }).success, true, 'read-only tool: wrapper did NOT extend the schema (confirm stripped as unknown)');
  }

  // browser_snapshot: read-only + attach matrix; undefined keys; schema not extended.
  {
    const broker = makeBroker();
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
    await tools.ready;
    const h = tools.get('browser_snapshot').handler;
    await h({ tab_id: 7 });
    assert.deepEqual(broker.calls, [
      { method: 'browser.tabs', params: {}, timeoutMs: undefined },
      { method: 'browser.snapshot', params: { tab_id: 7, full: false, frame_id: undefined, max_chars: undefined }, timeoutMs: undefined },
    ]);
    broker.calls.length = 0;
    await assert.rejects(
      () => h({ tab_id: 1 }),
      (error) => error?.code === 'TAB_ATTACH_REQUIRED'
        && JSON.stringify(error.details) === JSON.stringify({ method: 'browser.snapshot', tab_id: 1 }),
    );
    assert.deepEqual(broker.calls, [{ method: 'browser.tabs', params: {}, timeoutMs: undefined }]);
    assert.deepEqual(Object.keys(tools.get('browser_snapshot').inputSchema), ['tab_id', 'foreground', 'full', 'frame_id', 'max_chars']);
  }

  // browser_navigate: recorder description suffix; normalization; attach matrix;
  // dry_run fails closed at the facade (transient tools have no generic plan).
  {
    const broker = makeBroker();
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
    await tools.ready;
    const h = tools.get('browser_navigate').handler;
    assert.ok(tools.get('browser_navigate').description.includes(' Recording contract: when a recording is active this action is recorded after it completes.'),
      'recorder wrapper appended the recording contract');
    await h({ tab_id: 7, url: 'HTTPS://Example.TEST/Path' });
    assert.deepEqual(broker.calls, [
      { method: 'browser.tabs', params: {}, timeoutMs: undefined },
      { method: 'browser.navigate', params: { tab_id: 7, url: 'https://example.test/Path' }, timeoutMs: undefined },
    ]);
    broker.calls.length = 0;
    await assert.rejects(
      () => h({ tab_id: 1, url: 'https://x.test/' }),
      (error) => error?.code === 'TAB_ATTACH_REQUIRED'
        && JSON.stringify(error.details) === JSON.stringify({ method: 'browser.navigate', tab_id: 1 }),
    );
    assert.deepEqual(broker.calls, [{ method: 'browser.tabs', params: {}, timeoutMs: undefined }]);
    broker.calls.length = 0;
    await assert.rejects(
      () => h({ tab_id: 7, url: 'https://x.test/', dry_run: true }),
      (error) => error?.code === 'DRY_RUN_WRITE_BLOCKED'
        && error.message === 'browser.navigate was blocked because the active SEC-13 call is a dry-run.'
        && JSON.stringify(error.details) === JSON.stringify({ tool: 'browser_navigate', confirm_required: false }),
    );
    assert.deepEqual(broker.calls, [], 'facade blocked the write before any broker call');
  }

  // back / forward / reload / stop: transient flows + recording-contract suffixes.
  {
    const broker = makeBroker();
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
    await tools.ready;
    for (const [name, method, recordable] of [
      ['browser_back', 'browser.back', true],
      ['browser_forward', 'browser.forward', true],
      ['browser_reload', 'browser.reload', true],
      ['browser_stop', 'browser.stop', false],
    ]) {
      broker.calls.length = 0;
      await tools.get(name).handler({ tab_id: 7 });
      const expectedParams = name === 'browser_reload' ? { tab_id: 7, ignore_cache: false } : { tab_id: 7 };
      assert.deepEqual(broker.calls, [
        { method: 'browser.tabs', params: {}, timeoutMs: undefined },
        { method, params: expectedParams, timeoutMs: undefined },
      ], name);
      assert.equal(tools.get(name).description.includes(' Recording contract:'), recordable, `${name} recording contract suffix`);
    }
    broker.calls.length = 0;
    await tools.get('browser_reload').handler({ tab_id: 7, ignore_cache: true });
    assert.deepEqual(broker.calls[1], { method: 'browser.reload', params: { tab_id: 7, ignore_cache: true }, timeoutMs: undefined });
  }

  // browser_frames / browser_find: read-only + attach matrix.
  {
    const broker = makeBroker();
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
    await tools.ready;
    await tools.get('browser_frames').handler({ tab_id: 7 });
    assert.deepEqual(broker.calls, [
      { method: 'browser.tabs', params: {}, timeoutMs: undefined },
      { method: 'browser.frames', params: { tab_id: 7 }, timeoutMs: undefined },
    ]);
    broker.calls.length = 0;
    await tools.get('browser_find').handler({ tab_id: 7, query: 'hello' });
    assert.deepEqual(broker.calls, [
      { method: 'browser.tabs', params: {}, timeoutMs: undefined },
      { method: 'browser.find', params: { tab_id: 7, query: 'hello', frame_id: undefined, limit: 20 }, timeoutMs: undefined },
    ]);
  }

  // browser_evaluate: automation exception (no confirm gate); own dry-run plan;
  // attach matrix; composed annotations/schema unchanged (not managed).
  {
    const broker = makeBroker();
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
    await tools.ready;
    const h = tools.get('browser_evaluate').handler;
    await h({ tab_id: 7, script: '1+1' });
    assert.deepEqual(broker.calls, [
      { method: 'browser.tabs', params: {}, timeoutMs: undefined },
      { method: 'browser.evaluate', params: { tab_id: 7, script: '1+1', frame_id: undefined }, timeoutMs: undefined },
    ]);
    broker.calls.length = 0;
    const plan = await h({ tab_id: 7, script: '1+1', dry_run: true });
    assert.deepEqual(plan, {
      ok: true,
      dry_run: true,
      tool: 'browser_evaluate',
      action: null,
      target: { tab_id: 7 },
      confirm_required: false,
      effects: 'Executes JavaScript in the selected page or frame; not executed.',
      planned: true,
      note: 'No script was executed and the script body was not echoed.',
    });
    assert.deepEqual(broker.calls, [], 'own dry-run plan is broker-free');
    const planFrame = await h({ tab_id: 7, script: '1+1', frame_id: 'F1', dry_run: true });
    assert.deepEqual(planFrame.target, { tab_id: 7, frame_id: 'F1' });
    broker.calls.length = 0;
    await assert.rejects(
      () => h({ tab_id: 1, script: '1+1' }),
      (error) => error?.code === 'TAB_ATTACH_REQUIRED'
        && JSON.stringify(error.details) === JSON.stringify({ method: 'browser.evaluate', tab_id: 1 }),
    );
    assert.deepEqual(broker.calls, [{ method: 'browser.tabs', params: {}, timeoutMs: undefined }]);
    assert.deepEqual(tools.get('browser_evaluate').annotations, destructiveAction);
    assert.deepEqual(Object.keys(tools.get('browser_evaluate').inputSchema), ['tab_id', 'foreground', 'script', 'frame_id', 'dry_run']);
  }

  // browser_accessibility_snapshot: read-only + attach matrix + max_nodes default.
  {
    const broker = makeBroker();
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
    await tools.ready;
    await tools.get('browser_accessibility_snapshot').handler({ tab_id: 7 });
    assert.deepEqual(broker.calls, [
      { method: 'browser.tabs', params: {}, timeoutMs: undefined },
      { method: 'browser.accessibility_snapshot', params: { tab_id: 7, max_nodes: 500 }, timeoutMs: undefined },
    ]);
  }

  // Confirmed transient/read-only composed calls: the facade must NOT inject
  // confirm into their broker params (review turn 31 observation 1 closure).
  {
    const broker = makeBroker();
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
    await tools.ready;
    broker.calls.length = 0;
    await tools.get('browser_activate_tab').handler({ tab_id: 7, confirm: true });
    assert.deepEqual(broker.calls, [
      { method: 'browser.tabs', params: {}, timeoutMs: undefined },
      { method: 'browser.tabs.focus', params: { tab_id: 7 }, timeoutMs: undefined },
    ]);
    assert.ok(!('confirm' in broker.calls[1].params), 'transient activate_tab: no facade injection');
    broker.calls.length = 0;
    await tools.get('browser_navigate').handler({ tab_id: 7, url: 'https://example.test/', confirm: true });
    assert.deepEqual(broker.calls[1], { method: 'browser.navigate', params: { tab_id: 7, url: 'https://example.test/' }, timeoutMs: undefined });
    assert.ok(!('confirm' in broker.calls[1].params), 'transient navigate: no facade injection');
    broker.calls.length = 0;
    await tools.get('browser_snapshot').handler({ tab_id: 7, confirm: true });
    assert.deepEqual(broker.calls[1], { method: 'browser.snapshot', params: { tab_id: 7, full: false, frame_id: undefined, max_chars: undefined }, timeoutMs: undefined });
    assert.ok(!('confirm' in broker.calls[1].params), 'read-only snapshot: no facade injection');
  }
});
