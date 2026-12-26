import { redactHistoryItem, redactUrl } from './helpers.mjs';
import { redactTitleText } from './metadata-policy.mjs';
import { assertHttpOnlyUrl, assertOptionalHttpOnlyUrl } from './url-policy.mjs';

// Bookmark/history titles can embed page-controlled text; whenever URL
// redaction is active (the default), titles go through the same canonical
// untrusted-text policy. redact:false keeps the documented exact-data opt-out.
function redactHistoryEntry(item) {
  return { ...redactHistoryItem(item), title: redactTitleText(String(item?.title ?? ''), 300) };
}

/** MV3 history commands, composed into background.js dispatch. */
export function createHistoryHandler({ history } = {}) {
  for (const method of ['search', 'addUrl', 'deleteUrl', 'deleteRange']) {
    if (typeof history?.[method] !== 'function') throw new TypeError(`history.${method} is required.`);
  }

  return {
    async list(params = {}) {
      const result = await history.search({
        ...(params.query ? { text: params.query } : {}),
        ...(params.startTime != null ? { startTime: Number(params.startTime) } : {}),
        ...(params.endTime != null ? { endTime: Number(params.endTime) } : {}),
        maxResults: Math.max(1, Math.min(1000, Number(params.maxResults ?? 100))),
      });
      const redact = params.redact !== false;
      return { history: result.map((item) => redact ? redactHistoryEntry({
        id: item.id,
        url: item.url,
        title: item.title ?? '',
        visit_count: item.visitCount ?? 0,
        last_visit_time: item.lastVisitTime ?? 0,
      }) : {
        id: item.id,
        url: item.url,
        title: item.title ?? '',
        visit_count: item.visitCount ?? 0,
        last_visit_time: item.lastVisitTime ?? 0,
      }) };
    },

    async add(params = {}) {
      // SEC-11: history URLs are HTTP/HTTPS only (normalizeBrowserUrl also
      // allowed file:, which must not enter the history surface).
      const url = assertHttpOnlyUrl(params.url, { surface: 'browser.history_add' });
      await history.addUrl({ url });
      return { url: redactUrl(url), added: true };
    },

    async delete(params = {}) {
      // SEC-11: history delete-by-URL is HTTP/HTTPS only.
      const url = assertOptionalHttpOnlyUrl(params.url, { surface: 'browser.history_delete' });
      if (url) await history.deleteUrl({ url });
      else await history.deleteRange({ startTime: Number(params.startTime), endTime: Number(params.endTime) });
      return {
        deleted: true,
        url: url ?? null,
        range: url ? null : { startTime: Number(params.startTime), endTime: Number(params.endTime) },
      };
    },
  };
}
