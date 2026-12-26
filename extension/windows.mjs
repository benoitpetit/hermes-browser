import { redactWindowRecord } from './metadata-policy.mjs';
import { assertOptionalHttpOnlyUrl } from './url-policy.mjs';

// Window geometry is clamped identically for open and setBounds: dimensions
// stay within 1..10000, offsets within 0..10000, and omitted fields stay
// omitted so Chrome keeps its own defaults.
function windowGeometry(params) {
  return {
    ...(params.width != null ? { width: Math.max(1, Math.min(10000, Math.round(Number(params.width)))) } : {}),
    ...(params.height != null ? { height: Math.max(1, Math.min(10000, Math.round(Number(params.height)))) } : {}),
    ...(params.left != null ? { left: Math.max(0, Math.min(10000, Math.round(Number(params.left)))) } : {}),
    ...(params.top != null ? { top: Math.max(0, Math.min(10000, Math.round(Number(params.top)))) } : {}),
    ...(params.state ? { state: params.state } : {}),
  };
}

/** MV3 window commands, composed into background.js dispatch. */
export function createWindowHandler({ windows } = {}) {
  for (const method of ['getAll', 'create', 'update', 'remove']) {
    if (typeof windows?.[method] !== 'function') throw new TypeError(`windows.${method} is required.`);
  }

  return {
    async list() {
      const all = await windows.getAll({ populate: false });
      return {
        windows: all.map((window) => ({
          window_id: window.id,
          focused: Boolean(window.focused),
          incognito: Boolean(window.incognito),
          state: window.state ?? 'normal',
          type: window.type ?? 'normal',
          left: window.left ?? null,
          top: window.top ?? null,
          width: window.width ?? null,
          height: window.height ?? null,
        })),
      };
    },

    async open(params = {}) {
      // SEC-11: window URLs are HTTP/HTTPS only when provided; the omitted
      // default remains about:blank. Reject javascript:/data:/file:/chrome:.
      const openUrl = assertOptionalHttpOnlyUrl(params.url, { surface: 'browser.windows_open' }) ?? 'about:blank';
      const created = await windows.create({
        url: openUrl,
        incognito: Boolean(params.incognito),
        ...windowGeometry(params),
      });
      // PRIV-02: the created window can embed tabs with raw URLs/titles.
      return { window_id: created.id, window: redactWindowRecord(created) };
    },

    async focus(params = {}) {
      const window = await windows.update(params.window_id, { focused: true });
      return { window_id: window.id ?? params.window_id, focused: true };
    },

    async close(params = {}) {
      await windows.remove(params.window_id);
      return { window_id: params.window_id, closed: true };
    },

    async setBounds(params = {}) {
      const window = await windows.update(params.window_id, windowGeometry(params));
      return {
        window_id: window.id ?? params.window_id,
        window: redactWindowRecord({ ...window, state: window.state ?? params.state ?? 'normal' }),
      };
    },
  };
}
