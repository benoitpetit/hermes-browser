import { redactBookmarkItem } from './helpers.mjs';
import { redactTitleText } from './metadata-policy.mjs';
import { MAX_BOOKMARK_LIST_ENTRIES } from './bridge-transport.mjs';
import { assertOptionalHttpOnlyUrl } from './url-policy.mjs';

// Bookmark/history titles can embed page-controlled text; whenever URL
// redaction is active (the default), titles go through the same canonical
// untrusted-text policy. redact:false keeps the documented exact-data opt-out.
function redactBookmarkEntry(item) {
  return { ...redactBookmarkItem(item), title: redactTitleText(String(item?.title ?? ''), 300) };
}

// REL-13 ratified bound (docs/correction-plan.md section 2, "Bookmarks" row):
// at most MAX_BOOKMARK_LIST_ENTRIES flattened entries per browser.bookmarks_list
// response, enforced WHILE flattening so the array never grows past the bound.
// The serialized 8,000,000-character AND 8,000,000-UTF-8-byte response bounds
// are enforced separately by sendBridgeMessage (extension/bridge-transport.mjs)
// at send time — shared constants, not duplicated here. The server-side twin
// is BOOKMARK_MAX_ENTRIES in src/bookmark-tools.mjs.
function bookmarkEntryLimitError(actual) {
  const error = new Error(`browser.bookmarks_list exceeded the ratified ${MAX_BOOKMARK_LIST_ENTRIES}-entry limit (reached entry ${actual}). Narrow the query or reduce the bookmark tree before listing.`);
  error.code = 'BOOKMARK_ENTRY_LIMIT_EXCEEDED';
  return error;
}

/** MV3 bookmark commands, composed into background.js dispatch. */
export function createBookmarkHandler({ bookmarks } = {}) {
  for (const method of ['search', 'getTree', 'create', 'remove', 'removeTree']) {
    if (typeof bookmarks?.[method] !== 'function') throw new TypeError(`bookmarks.${method} is required.`);
  }

  return {
    async list(params = {}) {
      const redact = params.redact !== false;
      if (params.query) {
        const results = await bookmarks.search(params.query);
        if (results.length > MAX_BOOKMARK_LIST_ENTRIES) throw bookmarkEntryLimitError(results.length);
        return { bookmarks: redact ? results.map(redactBookmarkEntry) : results };
      }
      const tree = await bookmarks.getTree();
      const flattened = [];
      const walk = (nodes, parentId = null) => {
        for (const node of nodes) {
          if (flattened.length >= MAX_BOOKMARK_LIST_ENTRIES) throw bookmarkEntryLimitError(flattened.length + 1);
          flattened.push({
            id: node.id,
            title: node.title ?? '',
            url: node.url ?? null,
            parent_id: node.parentId ?? parentId,
            type: node.url ? 'bookmark' : 'folder',
          });
          if (Array.isArray(node.children)) walk(node.children, node.id);
        }
      };
      walk(tree);
      return { bookmarks: redact ? flattened.map(redactBookmarkEntry) : flattened };
    },

    async create(params = {}) {
      // SEC-11: bookmark URLs are HTTP/HTTPS only (reject javascript:/data:/file:).
      const bookmarkUrl = assertOptionalHttpOnlyUrl(params.url, { surface: 'browser.bookmarks_create' });
      const node = await bookmarks.create({
        title: params.title,
        ...(bookmarkUrl ? { url: bookmarkUrl } : {}),
        ...(params.parentId ? { parentId: params.parentId } : {}),
      });
      return { id: node.id, title: node.title ?? '', url: node.url ?? null, parent_id: node.parentId ?? null };
    },

    async remove(params = {}) {
      if (params.recursive) await bookmarks.removeTree(params.id);
      else await bookmarks.remove(params.id);
      return { id: params.id, removed: true, recursive: Boolean(params.recursive) };
    },
  };
}
