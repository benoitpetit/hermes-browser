import assert from 'node:assert/strict';
import test from 'node:test';
import { createTabsHandler } from '../extension/tabs.mjs';
import { EXTENSION_ALLOWLIST } from '../scripts/release-allowlists.mjs';

// Lot 5 slice 5.7 — tabs domain: the pre-switch if-blocks (browser.tabs,
// tabs.open, tabs.group/ungroup, tabs.close, tabs.pin/unpin, tabs.duplicate,
// tabs.move, tabs.close_many, tabs.discard/restore, tabs.search) move into the
// new extension/tabs.mjs module (createTabsHandler), composed back as thin
// delegations. selectedTabId is a mutable `let` in background.js, so the
// module receives getSelectedTabId/setSelectedTabId accessors; chrome.tabs and
// chrome.tabGroups are injected as chromeTabs/chromeTabGroups (the local
// `const tabs` query results in the baseline would shadow a `tabs` dep). RED
// before extraction: the module does not exist yet (ERR_MODULE_NOT_FOUND).

const TAB_A = { id: 1, url: 'https://a.test/', title: 'Alpha', active: true, windowId: 1, groupId: -1 };
const TAB_B = { id: 2, url: 'https://b.test/', title: 'Beta', active: false, windowId: 1, groupId: -1 };

