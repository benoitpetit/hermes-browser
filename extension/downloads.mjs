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
  };
}
