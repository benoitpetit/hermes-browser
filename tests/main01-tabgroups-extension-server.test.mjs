import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { createTabGroupsToolDefinitions } from '../src/tab-groups-tools.mjs';
import { createExtensionToolDefinitions } from '../src/extension-tools.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

const browserAction = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const destructiveAction = { ...browserAction, destructiveHint: true };

// ---------------------------------------------------------------------------
// browser_tab_groups
// ---------------------------------------------------------------------------

function tabGroupsFixture(overrides = {}) {
  const calls = [];
  const broker = overrides.broker ?? {
    async request(method, params) { calls.push({ method, params }); return { ok: true, echo: method }; },
  };
  const base = overrides.base ?? {
    tab_id: z.number().int().positive().optional(),
    foreground: z.boolean().optional().default(false),
  };
  const definitions = createTabGroupsToolDefinitions({ base, browserAction, broker });
  const def = new Map(definitions).get('browser_tab_groups');
  return { calls, broker, base, def, definitions };
}

test('MAIN-01 tab_groups slice preserves factory validation, schema, and handler branches', async () => {
  assert.throws(() => createTabGroupsToolDefinitions({}), /base is required/);
  assert.throws(() => createTabGroupsToolDefinitions({ base: {} }), /browserAction is required/);
  assert.throws(() => createTabGroupsToolDefinitions({ base: {}, browserAction }), /broker is required/);
  assert.throws(() => createTabGroupsToolDefinitions({ base: {}, browserAction, broker: {} }), /broker\.request is required/);

  const { def, definitions, base } = tabGroupsFixture();
  assert.deepEqual(definitions.map(([name]) => name), ['browser_tab_groups']);
  assert.equal(expectedTools.indexOf('browser_tab_groups'), 103);
  assert.equal(def.annotations, browserAction, 'annotations identity');
  const schema = def.inputSchema;
  // base spread: foreground comes from base untouched; tab_id is overridden by
  // the tool's own field (declared after the spread).
  assert.equal(schema.foreground, base.foreground, 'base spread identity for foreground');
  assert.notEqual(schema.tab_id, base.tab_id, 'tab_groups declares its own tab_id after the base spread');
  assert.equal(schema.tab_id.safeParse(0).success, false, 'tab_id positive');
  assert.equal(schema.tab_id.safeParse(-1).success, false);
  assert.equal(schema.tab_id.safeParse(1.5).success, false, 'tab_id int');
  assert.equal(schema.tab_id.safeParse(2).success, true);
  assert.equal(schema.tab_id.safeParse(undefined).success, true, 'tab_id optional');
  assert.equal(schema.action.safeParse(undefined).data, 'list', 'action default list');
  assert.equal(schema.action.safeParse('bogus').success, false, 'action enum');
  for (const action of ['save', 'list', 'restore', 'delete', 'update', 'reorder']) {
    assert.equal(schema.action.safeParse(action).success, true, `action ${action}`);
  }
  assert.equal(schema.group_id.safeParse(0).success, false, 'group_id min 1');
  assert.equal(schema.group_id.safeParse(1.5).success, false, 'group_id int');
  assert.equal(schema.group_id.safeParse(3).success, true);
  assert.equal(schema.saved_id.safeParse('').success, false, 'saved_id min 1');
  assert.equal(schema.saved_id.safeParse('x'.repeat(121)).success, false, 'saved_id max 120');
  assert.equal(schema.saved_id.safeParse('abc').success, true);
  assert.equal(schema.name.safeParse('').success, false, 'name min 1');
  assert.equal(schema.name.safeParse('x'.repeat(81)).success, false, 'name max 80');
  assert.equal(schema.name.safeParse('g').success, true);
  assert.equal(schema.color.safeParse('').success, false, 'color min 1');
  assert.equal(schema.color.safeParse('x'.repeat(21)).success, false, 'color max 20');
  assert.equal(schema.color.safeParse('blue').success, true);
  assert.equal(schema.tab_order.safeParse([]).success, false, 'tab_order min 1');
  assert.equal(schema.tab_order.safeParse(new Array(101).fill('a')).success, false, 'tab_order max 100');
  assert.equal(schema.tab_order.safeParse(['a']).success, true);
  assert.equal(schema.tab_order.safeParse(['']).success, false, 'tab_order item min 1');
  assert.equal(schema.tab_order.safeParse(['x'.repeat(4001)]).success, false, 'tab_order item max 4000');
  assert.equal(schema.confirm.safeParse(true).success, true);
  assert.equal(schema.confirm.safeParse(false).success, false, 'confirm is z.literal(true)');
  assert.equal(schema.confirm.safeParse(undefined).success, true, 'confirm optional');

  // Handler-level save gate (direct call, no outer wrapper): exact message.
  {
    const { def: d, calls } = tabGroupsFixture();
    await assert.rejects(
      () => d.handler({ action: 'save', name: 'g' }),
      (error) => error?.code === 'CONFIRM_REQUIRED' && error.message === 'browser_tab_groups save requires confirm: true.',
    );
    assert.equal(calls.length, 0, 'gated save never reaches the broker');
  }
  // Confirmed save forwards every raw arg and forces action/confirm.
  {
    const { def: d, calls } = tabGroupsFixture();
    const rawArgs = { action: 'save', name: 'g', group_id: 2, color: 'blue', confirm: true, extra: 'forwarded' };
    const result = await d.handler(rawArgs);
    assert.deepEqual(result, { ok: true, echo: 'browser.tab_groups' });
    assert.deepEqual(calls[0], {
      method: 'browser.tab_groups',
      params: { action: 'save', name: 'g', group_id: 2, color: 'blue', confirm: true, extra: 'forwarded' },
    });
    assert.notEqual(calls[0].params, rawArgs, 'save builds a new params object (spread + overrides)');
    assert.deepEqual(rawArgs, { action: 'save', name: 'g', group_id: 2, color: 'blue', confirm: true, extra: 'forwarded' }, 'raw args not mutated');
  }
  // Non-save actions pass the RAW args object through by identity, with no
  // handler-level confirmation gate (the outer SEC-13 wrapper owns those).
  {
    const { def: d, calls } = tabGroupsFixture();
    const rawArgs = { action: 'list', group_id: 3 };
    await d.handler(rawArgs);
    assert.equal(calls[0].method, 'browser.tab_groups');
    assert.equal(calls[0].params, rawArgs, 'list forwards the identical args object');
  }
  {
    const { def: d, calls } = tabGroupsFixture();
    const rawArgs = {};
    await d.handler(rawArgs);
    assert.equal(calls[0].params, rawArgs, 'default list forwards raw args unchanged (no action injected)');
  }
  for (const action of ['restore', 'delete', 'update', 'reorder']) {
    const { def: d, calls } = tabGroupsFixture();
    const rawArgs = { action, saved_id: 's1' };
    await d.handler(rawArgs);
    assert.equal(calls.length, 1, `${action} without confirm reaches the broker at handler level`);
    assert.equal(calls[0].params, rawArgs, `${action} forwards the identical args object`);
  }
  // An unknown action is not save, so it falls through to the raw forward.
  {
    const { def: d, calls } = tabGroupsFixture();
    const rawArgs = { action: 'bogus' };
    await d.handler(rawArgs);
    assert.equal(calls[0].method, 'browser.tab_groups');
    assert.equal(calls[0].params, rawArgs);
  }
});

