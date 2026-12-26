import test from 'node:test';
import assert from 'node:assert/strict';
import { loadBackground } from './extension-background-harness.mjs';

// SEC-09 operation-matrix behavioral coverage + lifecycle redesign + pinning.
// Drives the real extension/background.js through the synthetic harness.

async function env2(options = {}) {
  return loadBackground({
    tabs: [{ id: 1, url: 'https://a.test/', active: true }, { id: 2, url: 'https://b.test/' }, { id: 3, url: 'https://c.test/' }],
    cookieJar: [{ name: 'seed', value: 'v', domain: 'b.test', path: '/', url: 'https://b.test/' }],
    ...options,
  });
}

// SEC-13 confirmation is supplied only for managed writes so these SEC-09
// cells continue to prove attach/validation behavior instead of stopping at
// the earlier universal confirmation gate. Transient/read-only/automation
// operations deliberately remain unconfirmed.
const SEC13_WRITE_OPS = new Set([
  'browser.pdf', 'browser.cookies_set', 'browser.tabs.close', 'browser.tabs.close_many',
  'browser.tabs.group', 'browser.tabs.ungroup', 'browser.tabs.discard', 'browser.tabs.restore',
  'browser.watch.events_start',
]);
const withSec13Confirmation = ([method, params]) => [
  method,
  SEC13_WRITE_OPS.has(method) ? { ...params, confirm: true } : params,
];

// Representative arbitrary tab operations and the params that target tab 2.
const ARBITRARY_OPS = [
  ['browser.navigate', { tab_id: 2, url: 'https://c.test/' }],
  ['browser.evaluate', { tab_id: 2, script: '1+1' }],
  ['browser.snapshot', { tab_id: 2 }],
  ['browser.pdf', { tab_id: 2 }],
  ['browser.cookies_list', { tab_id: 2 }],
  ['browser.cookies_set', { tab_id: 2, cookie: { name: 'a', value: '1' } }],
  ['browser.storage_kv', { tab_id: 2, action: 'keys', storage: 'local_storage' }],
  ['browser.screenshot', { tab_id: 2 }],
  ['browser.tabs.pin', { tab_id: 2 }],
  ['browser.tabs.move', { tab_id: 2, index: 0 }],
  ['browser.tabs.close', { tab_id: 2 }],
  ['browser.tabs.close_many', { tab_ids: [2] }],
  ['browser.tabs.group', { tab_ids: [2] }],
  ['browser.tabs.ungroup', { tab_ids: [2] }],
  ['browser.trace', { tab_id: 2, action: 'status' }],
  ['browser.watch.events_start', { tab_id: 2 }],
].map(withSec13Confirmation);

// Matches an attach/consent rejection (as opposed to a harness DOM/capture limit).
// Confirmation errors do not satisfy this SEC-09 assertion.
const ATTACH_GATE = /not attached|attach required|none is selected|select_tab|TAB_ATTACH_REQUIRED|Debugger is not attached/i;

