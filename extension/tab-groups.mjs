import { normalizeBrowserUrl, redactUrl } from './helpers.mjs';

/** MV3 saved tab groups (browser.tab_groups), composed into background.js dispatch. Persistence helpers move with the block (they have no other consumer); chrome.storage.local is injected as `storage`. */
const SAVED_GROUPS_KEY = 'savedTabGroups';

export function createTabGroupsHandler({ storage, chromeTabs, chromeTabGroups, resolveRoutedTabId } = {}) {
  for (const [name, dependency] of Object.entries({ storage, chromeTabs, chromeTabGroups, resolveRoutedTabId })) {
    if (dependency == null) throw new TypeError(`${name} is required.`);
  }

  async function loadSavedTabGroups() {
    const stored = await storage.get(SAVED_GROUPS_KEY).catch(() => ({}));
    return Array.isArray(stored[SAVED_GROUPS_KEY]) ? stored[SAVED_GROUPS_KEY] : [];
  }

  async function writeSavedTabGroups(groups) {
    await storage.set({ [SAVED_GROUPS_KEY]: groups.slice(0, 50) });
  }

  function summarizeSavedGroup(group) {
    return {
      saved_id: group.id,
      name: group.name,
      color: group.color,
      tabs_count: Array.isArray(group.tabs) ? group.tabs.length : 0,
      created_at: group.createdAt,
    };
  }

  return {
    async run(params = {}) {
      const action = params.action ?? 'list';
      if (action === 'list') {
        const groups = await loadSavedTabGroups();
        return { groups: groups.map(summarizeSavedGroup) };
      }
      if (action === 'save') {
        // Saving a group reads and persists every tab URL in it; gate the whole
        // action on explicit consent so the group_id path cannot bypass attach/
        // consent enforcement (adversarial review).
        if (params.confirm !== true) throw new Error('browser.tab_groups save requires confirm: true.');
        let groupId = Number.isInteger(params.group_id) ? params.group_id : null;
        if (groupId === null) {
          const { tabId } = await resolveRoutedTabId('browser.tab_groups', { ...params, action: 'save' });
          const tab = await chromeTabs.get(tabId);
          if (!Number.isInteger(tab.groupId) || tab.groupId < 0) throw new Error('The selected tab is not in a tab group.');
          groupId = tab.groupId;
        }
        const group = await chromeTabGroups.get(groupId);
        const rows = await chromeTabs.query({ groupId });
        const tabs = [];
        for (const tab of rows) {
          let url;
          try { url = normalizeBrowserUrl(tab.url); } catch { continue; }
          tabs.push({ url: String(url).slice(0, 4000), title: String(tab.title ?? '').slice(0, 300) });
          if (tabs.length >= 100) break;
        }
        if (!tabs.length) throw new Error('The tab group has no restorable http(s) or file tabs.');
        const groups = await loadSavedTabGroups();
        if (groups.length >= 50) throw new Error('At most 50 saved tab groups can be stored; delete one first.');
        const saved = {
          id: `group_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`,
          name: String(group.title ?? '').slice(0, 80),
          color: String(group.color ?? 'blue').slice(0, 20),
          tabs,
          createdAt: Date.now(),
        };
        groups.push(saved);
        await writeSavedTabGroups(groups);
        return { saved_id: saved.id, ...summarizeSavedGroup(saved) };
      }
      if (action === 'restore') {
        const groups = await loadSavedTabGroups();
        const saved = groups.find((group) => group.id === String(params.saved_id ?? ''));
        if (!saved) throw new Error('Saved tab group not found.');
        const tabIds = [];
        for (const entry of saved.tabs ?? []) {
          let url;
          try { url = normalizeBrowserUrl(entry.url); } catch { continue; }
          const tab = await chromeTabs.create({ url, active: false });
          if (Number.isInteger(tab.id)) tabIds.push(tab.id);
          if (tabIds.length >= 100) break;
        }
        if (!tabIds.length) throw new Error('The saved tab group has no valid tabs to restore.');
        const groupId = await chromeTabs.group({ tabIds });
        const color = ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'].includes(saved.color) ? saved.color : 'blue';
        await chromeTabGroups.update(groupId, { title: String(saved.name || 'Restored group').slice(0, 80), color }).catch(() => {});
        return { saved_id: saved.id, group_id: groupId, opened: tabIds.length, tab_ids: tabIds, name: saved.name, color };
      }
      if (action === 'delete') {
        const savedId = String(params.saved_id ?? '');
        const groups = await loadSavedTabGroups();
        const next = groups.filter((group) => group.id !== savedId);
        if (next.length === groups.length) throw new Error('Saved tab group not found.');
        await writeSavedTabGroups(next);
        return { saved_id: savedId, deleted: true };
      }
      if (action === 'update') {
        const savedId = String(params.saved_id ?? '');
        const groups = await loadSavedTabGroups();
        const index = groups.findIndex((group) => group.id === savedId);
        if (index < 0) throw new Error('Saved tab group not found.');
        if (params.name !== undefined) groups[index].name = String(params.name).slice(0, 80);
        if (params.color !== undefined) groups[index].color = String(params.color).slice(0, 20);
        await writeSavedTabGroups(groups);
        return { saved_id: groups[index].id, ...summarizeSavedGroup(groups[index]) };
      }
      if (action === 'reorder') {
        const savedId = String(params.saved_id ?? '');
        const groups = await loadSavedTabGroups();
        const saved = groups.find((group) => group.id === savedId);
        if (!saved) throw new Error('Saved tab group not found.');
        const order = Array.isArray(params.tab_order) ? params.tab_order.filter((url) => typeof url === 'string') : [];
        if (!order.length) throw new Error('Provide tab_order with the saved tab URLs in the new order.');
        const existing = saved.tabs ?? [];
        // Never inject arbitrary/active URLs into a saved group: every requested
        // URL must already be one of the saved entries (adversarial review).
        const unknown = order.filter((url) => !existing.some((entry) => entry.url === url));
        if (unknown.length) throw new Error('tab_order contains URLs that are not part of the saved group.');
        saved.tabs = order.map((url) => existing.find((entry) => entry.url === url));
        await writeSavedTabGroups(groups);
        return { saved_id: saved.id, tab_urls: saved.tabs.map((entry) => redactUrl(String(entry.url ?? '')).slice(0, 4000)) };
      }
      throw new Error('browser_tab_groups action must be save, list, restore, delete, update, or reorder.');
    },
  };
}