// ---------------------------------------------------------------------------
// browser_extension
// ---------------------------------------------------------------------------

function extensionFixture(overrides = {}) {
  const calls = [];
  const broker = overrides.broker ?? {
    async request(method, params) { calls.push({ method, params }); return { ok: true, echo: method }; },
  };
  const base = overrides.base ?? {
    tab_id: z.number().int().positive().optional(),
    foreground: z.boolean().optional().default(false),
  };
  const definitions = createExtensionToolDefinitions({ base, destructiveAction, broker });
  const def = new Map(definitions).get('browser_extension');
  return { calls, broker, base, def, definitions };
}

test('MAIN-01 extension slice preserves factory validation, schema, and handler branches', async () => {
  assert.throws(() => createExtensionToolDefinitions({}), /base is required/);
  assert.throws(() => createExtensionToolDefinitions({ base: {} }), /destructiveAction is required/);
  assert.throws(() => createExtensionToolDefinitions({ base: {}, destructiveAction }), /broker is required/);
  assert.throws(() => createExtensionToolDefinitions({ base: {}, destructiveAction, broker: {} }), /broker\.request is required/);

  const { def, definitions, base } = extensionFixture();
  assert.deepEqual(definitions.map(([name]) => name), ['browser_extension']);
  assert.equal(expectedTools.indexOf('browser_extension'), 104);
  assert.equal(def.annotations, destructiveAction, 'annotations identity');
  const schema = def.inputSchema;
  assert.equal(schema.tab_id, base.tab_id, 'base spread identity for tab_id');
  assert.equal(schema.foreground, base.foreground, 'base spread identity for foreground');
  assert.equal(schema.action.safeParse(undefined).data, 'status', 'action default status');
  assert.equal(schema.action.safeParse('bogus').success, false, 'action enum');
  for (const action of ['status', 'open_page', 'reload']) {
    assert.equal(schema.action.safeParse(action).success, true, `action ${action}`);
  }
  assert.equal(schema.confirm.safeParse(true).success, true);
  assert.equal(schema.confirm.safeParse(false).success, false, 'confirm is z.literal(true)');
  assert.equal(schema.confirm.safeParse(undefined).success, true, 'confirm optional');

  // Handler-level gates (direct call, no outer wrapper): exact messages.
  {
    const { def: d, calls } = extensionFixture();
    await assert.rejects(
      () => d.handler({ action: 'open_page' }),
      (error) => error?.code === 'CONFIRM_REQUIRED' && error.message === 'browser_extension open_page requires confirm: true.',
    );
    await assert.rejects(
      () => d.handler({ action: 'reload' }),
      (error) => error?.code === 'CONFIRM_REQUIRED' && error.message === 'browser_extension reload requires confirm: true.',
    );
    assert.equal(calls.length, 0, 'gated actions never reach the broker');
  }
  // The handler always builds a NEW params object: action defaults to status
  // and confirm is included only when strictly true.
  {
    const { def: d, calls } = extensionFixture();
    const rawArgs = {};
    await d.handler(rawArgs);
    assert.deepEqual(calls[0], { method: 'browser.extension', params: { action: 'status' } });
    assert.notEqual(calls[0].params, rawArgs);
    assert.equal('confirm' in calls[0].params, false, 'no confirm key unless confirm === true');
  }
  {
    const { def: d, calls } = extensionFixture();
    await d.handler({ action: 'status', confirm: true });
    assert.deepEqual(calls[0].params, { action: 'status', confirm: true });
  }
  {
    const { def: d, calls } = extensionFixture();
    await d.handler({ action: 'open_page', confirm: true });
    assert.deepEqual(calls[0].params, { action: 'open_page', confirm: true });
    await d.handler({ action: 'reload', confirm: true });
    assert.deepEqual(calls[1].params, { action: 'reload', confirm: true });
  }
  // Unknown actions are neither open_page nor reload: no handler-level gate,
  // they fall through to the broker with the raw action echoed.
  {
    const { def: d, calls } = extensionFixture();
    await d.handler({ action: 'bogus' });
    assert.deepEqual(calls[0].params, { action: 'bogus' });
    assert.equal('confirm' in calls[0].params, false);
    await d.handler({ action: 'bogus', confirm: true });
    assert.deepEqual(calls[1].params, { action: 'bogus', confirm: true });
  }
});

