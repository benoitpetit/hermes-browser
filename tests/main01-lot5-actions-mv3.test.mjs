import assert from 'node:assert/strict';
import test from 'node:test';
import { createActionHandler } from '../extension/actions.mjs';
import { EXTENSION_ALLOWLIST } from '../scripts/release-allowlists.mjs';

// Lot 5 slice 5.4 — action domain: the inline click/hover/drag/fill/type/
// upload/fill_form/check/press/scroll/scroll_to switch cases move into the new
// extension/actions.mjs module (createActionHandler), composed back as thin
// delegations. The shared helpers (withPreparedAction, targetMetrics, clickAt,
// fillControl, ...) stay in background.js and are injected by reference. RED
// before extraction: the module does not exist yet, so this file fails to load
// with ERR_MODULE_NOT_FOUND.

const RECT = { x: 10, y: 10, width: 200, height: 24 };
const DEFAULT_TARGET = { frameId: 'MAIN', index: 0, rect: RECT, meta: { tag: 'input', type: 'text' } };

function recorder() {
  return {
    sendCommand: [], evaluate: [], withPreparedAction: [], targetMetrics: [],
    scrollControlIntoView: [], ensureInputFocus: [], clickAt: [], isDefaultActionControl: [],
    isLinkControl: [], isDownloadControl: [], activateDefaultControl: [], steppedDrag: [],
    pressKey: [], fillControl: [], selectControl: [], setChecked: [], setFileInputFiles: [],
  };
}

function validDeps(calls, overrides = {}) {
  return {
    sendCommand: async (...args) => {
      calls.sendCommand.push({ tabId: args[0], method: args[1], params: args[2], argc: args.length });
      return {};
    },
    evaluate: async (tabId, expression, frameId = null) => {
      calls.evaluate.push({ tabId, expression, frameId });
      return true;
    },
    // Mimics the essential withPreparedAction contract: invoke run with
    // (rect, params, foreground). The real merging logic stays in
    // background.js and is covered by the dispatch characterization tests.
    withPreparedAction: async (options) => {
      calls.withPreparedAction.push(options);
      return options.run(options.rect, options.params, options.foreground === true);
    },
    targetMetrics: async (tabId, ref) => {
      calls.targetMetrics.push({ tabId, ref });
      return overrides.targets?.[ref] ?? overrides.target ?? DEFAULT_TARGET;
    },
    scrollControlIntoView: async (tabId, target) => {
      calls.scrollControlIntoView.push({ tabId, target });
      return { inViewport: true };
    },
    ensureInputFocus: async (tabId, foreground = true) => {
      calls.ensureInputFocus.push({ tabId, foreground });
      return overrides.focusResult ?? false;
    },
    clickAt: async (tabId, rect, options) => {
      calls.clickAt.push({ tabId, rect, options });
      return overrides.clickAtResult ?? false;
    },
    isDefaultActionControl: async (tabId, frameId, index) => {
      calls.isDefaultActionControl.push({ tabId, frameId, index });
      return overrides.isDefault ?? false;
    },
    isLinkControl: async (tabId, frameId, index) => {
      calls.isLinkControl.push({ tabId, frameId, index });
      return overrides.isLink ?? false;
    },
    isDownloadControl: async (tabId, frameId, index) => {
      calls.isDownloadControl.push({ tabId, frameId, index });
      return overrides.isDownload ?? false;
    },
    activateDefaultControl: async (tabId, frameId, index) => {
      calls.activateDefaultControl.push({ tabId, frameId, index });
      return true;
    },
    steppedDrag: async (tabId, x1, y1, x2, y2) => {
      calls.steppedDrag.push({ tabId, x1, y1, x2, y2 });
    },
    pressKey: async (tabId, key, modifiers) => {
      calls.pressKey.push({ tabId, key, modifiers });
    },
    fillControl: async (...args) => {
      calls.fillControl.push(args);
      return overrides.fillResult ?? { ref: args[1], filled: true, verified: true, activated: false };
    },
    selectControl: async (...args) => {
      calls.selectControl.push(args);
      return { ref: args[1], selected: [] };
    },
    setChecked: async (...args) => {
      calls.setChecked.push(args);
      return { ref: args[1], checked: args[2], activated: false };
    },
    setFileInputFiles: async (tabId, target, files) => {
      calls.setFileInputFiles.push({ tabId, target, files });
      return files.map((file) => ({ name: file, size: 1 }));
    },
  };
}

function directFixture(overrides = {}) {
  const calls = recorder();
  const deps = validDeps(calls, overrides);
  const handler = createActionHandler(deps);
  return { calls, deps, handler };
}