function directFixture(overrides = {}) {
  const calls = {
    query: [], get: [], create: [], update: [], remove: [], duplicate: [], move: [],
    group: [], ungroup: [], discard: [], tabGroupsUpdate: [], saveAttachedTabs: 0,
    getTabMetadata: 0, attachActiveTab: [], summarizeTabRedacted: [], targetIdFor: [],
    assertTabsAttached: [], requireAttached: [], removeAttachedTab: [], detachTab: [],
    resolveRoutedTabId: [], selectControl: [], ensureAttached: [], broadcastAttachedTabs: 0,
    windowsUpdate: [],
  };
  const store = new Map((overrides.tabs ?? [TAB_A, TAB_B]).map((tab) => [tab.id, { ...tab }]));
  let nextId = 100;
  let selected = overrides.selectedTabId ?? 1;
  const attachedTabs = new Map();
  const attachedTargets = new Map();
  for (const id of overrides.attached ?? []) {
    attachedTabs.set(id, true);
    attachedTargets.set(id, `TARGET_${id}`);
  }
  const chromeTabs = {
    query: async (query = {}) => {
      calls.query.push(query);
      let rows = [...store.values()];
      if (Number.isInteger(query.windowId)) rows = rows.filter((tab) => tab.windowId === query.windowId);
      if (overrides.queryResult) rows = overrides.queryResult;
      return rows.map((tab) => ({ ...tab }));
    },
    get: async (id) => {
      calls.get.push(id);
      const tab = store.get(id);
      if (!tab) throw new Error(`No tab with id: ${id}.`);
      return { ...tab };
    },
    create: async (props = {}) => {
      calls.create.push(props);
      const tab = { id: nextId++, url: props.url ?? 'about:blank', title: '', active: props.active !== false, windowId: 1, groupId: -1 };
      store.set(tab.id, tab);
      return { ...tab };
    },
    update: async (id, props = {}) => {
      calls.update.push({ id, props });
      const tab = store.get(id);
      if (!tab) throw new Error(`No tab with id: ${id}.`);
      Object.assign(tab, props);
      return { ...tab };
    },
    remove: async (ids) => {
      calls.remove.push(ids);
      for (const id of Array.isArray(ids) ? ids : [ids]) store.delete(id);
    },
    duplicate: async (id) => {
      calls.duplicate.push(id);
      const copy = { ...store.get(id), id: nextId++, active: false };
      store.set(copy.id, copy);
      return { ...copy };
    },
    move: async (id, move = {}) => {
      calls.move.push({ id, move });
      const tab = store.get(id);
      if (Number.isInteger(move.windowId)) tab.windowId = move.windowId;
      return { ...tab, index: move.index ?? 0 };
    },
    group: async ({ tabIds }) => {
      calls.group.push(tabIds);
      for (const id of tabIds) { const tab = store.get(id); if (tab) tab.groupId = 7; }
      return 7;
    },
    ungroup: async (ids) => {
      calls.ungroup.push(ids);
      for (const id of Array.isArray(ids) ? ids : [ids]) { const tab = store.get(id); if (tab) tab.groupId = -1; }
    },
    discard: async (id) => {
      calls.discard.push(id);
      const tab = store.get(id);
      if (!tab) throw new Error(`No tab with id: ${id}.`);
      if (overrides.discardResult) return overrides.discardResult;
      tab.discarded = true;
      return { ...tab };
    },
  };
  const chromeTabGroups = {
    update: async (groupId, props) => {
      calls.tabGroupsUpdate.push({ groupId, props });
      return { id: groupId, ...props };
    },
  };
  const deps = {
    chromeTabs,
    chromeTabGroups,
    chromeWindows: {
      update: async (windowId, props) => {
        calls.windowsUpdate.push({ windowId, props });
        return { id: windowId, ...props };
      },
    },
    attachedTabs,
    attachedTargets,
    getSelectedTabId: () => selected,
    setSelectedTabId: (id) => { selected = id; },
    saveAttachedTabs: async () => { calls.saveAttachedTabs += 1; },
    getTabMetadata: async () => { calls.getTabMetadata += 1; return ['meta']; },
    attachActiveTab: async (tab, options) => {
      calls.attachActiveTab.push({ tab, options });
      attachedTabs.set(tab.id, true);
      attachedTargets.set(tab.id, `TARGET_${tab.id}`);
    },
    summarizeTabRedacted: (tab, options) => {
      calls.summarizeTabRedacted.push({ tab, options });
      return { summarized: tab.id, ...options };
    },
    targetIdFor: (id) => {
      calls.targetIdFor.push(id);
      return attachedTargets.get(id) ?? null;
    },
    assertTabsAttached: async (ids, method) => {
      calls.assertTabsAttached.push({ ids, method });
      for (const id of ids) if (!attachedTabs.has(id)) throw new Error('not attached');
    },
    requireAttached: (id) => {
      calls.requireAttached.push(id);
      if (!attachedTabs.has(id)) throw new Error('not attached');
    },
    removeAttachedTab: (id) => {
      calls.removeAttachedTab.push(id);
      attachedTabs.delete(id);
      attachedTargets.delete(id);
    },
    detachTab: async (id) => {
      calls.detachTab.push(id);
      attachedTabs.delete(id);
      attachedTargets.delete(id);
    },
    resolveRoutedTabId: async (method, params) => {
      calls.resolveRoutedTabId.push({ method, params });
      // Mirrors the real fallback: without tab_id the selected attached tab wins.
      const tabId = params.tab_id ?? selected;
      if (!attachedTabs.has(tabId)) throw new Error('not attached');
      return { tabId, guard: null };
    },
    selectControl: async (...args) => {
      calls.selectControl.push(args);
      return { ref: args[1], selected: [{ value: 'a', label: 'A' }] };
    },
    ensureAttached: async (id) => {
      calls.ensureAttached.push(id);
      attachedTabs.set(id, true);
      attachedTargets.set(id, `TARGET_${id}`);
      return id;
    },
    broadcastAttachedTabs: async () => { calls.broadcastAttachedTabs += 1; },
  };
  const handler = createTabsHandler(deps);
  return { calls, deps, handler, store, attachedTabs, attachedTargets, getSelected: () => selected };
}

test('L5S7 tabs module is release-allowlisted', () => {
  assert.equal(EXTENSION_ALLOWLIST.includes('tabs.mjs'), true);
});

test('L5S7 factory requires every shared dependency', () => {
  assert.throws(() => createTabsHandler({}), TypeError);
  assert.throws(() => createTabsHandler({}), /chromeTabs is required/);
  const f = directFixture();
  for (const name of Object.keys(f.deps)) {
    const rest = { ...f.deps };
    delete rest[name];
    assert.throws(
      () => createTabsHandler(rest),
      (error) => error instanceof TypeError && error.message === `${name} is required.`,
      `omitting ${name} must throw a TypeError naming the dependency`,
    );
  }
});

