import { normalizeBrowserUrl, normalizeKeyChord, redactUrl, validateBatchSteps } from './helpers.mjs';

/** MV3 batch command (browser.batch), composed into background.js dispatch. The request-scoped SEC-09 guard is passed per call. */
export function createBatchHandler({
  sendCommand,
  evaluate,
  waitForDocumentReady,
  targetMetrics,
  withPreparedAction,
  clickAt,
  fillControl,
  ensureInputFocus,
  steppedDrag,
  pressKey,
  scrollControlIntoView,
  selectControl,
  setChecked,
  controlRefs,
  isolatedContexts,
  downloads,
} = {}) {
  for (const [name, dependency] of Object.entries({
    sendCommand,
    evaluate,
    waitForDocumentReady,
    targetMetrics,
    withPreparedAction,
    clickAt,
    fillControl,
    ensureInputFocus,
    steppedDrag,
    pressKey,
    scrollControlIntoView,
    selectControl,
    setChecked,
    controlRefs,
    isolatedContexts,
    downloads,
  })) {
    if (dependency == null) throw new TypeError(`${name} is required.`);
  }

  return {
    async run(tabId, params = {}, guard = null) {
      const steps = validateBatchSteps(params);
      const foreground = params.foreground === true;
      const results = [];
      for (let index = 0; index < steps.length; index += 1) {
        const step = steps[index];
        try {
          // SEC-09 detach-during-action: re-validate attachment at each step
          // boundary so a mid-batch detach fails the operation closed.
          guard?.assertActive();
          let result;
          if (step.action === 'navigate') {
            const url = normalizeBrowserUrl(step.url);
            const response = await sendCommand(tabId, 'Page.navigate', { url });
            if (response.errorText) throw new Error(response.errorText);
            controlRefs.delete(tabId); isolatedContexts.delete(tabId); await waitForDocumentReady(tabId);
            result = { navigated: true, url: redactUrl(url) };
          } else if (step.action === 'click') { const target = await targetMetrics(tabId, step.ref); const activated = await withPreparedAction({ tabId, foreground, frameId: target.frameId, rect: target.rect, action: 'click', params: { button: step.button ?? 'left', count: step.count ?? 1 }, refresh: async () => ({ rect: (await targetMetrics(tabId, step.ref)).rect, params: { button: step.button ?? 'left', count: step.count ?? 1 } }), run: (currentRect, params, foreground) => clickAt(tabId, currentRect, { button: step.button ?? 'left', count: step.count ?? 1, modifiers: step.modifiers ?? [], foreground }) }); result = { clicked: step.ref, activated }; }
          else if (step.action === 'fill') result = await fillControl(tabId, step.ref, step.text, Object.hasOwn(step, 'clear') ? step.clear : true, foreground);
          else if (step.action === 'drag') { const from = await targetMetrics(tabId, step.from_ref); const to = await targetMetrics(tabId, step.to_ref); const activated = await withPreparedAction({ tabId, foreground, frameId: from.frameId, rect: from.rect, action: 'drag', params: { from: from.rect, to: to.rect, fromFrame: from.frameId, toFrame: to.frameId }, refresh: async () => { const currentFrom = await targetMetrics(tabId, step.from_ref); const currentTo = await targetMetrics(tabId, step.to_ref); return { rect: currentTo.rect, params: { from: currentFrom.rect, to: currentTo.rect, fromFrame: currentFrom.frameId, toFrame: currentTo.frameId } }; }, run: async (currentRect, currentParams, foreground) => { const activated = await ensureInputFocus(tabId, foreground); const start = currentParams.from ?? from.rect; const end = currentParams.to ?? to.rect; const x1 = start.x + start.width / 2, y1 = start.y + start.height / 2; const x2 = end.x + end.width / 2, y2 = end.y + end.height / 2; await steppedDrag(tabId, x1, y1, x2, y2); return activated; } }); result = { dragged: true, from_ref: step.from_ref, to_ref: step.to_ref, activated }; }
          else if (step.action === 'press') { const chord = normalizeKeyChord(step.key, step.modifiers ?? []); const pressResult = await withPreparedAction({ tabId, foreground, frameId: null, rect: null, action: 'press', params: { key: step.key, modifiers: step.modifiers ?? [] }, run: async (rect, params, foreground) => { const activated = await ensureInputFocus(tabId, foreground); await pressKey(tabId, chord.key, chord.modifiers); return { pressed: step.key, key: chord.key, modifiers: chord.modifiers, activated }; } }); result = pressResult; }
          else if (step.action === 'scroll') { const amount = Math.min(10000, Math.max(100, Number(step.amount) || 800)); const activated = await withPreparedAction({ tabId, foreground, frameId: null, rect: null, action: 'scroll', params: { direction: step.direction, amount }, run: async (rect, params, foreground) => { const activated = await ensureInputFocus(tabId, foreground); const viewport = await evaluate(tabId, '({width:innerWidth,height:innerHeight})'); await sendCommand(tabId, 'Input.dispatchMouseEvent', {type:'mouseWheel',x:viewport.width/2,y:viewport.height/2,deltaX:0,deltaY:step.direction === 'up' ? -amount : amount}); return activated; } }); result = {scrolled:step.direction,amount,activated}; }
          else if (step.action === 'scroll_to') { const target = await targetMetrics(tabId, step.ref); const activated = foreground ? await ensureInputFocus(tabId) : false; await scrollControlIntoView(tabId, target); const refreshed = await targetMetrics(tabId, step.ref); await withPreparedAction({ tabId, foreground, frameId: refreshed.frameId, rect: refreshed.rect, action: 'scroll_to', params: { ref: step.ref }, run: async () => true }); result = { scrolled_to: step.ref, activated }; }
          else if (step.action === 'hover') { const target = await targetMetrics(tabId, step.ref); const activated = await withPreparedAction({ tabId, foreground, frameId: target.frameId, rect: target.rect, action: 'hover', params: {}, refresh: async () => ({ rect: (await targetMetrics(tabId, step.ref)).rect }), run: async (currentRect, params, foreground) => { const activated = await ensureInputFocus(tabId, foreground); await sendCommand(tabId, 'Input.dispatchMouseEvent', {type:'mouseMoved',x:currentRect.x+currentRect.width/2,y:currentRect.y+currentRect.height/2}); return activated; } }); result = {hovered:step.ref,activated}; }
          else if (step.action === 'select') result = await selectControl(tabId, step.ref, step.values, foreground);
          else if (step.action === 'check') result = await setChecked(tabId, step.ref, step.checked, foreground);
          else if (step.action === 'downloads_clear') { if (step.all !== true) throw new Error('browser_batch downloads_clear requires all: true.'); const removed = await downloads.erase({}); result = { cleared: true, removed }; }
          else if (step.action === 'back' || step.action === 'forward') { const history = await sendCommand(tabId, 'Page.getNavigationHistory'); const entry = history.entries[history.currentIndex + (step.action === 'back' ? -1 : 1)]; if (!entry) throw new Error('No history entry.'); await sendCommand(tabId, 'Page.navigateToHistoryEntry', {entryId:entry.id}); controlRefs.delete(tabId); isolatedContexts.delete(tabId); result={navigated:true,url:redactUrl(entry.url)}; }
          else if (step.action === 'reload') { await sendCommand(tabId, 'Page.reload', {ignoreCache:false}); result={reloaded:true}; }
          else throw new Error(`Unsupported batch action: ${step.action}`);
          results.push({ index, action: step.action, ok: true, result });
        } catch (error) {
          return { tab_id: tabId, completed: results.length, results, failed: { index, action: step.action, error: error instanceof Error ? error.message : String(error) } };
        }
      }
      return { tab_id: tabId, completed: results.length, results };
    },
  };
}
