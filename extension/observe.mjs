import { boundResult } from './result-bounds.mjs';
import { clearRequestLog, createRequestLog, recentRequests } from './request-log.mjs';
import { isResponseBodyPreviewTruncated, previewResponseBody, redactBodyText } from './helpers.mjs';

/** MV3 observe commands (evaluate/screenshot/dialog/requests/network.list/network.get/clear_requests/console), composed into background.js dispatch. */
export function createObserveHandler({ sendCommand, evaluate, captureScreenshot, dialogState, requestLogs, consoleLogs } = {}) {
  for (const [name, dependency] of Object.entries({ sendCommand, evaluate, captureScreenshot, dialogState, requestLogs, consoleLogs })) {
    if (dependency == null) throw new TypeError(`${name} is required.`);
  }

  return {
    async evaluate(tabId, params = {}) {
      const result = await evaluate(tabId, String(params.script ?? ''), params.frame_id ?? null);
      return { tab_id: tabId, result: boundResult(result) };
    },

    async screenshot(tabId, params = {}) {
      return captureScreenshot(tabId, params);
    },

    async dialog(tabId, params = {}) {
      const dialog = dialogState.get(tabId);
      if (params.action === 'get') return dialog ?? { open: false };
      if (!dialog) throw new Error('No JavaScript dialog is currently open.');
      await sendCommand(tabId, 'Page.handleJavaScriptDialog', { accept: params.action === 'accept', ...(params.action === 'accept' && dialog.type === 'prompt' ? { promptText: String(params.prompt_text ?? '') } : {}) });
      dialogState.delete(tabId);
      return { open: false, handled: params.action };
    },

    async requests(tabId, params = {}) {
      const limit = Math.min(500, Math.max(1, Number(params.limit) || 50));
      const rows = recentRequests(requestLogs.get(tabId) ?? createRequestLog(), limit);
      return rows.filter((row) => (!params.url_contains || row.url.includes(String(params.url_contains))) && (!params.resource_type || row.type === params.resource_type));
    },

    async networkGet(tabId, params = {}) {
      const log = requestLogs.get(tabId);
      const request = log?.byId.get(String(params.request_id));
      if (!request) throw new Error('Request is no longer retained. Call browser_network_list and use a current request_id.');
      const result = { ...recentRequests({ capacity: 1, rows: [request], byId: new Map([[request.requestId, request]]) }, 1)[0] };
      if (params.include_body === true) {
        const body = await sendCommand(tabId, 'Network.getResponseBody', { requestId: request.requestId }).catch(() => null);
        if (body) {
          const limit = Math.min(20000, Math.max(100, Number(params.max_body_chars) || 20000));
          const preview = previewResponseBody(body, request.mimeType, limit);
          result.response_body = redactBodyText(preview, request.mimeType, limit);
          result.response_body_truncated = isResponseBodyPreviewTruncated(body, request.mimeType, limit);
        }
      }
      if (params.include_request_body === true) {
        const body = await sendCommand(tabId, 'Network.getRequestPostData', { requestId: request.requestId }).catch(() => null);
        if (body?.postData) {
          const limit = Math.min(20000, Math.max(100, Number(params.max_body_chars) || 20000));
          const rawBody = String(body.postData);
          result.request_body = redactBodyText(rawBody.slice(0, limit * 10 + 1), request.requestMimeType ?? '', limit);
          result.request_body_truncated = rawBody.length > limit;
        }
      }
      return result;
    },

    async clearRequests(tabId, params = {}) {
      const log = requestLogs.get(tabId) ?? createRequestLog();
      requestLogs.set(tabId, log);
      clearRequestLog(log);
      return { tab_id: tabId, cleared: true };
    },

    async console(tabId, params = {}) {
      const levelOrder = { debug: 0, log: 0, info: 1, warn: 2, error: 3 };
      const requestedLevel = levelOrder[params.level] ?? 0;
      const rows = (consoleLogs.get(tabId) ?? []).filter((row) => levelOrder[row.level] >= requestedLevel);
      return rows.slice(-Math.min(500, Math.max(1, Number(params.limit) || 100)));
    },
  };
}