// ---------------------------------------------------------------------------
// Composition through createBrowserTools (SEC-09 mirror + outermost SEC-13
// wrapper included; both stay in browser-tools.mjs)
// ---------------------------------------------------------------------------

test('MAIN-01 tab_groups/extension composition preserves 107 slots, positions, wrapper gates, and dispatch', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-main01-tgext-' });
  const calls = [];
  const broker = {
    status: () => ({ connected: false, attachedTabs: [] }),
    async request(method, params) { calls.push({ method, params }); return { ok: true, echo: method }; },
  };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
  await tools.ready;
  assert.equal(tools.size, 107);
  assert.deepEqual([...tools.keys()], expectedTools);
  assert.deepEqual([...tools.keys()].slice(103, 105), ['browser_tab_groups', 'browser_extension']);
  const tg = tools.get('browser_tab_groups').handler;
  const ext = tools.get('browser_extension').handler;
  const drain = () => calls.splice(0, calls.length);

  // The outermost SEC-13 wrapper gates real execution even for direct composed
  // calls (characterized by probe); gated calls never reach the broker.
  await assert.rejects(
    tg({ action: 'save', name: 'g' }),
    (error) => error?.code === 'CONFIRM_REQUIRED'
      && error.message === 'browser_tab_groups action save requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.',
  );
  await assert.rejects(
    tg({ action: 'restore', saved_id: 's1' }),
    (error) => error?.code === 'CONFIRM_REQUIRED'
      && error.message === 'browser_tab_groups action restore requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.',
  );
  await assert.rejects(
    ext({ action: 'open_page' }),
    (error) => error?.code === 'CONFIRM_REQUIRED'
      && error.message === 'browser_extension action open_page requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.',
  );
  await assert.rejects(
    ext({ action: 'reload' }),
    (error) => error?.code === 'CONFIRM_REQUIRED'
      && error.message === 'browser_extension action reload requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.',
  );
  await assert.rejects(
    ext({ action: 'bogus' }),
    (error) => {
      if (error?.code !== 'CONFIRM_REQUIRED') return false;
      if (error.message !== 'browser_extension action bogus requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.') return false;
      try {
        assert.deepEqual(error.details, { confirm_required: true, action: 'bogus' });
        return true;
      } catch { return false; }
    },
  );
  assert.equal(calls.length, 0, 'gated calls never reach the broker');

  // Read-only list/status stay ungated and forward raw params (no inventory
  // prefetch for these actions).
  await tg({});
  assert.deepEqual(drain(), [{ method: 'browser.tab_groups', params: {} }]);
  await tg({ action: 'list', group_id: 3 });
  assert.deepEqual(drain(), [{ method: 'browser.tab_groups', params: { action: 'list', group_id: 3 } }]);
  await ext({});
  assert.deepEqual(drain(), [{ method: 'browser.extension', params: { action: 'status' } }]);

  // Confirmed save: the SEC-09 attach preflight (which stays in
  // browser-tools.mjs) fetches the tab inventory first; the synthetic broker
  // returns a non-array inventory (protocol anomaly) so the server defers to
  // the extension and the save proceeds.
  await tg({ action: 'save', name: 'g', confirm: true });
  assert.deepEqual(drain(), [
    { method: 'browser.tabs', params: {} },
    { method: 'browser.tab_groups', params: { action: 'save', name: 'g', confirm: true } },
  ]);
  // Other confirmed writes pass straight through with raw params.
  await tg({ action: 'restore', saved_id: 's1', confirm: true });
  assert.deepEqual(drain(), [{ method: 'browser.tab_groups', params: { action: 'restore', saved_id: 's1', confirm: true } }]);
  // Review-24 closure: delete/update/reorder also pass straight through with
  // NO inventory preflight — exactly one broker call each, raw params
  // (characterized by probe; tab-policy assigns every non-save action the same
  // ENFORCEMENT_BROWSER default).
  await tg({ action: 'delete', saved_id: 's1', confirm: true });
  assert.deepEqual(drain(), [{ method: 'browser.tab_groups', params: { action: 'delete', saved_id: 's1', confirm: true } }]);
  await tg({ action: 'update', group_id: 2, name: 'n', confirm: true });
  assert.deepEqual(drain(), [{ method: 'browser.tab_groups', params: { action: 'update', group_id: 2, name: 'n', confirm: true } }]);
  await tg({ action: 'reorder', group_id: 2, tab_order: ['a'], confirm: true });
  assert.deepEqual(drain(), [{ method: 'browser.tab_groups', params: { action: 'reorder', group_id: 2, tab_order: ['a'], confirm: true } }]);
  await ext({ action: 'open_page', confirm: true });
  assert.deepEqual(drain(), [{ method: 'browser.extension', params: { action: 'open_page', confirm: true } }]);
  // Unknown action with confirm falls through to the broker (characterized).
  await ext({ action: 'bogus', confirm: true });
  assert.deepEqual(drain(), [{ method: 'browser.extension', params: { action: 'bogus', confirm: true } }]);

  // dry_run executes nothing at the broker.
  await tg({ action: 'save', name: 'g', confirm: true, dry_run: true });
  await ext({ action: 'open_page', confirm: true, dry_run: true });
  assert.deepEqual(drain(), [], 'dry_run makes zero broker calls');
});
