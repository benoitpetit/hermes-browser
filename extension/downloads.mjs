import { redactUrl } from './helpers.mjs';
import { sanitizeErrorText } from './metadata-policy.mjs';

/** MV3 download-control commands, composed into background.js dispatch. */
export function createDownloadHandler({ downloads } = {}) {
  for (const method of ['cancel', 'show', 'erase']) {
    if (typeof downloads?.[method] !== 'function') throw new TypeError(`downloads.${method} is required.`);
  }

  return {
    async cancel(params = {}) {
      const cancelled = await downloads.cancel(Number(params.download_id));
      return { download_id: params.download_id, cancelled: Boolean(cancelled) };
    },

    async show(params = {}) {
      await downloads.show(Number(params.download_id));
      return { download_id: params.download_id, shown: true };
    },

    async clear(params = {}) {
      if (params.all !== true) throw new Error('browser.downloads_clear requires all: true.');
      const removed = await downloads.erase({});
      return { removed };
    },

    async list(params = {}) {
      const rows = await downloads.search({ orderBy: ['-startTime'], limit: Math.min(100, Math.max(1, Number(params.limit) || 20)) });
      return rows.map((item) => ({
        id: item.id,
        state: item.state,
        mime: String(item.mime ?? '').slice(0, 160),
        start_time: item.startTime ?? null,
        end_time: item.endTime ?? null,
        total_bytes: Number.isFinite(item.totalBytes) ? item.totalBytes : null,
        received_bytes: Number.isFinite(item.bytesReceived) ? item.bytesReceived : null,
        paused: item.paused === true,
        danger: String(item.danger ?? '').slice(0, 80),
        interrupt_reason: item.interruptReason ? String(item.interruptReason).slice(0, 200) : null,
        url: redactUrl(String(item.finalUrl || item.url || '')).slice(0, 2000),
      }));
    },

    async file(params = {}) {
      const id = Number(params.download_id);
      if (!Number.isInteger(id) || id < 1) throw new Error('Provide a positive download_id.');
      const rows = await downloads.search({ id });
      const item = rows[0];
      if (!item) throw new Error('Download not found. Call browser_downloads for a current download id.');
      return { download_id: String(id), filename: item.filename, state: item.state };
    },

    async pauseResume(method, params = {}) {
      const id = Number(params.download_id);
      if (!Number.isInteger(id) || id < 1) throw new Error('Provide a positive download_id.');
      try {
        if (method === 'browser.downloads_pause') await downloads.pause(id);
        else await downloads.resume(id);
        const rows = await downloads.search({ id });
        const item = rows[0] ?? null;
        return { download_id: String(id), paused: item?.paused === true, state: item?.state ?? null };
      } catch (error) {
        const rows = await downloads.search({ id }).catch(() => []);
        const item = rows[0] ?? null;
        return {
          download_id: String(id),
          paused: item?.paused === true,
          state: item?.state ?? null,
          // PRIV-02: Chrome download errors can embed absolute local paths.
          error: sanitizeErrorText(error instanceof Error ? error.message : String(error), 200),
        };
      }
    },
  };
}