test('L5S7 list returns the shared metadata and only re-saves when the selection changes', async () => {
  const stable = directFixture({ selectedTabId: 1 });
  assert.deepEqual(await stable.handler.list({}), ['meta']);
  assert.equal(stable.calls.getTabMetadata, 1);
  assert.equal(stable.calls.saveAttachedTabs, 0, 'a still-valid selection is kept silently');
  assert.equal(stable.getSelected(), 1);

  const stale = directFixture({ selectedTabId: 99 });
  await stale.handler.list({});
  assert.equal(stale.getSelected(), 1, 'chooseDefaultTabId falls back to the active controllable tab');
  assert.equal(stale.calls.saveAttachedTabs, 1, 'the corrected selection is persisted');
});

test('L5S7 open normalizes the URL, selects, waits, attaches, and summarizes the new tab', async () => {
  const f = directFixture();
  const result = await f.handler.open({ url: 'example.com' });
  assert.deepEqual(f.calls.create, [{ url: 'https://example.com/', active: true }]);
  assert.equal(f.getSelected(), 100, 'the new tab becomes the selection');
  assert.deepEqual(f.calls.get, [100, 100], 'waitForTabUrl polls the created tab, then the summary re-reads it');
  assert.equal(f.calls.attachActiveTab.length, 1);
  assert.equal(f.calls.attachActiveTab[0].tab.id, 100);
  assert.deepEqual(f.calls.summarizeTabRedacted[0].options, { selectedTabId: 100, attached: true, targetId: 'TARGET_100' });
  assert.deepEqual(result, { summarized: 100, selectedTabId: 100, attached: true, targetId: 'TARGET_100' });

  const background = directFixture();
  await background.handler.open({ url: 'https://d.test/', focus: false });
  assert.deepEqual(background.calls.create, [{ url: 'https://d.test/', active: false }]);
});

test('L5S7 group validates ids, checks existence and attach, then groups with metadata', async () => {
  const invalid = directFixture();
  await assert.rejects(invalid.handler.group('browser.tabs.group', { tab_ids: 'nope' }), /requires tab_ids as an array/);

  const missing = directFixture();
  await assert.rejects(missing.handler.group('browser.tabs.group', { tab_ids: [99] }), /no longer exist/);

  const unattached = directFixture();
  await assert.rejects(unattached.handler.group('browser.tabs.group', { tab_ids: [1] }), /not attached/);

  const f = directFixture({ attached: [1, 2] });
  const result = await f.handler.group('browser.tabs.group', { tab_ids: [1, 2], title: 'Task', color: 'blue', collapsed: true });
  assert.deepEqual(result, { tab_ids: [1, 2], group_id: 7 });
  assert.deepEqual(f.calls.group, [[1, 2]]);
  assert.deepEqual(f.calls.tabGroupsUpdate, [{ groupId: 7, props: { title: 'Task', color: 'blue', collapsed: true } }]);
  assert.deepEqual(f.calls.assertTabsAttached, [{ ids: [1, 2], method: 'browser.tabs.group' }]);

  const defaults = directFixture({ attached: [1] });
  await defaults.handler.group('browser.tabs.group', { tab_ids: [1] });
  assert.deepEqual(defaults.calls.tabGroupsUpdate[0].props, { title: 'Hermes task' }, 'default title, no color/collapsed keys');

  const ungroup = directFixture({ attached: [1, 2] });
  const ungrouped = await ungroup.handler.group('browser.tabs.ungroup', { tab_ids: [1, 2] });
  assert.deepEqual(ungrouped, { tab_ids: [1, 2], ungrouped: true });
  assert.deepEqual(ungroup.calls.ungroup, [[1, 2]]);
  assert.equal(ungroup.calls.tabGroupsUpdate.length, 0, 'ungroup never updates group metadata');
});