test('L5S4 actions module is release-allowlisted', () => {
  assert.equal(EXTENSION_ALLOWLIST.includes('actions.mjs'), true);
});

test('L5S4 factory requires every shared dependency', () => {
  assert.throws(() => createActionHandler({}), TypeError);
  assert.throws(() => createActionHandler({}), /sendCommand is required/);
  const calls = recorder();
  const deps = validDeps(calls);
  for (const name of Object.keys(deps)) {
    const rest = { ...deps };
    delete rest[name];
    assert.throws(
      () => createActionHandler(rest),
      (error) => error instanceof TypeError && error.message === `${name} is required.`,
      `omitting ${name} must throw a TypeError naming the dependency`,
    );
  }
});

test('L5S4 click on a standard control scrolls, then clicks through clickAt', async () => {
  const f = directFixture();
  const result = await f.handler.click(7, { ref: 'e1' });
  assert.deepEqual(result, { tab_id: 7, clicked: 'e1', activated: false });
  assert.deepEqual(f.calls.targetMetrics, [{ tabId: 7, ref: 'e1' }]);
  assert.equal(f.calls.scrollControlIntoView.length, 1);
  assert.equal(f.calls.withPreparedAction.length, 1);
  const options = f.calls.withPreparedAction[0];
  assert.equal(options.action, 'click');
  assert.equal(options.frameId, 'MAIN');
  assert.deepEqual(options.rect, RECT);
  assert.deepEqual(options.params, { button: 'left', count: 1 });
  assert.deepEqual(f.calls.clickAt, [{
    tabId: 7,
    rect: RECT,
    options: { button: 'left', count: 1, modifiers: [], foreground: false },
  }]);
  assert.equal(f.calls.isDefaultActionControl.length, 1, 'the default-action probe runs for left/single/no-modifier clicks');
});

test('L5S4 click refresh re-reads the target and rebuilds params', async () => {
  const f = directFixture();
  await f.handler.click(7, { ref: 'e1', button: 'right', count: 2 });
  const options = f.calls.withPreparedAction[0];
  const refreshed = await options.refresh();
  assert.deepEqual(refreshed.rect, RECT);
  assert.deepEqual(refreshed.params, { button: 'right', count: 2 });
  assert.equal(f.calls.targetMetrics.length, 2, 'refresh re-reads targetMetrics');
});

test('L5S4 click on a default-action link activates through activateDefaultControl', async () => {
  const f = directFixture({ isDefault: true, isLink: true, isDownload: false });
  const result = await f.handler.click(7, { ref: 'e1' });
  assert.deepEqual(result, { tab_id: 7, clicked: 'e1', activated: false });
  assert.deepEqual(f.calls.activateDefaultControl, [{ tabId: 7, frameId: 'MAIN', index: 0 }]);
  assert.equal(f.calls.clickAt.length, 0, 'no synthetic mouse click on the default-action path');
});

test('L5S4 click on a download link does not take the default-action path', async () => {
  const f = directFixture({ isDefault: true, isLink: true, isDownload: true });
  await f.handler.click(7, { ref: 'e1' });
  assert.equal(f.calls.activateDefaultControl.length, 0);
  assert.equal(f.calls.clickAt.length, 1, 'download links fall back to clickAt');
});

test('L5S4 click with foreground goes straight to clickAt with foreground true', async () => {
  const f = directFixture({ clickAtResult: true });
  const result = await f.handler.click(7, { ref: 'e1', foreground: true });
  assert.deepEqual(result, { tab_id: 7, clicked: 'e1', activated: true });
  assert.equal(f.calls.isDefaultActionControl.length, 0, 'the foreground branch short-circuits the default-action probe');
  assert.deepEqual(f.calls.clickAt[0].options, { button: 'left', count: 1, modifiers: [], foreground: true });
});

test('L5S4 click preserves the baseline run-params shadowing (modifiers stay with withPreparedAction params)', async () => {
  // Baseline behavior, locked by characterization: the case passes only
  // { button, count } as withPreparedAction params, so the run closure sees
  // params.modifiers as undefined and clickAt receives modifiers: [].
  const f = directFixture();
  await f.handler.click(7, { ref: 'e1', button: 'right', count: 2, modifiers: ['Shift'] });
  assert.deepEqual(f.calls.withPreparedAction[0].params, { button: 'right', count: 2 });
  assert.deepEqual(f.calls.clickAt[0].options, { button: 'right', count: 2, modifiers: [], foreground: false });
  assert.equal(f.calls.isDefaultActionControl.length, 0, 'a non-left button skips the default-action probe');
});

