import { collectPage } from './page-controls.mjs';
import { scopeControlReferences } from './frame-targets.mjs';
import { isSensitiveField, redactUrl } from './helpers.mjs';

/** MV3 page-query commands (snapshot/frames/find/accessibility_snapshot), composed into background.js dispatch. */
export function createPageQueryHandler({ sendCommand, evaluate, frameTreeInfo, controlRefs, maxControls } = {}) {
  for (const [name, dependency] of Object.entries({ sendCommand, evaluate, frameTreeInfo, controlRefs, maxControls })) {
    if (dependency == null) throw new TypeError(`${name} is required.`);
  }
  const MAX_CONTROLS = maxControls;
  const MAX_FRAME_DEPTH = 10;

  async function pageSnapshot(tabId, full, frameId = null, maxChars = 0) {
    const charLimit = Number.isInteger(maxChars) && maxChars > 0 ? Math.min(100000, maxChars) : 0;
    const frameInfo = await frameTreeInfo(tabId, frameId);
    const page = await evaluate(tabId, `(${collectPage.toString()})(${Boolean(full)}, ${MAX_CONTROLS}, null, ${charLimit})`, frameInfo.frameId);
    if (!page) throw new Error('Could not read this page.');
    const references = scopeControlReferences(
      page.refs.map((item) => ({ ...item, sensitive: isSensitiveField(item.meta) })),
      frameInfo.frameId,
      frameInfo.mainFrameId,
    );
    controlRefs.set(tabId, new Map(references.map(({ ref, index, fingerprint, meta, sensitive, frameId: targetFrameId, mainFrameId, isMainFrame }) => [
      ref,
      { index, fingerprint, meta, sensitive, frameId: targetFrameId, mainFrameId, isMainFrame },
    ])));
    return {
      tab_id: tabId,
      title: page.title,
      url: redactUrl(page.url).slice(0, 2000),
      frame_id: frameInfo.frameId,
      text: page.text.slice(0, maxChars > 0 ? Math.min(100000, maxChars) : full ? 30000 : 8000),
      elements: page.elements.map((element, index) => ({
        ...element,
        ref: references[index]?.ref,
        editable: references[index]?.meta.editable ?? false,
        sensitive: references[index]?.sensitive ?? false,
      })),
    };
  }

  function flattenFrames(node, depth = 0, parentId = null, rows = []) {
    if (!node?.frame || depth > MAX_FRAME_DEPTH || rows.length >= 200) return rows;
    const frame = node.frame;
    rows.push({ id: String(frame.id), parent_id: parentId, name: String(frame.name ?? '').slice(0, 200), url: redactUrl(String(frame.url ?? '')).slice(0, 2000), security_origin: String(frame.securityOrigin ?? '').slice(0, 300) });
    for (const child of node.childFrames ?? []) flattenFrames(child, depth + 1, frame.id, rows);
    return rows;
  }

  async function frameList(tabId) {
    const { frameTree } = await sendCommand(tabId, 'Page.getFrameTree');
    return flattenFrames(frameTree);
  }

  async function pageFind(tabId, query, frameId, limit) {
    const serialized = JSON.stringify(query);
    return evaluate(tabId, `(() => {
      const needle = ${serialized}.toLocaleLowerCase();
      const text = document.body?.innerText ?? '';
      const lower = text.toLocaleLowerCase();
      const results = [];
      let offset = 0;
      while (results.length < ${limit}) {
        const index = lower.indexOf(needle, offset);
        if (index < 0) break;
        results.push({ index, text: text.slice(Math.max(0, index - 100), Math.min(text.length, index + needle.length + 100)).replace(/\\s+/g, ' ').trim() });
        offset = index + Math.max(needle.length, 1);
      }
      return { query: ${serialized}, matches: results, total_text_chars: text.length };
    })()`, frameId);
  }

  async function accessibilitySnapshot(tabId, maxNodes = 500) {
    const { nodes = [] } = await sendCommand(tabId, 'Accessibility.getFullAXTree');
    return nodes.slice(0, Math.min(2000, maxNodes)).map((node) => ({
      node_id: String(node.nodeId ?? ''),
      parent_id: node.parentId == null ? null : String(node.parentId),
      role: String(node.role?.value ?? '').slice(0, 100),
      name: String(node.name?.value ?? '').slice(0, 500),
      ignored: node.ignored === true,
      child_ids: (node.childIds ?? []).slice(0, 100).map(String),
    }));
  }

  return {
    async snapshot(tabId, params = {}) {
      return pageSnapshot(tabId, params.full === true, params.frame_id ?? null, params.max_chars ?? 0);
    },
    async frames(tabId) {
      return frameList(tabId);
    },
    async find(tabId, params = {}) {
      return pageFind(tabId, String(params.query ?? ''), params.frame_id ?? null, Math.min(100, Math.max(1, Number(params.limit) || 20)));
    },
    async accessibilitySnapshot(tabId, params = {}) {
      return accessibilitySnapshot(tabId, Math.min(2000, Math.max(1, Number(params.max_nodes) || 500)));
    },
  };
}
