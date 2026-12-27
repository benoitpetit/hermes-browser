import assert from 'node:assert/strict';
import test from 'node:test';
import { createBatchHandler } from '../extension/batch.mjs';
import { EXTENSION_ALLOWLIST } from '../scripts/release-allowlists.mjs';

// Lot 5 slice 5.6 — batch domain: the inline browser.batch switch case moves
// into the new extension/batch.mjs module (createBatchHandler), composed back
// as a thin delegation. The request-scoped SEC-09 guard is passed per call
// (run(tabId, params, guard)), not at factory time. RED before extraction:
// the module does not exist yet, so this file fails to load with
// ERR_MODULE_NOT_FOUND.

const RECT = { x: 10, y: 10, width: 200, height: 24 };
const DEFAULT_TARGET = { frameId: 'MAIN', index: 0, rect: RECT, meta: { tag: 'input', type: 'text' } };

function recorder() {
  return {
    sendCommand: [], evaluate: [], waitForDocumentReady: [], targetMetrics: [],
    withPreparedAction: [], clickAt: [], fillControl: [], ensureInputFocus: [],
    steppedDrag: [], pressKey: [], scrollControlIntoView: [], selectControl: [],
    setChecked: [], downloadsErase: [], guard: [],
  };
}

function validDeps(calls, overrides = {}) {
  return {
    sendCommand: async (...args) => {
      calls.sendCommand.push({ tabId: args[0], method: args[1], params: args[2], argc: args.length });
      if (overrides.sendCommandImpl) return overrides.sendCommandImpl(args[1], args[2]);
      return {};
    },
    evaluate: async (tabId, expression, frameId = null) => {
      calls.evaluate.push({ tabId, expression, frameId });
      return overrides.evaluateResult ?? { width: 1024, height: 768 };
    },
    waitForDocumentReady: async (tabId) => { calls.waitForDocumentReady.push(tabId); },
    targetMetrics: async (tabId, ref) => {
      calls.targetMetrics.push({ tabId, ref });
      return overrides.targets?.[ref] ?? overrides.target ?? DEFAULT_TARGET;
    },
    withPreparedAction: async (options) => {
      calls.withPreparedAction.push(options);
      return options.run(options.rect, options.params, options.foreground === true);
    },
    clickAt: async (tabId, rect, options) => {
      calls.clickAt.push({ tabId, rect, options });
      return overrides.clickAtResult ?? false;
    },
    fillControl: async (...args) => {
      calls.fillControl.push(args);
      return overrides.fillResult ?? { ref: args[1], filled: true, verified: true, activated: false };
    },
    ensureInputFocus: async (tabId, foreground = true) => {
      calls.ensureInputFocus.push({ tabId, foreground });
      return overrides.focusResult ?? false;
    },
    steppedDrag: async (tabId, x1, y1, x2, y2) => { calls.steppedDrag.push({ tabId, x1, y1, x2, y2 }); },
    pressKey: async (tabId, key, modifiers) => { calls.pressKey.push({ tabId, key, modifiers }); },
    scrollControlIntoView: async (tabId, target) => {
      calls.scrollControlIntoView.push({ tabId, target });
      return { inViewport: true };
    },
    selectControl: async (...args) => {
      calls.selectControl.push(args);
      return { ref: args[1], selected: [] };
    },
    setChecked: async (...args) => {
      calls.setChecked.push(args);
      return { ref: args[1], checked: args[2], activated: false };
    },
    controlRefs: overrides.controlRefs ?? new Map(),
    isolatedContexts: overrides.isolatedContexts ?? new Map(),
    downloads: {
      erase: async (options) => {
        calls.downloadsErase.push(options);
        return overrides.eraseResult ?? [];
      },
    },
  };
}

function directFixture(overrides = {}) {
  const calls = recorder();
  const deps = validDeps(calls, overrides);
  const handler = createBatchHandler(deps);
  return { calls, deps, handler, controlRefs: deps.controlRefs, isolatedContexts: deps.isolatedContexts };
}

test('L5S6 batch module is release-allowlisted', () => {
  assert.equal(EXTENSION_ALLOWLIST.includes('batch.mjs'), true);
});

test('L5S6 factory requires every shared dependency', () => {
  assert.throws(() => createBatchHandler({}), TypeError);
  assert.throws(() => createBatchHandler({}), /sendCommand is required/);
  const calls = recorder();
  const deps = validDeps(calls);
  for (const name of Object.keys(deps)) {
    const rest = { ...deps };
    delete rest[name];
    assert.throws(
      () => createBatchHandler(rest),
      (error) => error instanceof TypeError && error.message === `${name} is required.`,
      `omitting ${name} must throw a TypeError naming the dependency`,
    );
  }
});

