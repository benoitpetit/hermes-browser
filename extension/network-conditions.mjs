/** MV3 network-condition commands, composed into background.js dispatch. */
export function createNetworkConditionsHandler({ sendCommand } = {}) {
  if (typeof sendCommand !== 'function') throw new TypeError('sendCommand is required.');

  const emulate = (tabId, conditions) => sendCommand(tabId, 'Network.emulateNetworkConditions', conditions);

  return {
    async setConditions(tabId, params = {}) {
      const conditions = {
        offline: Boolean(params.offline),
        latency: Math.max(0, Math.min(120000, Number(params.latency_ms ?? 0))),
        downloadThroughput: Math.max(-1, Math.min(100000000, Number(params.download_throughput_bps ?? -1))),
        uploadThroughput: Math.max(-1, Math.min(100000000, Number(params.upload_throughput_bps ?? -1))),
      };
      const result = await emulate(tabId, conditions);
      return {
        tab_id: tabId,
        offline: conditions.offline,
        latency_ms: conditions.latency,
        download_throughput_bps: conditions.downloadThroughput,
        upload_throughput_bps: conditions.uploadThroughput,
        ...(result ?? {}),
      };
    },

    async clearConditions(tabId) {
      await emulate(tabId, {
        offline: false,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      });
      return { tab_id: tabId, cleared: true };
    },
  };
}
