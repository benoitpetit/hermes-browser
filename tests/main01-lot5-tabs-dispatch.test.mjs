import assert from 'node:assert/strict';
import test from 'node:test';
import { loadBackground } from './extension-background-harness.mjs';

// Lot 5 slice 5.7 — dispatch characterization for the tabs domain (the
// pre-switch if-blocks browser.tabs / tabs.open / tabs.group / tabs.ungroup /
// tabs.close / tabs.pin / tabs.unpin / tabs.duplicate / tabs.move /
// tabs.close_many / tabs.discard / tabs.restore / tabs.search). These tests
// deliberately do NOT import extension/tabs.mjs: they must stay GREEN before
// the extraction (inline baseline in background.js) and after it (thin
// delegations). The module-level tests live in
// tests/main01-lot5-tabs-mv3.test.mjs (RED before extraction).
//
// SEC-13 mapping exercised below: browser.tabs and browser.tabs.search are
// read-only (no confirm); tabs.pin/unpin/move are transient (no confirm but
// attach-enforced); tabs.open/close/group/ungroup/duplicate/close_many/
// discard/restore are managed (confirm required).
//
// NOTE: loadBackground reinstalls the global `chrome` on every call, so each
// test owns exactly one environment and never interleaves two.

const TAB_DEFS = [
  { id: 1, url: 'https://a.test/', title: 'Alpha', active: true },
  { id: 2, url: 'https://b.test/', title: 'Beta', active: false },
];

async function tabsEnv(tabDefs = TAB_DEFS) {
  return loadBackground({ tabs: tabDefs });
}

async function selectTab(env, tabId) {
  return env.request('browser.select', { tab_id: tabId, confirm: true });
}

test('L5S7 dispatch characterization: tabs list returns redacted metadata and tracks the selection', async () => {
  const env = await tabsEnv();
  const rows = await env.request('browser.tabs', {});
  assert.equal(Array.isArray(rows), true);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    id: 1,
    title: 'Alpha',
    url: 'https://a.test/',
    active: true,
    window_id: 1,
    group_id: null,
    selected: true,
    attached: false,
    controllable: true,
  });
  assert.equal('target_id' in rows[0], false, 'no target_id before attach');

  await selectTab(env, 2);
  const after = await env.request('browser.tabs', {});
  assert.equal(after[1].selected, true);
  assert.equal(after[1].attached, true);
  assert.equal(typeof after[1].target_id, 'string', 'target_id appears once attached');
  assert.equal(after[0].selected, false);
});

test('L5S7 dispatch characterization: tabs search filters by query, limit, and window', async () => {
  const env = await tabsEnv();
  const byTitle = await env.request('browser.tabs.search', { query: 'alpha' });
  assert.deepEqual(byTitle.tabs.map((tab) => tab.id), [1]);
  const byUrl = await env.request('browser.tabs.search', { query: 'b.test' });
  assert.deepEqual(byUrl.tabs.map((tab) => tab.id), [2]);
  const limited = await env.request('browser.tabs.search', { limit: 1 });
  assert.equal(limited.tabs.length, 1);
  const windowed = await env.request('browser.tabs.search', { window_id: 99 });
  assert.deepEqual(windowed.tabs, []);
});