test('L5S6 navigate step normalizes the URL, clears refs, and waits for ready', async () => {
  const f = directFixture();
  f.controlRefs.set(7, new Map([['e1', {}]]));
  f.isolatedContexts.set(7, {});
  const result = await f.handler.run(7, { steps: [{ action: 'navigate', url: 'example.com' }] });
  assert.deepEqual(result, {
    tab_id: 7,
    completed: 1,
    results: [{ index: 0, action: 'navigate', ok: true, result: { navigated: true, url: 'https://example.com/' } }],
  });
  assert.deepEqual(f.calls.sendCommand, [{ tabId: 7, method: 'Page.navigate', params: { url: 'https://example.com/' }, argc: 3 }]);
  assert.equal(f.controlRefs.has(7), false);
  assert.equal(f.isolatedContexts.has(7), false);
  assert.deepEqual(f.calls.waitForDocumentReady, [7]);
});

test('L5S6 navigate step fails the envelope on CDP errorText without clearing refs', async () => {
  const f = directFixture({ sendCommandImpl: () => ({ errorText: 'net::ERR_NAME_NOT_RESOLVED' }) });
  f.controlRefs.set(7, new Map([['e1', {}]]));
  const result = await f.handler.run(7, { steps: [{ action: 'navigate', url: 'https://example.com/' }] });
  assert.equal(result.completed, 0);
  assert.deepEqual(result.results, []);
  assert.deepEqual(result.failed, { index: 0, action: 'navigate', error: 'net::ERR_NAME_NOT_RESOLVED' });
  assert.equal(f.controlRefs.has(7), true, 'refs survive a failed navigation');
  assert.deepEqual(f.calls.waitForDocumentReady, []);
});

test('L5S6 click step passes step modifiers straight to clickAt', async () => {
  const f = directFixture();
  const result = await f.handler.run(7, { steps: [{ action: 'click', ref: 'e1', modifiers: ['Shift'] }] });
  assert.deepEqual(result.results[0].result, { clicked: 'e1', activated: false });
  assert.deepEqual(f.calls.clickAt, [{
    tabId: 7,
    rect: RECT,
    options: { button: 'left', count: 1, modifiers: ['Shift'], foreground: false },
  }]);
  assert.equal(f.calls.withPreparedAction[0].action, 'click');
});

test('L5S6 fill step delegates to fillControl with clear defaulting to true', async () => {
  const f = directFixture();
  const result = await f.handler.run(7, { steps: [{ action: 'fill', ref: 'e1', text: 'hello' }] });
  assert.deepEqual(result.results[0].result, { ref: 'e1', filled: true, verified: true, activated: false });
  assert.deepEqual(f.calls.fillControl, [[7, 'e1', 'hello', true, false]]);

  const explicit = directFixture();
  await explicit.handler.run(7, { steps: [{ action: 'fill', ref: 'e1', text: 'hi', clear: false }] });
  assert.deepEqual(explicit.calls.fillControl, [[7, 'e1', 'hi', false, false]]);
});

test('L5S6 drag step steps between the two target centers', async () => {
  const from = { frameId: 'MAIN', index: 0, rect: { x: 0, y: 0, width: 10, height: 10 }, meta: {} };
  const to = { frameId: 'MAIN', index: 1, rect: { x: 100, y: 100, width: 20, height: 20 }, meta: {} };
  const f = directFixture({ targets: { e1: from, e2: to } });
  const result = await f.handler.run(7, { steps: [{ action: 'drag', from_ref: 'e1', to_ref: 'e2' }] });
  assert.deepEqual(result.results[0].result, { dragged: true, from_ref: 'e1', to_ref: 'e2', activated: false });
  assert.deepEqual(f.calls.steppedDrag, [{ tabId: 7, x1: 5, y1: 5, x2: 110, y2: 110 }]);
});

test('L5S6 press step normalizes the chord and presses the key', async () => {
  const f = directFixture();
  const result = await f.handler.run(7, { steps: [{ action: 'press', key: 'Control+a' }] });
  assert.deepEqual(result.results[0].result, { pressed: 'Control+a', key: 'a', modifiers: ['Control'], activated: false });
  assert.deepEqual(f.calls.pressKey, [{ tabId: 7, key: 'a', modifiers: ['Control'] }]);
});

