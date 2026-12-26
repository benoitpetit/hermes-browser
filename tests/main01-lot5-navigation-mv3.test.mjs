import assert from 'node:assert/strict';
import test from 'node:test';
import { createNavigationHandler } from '../extension/navigation.mjs';
import { EXTENSION_ALLOWLIST } from '../scripts/release-allowlists.mjs';

// Lot 5 slice 5.3 — navigation domain: the inline navigate/back/forward/
// reload/stop/wait switch cases and the waitForCondition helper move into the
// new extension/navigation.mjs module (createNavigationHandler), composed back
// as thin delegations. RED before extraction: the module does not exist yet,
// so this file fails to load with ERR_MODULE_NOT_FOUND.

function directFixture({ history = null, navigateResult = {}, evaluateResult = undefined } = {}) {
  const calls = { sendCommand: [], evaluate: [], waitForDocumentReady: [] };
  const order = [];
  const controlRefs = new Map();
  const isolatedContexts = new Map();
  const handler = createNavigationHandler({
    sendCommand: async (...args) => {
      const [tabId, method, params] = args;
      calls.sendCommand.push({ tabId, method, params, argc: args.length });
      order.push(`cdp:${method}`);
      if (method === 'Page.getNavigationHistory') return history ?? { entries: [], currentIndex: 0 };
      if (method === 'Page.navigate') return navigateResult;
      return {};
    },
    waitForDocumentReady: async (tabId) => {
      calls.waitForDocumentReady.push(tabId);
      order.push('ready');
    },
    evaluate: async (tabId, expression, frameId = null) => {
      calls.evaluate.push({ tabId, expression, frameId });
      return evaluateResult;
    },
    controlRefs,
    isolatedContexts,
    maxControls: 500,
  });
  return { calls, order, controlRefs, isolatedContexts, handler };
}

const HISTORY = {
  entries: [{ id: 1, url: 'https://a.example.test/' }, { id: 2, url: 'https://b.example.test/' }],
  currentIndex: 1,
};

test('L5S3 navigation module is release-allowlisted', () => {
  assert.equal(EXTENSION_ALLOWLIST.includes('navigation.mjs'), true);
});

test('L5S3 factory requires its shared dependencies', () => {
  assert.throws(() => createNavigationHandler({}), TypeError);
  assert.throws(() => createNavigationHandler({}), /sendCommand is required/);
  assert.throws(() => createNavigationHandler({ sendCommand: async () => ({}) }), /waitForDocumentReady is required/);
  assert.throws(
    () => createNavigationHandler({ sendCommand: async () => ({}), waitForDocumentReady: async () => {} }),
    /evaluate is required/,
  );
  assert.throws(
    () => createNavigationHandler({ sendCommand: async () => ({}), waitForDocumentReady: async () => {}, evaluate: async () => ({}) }),
    /controlRefs is required/,
  );
  assert.throws(
    () => createNavigationHandler({
      sendCommand: async () => ({}), waitForDocumentReady: async () => {}, evaluate: async () => ({}), controlRefs: new Map(),
    }),
    /isolatedContexts is required/,
  );
  assert.throws(
    () => createNavigationHandler({
      sendCommand: async () => ({}), waitForDocumentReady: async () => {}, evaluate: async () => ({}),
      controlRefs: new Map(), isolatedContexts: new Map(),
    }),
    /maxControls is required/,
  );
});

test('L5S3 navigate normalizes the URL, sends Page.navigate, clears refs, and waits for ready', async () => {
  const f = directFixture();
  f.controlRefs.set(7, new Map([['e1', { index: 0 }]]));
  f.isolatedContexts.set(7, { contextId: 'ctx' });
  const result = await f.handler.navigate(7, { url: 'example.com/path' });
  assert.deepEqual(result, { tab_id: 7, url: 'https://example.com/path' });
  assert.equal(f.calls.sendCommand.length, 1);
  assert.deepEqual(f.calls.sendCommand[0], {
    tabId: 7, method: 'Page.navigate', params: { url: 'https://example.com/path' }, argc: 3,
  });
  assert.equal(f.controlRefs.has(7), false, 'controlRefs invalidated on navigation');
  assert.equal(f.isolatedContexts.has(7), false, 'isolatedContexts invalidated on navigation');
  assert.deepEqual(f.calls.waitForDocumentReady, [7]);
  assert.deepEqual(f.order, ['cdp:Page.navigate', 'ready'], 'ready wait happens after the CDP call');
});