test('L5S7 dispatch characterization: tabs.open is confirm-gated, normalizes the URL, and attaches the new tab', async () => {
  const env = await tabsEnv();
  await assert.rejects(
    env.request('browser.tabs.open', { url: 'https://c.test/' }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  const opened = await env.request('browser.tabs.open', { url: 'example.com', confirm: true });
  assert.equal(opened.url, 'https://example.com/', 'the URL is normalized');
  assert.equal(opened.selected, true);
  assert.equal(opened.attached, true, 'the consent path attaches the new tab');
  assert.equal(typeof opened.target_id, 'string');
  assert.equal(env.state.tabs.get(opened.id).url, 'https://example.com/');

  const background = await env.request('browser.tabs.open', { url: 'https://d.test/', focus: false, confirm: true });
  assert.equal(background.active, false, 'focus:false opens the tab in the background');
});

test('L5S7 dispatch characterization: tabs pin/unpin are transient but attach-enforced', async () => {
  const env = await tabsEnv();
  await assert.rejects(env.request('browser.tabs.pin', { tab_id: 2 }), /not attached/i);
  await selectTab(env, 1);
  const pinned = await env.request('browser.tabs.pin', { tab_id: 1 });
  assert.deepEqual(pinned, { tab_id: 1, pinned: true });
  assert.equal(env.state.tabs.get(1).pinned, true);
  const unpinned = await env.request('browser.tabs.unpin', { tab_id: 1 });
  assert.deepEqual(unpinned, { tab_id: 1, pinned: false });
  assert.equal(env.state.tabs.get(1).pinned, false);
});

test('L5S7 dispatch characterization: tabs move validates its parameters and requires attach', async () => {
  const env = await tabsEnv();
  await selectTab(env, 1);
  const moved = await env.request('browser.tabs.move', { tab_id: 1, index: 0 });
  assert.deepEqual(moved, { tab_id: 1, window_id: 1, index: 0 });
  await assert.rejects(env.request('browser.tabs.move', { tab_id: 1 }), /Provide window_id and\/or index/);
  await assert.rejects(env.request('browser.tabs.move', { tab_id: 1, index: 100001 }), /index must be -1/);
  await assert.rejects(env.request('browser.tabs.move', { tab_id: 2, index: 0 }), /not attached/i);
});

test('L5S7 dispatch characterization: tabs duplicate is confirm-gated and does not auto-attach the copy', async () => {
  const env = await tabsEnv();
  await assert.rejects(
    env.request('browser.tabs.duplicate', { tab_id: 1 }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  await selectTab(env, 1);
  const duplicated = await env.request('browser.tabs.duplicate', { tab_id: 1, confirm: true });
  assert.equal(duplicated.tab_id, 1);
  assert.equal(typeof duplicated.new_tab_id, 'number');
  assert.equal(duplicated.tab.id, duplicated.new_tab_id);
  assert.equal(duplicated.tab.attached, false, 'the copy is NOT auto-attached (SEC-09)');
  assert.equal(env.state.tabs.has(duplicated.new_tab_id), true);
});

test('L5S7 dispatch characterization: tabs close is confirm-gated, attach-enforced, and removes the tab', async () => {
  const env = await tabsEnv();
  await assert.rejects(
    env.request('browser.tabs.close', { tab_id: 1 }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  await assert.rejects(env.request('browser.tabs.close', { tab_id: 2, confirm: true }), /not attached/i);
  await assert.rejects(env.request('browser.tabs.close', { tab_id: 0, confirm: true }), /positive integer tab_id/);
  await selectTab(env, 1);
  const closed = await env.request('browser.tabs.close', { tab_id: 1, confirm: true });
  assert.deepEqual(closed, { tab_id: 1, closed: true });
  assert.equal(env.state.tabs.has(1), false);
});

test('L5S7 dispatch characterization: tabs group/ungroup require confirm and attached tabs', async () => {
  const env = await tabsEnv();
  await assert.rejects(
    env.request('browser.tabs.group', { tab_ids: [1] }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  await assert.rejects(env.request('browser.tabs.group', { tab_ids: [1, 2], confirm: true }), /not attached/i);
  await assert.rejects(env.request('browser.tabs.group', { tab_ids: [99], confirm: true }), /no longer exist/);
  await selectTab(env, 1);
  await selectTab(env, 2);
  const grouped = await env.request('browser.tabs.group', { tab_ids: [1, 2], confirm: true, title: 'Task', color: 'blue' });
  assert.deepEqual(grouped.tab_ids, [1, 2]);
  assert.equal(typeof grouped.group_id, 'number');
  assert.equal(env.state.tabs.get(1).groupId, grouped.group_id);
  assert.equal(env.state.tabGroups.get(grouped.group_id).title, 'Task');
  assert.equal(env.state.tabGroups.get(grouped.group_id).color, 'blue');

  const ungrouped = await env.request('browser.tabs.ungroup', { tab_ids: [1, 2], confirm: true });
  assert.deepEqual(ungrouped, { tab_ids: [1, 2], ungrouped: true });
  assert.equal(env.state.tabs.get(1).groupId, -1);
});

test('L5S7 dispatch characterization: tabs close_many removes several attached tabs', async () => {
  const env = await tabsEnv();
  await assert.rejects(
    env.request('browser.tabs.close_many', { tab_ids: [1, 2] }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  await selectTab(env, 1);
  await selectTab(env, 2);
  const result = await env.request('browser.tabs.close_many', { tab_ids: [1, 2], confirm: true });
  assert.deepEqual(result, { closed: 2, tab_ids: [1, 2] });
  assert.equal(env.state.tabs.has(1), false);
  assert.equal(env.state.tabs.has(2), false);
});

test('L5S7 dispatch characterization: tabs discard detaches and discards; restore re-activates unattached', async () => {
  const env = await tabsEnv();
  await assert.rejects(
    env.request('browser.tabs.discard', { tab_id: 1 }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  const missing = await env.request('browser.tabs.discard', { tab_id: 99, confirm: true });
  assert.deepEqual(missing, { restored: 0, discarded: 0, tab_ids: [99], missing_ids: [99] });

  await selectTab(env, 1);
  const discarded = await env.request('browser.tabs.discard', { tab_id: 1, confirm: true });
  assert.equal(discarded.discarded, 1);
  assert.deepEqual(discarded.tab_ids, [1]);
  assert.deepEqual(discarded.requested_tab_ids, [1]);
  assert.deepEqual(discarded.replaced, []);
  assert.equal(discarded.attached, false);
  assert.equal(env.state.tabs.get(1).discarded, true);
  await assert.rejects(env.request('browser.tabs.pin', { tab_id: 1 }), /not attached/i, 'the discarded tab is detached');

  const restored = await env.request('browser.tabs.restore', { tab_id: 1, confirm: true });
  assert.equal(restored.restored, 1);
  assert.deepEqual(restored.tab_ids, [1]);
  assert.equal(restored.attached, false, 'restored tabs stay unattached (SEC-09)');
  assert.equal(env.state.tabs.get(1).discarded, false, 'activating un-discards in the harness mirror');
});

test('L5S7 dispatch characterization: managed tabs methods all require confirm', async () => {
  const env = await tabsEnv();
  for (const [method, params] of [
    ['browser.tabs.open', { url: 'https://c.test/' }],
    ['browser.tabs.close', { tab_id: 1 }],
    ['browser.tabs.group', { tab_ids: [1] }],
    ['browser.tabs.ungroup', { tab_ids: [1] }],
    ['browser.tabs.duplicate', { tab_id: 1 }],
    ['browser.tabs.close_many', { tab_ids: [1] }],
    ['browser.tabs.discard', { tab_id: 1 }],
    ['browser.tabs.restore', { tab_id: 1 }],
  ]) {
    await assert.rejects(
      env.request(method, params),
      (error) => error?.code === 'CONFIRM_REQUIRED',
      `${method} must require confirm`,
    );
  }
});

test('L5S11 dispatch characterization: tabs focus/activate are transient, attach-enforced, and move the selection', async () => {
  const env = await tabsEnv();
  await assert.rejects(env.request('browser.tabs.focus', { tab_id: 2 }), /not attached/i);
  await selectTab(env, 2);
  await selectTab(env, 1);
  const focused = await env.request('browser.tabs.focus', { tab_id: 2 });
  assert.deepEqual(focused, { tab_id: 2, activated: true });
  assert.equal(env.state.tabs.get(2).active, true, 'the focused tab becomes active');
  const rows = await env.request('browser.tabs', {});
  assert.equal(rows[1].selected, true, 'focus moves the selection');
  assert.equal(rows[0].selected, false);
  const activated = await env.request('browser.activate', { tab_id: 2 });
  assert.deepEqual(activated, { tab_id: 2, activated: true });
});

test('L5S11 dispatch characterization: detach is confirm-gated, validated, and idempotent', async () => {
  const env = await tabsEnv();
  await assert.rejects(
    env.request('browser.detach', { tab_id: 1 }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  await assert.rejects(env.request('browser.detach', { tab_id: 0, confirm: true }), /Provide tab_id from browser_tabs to detach/);
  await assert.rejects(env.request('browser.detach', { tab_id: 99, confirm: true }), /no longer exists/);
  await selectTab(env, 1);
  const detached = await env.request('browser.detach', { tab_id: 1, confirm: true });
  assert.deepEqual(detached, { tab_id: 1, attached: false });
  await assert.rejects(env.request('browser.tabs.pin', { tab_id: 1 }), /not attached/i, 'the tab is really detached');
  const again = await env.request('browser.detach', { tab_id: 1, confirm: true });
  assert.deepEqual(again, { tab_id: 1, attached: false }, 'detaching an unattached tab is a no-op');
});