test('L5S6 scroll step dispatches a mouseWheel at the viewport center with clamped amount', async () => {
  const f = directFixture();
  const result = await f.handler.run(7, { steps: [{ action: 'scroll', direction: 'down', amount: 300 }] });
  assert.deepEqual(result.results[0].result, { scrolled: 'down', amount: 300, activated: false });
  assert.deepEqual(f.calls.sendCommand, [{
    tabId: 7,
    method: 'Input.dispatchMouseEvent',
    params: { type: 'mouseWheel', x: 512, y: 384, deltaX: 0, deltaY: 300 },
    argc: 3,
  }]);

  const up = directFixture();
  // validateBatchSteps already bounds scroll amounts to 100..10000, so the
  // case-level clamp is defense-in-depth; exercise the boundary value.
  const upResult = await up.handler.run(7, { steps: [{ action: 'scroll', direction: 'up', amount: 100 }] });
  assert.equal(upResult.results[0].result.amount, 100);
  assert.equal(up.calls.sendCommand[0].params.deltaY, -100);

  const outOfRange = directFixture();
  await assert.rejects(
    outOfRange.handler.run(7, { steps: [{ action: 'scroll', direction: 'down', amount: 50 }] }),
    /amount for browser_batch scroll step must be between 100 and 10000/,
    'validation rejects out-of-range amounts before any step runs',
  );
});

test('L5S6 scroll_to step re-reads the target and focuses only in foreground', async () => {
  const background = directFixture();
  const result = await background.handler.run(7, { steps: [{ action: 'scroll_to', ref: 'e1' }] });
  assert.deepEqual(result.results[0].result, { scrolled_to: 'e1', activated: false });
  assert.equal(background.calls.ensureInputFocus.length, 0);
  assert.equal(background.calls.targetMetrics.length, 2);
  assert.equal(background.calls.scrollControlIntoView.length, 1);

  const foreground = directFixture({ focusResult: true });
  const foregroundResult = await foreground.handler.run(7, { steps: [{ action: 'scroll_to', ref: 'e1' }], foreground: true });
  assert.deepEqual(foregroundResult.results[0].result, { scrolled_to: 'e1', activated: true });
});

test('L5S6 hover step dispatches mouseMoved at the rect center', async () => {
  const f = directFixture();
  const result = await f.handler.run(7, { steps: [{ action: 'hover', ref: 'e1' }] });
  assert.deepEqual(result.results[0].result, { hovered: 'e1', activated: false });
  assert.deepEqual(f.calls.sendCommand, [{
    tabId: 7,
    method: 'Input.dispatchMouseEvent',
    params: { type: 'mouseMoved', x: 110, y: 22 },
    argc: 3,
  }]);
});

test('L5S6 select and check steps delegate to their control helpers', async () => {
  const f = directFixture();
  const result = await f.handler.run(7, {
    steps: [{ action: 'select', ref: 'e1', values: ['a'] }, { action: 'check', ref: 'e2', checked: true }],
  });
  assert.equal(result.completed, 2);
  assert.deepEqual(result.results[0].result, { ref: 'e1', selected: [] });
  assert.deepEqual(result.results[1].result, { ref: 'e2', checked: true, activated: false });
  assert.deepEqual(f.calls.selectControl, [[7, 'e1', ['a'], false]]);
  assert.deepEqual(f.calls.setChecked, [[7, 'e2', true, false]]);
});

test('L5S6 downloads_clear step erases through the downloads dep and requires all:true', async () => {
  const f = directFixture({ eraseResult: ['a', 'b'] });
  const result = await f.handler.run(7, { steps: [{ action: 'downloads_clear', all: true }] });
  assert.deepEqual(result.results[0].result, { cleared: true, removed: ['a', 'b'] });
  assert.deepEqual(f.calls.downloadsErase, [{}]);

  const missing = directFixture();
  // validateBatchSteps enforces all:true before the case body runs, so the
  // request is rejected rather than returning a failed-step envelope.
  await assert.rejects(
    missing.handler.run(7, { steps: [{ action: 'downloads_clear' }] }),
    /browser_batch downloads_clear requires all: true/,
  );
  assert.equal(missing.calls.downloadsErase.length, 0);
});