test('L5S3 navigate throws on CDP errorText and keeps refs untouched', async () => {
  const f = directFixture({ navigateResult: { errorText: 'net::ERR_NAME_NOT_RESOLVED' } });
  f.controlRefs.set(7, new Map([['e1', { index: 0 }]]));
  f.isolatedContexts.set(7, { contextId: 'ctx' });
  await assert.rejects(f.handler.navigate(7, { url: 'https://example.com/' }), /Navigation failed: net::ERR_NAME_NOT_RESOLVED/);
  assert.deepEqual(f.calls.waitForDocumentReady, [], 'no ready wait after a failed navigation');
  assert.equal(f.controlRefs.has(7), true, 'refs survive a failed navigation');
  assert.equal(f.isolatedContexts.has(7), true, 'isolated contexts survive a failed navigation');
});

test('L5S3 navigate rejects disallowed URL schemes before any CDP call', async () => {
  const f = directFixture();
  await assert.rejects(f.handler.navigate(7, { url: 'chrome://extensions' }), /Only http, https, file, or about:blank URLs are allowed/);
  assert.equal(f.calls.sendCommand.length, 0);
});

test('L5S3 backForward back navigates to the previous entry with exact CDP arity', async () => {
  const f = directFixture({ history: HISTORY });
  f.controlRefs.set(7, new Map([['e1', { index: 0 }]]));
  f.isolatedContexts.set(7, { contextId: 'ctx' });
  const result = await f.handler.backForward('browser.back', 7);
  assert.deepEqual(result, { tab_id: 7, navigated: true, url: 'https://a.example.test/' });
  assert.equal(f.calls.sendCommand.length, 2);
  assert.deepEqual(f.calls.sendCommand[0], { tabId: 7, method: 'Page.getNavigationHistory', params: undefined, argc: 2 });
  assert.deepEqual(f.calls.sendCommand[1], { tabId: 7, method: 'Page.navigateToHistoryEntry', params: { entryId: 1 }, argc: 3 });
  assert.equal(f.controlRefs.has(7), false);
  assert.equal(f.isolatedContexts.has(7), false);
  assert.deepEqual(f.order, ['cdp:Page.getNavigationHistory', 'cdp:Page.navigateToHistoryEntry', 'ready']);
});

test('L5S3 backForward forward navigates to the next entry', async () => {
  const f = directFixture({ history: { ...HISTORY, currentIndex: 0 } });
  const result = await f.handler.backForward('browser.forward', 7);
  assert.deepEqual(result, { tab_id: 7, navigated: true, url: 'https://b.example.test/' });
  assert.deepEqual(f.calls.sendCommand[1].params, { entryId: 2 });
});

test('L5S3 backForward reports navigated:false without touching refs when no entry exists', async () => {
  const f = directFixture({ history: { ...HISTORY, currentIndex: 0 } });
  f.controlRefs.set(7, new Map([['e1', { index: 0 }]]));
  const result = await f.handler.backForward('browser.back', 7);
  assert.deepEqual(result, { tab_id: 7, navigated: false, reason: 'No history entry.' });
  assert.equal(f.calls.sendCommand.length, 1, 'no navigateToHistoryEntry call');
  assert.equal(f.calls.sendCommand[0].method, 'Page.getNavigationHistory');
  assert.equal(f.controlRefs.has(7), true, 'refs survive a no-op history move');
  assert.deepEqual(f.calls.waitForDocumentReady, []);
});

test('L5S3 reload sends ignoreCache and waits for ready', async () => {
  const f = directFixture();
  const result = await f.handler.reload(7, {});
  assert.deepEqual(result, { tab_id: 7, reloaded: true });
  assert.deepEqual(f.calls.sendCommand[0], { tabId: 7, method: 'Page.reload', params: { ignoreCache: false }, argc: 3 });
  assert.deepEqual(f.order, ['cdp:Page.reload', 'ready']);

  const g = directFixture();
  await g.handler.reload(7, { ignore_cache: true });
  assert.deepEqual(g.calls.sendCommand[0].params, { ignoreCache: true });
});

