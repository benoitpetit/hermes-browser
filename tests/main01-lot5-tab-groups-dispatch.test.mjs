import assert from 'node:assert/strict';
import test from 'node:test';
import { loadBackground } from './extension-background-harness.mjs';

// Lot 5 slice 5.9 — dispatch characterization for browser.tab_groups (the
// pre-switch if-block with actions list/save/restore/delete/update/reorder).
// The block and its persistence helpers (SAVED_GROUPS_KEY,
// loadSavedTabGroups, writeSavedTabGroups, summarizeSavedGroup — used only by
// this block) move into extension/tab-groups.mjs as tabGroupsTools.run(),
// composed back as a thin delegation. These tests deliberately do NOT import
// extension/tab-groups.mjs: they must stay GREEN before the extraction
// (inline baseline) and after it. Module-level tests live in
// tests/main01-lot5-tab-groups-mv3.test.mjs (RED before extraction).
//
// SEC-13 mapping exercised below: action list is read-only (no confirm);
// save/restore/delete/update/reorder — and even unknown actions — are
// managed (confirm required, fail closed).
//
// NOTE: loadBackground reinstalls the global `chrome` on every call, so each
// test owns exactly one environment and never interleaves two.

const TAB_DEFS = [
  { id: 1, url: 'https://a.test/', title: 'Alpha', active: true },
  { id: 2, url: 'https://b.test/', title: 'Beta', active: false },
];

async function groupedEnv() {
  const env = await loadBackground({ tabs: TAB_DEFS });
  await env.request('browser.select', { tab_id: 1, confirm: true });
  await env.request('browser.select', { tab_id: 2, confirm: true });
  const grouped = await env.request('browser.tabs.group', { tab_ids: [1, 2], confirm: true, title: 'Task', color: 'blue' });
  return { env, groupId: grouped.group_id };
}

test('L5S9 dispatch characterization: tab_groups list is read-only and defaults to list', async () => {
  const env = await loadBackground({ tabs: TAB_DEFS });
  assert.deepEqual(await env.request('browser.tab_groups', { action: 'list' }), { groups: [] });
  assert.deepEqual(await env.request('browser.tab_groups', {}), { groups: [] }, 'the default action is list');
});

test('L5S9 dispatch characterization: every write action (and unknown actions) requires confirm', async () => {
  const env = await loadBackground({ tabs: TAB_DEFS });
  for (const params of [
    { action: 'save' },
    { action: 'restore', saved_id: 'x' },
    { action: 'delete', saved_id: 'x' },
    { action: 'update', saved_id: 'x', name: 'Y' },
    { action: 'reorder', saved_id: 'x', tab_order: ['https://a.test/'] },
    { action: 'explode' },
  ]) {
    await assert.rejects(
      env.request('browser.tab_groups', params),
      (error) => error?.code === 'CONFIRM_REQUIRED',
      `action ${params.action} must require confirm (fail closed)`,
    );
  }
});

test('L5S9 dispatch characterization: save persists the group tabs and summarizes them', async () => {
  const { env } = await groupedEnv();
  const saved = await env.request('browser.tab_groups', { action: 'save', confirm: true });
  assert.match(saved.saved_id, /^group_\d+_[0-9a-f]{8}$/);
  assert.equal(saved.name, 'Task');
  assert.equal(saved.color, 'blue');
  assert.equal(saved.tabs_count, 2);
  assert.equal(typeof saved.created_at, 'number');
  const stored = env.state.storageLocal.savedTabGroups;
  assert.equal(stored.length, 1);
  assert.deepEqual(stored[0].tabs, [
    { url: 'https://a.test/', title: 'Alpha' },
    { url: 'https://b.test/', title: 'Beta' },
  ]);

  const list = await env.request('browser.tab_groups', { action: 'list' });
  assert.deepEqual(list.groups, [{
    saved_id: saved.saved_id,
    name: 'Task',
    color: 'blue',
    tabs_count: 2,
    created_at: saved.created_at,
  }]);
});

test('L5S9 dispatch characterization: save refuses a selected tab outside any group', async () => {
  const env = await loadBackground({ tabs: TAB_DEFS });
  await env.request('browser.select', { tab_id: 1, confirm: true });
  await assert.rejects(
    env.request('browser.tab_groups', { action: 'save', confirm: true }),
    /not in a tab group/,
  );
});

test('L5S9 dispatch characterization: update, reorder, restore, and delete drive the saved lifecycle', async () => {
  const { env } = await groupedEnv();
  const saved = await env.request('browser.tab_groups', { action: 'save', confirm: true });
  const savedId = saved.saved_id;

  const updated = await env.request('browser.tab_groups', { action: 'update', saved_id: savedId, name: 'Renamed', confirm: true });
  assert.equal(updated.name, 'Renamed');
  assert.equal(updated.saved_id, savedId);

  const reordered = await env.request('browser.tab_groups', {
    action: 'reorder',
    saved_id: savedId,
    tab_order: ['https://b.test/', 'https://a.test/'],
    confirm: true,
  });
  assert.deepEqual(reordered, { saved_id: savedId, tab_urls: ['https://b.test/', 'https://a.test/'] });
  await assert.rejects(
    env.request('browser.tab_groups', { action: 'reorder', saved_id: savedId, tab_order: ['https://evil.test/'], confirm: true }),
    /not part of the saved group/,
    'reorder never injects foreign URLs (adversarial review)',
  );

  const restored = await env.request('browser.tab_groups', { action: 'restore', saved_id: savedId, confirm: true });
  assert.equal(restored.saved_id, savedId);
  assert.equal(restored.opened, 2);
  assert.equal(restored.tab_ids.length, 2);
  assert.equal(restored.name, 'Renamed');
  assert.equal(restored.color, 'blue');
  assert.equal(typeof restored.group_id, 'number');
  for (const tabId of restored.tab_ids) {
    assert.equal(env.state.tabs.get(tabId).active, false, 'restored tabs open in the background');
    assert.equal(env.state.tabs.get(tabId).groupId, restored.group_id);
  }

  const deleted = await env.request('browser.tab_groups', { action: 'delete', saved_id: savedId, confirm: true });
  assert.deepEqual(deleted, { saved_id: savedId, deleted: true });
  assert.deepEqual(await env.request('browser.tab_groups', { action: 'list' }), { groups: [] });
});

test('L5S9 dispatch characterization: missing saved groups and unknown actions fail closed', async () => {
  const env = await loadBackground({ tabs: TAB_DEFS });
  for (const params of [
    { action: 'restore', saved_id: 'nope', confirm: true },
    { action: 'delete', saved_id: 'nope', confirm: true },
    { action: 'update', saved_id: 'nope', name: 'X', confirm: true },
    { action: 'reorder', saved_id: 'nope', tab_order: ['https://a.test/'], confirm: true },
  ]) {
    await assert.rejects(env.request('browser.tab_groups', params), /Saved tab group not found/);
  }
  await assert.rejects(
    env.request('browser.tab_groups', { action: 'explode', confirm: true }),
    /must be save, list, restore, delete, update, or reorder/,
  );
});