test('L5S7 close validates the id, fails closed on duplicates, and requires attach', async () => {
  const invalid = directFixture();
  await assert.rejects(invalid.handler.close({ tab_id: 0 }), /positive integer tab_id/);

  const duplicates = directFixture({ queryResult: [TAB_A, { ...TAB_A }] });
  await assert.rejects(duplicates.handler.close({ tab_id: 1 }), /Duplicate tab id 1 detected/);

  const unattached = directFixture();
  await assert.rejects(unattached.handler.close({ tab_id: 1 }), /not attached/);

  const f = directFixture({ attached: [1] });
  const result = await f.handler.close({ tab_id: 1 });
  assert.deepEqual(result, { tab_id: 1, closed: true });
  assert.deepEqual(f.calls.remove, [1]);
  assert.deepEqual(f.calls.removeAttachedTab, [1], 'the attach state is cleaned up');
  assert.equal(f.store.has(1), false);
});

test('L5S7 pin/unpin route through resolveRoutedTabId and update the pinned flag', async () => {
  const unattached = directFixture();
  await assert.rejects(unattached.handler.pin('browser.tabs.pin', { tab_id: 1 }), /not attached/);

  const f = directFixture({ attached: [1] });
  const pinned = await f.handler.pin('browser.tabs.pin', { tab_id: 1 });
  assert.deepEqual(pinned, { tab_id: 1, pinned: true });
  assert.deepEqual(f.calls.update, [{ id: 1, props: { pinned: true } }]);
  assert.deepEqual(f.calls.resolveRoutedTabId, [{ method: 'browser.tabs.pin', params: { tab_id: 1 } }]);

  const unpinned = await f.handler.pin('browser.tabs.unpin', { tab_id: 1 });
  assert.deepEqual(unpinned, { tab_id: 1, pinned: false });
  assert.deepEqual(f.calls.update[1], { id: 1, props: { pinned: false } });
});

test('L5S7 duplicate routes, copies, and reports the copy as not auto-attached', async () => {
  const f = directFixture({ attached: [1], selectedTabId: 1 });
  const result = await f.handler.duplicate({ tab_id: 1 });
  assert.equal(result.tab_id, 1);
  assert.equal(result.new_tab_id, 100);
  assert.deepEqual(f.calls.duplicate, [1]);
  assert.deepEqual(f.calls.summarizeTabRedacted[0].options, {
    selectedTabId: 1,
    attached: false,
    targetId: null,
  }, 'the copy is not attached and has no target id');
  assert.deepEqual(result.tab, { summarized: 100, selectedTabId: 1, attached: false, targetId: null });
});

test('L5S7 move validates window_id/index and routes the move', async () => {
  const f = directFixture({ attached: [1] });
  await assert.rejects(f.handler.move({ tab_id: 1 }), /Provide window_id and\/or index/);
  await assert.rejects(f.handler.move({ tab_id: 1, index: 100001 }), /index must be -1/);
  await assert.rejects(f.handler.move({ tab_id: 1, window_id: 0 }), /window_id must be a positive/);

  const moved = await f.handler.move({ tab_id: 1, index: 0 });
  assert.deepEqual(moved, { tab_id: 1, window_id: 1, index: 0 });
  assert.deepEqual(f.calls.move, [{ id: 1, move: { index: 0 } }]);

  const windowed = await f.handler.move({ tab_id: 1, window_id: 2, index: -1 });
  assert.deepEqual(windowed, { tab_id: 1, window_id: 2, index: -1 });
  assert.deepEqual(f.calls.move[1], { id: 1, move: { windowId: 2, index: -1 } });
});

test('L5S7 closeMany validates, checks attach, removes, and cleans up attach state', async () => {
  const missing = directFixture({ attached: [1] });
  await assert.rejects(missing.handler.closeMany({ tab_ids: [1, 99] }), /no longer exist/);

  const unattached = directFixture();
  await assert.rejects(unattached.handler.closeMany({ tab_ids: [1] }), /not attached/);

  const f = directFixture({ attached: [1, 2] });
  const result = await f.handler.closeMany({ tab_ids: [1, 2] });
  assert.deepEqual(result, { closed: 2, tab_ids: [1, 2] });
  assert.deepEqual(f.calls.remove, [[1, 2]]);
  assert.deepEqual(f.calls.removeAttachedTab, [1, 2]);
  assert.equal(f.store.has(1), false);
  assert.equal(f.store.has(2), false);
});

