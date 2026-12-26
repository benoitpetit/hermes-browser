import { collectPage } from './page-controls.mjs';
import { normalizeBrowserUrl, redactUrl } from './helpers.mjs';

/** MV3 navigation commands (navigate/back/forward/reload/stop/wait), composed into background.js dispatch. */
export function createNavigationHandler({ sendCommand, waitForDocumentReady, evaluate, controlRefs, isolatedContexts, maxControls } = {}) {
  for (const [name, dependency] of Object.entries({ sendCommand, waitForDocumentReady, evaluate, controlRefs, isolatedContexts, maxControls })) {
    if (dependency == null) throw new TypeError(`${name} is required.`);
  }
  const MAX_CONTROLS = maxControls;

  async function waitForCondition(tabId, params = {}) {
    const condition = params.condition ?? 'load';
    const timeout = Math.min(30000, Math.max(100, Number(params.timeout_ms) || 10000));
    if (condition === 'delay') {
      const delay = Math.min(30000, Math.max(0, Number(params.delay_ms) || 0));
      await new Promise((resolve) => setTimeout(resolve, delay));
      return { condition, met: true };
    }
    const deadline = Date.now() + timeout;
    const expectedText = String(params.text ?? '').toLocaleLowerCase();
    const storedReference = typeof params.ref === 'string' ? controlRefs.get(tabId)?.get(params.ref) : null;
    if (params.ref && !storedReference) throw new Error('Reference is missing or expired. Call browser_snapshot to get current references.');
    if (storedReference && params.frame_id && params.frame_id !== storedReference.frameId) {
      throw new Error('The reference belongs to a different frame. Call browser_snapshot for the requested frame.');
    }
    const frameId = storedReference?.frameId ?? params.frame_id ?? null;
    while (Date.now() < deadline) {
      try {
        let met = false;
        if (condition === 'load') met = await evaluate(tabId, 'document.readyState === "complete"', frameId);
        else if (condition === 'text' || condition === 'textGone') {
          const hasText = await evaluate(tabId, `String(document.body?.innerText ?? '').toLocaleLowerCase().includes(${JSON.stringify(expectedText)})`, frameId);
          met = condition === 'text' ? hasText : !hasText;
        } else if (condition === 'element' || condition === 'elementGone') {
          const expression = storedReference
            ? `(${collectPage.toString()})(false, ${MAX_CONTROLS}, null).refs.some(item => item.index === ${storedReference.index} && item.fingerprint === ${JSON.stringify(storedReference.fingerprint)})`
            : `Boolean(document.querySelector(${JSON.stringify(params.selector)}))`;
          const exists = await evaluate(tabId, expression, frameId);
          met = condition === 'element' ? exists : !exists;
        } else if (condition === 'url') {
          const currentUrl = await evaluate(tabId, 'location.href', frameId);
          met = String(currentUrl).includes(String(params.url ?? ''));
        }
        if (met) return { condition, met: true };
      } catch {
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    return { condition, met: false, timed_out: true };
  }

  return {
    async navigate(tabId, params = {}) {
      const url = normalizeBrowserUrl(params.url);
      const result = await sendCommand(tabId, 'Page.navigate', { url });
      if (result.errorText) throw new Error(`Navigation failed: ${result.errorText}`);
      controlRefs.delete(tabId);
      isolatedContexts.delete(tabId);
      await waitForDocumentReady(tabId);
      return { tab_id: tabId, url: redactUrl(url) };
    },

    async backForward(method, tabId) {
      const history = await sendCommand(tabId, 'Page.getNavigationHistory');
      const offset = method === 'browser.back' ? -1 : 1;
      const entry = history.entries[history.currentIndex + offset];
      if (!entry) return { tab_id: tabId, navigated: false, reason: 'No history entry.' };
      await sendCommand(tabId, 'Page.navigateToHistoryEntry', { entryId: entry.id });
      controlRefs.delete(tabId);
      isolatedContexts.delete(tabId);
      await waitForDocumentReady(tabId);
      return { tab_id: tabId, navigated: true, url: redactUrl(entry.url) };
    },

    async reload(tabId, params = {}) {
      await sendCommand(tabId, 'Page.reload', { ignoreCache: params.ignore_cache === true });
      await waitForDocumentReady(tabId);
      return { tab_id: tabId, reloaded: true };
    },

    async stop(tabId) {
      await sendCommand(tabId, 'Page.stopLoading');
      return { tab_id: tabId, stopped: true };
    },

    async wait(tabId, params = {}) {
      return waitForCondition(tabId, params);
    },
  };
}
