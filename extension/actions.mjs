import { normalizeKeyChord, validateFormFields } from './helpers.mjs';
import { validateUploadRequest } from './upload-policy.mjs';

/** MV3 action commands (click/hover/drag/fill/type/upload/fill_form/check/press/scroll/scroll_to), composed into background.js dispatch. */
export function createActionHandler({
  sendCommand,
  evaluate,
  withPreparedAction,
  targetMetrics,
  scrollControlIntoView,
  ensureInputFocus,
  clickAt,
  isDefaultActionControl,
  isLinkControl,
  isDownloadControl,
  activateDefaultControl,
  steppedDrag,
  pressKey,
  fillControl,
  selectControl,
  setChecked,
  setFileInputFiles,
} = {}) {
  for (const [name, dependency] of Object.entries({
    sendCommand,
    evaluate,
    withPreparedAction,
    targetMetrics,
    scrollControlIntoView,
    ensureInputFocus,
    clickAt,
    isDefaultActionControl,
    isLinkControl,
    isDownloadControl,
    activateDefaultControl,
    steppedDrag,
    pressKey,
    fillControl,
    selectControl,
    setChecked,
    setFileInputFiles,
  })) {
    if (dependency == null) throw new TypeError(`${name} is required.`);
  }

  return {
    async click(tabId, params = {}) {
      const ref = String(params.ref ?? '');
      const target = await targetMetrics(tabId, ref);
      await scrollControlIntoView(tabId, target);
      const activated = await withPreparedAction({
        tabId,
        foreground: params.foreground === true,
        frameId: target.frameId,
        rect: target.rect,
        action: 'click',
        params: { button: params.button ?? 'left', count: params.count ?? 1 },
        refresh: async () => {
          const current = await targetMetrics(tabId, ref);
          return { rect: current.rect, params: { button: params.button ?? 'left', count: params.count ?? 1 } };
        },
        run: async (currentRect, params, foreground) => {
          if (foreground) {
            return clickAt(tabId, currentRect, {
              button: params.button ?? 'left',
              count: params.count ?? 1,
              modifiers: params.modifiers ?? [],
              foreground,
            });
          }
          if (params.button === 'left'
              && (params.count ?? 1) === 1
              && (params.modifiers ?? []).length === 0
              && await isDefaultActionControl(tabId, target.frameId, target.index)
              && await isLinkControl(tabId, target.frameId, target.index)
              && !(await isDownloadControl(tabId, target.frameId, target.index))) {
            await activateDefaultControl(tabId, target.frameId, target.index);
            return false;
          }
          return clickAt(tabId, currentRect, {
            button: params.button ?? 'left',
            count: params.count ?? 1,
            modifiers: params.modifiers ?? [],
            foreground,
          });
        },
      });
      return { tab_id: tabId, clicked: ref, activated };
    },

    async hover(tabId, params = {}) {
      const target = await targetMetrics(tabId, String(params.ref ?? ''));
      const activated = await withPreparedAction({
        tabId,
        foreground: params.foreground === true,
        frameId: target.frameId,
        rect: target.rect,
        action: 'hover',
        params: {},
        refresh: async () => ({ rect: (await targetMetrics(tabId, String(params.ref ?? ''))).rect }),
        run: async (currentRect, params, foreground) => {
          const activated = await ensureInputFocus(tabId, foreground);
          await sendCommand(tabId, 'Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: currentRect.x + currentRect.width / 2,
            y: currentRect.y + currentRect.height / 2,
          });
          return activated;
        },
      });
      return { tab_id: tabId, hovered: params.ref, activated };
    },

    async drag(tabId, params = {}) {
      const fromTarget = await targetMetrics(tabId, String(params.from_ref ?? ''));
      await scrollControlIntoView(tabId, fromTarget);
      const toTarget = await targetMetrics(tabId, String(params.to_ref ?? ''));
      await scrollControlIntoView(tabId, toTarget);
      const from = await targetMetrics(tabId, String(params.from_ref ?? ''));
      const to = await targetMetrics(tabId, String(params.to_ref ?? ''));
      const activated = await withPreparedAction({
        tabId,
        foreground: params.foreground === true,
        frameId: from.frameId,
        rect: from.rect,
        action: 'drag',
        params: {
          from: from.rect,
          to: to.rect,
          fromFrame: from.frameId,
          toFrame: to.frameId,
        },
        refresh: async () => {
          const currentFrom = await targetMetrics(tabId, String(params.from_ref ?? ''));
          const currentTo = await targetMetrics(tabId, String(params.to_ref ?? ''));
          return {
            rect: currentTo.rect,
            params: {
              from: currentFrom.rect,
              to: currentTo.rect,
              fromFrame: currentFrom.frameId,
              toFrame: currentTo.frameId,
            },
          };
        },
        run: async (currentRect, currentParams, foreground) => {
          const activated = await ensureInputFocus(tabId, foreground);
          const start = currentParams.from ?? from.rect;
          const end = currentParams.to ?? to.rect;
          const x1 = start.x + start.width / 2;
          const y1 = start.y + start.height / 2;
          const x2 = end.x + end.width / 2;
          const y2 = end.y + end.height / 2;
          await steppedDrag(tabId, x1, y1, x2, y2);
          return activated;
        },
      });
      return { tab_id: tabId, dragged: true, from_ref: params.from_ref, to_ref: params.to_ref, activated };
    },

    async fill(tabId, params = {}) {
      return { tab_id: tabId, ...(await fillControl(tabId, String(params.ref ?? ''), params.text, Object.hasOwn(params, 'clear') ? params.clear : true, params.foreground === true)) };
    },

    async upload(tabId, params = {}) {
      const files = validateUploadRequest(params);
      // tabId was resolved (and attach-enforced) by the matrix router above.
      const target = await targetMetrics(tabId, String(params.ref ?? ''));
      if (target.meta.tag !== 'input' || target.meta.type.toLowerCase() !== 'file') throw new Error('The reference does not identify a file input.');
      const uploaded = await withPreparedAction({
        tabId,
        foreground: params.foreground === true,
        frameId: target.frameId,
        rect: target.rect,
        action: 'upload',
        params: { files: files.length },
        run: () => setFileInputFiles(tabId, target, files),
      });
      return { tab_id: tabId, ref: params.ref, uploaded: uploaded.length, files: uploaded };
    },

    async fillForm(tabId, params = {}) {
      const fields = validateFormFields(params);
      const foreground = params.foreground === true;
      const completed = [];
      for (const field of fields) {
        if (field.type === 'text') completed.push(await fillControl(tabId, field.ref, field.value, true, foreground));
        else if (field.type === 'select') completed.push(await selectControl(tabId, field.ref, field.values, foreground));
        else if (field.type === 'check') completed.push(await setChecked(tabId, field.ref, field.checked, foreground));
        else throw new Error(`Unsupported form field type: ${field.type}`);
      }
      return { tab_id: tabId, filled: completed.length, results: completed };
    },

    async check(tabId, params = {}) {
      return { tab_id: tabId, ...(await setChecked(tabId, String(params.ref ?? ''), params.checked, params.foreground === true)) };
    },

    async press(tabId, params = {}) {
      const chord = normalizeKeyChord(params.key, params.modifiers ?? []);
      const result = await withPreparedAction({
        tabId,
        foreground: params.foreground === true,
        frameId: null,
        rect: null,
        action: 'press',
        params: { key: params.key, modifiers: params.modifiers ?? [] },
        run: async (rect, params, foreground) => {
          const activated = await ensureInputFocus(tabId, foreground);
          await pressKey(tabId, chord.key, chord.modifiers);
          return { pressed: params.key, key: chord.key, modifiers: chord.modifiers, activated };
        },
      });
      return { tab_id: tabId, ...result };
    },

    async scroll(tabId, params = {}) {
      const amount = Math.min(10000, Math.max(100, Number(params.amount) || 800));
      const activated = await withPreparedAction({
        tabId,
        foreground: params.foreground === true,
        frameId: null,
        rect: null,
        action: 'scroll',
        params: { direction: params.direction, amount },
        run: async (rect, params, foreground) => {
          const activated = await ensureInputFocus(tabId, foreground);
          await evaluate(tabId, `window.scrollBy(0, ${params.direction === 'up' ? -amount : amount})`);
          return activated;
        },
      });
      return { tab_id: tabId, scrolled: params.direction, amount, activated };
    },

    async scrollTo(tabId, params = {}) {
      const ref = String(params.ref ?? '');
      const foreground = params.foreground === true;
      const target = await targetMetrics(tabId, ref);
      const activated = foreground ? await ensureInputFocus(tabId) : false;
      await scrollControlIntoView(tabId, target);
      const refreshed = await targetMetrics(tabId, ref);
      await withPreparedAction({
        tabId,
        foreground,
        frameId: refreshed.frameId,
        rect: refreshed.rect,
        action: 'scroll_to',
        params: { ref },
        run: async () => true,
      });
      return { tab_id: tabId, scrolled_to: ref, activated };
    },
  };
}