test('L5S7 discard/restore report missing ids without any attach check', async () => {
  const f = directFixture();
  const missing = await f.handler.discardRestore('browser.tabs.discard', { tab_id: 99 });
  assert.deepEqual(missing, { restored: 0, discarded: 0, tab_ids: [99], missing_ids: [99] });
  assert.equal(f.calls.assertTabsAttached.length, 0, 'missing ids return before the attach check');
  assert.equal(f.calls.discard.length, 0);
});

test('L5S7 discard detaches attached tabs, discards, and reports replacements', async () => {
  const f = directFixture({ attached: [1] });
  const result = await f.handler.discardRestore('browser.tabs.discard', { tab_id: 1 });
  assert.equal(result.discarded, 1);
  assert.deepEqual(result.tab_ids, [1]);
  assert.deepEqual(result.requested_tab_ids, [1]);
  assert.deepEqual(result.replaced, []);
  assert.equal(result.attached, false);
  assert.equal(result.note, 'Discarded tabs are detached; re-select with browser_select_tab before control.');
  assert.deepEqual(f.calls.detachTab, [1], 'the attached tab is detached first');
  assert.deepEqual(f.calls.discard, [1]);
  assert.equal(f.attachedTabs.has(1), false);

  const replaced = directFixture({ attached: [1], discardResult: { id: 50, discarded: true } });
  const replacedResult = await replaced.handler.discardRestore('browser.tabs.discard', { tab_id: 1 });
  assert.deepEqual(replacedResult.tab_ids, [50], 'the stable id Chrome returns wins');
  assert.deepEqual(replacedResult.replaced, [{ from: 1, to: 50 }]);
});

test('L5S7 restore re-activates only currently-discarded tabs and stays unattached', async () => {
  const f = directFixture({ tabs: [{ ...TAB_A, discarded: true }, TAB_B] });
  const result = await f.handler.discardRestore('browser.tabs.restore', { tab_ids: [1, 2] });
  assert.equal(result.restored, 1, 'only the discarded tab is restored');
  assert.deepEqual(result.tab_ids, [1]);
  assert.equal(result.attached, false);
  assert.equal(result.note, 'Restored tabs are NOT attached; call browser_select_tab (confirm: true) to attach before control.');
  assert.deepEqual(f.calls.update, [{ id: 1, props: { active: true } }]);
  assert.equal(f.calls.attachActiveTab.length, 0, 'restore never attaches');

  const none = directFixture();
  const noneResult = await none.handler.discardRestore('browser.tabs.restore', { tab_id: 1 });
  assert.equal(noneResult.restored, 0, 'a live tab is not restored');
  assert.deepEqual(noneResult.tab_ids, []);
});

test('L5S7 search filters by query, window, and incognito, and limits the rows', async () => {
  const f = directFixture({ attached: [1], selectedTabId: 1 });
  const byTitle = await f.handler.search({ query: 'alpha' });
  assert.deepEqual(byTitle.tabs.map((row) => row.summarized), [1]);
  assert.deepEqual(f.calls.summarizeTabRedacted[0].options, { selectedTabId: 1, attached: true, targetId: 'TARGET_1' });

  const byUrl = await f.handler.search({ query: 'b.test' });
  assert.deepEqual(byUrl.tabs.map((row) => row.summarized), [2]);

  const limited = await f.handler.search({ limit: 1 });
  assert.equal(limited.tabs.length, 1);

  const windowed = await f.handler.search({ window_id: 99 });
  assert.deepEqual(windowed.tabs, []);
  assert.deepEqual(f.calls.query.at(-1), { windowId: 99 });

  const incognito = await f.handler.search({ incognito: true });
  assert.deepEqual(incognito.tabs, [], 'no incognito tabs in the fixture');
});