test('L5S6 back/forward steps walk history with omitted-params arity and no ready wait', async () => {
  const history = { entries: [{ id: 1, url: 'https://a.test/' }, { id: 2, url: 'https://b.test/' }], currentIndex: 1 };
  const f = directFixture({
    sendCommandImpl: (method) => (method === 'Page.getNavigationHistory' ? history : {}),
  });
  f.controlRefs.set(7, new Map([['e1', {}]]));
  f.isolatedContexts.set(7, {});
  const result = await f.handler.run(7, { steps: [{ action: 'back' }] });
  assert.deepEqual(result.results[0].result, { navigated: true, url: 'https://a.test/' });
  assert.deepEqual(f.calls.sendCommand, [
    { tabId: 7, method: 'Page.getNavigationHistory', params: undefined, argc: 2 },
    { tabId: 7, method: 'Page.navigateToHistoryEntry', params: { entryId: 1 }, argc: 3 },
  ]);
  assert.equal(f.controlRefs.has(7), false);
  assert.equal(f.isolatedContexts.has(7), false);
  assert.deepEqual(f.calls.waitForDocumentReady, [], 'batch history moves do not wait for document ready');

  const forward = directFixture({
    sendCommandImpl: (method) => (method === 'Page.getNavigationHistory' ? { ...history, currentIndex: 0 } : {}),
  });
  const forwardResult = await forward.handler.run(7, { steps: [{ action: 'forward' }] });
  assert.deepEqual(forwardResult.results[0].result, { navigated: true, url: 'https://b.test/' });
  assert.deepEqual(forward.calls.sendCommand[1].params, { entryId: 2 });

  const noEntry = directFixture({
    sendCommandImpl: (method) => (method === 'Page.getNavigationHistory' ? { entries: [], currentIndex: 0 } : {}),
  });
  const failed = await noEntry.handler.run(7, { steps: [{ action: 'back' }] });
  assert.deepEqual(failed.failed, { index: 0, action: 'back', error: 'No history entry.' });
});

test('L5S6 reload step sends ignoreCache:false', async () => {
  const f = directFixture();
  const result = await f.handler.run(7, { steps: [{ action: 'reload' }] });
  assert.deepEqual(result.results[0].result, { reloaded: true });
  assert.deepEqual(f.calls.sendCommand, [{ tabId: 7, method: 'Page.reload', params: { ignoreCache: false }, argc: 3 }]);
});

test('L5S6 the SEC-09 guard is asserted at every step boundary and fails the batch closed', async () => {
  const f = directFixture();
  const guard = { assertActive: () => { f.calls.guard.push('assert'); } };
  const result = await f.handler.run(7, { steps: [{ action: 'reload' }, { action: 'reload' }] }, guard);
  assert.equal(result.completed, 2);
  assert.equal(f.calls.guard.length, 2, 'one assertActive per step');

  const detaching = directFixture();
  let calls = 0;
  const detachGuard = {
    assertActive: () => {
      calls += 1;
      if (calls === 2) throw new Error('Tab is no longer attached.');
    },
  };
  const failed = await detaching.handler.run(7, { steps: [{ action: 'reload' }, { action: 'reload' }, { action: 'reload' }] }, detachGuard);
  assert.equal(failed.completed, 1, 'the first step completed before the detach');
  assert.deepEqual(failed.failed, { index: 1, action: 'reload', error: 'Tab is no longer attached.' });

  const noGuard = directFixture();
  const ok = await noGuard.handler.run(7, { steps: [{ action: 'reload' }] }, null);
  assert.equal(ok.completed, 1, 'a null guard is skipped via optional chaining');
});

test('L5S6 a failing step returns the failed envelope instead of throwing', async () => {
  const f = directFixture({
    sendCommandImpl: (method) => {
      if (method === 'Page.navigate') return { errorText: 'net::ERR' };
      return {};
    },
  });
  const result = await f.handler.run(7, {
    steps: [{ action: 'reload' }, { action: 'navigate', url: 'https://example.com/' }, { action: 'reload' }],
  });
  assert.equal(result.tab_id, 7);
  assert.equal(result.completed, 1);
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].action, 'reload');
  assert.deepEqual(result.failed, { index: 1, action: 'navigate', error: 'net::ERR' });
});

test('L5S6 unsupported actions are rejected during validation before any step runs', async () => {
  const f = directFixture();
  await assert.rejects(f.handler.run(7, { steps: [{ action: 'explode' }] }), /Unsupported batch action/);
  assert.equal(f.calls.sendCommand.length, 0);
  assert.equal(f.calls.withPreparedAction.length, 0);
});