// Ops that fully succeed in the synthetic harness once tab 2 is attached.
const ATTACHED_OK_OPS = [
  ['browser.navigate', { tab_id: 2, url: 'https://c.test/' }],
  ['browser.evaluate', { tab_id: 2, script: '1+1' }],
  ['browser.pdf', { tab_id: 2 }],
  ['browser.cookies_list', { tab_id: 2 }],
  ['browser.cookies_set', { tab_id: 2, cookie: { name: 'a', value: '1', url: 'https://b.test/' } }],
  ['browser.storage_kv', { tab_id: 2, action: 'keys', storage: 'local_storage' }],
  ['browser.tabs.pin', { tab_id: 2 }],
  ['browser.tabs.move', { tab_id: 2, index: 0 }],
  ['browser.tabs.close', { tab_id: 2 }],
  ['browser.tabs.close_many', { tab_ids: [2] }],
  ['browser.tabs.group', { tab_ids: [2] }],
  ['browser.tabs.ungroup', { tab_ids: [2] }],
  ['browser.trace', { tab_id: 2, action: 'status' }],
  ['browser.watch.events_start', { tab_id: 2 }],
].map(withSec13Confirmation);
// Ops that pass the attach gate but hit synthetic-harness DOM/capture limits
// (document.querySelectorAll / overlay hide) rather than an attach rejection.
const ATTACHED_GATE_ONLY_OPS = [
  ['browser.snapshot', { tab_id: 2 }],
  ['browser.screenshot', { tab_id: 2 }],
];
// Ops callable WITHOUT tab_id (they resolve the selected tab), used for the
// ambiguous cell: multiple attached, none selected.
const AMBIGUOUS_OPS = [
  ['browser.evaluate', { script: '1+1' }],
  ['browser.navigate', { url: 'https://c.test/' }],
  ['browser.snapshot', {}],
  ['browser.pdf', {}],
  ['browser.cookies_list', {}],
  ['browser.cookies_set', { cookie: { name: 'a', value: '1', url: 'https://b.test/' } }],
  ['browser.storage_kv', { action: 'keys', storage: 'local_storage' }],
  ['browser.screenshot', {}],
  ['browser.trace', { action: 'status' }],
  ['browser.watch.events_start', {}],
  ['browser.tabs.pin', {}],
  ['browser.tabs.move', { index: 0 }],
].map(withSec13Confirmation);

test('SEC-09 matrix UNATTACHED cell: every arbitrary op rejects and never auto-attaches', async () => {
  for (const [method, params] of ARBITRARY_OPS) {
    const env = await env2();
    await assert.rejects(env.request(method, params), /not attached|select_tab|attach/i, `${method} must reject an unattached tab`);
    assert.equal(env.state.attached.has(2), false, `${method} must not auto-attach tab 2`);
  }
});

test('SEC-09 matrix ATTACHED cell: every arbitrary op passes the attach gate on an attached tab', async () => {
  for (const [method, params] of ATTACHED_OK_OPS) {
    const env = await env2();
    await env.request('browser.select', { tab_id: 2, confirm: true });
    const result = await env.request(method, params);
    assert.ok(result !== undefined, `${method} should succeed on an attached tab`);
  }
  for (const [method, params] of ATTACHED_GATE_ONLY_OPS) {
    const env = await env2();
    await env.request('browser.select', { tab_id: 2, confirm: true });
    // Must not reject with an attach/consent error; harness DOM/capture limits are acceptable.
    try {
      await env.request(method, params);
    } catch (error) {
      assert.doesNotMatch(String(error.message || error), ATTACH_GATE, `${method} must pass the attach gate when attached (got: ${error.message})`);
    }
  }
});

test('SEC-09 matrix AMBIGUOUS cell: ops without tab_id reject when multiple attached and none selected', async () => {
  for (const [method, params] of AMBIGUOUS_OPS) {
    const env = await env2();
    await env.request('browser.select', { tab_id: 1, confirm: true });
    await env.request('browser.select', { tab_id: 2, confirm: true });
    await env.request('browser.select', { tab_id: 3, confirm: true });
    await env.request('browser.detach', { tab_id: 3, confirm: true }); // selected tab detached; 1,2 remain, none selected
    await assert.rejects(env.request(method, params), /none is selected/i, `${method} must reject the ambiguous state`);
  }
});