test('L5S8 select ref branch validates values, routes, and delegates to selectControl', async () => {
  const invalid = directFixture();
  await assert.rejects(invalid.handler.select({ ref: 'e1', values: 'nope' }), /values is required and must be an array/);
  assert.equal(invalid.calls.resolveRoutedTabId.length, 0, 'validation precedes routing');

  const f = directFixture({ attached: [1] });
  const result = await f.handler.select({ ref: 'e1', values: ['a'] });
  assert.deepEqual(result, { tab_id: 1, ref: 'e1', selected: [{ value: 'a', label: 'A' }] });
  assert.deepEqual(f.calls.resolveRoutedTabId, [{ method: 'browser.select', params: { ref: 'e1', values: ['a'] } }]);
  assert.deepEqual(f.calls.selectControl, [[1, 'e1', ['a'], false]]);

  const foreground = directFixture({ attached: [1] });
  await foreground.handler.select({ ref: 'e1', values: ['a'], foreground: true });
  assert.deepEqual(foreground.calls.selectControl, [[1, 'e1', ['a'], true]]);
});

test('L5S8 select tab_id branch validates, checks the page, and runs the consent attach flow', async () => {
  const invalid = directFixture();
  await assert.rejects(invalid.handler.select({ tab_id: 'x', confirm: true }), /Provide tab_id from browser_tabs/);

  const unconfirmed = directFixture();
  await assert.rejects(unconfirmed.handler.select({ tab_id: 1 }), /requires confirm: true to attach a tab/);
  assert.equal(unconfirmed.calls.ensureAttached.length, 0, 'the confirm check precedes the attach');

  const missing = directFixture();
  await assert.rejects(missing.handler.select({ tab_id: 99, confirm: true }), /No tab with id: 99/);

  const chromePage = directFixture({
    tabs: [{ id: 2, url: 'chrome://extensions', title: 'Ext', active: false, windowId: 1, groupId: -1 }],
  });
  await assert.rejects(chromePage.handler.select({ tab_id: 2, confirm: true }), /cannot be selected for control/);
  assert.equal(chromePage.calls.ensureAttached.length, 0, 'the URL check precedes the attach');

  const f = directFixture();
  const result = await f.handler.select({ tab_id: 1, confirm: true });
  assert.deepEqual(result, { tab_id: 1, selected: true, target_id: 'TARGET_1' });
  assert.deepEqual(f.calls.ensureAttached, [1]);
  assert.equal(f.getSelected(), 1, 'the tab becomes the selection');
  assert.equal(f.calls.saveAttachedTabs, 1);
  assert.equal(f.calls.broadcastAttachedTabs, 1);
  assert.equal(f.attachedTabs.has(1), true);
});

test('L5S11 focus activates the resolved tab, focuses its window, and moves the selection', async () => {
  const f = directFixture({ attached: [2] });
  const result = await f.handler.focus(2);
  assert.deepEqual(result, { tab_id: 2, activated: true });
  assert.deepEqual(f.calls.get, [2]);
  assert.deepEqual(f.calls.windowsUpdate, [{ windowId: 1, props: { focused: true } }]);
  assert.deepEqual(f.calls.update, [{ id: 2, props: { active: true } }]);
  assert.equal(f.getSelected(), 2, 'focus moves the selection');
  assert.equal(f.calls.saveAttachedTabs, 1);
  assert.equal(f.calls.broadcastAttachedTabs, 1);
});

test('L5S11 detach detaches attached tabs and no-ops on unattached ones', async () => {
  const f = directFixture({ attached: [1] });
  const result = await f.handler.detach(1);
  assert.deepEqual(result, { tab_id: 1, attached: false });
  assert.deepEqual(f.calls.detachTab, [1]);
  assert.equal(f.attachedTabs.has(1), false);

  const idle = directFixture();
  const idleResult = await idle.handler.detach(1);
  assert.deepEqual(idleResult, { tab_id: 1, attached: false });
  assert.equal(idle.calls.detachTab.length, 0, 'an unattached tab is not detached again');
});