test('L5S4 hover dispatches mouseMoved at the rect center with arity 3', async () => {
  const f = directFixture();
  const result = await f.handler.hover(7, { ref: 'e1' });
  assert.deepEqual(result, { tab_id: 7, hovered: 'e1', activated: false });
  assert.deepEqual(f.calls.sendCommand, [{
    tabId: 7,
    method: 'Input.dispatchMouseEvent',
    params: { type: 'mouseMoved', x: 110, y: 22 },
    argc: 3,
  }]);
  assert.deepEqual(f.calls.ensureInputFocus, [{ tabId: 7, foreground: false }]);
});

test('L5S4 drag scrolls both targets and steps the drag between their centers', async () => {
  const from = { frameId: 'MAIN', index: 0, rect: { x: 0, y: 0, width: 10, height: 10 }, meta: { tag: 'button', type: '' } };
  const to = { frameId: 'MAIN', index: 1, rect: { x: 100, y: 100, width: 20, height: 20 }, meta: { tag: 'button', type: '' } };
  const f = directFixture({ targets: { e1: from, e2: to } });
  const result = await f.handler.drag(7, { from_ref: 'e1', to_ref: 'e2' });
  assert.deepEqual(result, { tab_id: 7, dragged: true, from_ref: 'e1', to_ref: 'e2', activated: false });
  assert.equal(f.calls.scrollControlIntoView.length, 2, 'both endpoints scroll into view');
  assert.equal(f.calls.targetMetrics.length, 4, 'from/to are read before and after scrolling');
  const options = f.calls.withPreparedAction[0];
  assert.equal(options.action, 'drag');
  assert.deepEqual(options.params, { from: from.rect, to: to.rect, fromFrame: 'MAIN', toFrame: 'MAIN' });
  assert.deepEqual(f.calls.steppedDrag, [{ tabId: 7, x1: 5, y1: 5, x2: 110, y2: 110 }]);

  const refreshed = await options.refresh();
  assert.deepEqual(refreshed.rect, to.rect);
  assert.deepEqual(refreshed.params.from, from.rect);
  assert.deepEqual(refreshed.params.to, to.rect);
});

test('L5S4 fill delegates to fillControl with clear defaulting to true', async () => {
  const f = directFixture();
  const result = await f.handler.fill(7, { ref: 'e1', text: 'hello' });
  assert.deepEqual(result, { tab_id: 7, ref: 'e1', filled: true, verified: true, activated: false });
  assert.deepEqual(f.calls.fillControl, [[7, 'e1', 'hello', true, false]]);
});

test('L5S4 fill honors an explicit clear:false', async () => {
  const f = directFixture();
  await f.handler.fill(7, { ref: 'e1', text: 'hello', clear: false, foreground: true });
  assert.deepEqual(f.calls.fillControl, [[7, 'e1', 'hello', false, true]]);
});

test('L5S4 upload validates the request, checks the file input, and returns the uploaded files', async () => {
  const f = directFixture({ target: { frameId: 'MAIN', index: 0, rect: RECT, meta: { tag: 'input', type: 'file' } } });
  const result = await f.handler.upload(7, {
    ref: 'e1', files: ['/tmp/root/a.txt'], input_roots: ['/tmp/root'], confirm: true,
  });
  assert.deepEqual(result, {
    tab_id: 7,
    ref: 'e1',
    uploaded: 1,
    files: [{ name: '/tmp/root/a.txt', size: 1 }],
  });
  assert.equal(f.calls.withPreparedAction[0].action, 'upload');
  assert.deepEqual(f.calls.withPreparedAction[0].params, { files: 1 });
  assert.equal(f.calls.setFileInputFiles.length, 1);
  assert.deepEqual(f.calls.setFileInputFiles[0].files, ['/tmp/root/a.txt']);
});

test('L5S4 upload rejects a non-file input and an unconfirmed request', async () => {
  const notFile = directFixture({ target: { frameId: 'MAIN', index: 0, rect: RECT, meta: { tag: 'input', type: 'text' } } });
  await assert.rejects(
    notFile.handler.upload(7, { ref: 'e1', files: ['/tmp/root/a.txt'], input_roots: ['/tmp/root'], confirm: true }),
    /does not identify a file input/,
  );
  assert.equal(notFile.calls.withPreparedAction.length, 0);

  const unconfirmed = directFixture();
  await assert.rejects(
    unconfirmed.handler.upload(7, { ref: 'e1', files: ['/tmp/root/a.txt'], input_roots: ['/tmp/root'] }),
    /requires explicit confirmation/,
  );
  assert.equal(unconfirmed.calls.targetMetrics.length, 0, 'validation precedes any target read');
});