test('SEC-09 matrix DUPLICATE cell: ops reject duplicate tab ids', async () => {
  // Multi-tab ops reject duplicate entries within tab_ids.
  for (const [method, params] of [
    ['browser.tabs.close_many', { tab_ids: [2, 2], confirm: true }],
    ['browser.tabs.group', { tab_ids: [2, 2], confirm: true }],
    ['browser.tabs.ungroup', { tab_ids: [2, 2], confirm: true }],
  ]) {
    const env = await env2();
    await env.request('browser.select', { tab_id: 2, confirm: true });
    await assert.rejects(env.request(method, params), /duplicate/i, `${method} must reject duplicate tab_ids`);
  }
  // Single-tab ops reject when the tab inventory reports a duplicate id.
  for (const [method, params] of [['browser.evaluate', { tab_id: 1, script: '1+1' }], ['browser.navigate', { tab_id: 1, url: 'https://c.test/' }], ['browser.tabs.close', { tab_id: 1, confirm: true }]]) {
    const env = await env2();
    await env.request('browser.select', { tab_id: 1, confirm: true });
    env.state.injectDuplicateTabId = 1;
    await assert.rejects(env.request(method, params), /duplicate tab id/i, `${method} must reject duplicate ids`);
  }
});

test('SEC-09 detach-during-action: guard re-validates and fails a mid-batch detach closed', async () => {
  const env = await env2();
  await env.request('browser.select', { tab_id: 1, confirm: true });
  let detached = false;
  env.state.commandHook = async ({ tabId, method }) => {
    if (!detached && tabId === 1 && method === 'Runtime.evaluate') {
      detached = true;
      env.simulateDetach(1);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const result = await env.request('browser.batch', {
    tab_id: 1,
    steps: [{ action: 'scroll', direction: 'down', amount: 200 }, { action: 'scroll', direction: 'down', amount: 200 }, { action: 'scroll', direction: 'down', amount: 200 }],
  }).catch((error) => ({ failed: { error: error.message } }));
  assert.equal(result.completed === 3 && !result.failed, false, 'mid-batch detach must fail closed');
  assert.match(JSON.stringify(result), /detached|not attached/i, 'failure should report the detach');
});

test('SEC-09 detach-during-action: a single atomic op fails closed when the tab detaches mid-CDP-call', async () => {
  // Real Chrome rejects a tab-scoped CDP command once the debugger session is
  // detached; the harness models this faithfully, so a mid-action detach must
  // fail the in-flight single op closed instead of returning a stale success.
  for (const [method, params, cdpMethod] of [
    ['browser.evaluate', { tab_id: 1, script: '1+1' }, 'Runtime.evaluate'],
    ['browser.navigate', { tab_id: 1, url: 'https://c.test/' }, 'Page.navigate'],
  ]) {
    const env = await env2();
    await env.request('browser.select', { tab_id: 1, confirm: true });
    let detached = false;
    env.state.commandHook = async ({ tabId, method: m }) => {
      if (!detached && tabId === 1 && m === cdpMethod) {
        detached = true;
        env.simulateDetach(1);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    await assert.rejects(env.request(method, params), /detached|not attached/i, `${method} must fail closed on a mid-action detach`);
    assert.equal(detached, true, `${method} precondition: the detach actually landed mid-action`);
  }
});

test('discard/restore redesign: discard needs attach; restore returns UNATTACHED and needs select', async () => {
  const env = await env2();
  // discard on an unattached tab is rejected (arbitrary op requires attach).
  await assert.rejects(env.request('browser.tabs.discard', { tab_id: 2, confirm: true }), /not attached|select_tab|attach/i);
  // attach tab 1, then discard succeeds and detaches it.
  await env.request('browser.select', { tab_id: 1, confirm: true });
  const discarded = await env.request('browser.tabs.discard', { tab_id: 1, confirm: true });
  assert.equal(discarded.discarded, 1);
  assert.equal(discarded.attached, false);
  assert.equal(env.state.attached.has(1), false, 'discard detaches the tab');
  assert.equal(env.state.tabs.get(1).discarded, true);
  // restore re-activates the discarded tab but returns it UNATTACHED.
  const restored = await env.request('browser.tabs.restore', { tab_id: 1, confirm: true });
  assert.equal(restored.restored, 1);
  assert.equal(restored.attached, false, 'restore must not auto-attach');
  assert.equal(env.state.attached.has(1), false, 'restored tab stays unattached');
  assert.equal(env.state.tabs.get(1).discarded, false, 'restore un-discards the tab');
  // arbitrary ops still require explicit select afterward.
  await assert.rejects(env.request('browser.evaluate', { tab_id: 1, script: '1+1' }), /not attached|select_tab|attach/i);
  await env.request('browser.select', { tab_id: 1, confirm: true });
  const ok = await env.request('browser.evaluate', { tab_id: 1, script: '1+1' });
  assert.equal(ok.result, 2);
});

test('discard reports explicit old-to-new tab id replacements for the server', async () => {
  const env = await env2({ discardIdMap: new Map([[1, 101]]) });
  await env.request('browser.select', { tab_id: 1, confirm: true });
  const discarded = await env.request('browser.tabs.discard', { tab_id: 1, confirm: true });
  assert.deepEqual(discarded.requested_tab_ids, [1]);
  assert.deepEqual(discarded.tab_ids, [101]);
  assert.deepEqual(discarded.replaced, [{ from: 1, to: 101 }]);
  assert.equal(env.state.tabs.has(1), false);
  assert.equal(env.state.tabs.get(101).discarded, true);

  const restored = await env.request('browser.tabs.restore', { tab_id: 101, confirm: true });
  assert.equal(restored.restored, 1);
  assert.equal(restored.attached, false);
  assert.equal(env.state.attached.has(101), false);
});

test('restore never uses URL heuristics and only restores discarded tabs', async () => {
  const env = await env2();
  await env.request('browser.select', { tab_id: 1, confirm: true });
  // tab 2 is NOT discarded; restore must not activate/attach it.
  const result = await env.request('browser.tabs.restore', { tab_id: 2, confirm: true });
  assert.equal(result.restored, 0, 'non-discarded tabs are not restored');
  assert.equal(env.state.attached.has(2), false);
});

test('browser.evaluate isolated-world visibility is pinned (HEAD-consistent), not main-world', async () => {
  const env = await env2();
  await env.request('browser.select', { tab_id: 1, confirm: true });
  // A page (main-world) global must NOT be visible to browser.evaluate, which
  // runs in the isolated world (same as HEAD — pinned, not silently changed).
  env.mainWorld(1).window.pageSecret = 'main-only';
  env.evaluateCalls.length = 0;
  const result = await env.request('browser.evaluate', { tab_id: 1, script: 'typeof window.pageSecret' });
  assert.equal(result.result, 'undefined', 'isolated-world evaluate must not see main-world page globals');
  const evalCall = env.evaluateCalls.find((c) => String(c.expression).includes('pageSecret'));
  assert.equal(evalCall.world, 'isolated', 'browser.evaluate runs in the isolated world (HEAD-consistent)');
  assert.notEqual(evalCall.contextId, null);
});

test('isolated-world context cache is invalidated on navigation', async () => {
  const env = await env2();
  await env.request('browser.select', { tab_id: 1, confirm: true });
  await env.request('browser.evaluate', { tab_id: 1, script: '1+1' });
  const beforeCount = env.state.createdIsolatedWorlds.length;
  const beforeId = env.state.createdIsolatedWorlds.at(-1).contextId;
  // Simulate a main-frame navigation, which must invalidate the cached context.
  env.state.events.debuggerEvent.fire({ tabId: 1 }, 'Page.frameNavigated', { frame: { id: 'MAIN', url: 'https://a.test/2' } });
  await env.request('browser.evaluate', { tab_id: 1, script: '2+2' });
  const afterCount = env.state.createdIsolatedWorlds.length;
  const afterId = env.state.createdIsolatedWorlds.at(-1).contextId;
  assert.ok(afterCount > beforeCount, 'navigation must create a fresh isolated world');
  assert.notEqual(afterId, beforeId, 'cached context id must not be reused after navigation');
});
