/** MV3 extension-level misc tools (browser.extension, browser.watch.events_start/stop), composed into background.js dispatch. chrome.runtime is injected as `runtime`, chrome.tabs as `chromeTabs`, and the eventStreamTabs Set by reference. */
export function createMiscHandler({ runtime, chromeTabs, resolveRoutedTabId, eventStreamTabs } = {}) {
  for (const [name, dependency] of Object.entries({ runtime, chromeTabs, resolveRoutedTabId, eventStreamTabs })) {
    if (dependency == null) throw new TypeError(`${name} is required.`);
  }

  return {
    async extension(params = {}) {
      const action = params.action ?? 'status';
      if (action === 'status') {
        const manifest = runtime.getManifest();
        return {
          id: runtime.id,
          name: String(manifest.name ?? ''),
          version: String(manifest.version ?? ''),
          manifest_version: Number(manifest.manifest_version ?? 0),
          reload_available: true,
          manual_reload_required: true,
        };
      }
      if (action === 'open_page') {
        if (params.confirm !== true) throw new Error('browser_extension open_page requires confirm: true.');
        const url = `chrome://extensions/?id=${runtime.id}`;
        const tab = await chromeTabs.create({ url, active: true });
        return { opened: true, tab_id: tab.id ?? null, url, manual_reload_required: true };
      }
      if (action === 'reload') {
        if (params.confirm !== true) throw new Error('browser_extension reload requires confirm: true.');
        setTimeout(() => runtime.reload(), 500);
        return { reloading: true, confirm: true, note: 'The extension will reload and reconnect; active extension state resets.' };
      }
      throw new Error('browser_extension action must be status, open_page, or reload.');
    },

    async watchStart(params = {}) {
      const { tabId } = await resolveRoutedTabId('browser.watch.events_start', params);
      eventStreamTabs.add(tabId);
      return { tab_id: tabId, mode: 'events', streaming: true };
    },

    async watchStop(params = {}) {
      const { tabId } = await resolveRoutedTabId('browser.watch.events_stop', params);
      eventStreamTabs.delete(tabId);
      return { tab_id: tabId, mode: 'events', streaming: false };
    },
  };
}
