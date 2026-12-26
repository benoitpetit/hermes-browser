import { redactUrl } from './helpers.mjs';
import { redactTitleText } from './metadata-policy.mjs';

/** MV3 session-restore commands, composed into background.js dispatch. */
export function createSessionHandler({ sessions } = {}) {
  for (const method of ['getRecentlyClosed', 'restore']) {
    if (typeof sessions?.[method] !== 'function') throw new TypeError(`sessions.${method} is required.`);
  }

  const list = async (params = {}) => {
    const maxResults = Math.min(25, Math.max(1, Number(params.max_results) || 10));
    const closed = await sessions.getRecentlyClosed({ maxResults });
    const entries = [];
    for (const entry of closed) {
      if (entry.tab) {
        entries.push({
          kind: 'tab',
          session_id: entry.tab.sessionId,
          title: redactTitleText(String(entry.tab.title ?? ''), 300),
          url: redactUrl(String(entry.tab.url ?? '')).slice(0, 2000),
          window_id: Number.isInteger(entry.tab.windowId) ? entry.tab.windowId : null,
        });
      } else if (entry.window) {
        entries.push({
          kind: 'window',
          session_id: entry.window.sessionId,
          tabs: (entry.window.tabs ?? []).slice(0, 50).map((tab) => ({
            title: redactTitleText(String(tab.title ?? ''), 300),
            url: redactUrl(String(tab.url ?? '')).slice(0, 2000),
          })),
        });
      }
    }
    return { sessions: entries };
  };

  const restore = async (params = {}) => {
    const sessionId = String(params.session_id ?? '');
    if (!sessionId) throw new Error('Provide session_id from browser_sessions list.');
    const restored = await sessions.restore(sessionId);
    const tab = restored?.tab ?? null;
    const window = restored?.window ?? null;
    return {
      session_id: sessionId,
      restored: true,
      tab_id: tab?.id ?? null,
      window_id: window?.id ?? null,
      opened: tab ? 1 : (window?.tabs?.length ?? 0),
    };
  };

  return {
    list,
    restore,
    async run(params = {}) {
      const action = params.action ?? 'list';
      if (action === 'list') return list(params);
      if (action === 'restore') return restore(params);
      throw new Error('browser_sessions action must be list or restore.');
    },
  };
}