test('L5S4 fillForm dispatches each field type to its control helper in order', async () => {
  const f = directFixture();
  const result = await f.handler.fillForm(7, {
    fields: [
      { type: 'text', ref: 'e1', value: 'hello' },
      { type: 'select', ref: 'e2', values: ['a'] },
      { type: 'check', ref: 'e3', checked: true },
    ],
  });
  assert.equal(result.tab_id, 7);
  assert.equal(result.filled, 3);
  assert.deepEqual(result.results, [
    { ref: 'e1', filled: true, verified: true, activated: false },
    { ref: 'e2', selected: [] },
    { ref: 'e3', checked: true, activated: false },
  ]);
  assert.deepEqual(f.calls.fillControl, [[7, 'e1', 'hello', true, false]]);
  assert.deepEqual(f.calls.selectControl, [[7, 'e2', ['a'], false]]);
  assert.deepEqual(f.calls.setChecked, [[7, 'e3', true, false]]);
});

test('L5S4 fillForm rejects unsupported field types during validation', async () => {
  const f = directFixture();
  await assert.rejects(
    f.handler.fillForm(7, { fields: [{ type: 'radio', ref: 'e1' }] }),
    /Unsupported form field type/,
  );
  assert.equal(f.calls.fillControl.length, 0);
});

test('L5S4 check delegates to setChecked and spreads its result', async () => {
  const f = directFixture();
  const result = await f.handler.check(7, { ref: 'e1', checked: true });
  assert.deepEqual(result, { tab_id: 7, ref: 'e1', checked: true, activated: false });
  assert.deepEqual(f.calls.setChecked, [[7, 'e1', true, false]]);
});

test('L5S4 press normalizes the chord, focuses, and presses the key', async () => {
  const f = directFixture();
  const result = await f.handler.press(7, { key: 'Enter' });
  assert.deepEqual(result, { tab_id: 7, pressed: 'Enter', key: 'Enter', modifiers: [], activated: false });
  assert.deepEqual(f.calls.pressKey, [{ tabId: 7, key: 'Enter', modifiers: [] }]);
  assert.equal(f.calls.withPreparedAction[0].action, 'press');

  const chorded = directFixture();
  const chordResult = await chorded.handler.press(7, { key: 'Control+a' });
  assert.deepEqual(chordResult, { tab_id: 7, pressed: 'Control+a', key: 'a', modifiers: ['Control'], activated: false });
  assert.deepEqual(chorded.calls.pressKey, [{ tabId: 7, key: 'a', modifiers: ['Control'] }]);
});

test('L5S4 scroll clamps amount and evaluates window.scrollBy with the sign of the direction', async () => {
  const f = directFixture();
  const result = await f.handler.scroll(7, { direction: 'down', amount: 500 });
  assert.deepEqual(result, { tab_id: 7, scrolled: 'down', amount: 500, activated: false });
  assert.deepEqual(f.calls.evaluate, [{ tabId: 7, expression: 'window.scrollBy(0, 500)', frameId: null }]);

  const up = directFixture();
  const upResult = await up.handler.scroll(7, { direction: 'up', amount: 50 });
  assert.equal(upResult.amount, 100, 'amount clamps to the 100 minimum');
  assert.deepEqual(up.calls.evaluate, [{ tabId: 7, expression: 'window.scrollBy(0, -100)', frameId: null }]);

  const high = directFixture();
  assert.equal((await high.handler.scroll(7, { direction: 'down', amount: 999999 })).amount, 10000);

  const defaulted = directFixture();
  assert.equal((await defaulted.handler.scroll(7, { direction: 'down' })).amount, 800);
});

test('L5S4 scrollTo focuses only in foreground and scrolls the refreshed target into view', async () => {
  const background = directFixture();
  const result = await background.handler.scrollTo(7, { ref: 'e1' });
  assert.deepEqual(result, { tab_id: 7, scrolled_to: 'e1', activated: false });
  assert.equal(background.calls.ensureInputFocus.length, 0, 'no focus work in the background');
  assert.equal(background.calls.scrollControlIntoView.length, 1);
  assert.equal(background.calls.withPreparedAction[0].action, 'scroll_to');
  assert.equal(background.calls.targetMetrics.length, 2, 'the target is re-read after scrolling');

  const foreground = directFixture({ focusResult: true });
  const foregroundResult = await foreground.handler.scrollTo(7, { ref: 'e1', foreground: true });
  assert.deepEqual(foregroundResult, { tab_id: 7, scrolled_to: 'e1', activated: true });
  assert.deepEqual(foreground.calls.ensureInputFocus, [{ tabId: 7, foreground: true }]);
});
