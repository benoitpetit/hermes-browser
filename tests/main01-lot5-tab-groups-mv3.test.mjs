import assert from 'node:assert/strict';
import test from 'node:test';
import { createTabGroupsHandler } from '../extension/tab-groups.mjs';
import { EXTENSION_ALLOWLIST } from '../scripts/release-allowlists.mjs';

// Lot 5 slice 5.9 — tab_groups domain: the pre-switch browser.tab_groups
// if-block and its persistence helpers (SAVED_GROUPS_KEY, loadSavedTabGroups,
// writeSavedTabGroups, summarizeSavedGroup — used only by this block) move
// into the new extension/tab-groups.mjs module (createTabGroupsHandler),
// composed back as a thin delegation. chrome.storage.local is injected as
// `storage`. RED before extraction: the module does not exist yet
// (ERR_MODULE_NOT_FOUND).

function directFixture(overrides = {}) {
  const calls = {
    storageGet: [], storageSet: [], tabGet: [], tabQuery: [], tabCreate: [], tabGroup: [],
    tabGroupsGet: [], tabGroupsUpdate: [], resolveRoutedTabId: [],
  };
  const stored = { ...(overrides.storage ?? {}) };
  const store = new Map((overrides.tabs ?? [
    { id: 1, url: 'https://a.test/', title: 'Alpha', active: true, windowId: 1, groupId: 7 },
    { id: 2, url: 'https://b.test/', title: 'Beta', active: false, windowId: 1, groupId: 7 },
  ]).map((tab) => [tab.id, { ...tab }]));
  let nextId = 100;
  const groups = new Map(Object.entries(overrides.groups ?? { 7: { id: 7, title: 'Task', color: 'blue' } }).map(([id, g]) => [Number(id), { ...g }]));
  const storage = {
    get: async (keys) => {
      calls.storageGet.push(keys);
      if (keys === null || keys === undefined) return { ...stored };
      const list = Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const key of list) if (key in stored) out[key] = stored[key];
      return out;
    },
    set: async (items) => {
      calls.storageSet.push(items);
      Object.assign(stored, items);
    },
  };
  const chromeTabs = {
    get: async (id) => {
      calls.tabGet.push(id);
      const tab = store.get(id);
      if (!tab) throw new Error(`No tab with id: ${id}.`);
      return { ...tab };
    },
    query: async (query = {}) => {
      calls.tabQuery.push(query);
      let rows = [...store.values()];
      if (Number.isInteger(query.groupId)) rows = rows.filter((tab) => tab.groupId === query.groupId);
      return rows.map((tab) => ({ ...tab }));
    },
    create: async (props = {}) => {
      calls.tabCreate.push(props);
      const tab = { id: nextId++, url: props.url ?? 'about:blank', title: '', active: props.active !== false, windowId: 1, groupId: -1 };
      store.set(tab.id, tab);
      return { ...tab };
    },
    group: async ({ tabIds }) => {
      calls.tabGroup.push(tabIds);
      for (const id of tabIds) { const tab = store.get(id); if (tab) tab.groupId = 42; }
      return 42;
    },
  };
  const chromeTabGroups = {
    get: async (groupId) => {
      calls.tabGroupsGet.push(groupId);
      return groups.get(groupId) ?? { id: groupId, title: '', color: 'grey' };
    },
    update: async (groupId, props) => {
      calls.tabGroupsUpdate.push({ groupId, props });
      const group = groups.get(groupId) ?? { id: groupId };
      Object.assign(group, props);
      groups.set(groupId, group);
      return { ...group };
    },
  };
  const deps = {
    storage,
    chromeTabs,
    chromeTabGroups,
    resolveRoutedTabId: async (method, params) => {
      calls.resolveRoutedTabId.push({ method, params });
      if (overrides.resolveError) throw new Error(overrides.resolveError);
      return { tabId: overrides.resolveTabId ?? 1, guard: null };
    },
  };
  const handler = createTabGroupsHandler(deps);
  return { calls, deps, handler, stored, store, groups };
}

const SAVED = {
  id: 'group_1_abc12345',
  name: 'Task',
  color: 'blue',
  tabs: [
    { url: 'https://a.test/', title: 'Alpha' },
    { url: 'https://b.test/', title: 'Beta' },
  ],
  createdAt: 1700000000000,
};

test('L5S9 tab-groups module is release-allowlisted', () => {
  assert.equal(EXTENSION_ALLOWLIST.includes('tab-groups.mjs'), true);
});

test('L5S9 factory requires every shared dependency', () => {
  assert.throws(() => createTabGroupsHandler({}), TypeError);
  assert.throws(() => createTabGroupsHandler({}), /storage is required/);
  const f = directFixture();
  for (const name of Object.keys(f.deps)) {
    const rest = { ...f.deps };
    delete rest[name];
    assert.throws(
      () => createTabGroupsHandler(rest),
      (error) => error instanceof TypeError && error.message === `${name} is required.`,
      `omitting ${name} must throw a TypeError naming the dependency`,
    );
  }
});

