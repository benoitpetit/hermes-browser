import { chooseDefaultTabId, normalizeBrowserUrl, validateStringValues, waitForTabUrl } from './helpers.mjs';
import { assertUniqueTabIds, requireValidTabIds } from './tab-policy.mjs';

/** MV3 tabs domain (browser.tabs and the tabs.* pre-switch operations), composed into background.js dispatch. selectedTabId stays owned by background.js and is accessed through the injected getters/setter. */
export function createTabsHandler({
  chromeTabs,
  chromeTabGroups,
  chromeWindows,
  attachedTabs,
  attachedTargets,
  getSelectedTabId,
  setSelectedTabId,
  saveAttachedTabs,
  getTabMetadata,
  attachActiveTab,
  summarizeTabRedacted,
  targetIdFor,
  assertTabsAttached,
  requireAttached,
  removeAttachedTab,
  detachTab,
  resolveRoutedTabId,
  selectControl,
  ensureAttached,
  broadcastAttachedTabs,
} = {}) {
  for (const [name, dependency] of Object.entries({
    chromeTabs,
    chromeTabGroups,
    chromeWindows,
    attachedTabs,
    attachedTargets,
    getSelectedTabId,
    setSelectedTabId,
    saveAttachedTabs,
    getTabMetadata,
    attachActiveTab,
    summarizeTabRedacted,
    targetIdFor,
    assertTabsAttached,
    requireAttached,
    removeAttachedTab,
    detachTab,
    resolveRoutedTabId,
    selectControl,
    ensureAttached,
    broadcastAttachedTabs,
  })) {
    if (dependency == null) throw new TypeError(`${name} is required.`);
  }

  return {
    async list() {
      const tabs = await chromeTabs.query({});
      const selectedTabId = getSelectedTabId();
      const nextSelectedTabId = chooseDefaultTabId(selectedTabId, tabs);
      if (selectedTabId !== nextSelectedTabId) {
        setSelectedTabId(nextSelectedTabId);
        await saveAttachedTabs();
      }
      return getTabMetadata();
    },

    async open(params = {}) {
      const url = normalizeBrowserUrl(params.url ?? 'about:blank');
      const tab = await chromeTabs.create({ url, active: params.focus !== false });
      setSelectedTabId(tab.id);
      await waitForTabUrl({ tabId: tab.id, url, getTab: (id) => chromeTabs.get(id), timeoutMs: 3000 });
      await attachActiveTab(tab);
      return summarizeTabRedacted(await chromeTabs.get(tab.id), { selectedTabId: getSelectedTabId(), attached: true, targetId: targetIdFor(tab.id) });
    },

    async group(method, params = {}) {
      const tabIds = requireValidTabIds(params.tab_ids, { method });
      const openTabs = await Promise.all(tabIds.map((id) => chromeTabs.get(id).catch(() => null)));
      if (openTabs.some((tab) => !tab)) throw new Error('One or more requested tabs no longer exist.');
      await assertTabsAttached(tabIds, method);
      if (method === 'browser.tabs.ungroup') {
        await chromeTabs.ungroup(tabIds);
        return { tab_ids: tabIds, ungrouped: true };
      }
      const groupId = await chromeTabs.group({ tabIds });
      const groupUpdate = { title: String(params.title ?? 'Hermes task').slice(0, 80) };
      if (params.color !== undefined) groupUpdate.color = params.color;
      if (params.collapsed !== undefined) groupUpdate.collapsed = params.collapsed !== false;
      await chromeTabGroups.update(groupId, groupUpdate);
      return { tab_ids: tabIds, group_id: groupId };
    },

    async close(params = {}) {
      if (!Number.isInteger(params.tab_id) || params.tab_id < 1) throw new Error('Provide a positive integer tab_id from browser_tabs.');
      // Fail closed on duplicate/ambiguous tab ids before closing anything.
      assertUniqueTabIds(await chromeTabs.query({}));
      await chromeTabs.get(params.tab_id);
      requireAttached(params.tab_id);
      await chromeTabs.remove(params.tab_id);
      if (attachedTabs.has(params.tab_id)) removeAttachedTab(params.tab_id);
      return { tab_id: params.tab_id, closed: true };
    },

    async pin(method, params = {}) {
      const { tabId } = await resolveRoutedTabId(method, params);
      const pinned = method === 'browser.tabs.pin';
      await chromeTabs.update(tabId, { pinned });
      return { tab_id: tabId, pinned };
    },

    async duplicate(params = {}) {
      const { tabId } = await resolveRoutedTabId('browser.tabs.duplicate', params);
      const duplicated = await chromeTabs.duplicate(tabId);
      // SEC-09: the source tab must be attached, but the new copy is NOT
      // auto-attached (attach-on-demand is reserved for the select/open consent
      // paths). Report its real attachment state and stable target id.
      return {
        tab_id: tabId,
        new_tab_id: duplicated.id,
        tab: summarizeTabRedacted(await chromeTabs.get(duplicated.id), { selectedTabId: getSelectedTabId(), attached: attachedTabs.has(duplicated.id), targetId: attachedTargets.get(duplicated.id) ?? null }),
      };
    },

    async move(params = {}) {
      const { tabId } = await resolveRoutedTabId('browser.tabs.move', params);
      const move = {};
      if (params.window_id !== undefined) {
        if (!Number.isInteger(params.window_id) || params.window_id < 1) throw new Error('window_id must be a positive tab window id.');
        move.windowId = params.window_id;
      }
      if (params.index !== undefined) {
        if (!Number.isInteger(params.index) || params.index < -1 || params.index > 100000) throw new Error('index must be -1 (append) or between 0 and 100000.');
        move.index = params.index;
      }
      if (move.windowId === undefined && move.index === undefined) throw new Error('Provide window_id and/or index to move a tab.');
      const moved = await chromeTabs.move(tabId, move);
      return { tab_id: tabId, window_id: moved.windowId, index: moved.index };
    },

    async closeMany(params = {}) {
      const tabIds = requireValidTabIds(params.tab_ids, { method: 'browser.tabs.close_many' });
      const openTabs = await Promise.all(tabIds.map((id) => chromeTabs.get(id).catch(() => null)));
      if (openTabs.some((tab) => !tab)) throw new Error('One or more requested tabs no longer exist.');
      await assertTabsAttached(tabIds, 'browser.tabs.close_many');
      await chromeTabs.remove(tabIds);
      for (const tabId of tabIds) if (attachedTabs.has(tabId)) removeAttachedTab(tabId);
      return { closed: tabIds.length, tab_ids: tabIds };
    },

    async discardRestore(method, params = {}) {
      const rawIds = Array.isArray(params.tab_ids) ? params.tab_ids : (params.tab_id !== undefined && params.tab_id !== null ? [params.tab_id] : []);
      const tabIds = requireValidTabIds(rawIds, { method });
      const existingTabs = await chromeTabs.query({});
      const existingIds = new Set(existingTabs.map((tab) => tab.id));
      const missingIds = tabIds.filter((id) => !existingIds.has(id));
      if (missingIds.length) {
        return { restored: 0, discarded: 0, tab_ids: tabIds, missing_ids: missingIds };
      }
      if (method === 'browser.tabs.discard') {
        // Arbitrary operation on live tabs: require attached/approved, then
        // detach + discard. Use the stable id Chrome returns; never re-map by
        // URL/title heuristics (adversarial review: URL mapping can pick wrong tab).
        await assertTabsAttached(tabIds, method);
        const discardedIds = [];
        const replaced = [];
        for (const tabId of tabIds) {
          if (attachedTabs.has(tabId)) await detachTab(tabId);
          const discarded = await chromeTabs.discard(tabId).catch(() => null);
          const discardedId = Number.isInteger(discarded?.id) ? discarded.id : tabId;
          discardedIds.push(discardedId);
          if (discardedId !== tabId) replaced.push({ from: tabId, to: discardedId });
        }
        return { discarded: discardedIds.length, tab_ids: discardedIds, requested_tab_ids: tabIds, replaced, attached: false, note: 'Discarded tabs are detached; re-select with browser_select_tab before control.' };
      }
      // restore: re-activate DISCARDED tabs and return them UNATTACHED. Discarded
      // tabs are detached, so restore neither requires nor performs an attach; the
      // operator explicitly selects afterward (SEC-09 gates all later operations).
      // Only currently-discarded tabs are restored; stable ids come from Chrome.
      const restoredIds = [];
      for (const tabId of tabIds) {
        const tab = existingTabs.find((entry) => entry.id === tabId);
        if (!tab || tab.discarded !== true) continue;
        await chromeTabs.update(tabId, { active: true }).catch(() => {});
        restoredIds.push(tabId);
      }
      return { restored: restoredIds.length, tab_ids: restoredIds, attached: false, note: 'Restored tabs are NOT attached; call browser_select_tab (confirm: true) to attach before control.' };
    },

    async search(params = {}) {
      const query = String(params.query ?? '').trim().toLowerCase();
      const tabs = await chromeTabs.query({ windowId: Number.isInteger(params.window_id) ? params.window_id : undefined });
      const rows = tabs.filter((tab) => {
        if (params.incognito !== undefined && tab.incognito !== Boolean(params.incognito)) return false;
        return !query || String(tab.title ?? '').toLowerCase().includes(query) || String(tab.url ?? '').toLowerCase().includes(query);
      });
      const selectedTabId = getSelectedTabId();
      return { tabs: rows.slice(0, Math.min(100, Math.max(1, Number(params.limit) || 50))).map((tab) => summarizeTabRedacted(tab, { selectedTabId, attached: attachedTabs.has(tab.id), targetId: targetIdFor(tab.id) })) };
    },

    async select(params = {}) {
      if (typeof params.ref === 'string') {
        const values = validateStringValues(params.values, { operation: 'browser.select', minLength: 1 });
        const { tabId } = await resolveRoutedTabId('browser.select', params);
        return { tab_id: tabId, ...(await selectControl(tabId, String(params.ref), values, params.foreground === true)) };
      }
      if (!Number.isInteger(params.tab_id)) throw new Error('Provide tab_id from browser_tabs to select a tab.');
      // SEC-09 consent path: attaching a tab on demand is the narrow select/attach
      // flow and now requires explicit confirmation (coordinated with the server
      // owner, who adds confirm to the browser_select_tab schema).
      if (params.confirm !== true) throw new Error('browser.select requires confirm: true to attach a tab for control.');
      const tab = await chromeTabs.get(params.tab_id);
      try { normalizeBrowserUrl(tab.url); } catch { throw new Error('This Chrome page cannot be selected for control. Choose a regular website or file tab.'); }
      await ensureAttached(params.tab_id);
      setSelectedTabId(params.tab_id);
      await saveAttachedTabs();
      await broadcastAttachedTabs();
      return { tab_id: params.tab_id, selected: true, target_id: targetIdFor(params.tab_id) };
    },

    async focus(tabId) {
      const tab = await chromeTabs.get(tabId);
      await chromeWindows.update(tab.windowId, { focused: true });
      await chromeTabs.update(tabId, { active: true });
      setSelectedTabId(tabId);
      await saveAttachedTabs();
      await broadcastAttachedTabs();
      return { tab_id: tabId, activated: true };
    },

    async detach(tabId) {
      if (!attachedTabs.has(tabId)) return { tab_id: tabId, attached: false };
      await detachTab(tabId);
      return { tab_id: tabId, attached: false };
    },
  };
}