test('L5S3 stop sends Page.stopLoading with omitted params and does not wait for ready', async () => {
  const f = directFixture();
  const result = await f.handler.stop(7);
  assert.deepEqual(result, { tab_id: 7, stopped: true });
  assert.deepEqual(f.calls.sendCommand[0], { tabId: 7, method: 'Page.stopLoading', params: undefined, argc: 2 });
  assert.deepEqual(f.calls.waitForDocumentReady, []);
});

test('L5S3 wait delay resolves without any CDP or evaluate call', async () => {
  const f = directFixture();
  const result = await f.handler.wait(7, { condition: 'delay', delay_ms: 1 });
  assert.deepEqual(result, { condition: 'delay', met: true });
  assert.equal(f.calls.sendCommand.length, 0);
  assert.equal(f.calls.evaluate.length, 0);
});

test('L5S3 wait load polls document.readyState through evaluate', async () => {
  const f = directFixture({ evaluateResult: true });
  const result = await f.handler.wait(7, { condition: 'load' });
  assert.deepEqual(result, { condition: 'load', met: true });
  assert.equal(f.calls.evaluate.length, 1);
  assert.deepEqual(f.calls.evaluate[0], { tabId: 7, expression: 'document.readyState === "complete"', frameId: null });
});

test('L5S3 wait text and textGone invert the evaluate result', async () => {
  const met = directFixture({ evaluateResult: true });
  assert.deepEqual(await met.handler.wait(7, { condition: 'text', text: 'Hello' }), { condition: 'text', met: true });
  assert.equal(met.calls.evaluate[0].expression.includes('hello'), true, 'the expected text is lowercased into the expression');

  const gone = directFixture({ evaluateResult: false });
  assert.deepEqual(await gone.handler.wait(7, { condition: 'textGone', text: 'Hello' }), { condition: 'textGone', met: true });
});

test('L5S3 wait url matches location.href against the expected fragment', async () => {
  const f = directFixture({ evaluateResult: 'https://x.test/page' });
  const result = await f.handler.wait(7, { condition: 'url', url: 'x.test' });
  assert.deepEqual(result, { condition: 'url', met: true });
  assert.equal(f.calls.evaluate[0].expression, 'location.href');
});

test('L5S3 wait element with a stored ref builds the collectPage fingerprint expression', async () => {
  const f = directFixture({ evaluateResult: true });
  f.controlRefs.set(7, new Map([['e1', { index: 3, fingerprint: 'fp1', frameId: 'MAIN' }]]));
  const result = await f.handler.wait(7, { condition: 'element', ref: 'e1' });
  assert.deepEqual(result, { condition: 'element', met: true });
  assert.equal(f.calls.evaluate.length, 1);
  assert.equal(f.calls.evaluate[0].frameId, 'MAIN', 'the stored ref frame wins');
  assert.equal(f.calls.evaluate[0].expression.includes('refs.some'), true);
  assert.equal(f.calls.evaluate[0].expression.includes('fp1'), true, 'the fingerprint is embedded');
  assert.equal(f.calls.evaluate[0].expression.includes(', 500,'), true, 'maxControls is embedded');
});

test('L5S3 wait element with a bare selector uses querySelector', async () => {
  const f = directFixture({ evaluateResult: true });
  const result = await f.handler.wait(7, { condition: 'element', selector: '.foo' });
  assert.deepEqual(result, { condition: 'element', met: true });
  assert.equal(f.calls.evaluate[0].expression.includes('querySelector'), true);
  assert.equal(f.calls.evaluate[0].expression.includes('.foo'), true);
});

test('L5S3 wait rejects a missing or frame-mismatched reference', async () => {
  const missing = directFixture();
  await assert.rejects(missing.handler.wait(7, { condition: 'element', ref: 'e99' }), /Reference is missing or expired/);
  assert.equal(missing.calls.evaluate.length, 0);

  const mismatched = directFixture();
  mismatched.controlRefs.set(7, new Map([['e1', { index: 3, fingerprint: 'fp1', frameId: 'F1' }]]));
  await assert.rejects(
    mismatched.handler.wait(7, { condition: 'element', ref: 'e1', frame_id: 'F2' }),
    /belongs to a different frame/,
  );
});

test('L5S3 wait returns timed_out when the condition never holds', async () => {
  const f = directFixture({ evaluateResult: false });
  const result = await f.handler.wait(7, { condition: 'text', text: 'never', timeout_ms: 100 });
  assert.deepEqual(result, { condition: 'text', met: false, timed_out: true });
});