test('L5S9 list returns the saved groups summarized, defaulting to list', async () => {
  const empty = directFixture();
  assert.deepEqual(await empty.handler.run({ action: 'list' }), { groups: [] });
  assert.deepEqual(await empty.handler.run({}), { groups: [] }, 'the default action is list');

  const f = directFixture({ storage: { savedTabGroups: [SAVED] } });
  const result = await f.handler.run({ action: 'list' });
  assert.deepEqual(result, {
    groups: [{ saved_id: SAVED.id, name: 'Task', color: 'blue', tabs_count: 2, created_at: SAVED.createdAt }],
  });
});

test('L5S9 save requires confirm at the block level', async () => {
  const f = directFixture();
  await assert.rejects(f.handler.run({ action: 'save' }), /save requires confirm: true/);
  assert.equal(f.calls.resolveRoutedTabId.length, 0);
  assert.equal(f.calls.storageSet.length, 0);
});

test('L5S9 save without group_id routes through the selected tab and refuses ungrouped tabs', async () => {
  const ungrouped = directFixture({
    tabs: [{ id: 1, url: 'https://a.test/', title: 'Alpha', active: true, windowId: 1, groupId: -1 }],
  });
  await assert.rejects(ungrouped.handler.run({ action: 'save', confirm: true }), /not in a tab group/);
  assert.deepEqual(ungrouped.calls.resolveRoutedTabId, [
    { method: 'browser.tab_groups', params: { action: 'save', confirm: true } },
  ]);

  const f = directFixture();
  const result = await f.handler.run({ action: 'save', confirm: true });
  assert.match(result.saved_id, /^group_\d+_[0-9a-f]{8}$/);
  assert.equal(result.name, 'Task');
  assert.equal(result.color, 'blue');
  assert.equal(result.tabs_count, 2);
  assert.equal(typeof result.created_at, 'number');
  assert.equal(f.stored.savedTabGroups.length, 1);
  assert.deepEqual(f.stored.savedTabGroups[0].tabs, [
    { url: 'https://a.test/', title: 'Alpha' },
    { url: 'https://b.test/', title: 'Beta' },
  ]);
});

test('L5S9 save with an explicit group_id skips routing and skips non-restorable URLs', async () => {
  const f = directFixture({
    tabs: [
      { id: 1, url: 'chrome://extensions', title: 'Ext', active: true, windowId: 1, groupId: 7 },
      { id: 2, url: 'https://b.test/', title: 'Beta', active: false, windowId: 1, groupId: 7 },
    ],
  });
  const result = await f.handler.run({ action: 'save', group_id: 7, confirm: true });
  assert.equal(f.calls.resolveRoutedTabId.length, 0, 'an explicit group_id skips tab resolution');
  assert.deepEqual(f.calls.tabGroupsGet, [7]);
  assert.deepEqual(f.calls.tabQuery, [{ groupId: 7 }]);
  assert.equal(result.tabs_count, 1, 'the chrome:// tab is skipped by normalizeBrowserUrl');
  assert.deepEqual(f.stored.savedTabGroups[0].tabs, [{ url: 'https://b.test/', title: 'Beta' }]);
});

test('L5S9 save refuses groups with no restorable tabs and enforces the 50-group cap', async () => {
  const empty = directFixture({
    tabs: [{ id: 1, url: 'chrome://extensions', title: 'Ext', active: true, windowId: 1, groupId: 7 }],
  });
  await assert.rejects(empty.handler.run({ action: 'save', group_id: 7, confirm: true }), /no restorable http\(s\) or file tabs/);

  const full = directFixture({
    storage: { savedTabGroups: Array.from({ length: 50 }, (_, index) => ({ ...SAVED, id: `g${index}` })) },
  });
  await assert.rejects(full.handler.run({ action: 'save', group_id: 7, confirm: true }), /At most 50 saved tab groups/);
});

test('L5S9 restore recreates the tabs, groups them, and applies name and color', async () => {
  const missing = directFixture();
  await assert.rejects(missing.handler.run({ action: 'restore', saved_id: 'nope', confirm: true }), /Saved tab group not found/);

  const f = directFixture({ storage: { savedTabGroups: [SAVED] } });
  const result = await f.handler.run({ action: 'restore', saved_id: SAVED.id, confirm: true });
  assert.deepEqual(f.calls.tabCreate, [
    { url: 'https://a.test/', active: false },
    { url: 'https://b.test/', active: false },
  ]);
  assert.deepEqual(f.calls.tabGroup, [[100, 101]]);
  assert.deepEqual(f.calls.tabGroupsUpdate, [{ groupId: 42, props: { title: 'Task', color: 'blue' } }]);
  assert.deepEqual(result, {
    saved_id: SAVED.id,
    group_id: 42,
    opened: 2,
    tab_ids: [100, 101],
    name: 'Task',
    color: 'blue',
  });
});

test('L5S9 restore skips invalid URLs, falls back to blue for unknown colors, and refuses empty groups', async () => {
  const partial = directFixture({
    storage: {
      savedTabGroups: [{
        ...SAVED,
        color: 'chartreuse',
        tabs: [{ url: 'chrome://extensions', title: 'Ext' }, { url: 'https://a.test/', title: 'Alpha' }],
      }],
    },
  });
  const result = await partial.handler.run({ action: 'restore', saved_id: SAVED.id, confirm: true });
  assert.equal(result.opened, 1, 'the chrome:// entry is skipped');
  assert.equal(result.color, 'blue', 'unknown colors fall back to blue');
  assert.deepEqual(partial.calls.tabGroupsUpdate, [{ groupId: 42, props: { title: 'Task', color: 'blue' } }]);

  const empty = directFixture({
    storage: { savedTabGroups: [{ ...SAVED, tabs: [{ url: 'chrome://extensions', title: 'Ext' }] }] },
  });
  await assert.rejects(empty.handler.run({ action: 'restore', saved_id: SAVED.id, confirm: true }), /no valid tabs to restore/);
  assert.equal(empty.calls.tabCreate.length, 0);
});

test('L5S9 delete removes the saved group and persists the remainder', async () => {
  const missing = directFixture();
  await assert.rejects(missing.handler.run({ action: 'delete', saved_id: 'nope', confirm: true }), /Saved tab group not found/);

  const f = directFixture({ storage: { savedTabGroups: [SAVED, { ...SAVED, id: 'other' }] } });
  const result = await f.handler.run({ action: 'delete', saved_id: SAVED.id, confirm: true });
  assert.deepEqual(result, { saved_id: SAVED.id, deleted: true });
  assert.deepEqual(f.stored.savedTabGroups.map((group) => group.id), ['other']);
});

test('L5S9 update renames and recolors a saved group with slicing', async () => {
  const missing = directFixture();
  await assert.rejects(missing.handler.run({ action: 'update', saved_id: 'nope', name: 'X', confirm: true }), /Saved tab group not found/);

  const f = directFixture({ storage: { savedTabGroups: [SAVED] } });
  const result = await f.handler.run({
    action: 'update',
    saved_id: SAVED.id,
    name: 'N'.repeat(200),
    color: 'C'.repeat(40),
    confirm: true,
  });
  assert.equal(result.name.length, 80, 'names slice to 80 chars');
  assert.equal(result.color.length, 20, 'colors slice to 20 chars');
  assert.equal(f.stored.savedTabGroups[0].name, result.name);
  assert.equal(result.tabs_count, 2);
});

test('L5S9 reorder validates the order against the saved URLs and persists it', async () => {
  const missing = directFixture();
  await assert.rejects(missing.handler.run({ action: 'reorder', saved_id: 'nope', tab_order: ['https://a.test/'], confirm: true }), /Saved tab group not found/);

  const noOrder = directFixture({ storage: { savedTabGroups: [SAVED] } });
  await assert.rejects(noOrder.handler.run({ action: 'reorder', saved_id: SAVED.id, confirm: true }), /Provide tab_order/);

  const unknown = directFixture({ storage: { savedTabGroups: [SAVED] } });
  await assert.rejects(
    unknown.handler.run({ action: 'reorder', saved_id: SAVED.id, tab_order: ['https://evil.test/'], confirm: true }),
    /not part of the saved group/,
  );
  assert.equal(unknown.stored.savedTabGroups[0].tabs[0].url, 'https://a.test/', 'a refused reorder never mutates the saved group');

  const f = directFixture({ storage: { savedTabGroups: [SAVED] } });
  const result = await f.handler.run({
    action: 'reorder',
    saved_id: SAVED.id,
    tab_order: ['https://b.test/', 'https://a.test/'],
    confirm: true,
  });
  assert.deepEqual(result, { saved_id: SAVED.id, tab_urls: ['https://b.test/', 'https://a.test/'] });
  assert.deepEqual(f.stored.savedTabGroups[0].tabs.map((tab) => tab.url), ['https://b.test/', 'https://a.test/']);
});

test('L5S9 unknown actions fail closed with the action list', async () => {
  const f = directFixture();
  await assert.rejects(f.handler.run({ action: 'explode', confirm: true }), /must be save, list, restore, delete, update, or reorder/);
  assert.equal(f.calls.storageSet.length, 0);
});
