import assert from 'node:assert/strict';
import test from 'node:test';
import { createObserveHandler } from '../extension/observe.mjs';
import { createRequestLog, recordRequest } from '../extension/request-log.mjs';
import { EXTENSION_ALLOWLIST } from '../scripts/release-allowlists.mjs';

// Lot 5 slice 5.5 — observe domain: the inline evaluate/screenshot/dialog/
// requests/network.list/network.get/clear_requests/console switch cases move
// into the new extension/observe.mjs module (createObserveHandler), composed
// back as thin delegations. captureScreenshot stays in background.js (too many
// overlay/tab deps to move cleanly) and is injected by reference, like
// waitForDocumentReady in slice 5.3. RED before extraction: the module does
// not exist yet, so this file fails to load with ERR_MODULE_NOT_FOUND.

function directFixture(overrides = {}) {
  const calls = { sendCommand: [], evaluate: [], captureScreenshot: [] };
  const dialogState = new Map();
  const requestLogs = new Map();
  const consoleLogs = new Map();
  const handler = createObserveHandler({
    sendCommand: async (...args) => {
      calls.sendCommand.push({ tabId: args[0], method: args[1], params: args[2], argc: args.length });
      if (overrides.sendCommandImpl) return overrides.sendCommandImpl(args[1], args[2]);
      return {};
    },
    evaluate: async (tabId, expression, frameId = null) => {
      calls.evaluate.push({ tabId, expression, frameId });
      return Object.hasOwn(overrides, 'evaluateResult') ? overrides.evaluateResult : 42;
    },
    captureScreenshot: async (tabId, params) => {
      calls.captureScreenshot.push({ tabId, params });
      return overrides.screenshotResult ?? { mimeType: 'image/png', data: 'cG5n' };
    },
    dialogState,
    requestLogs,
    consoleLogs,
  });
  return { calls, dialogState, requestLogs, consoleLogs, handler };
}

function seededLog() {
  const log = createRequestLog();
  recordRequest(log, 'r1', { url: 'https://a.test/', type: 'document', status: 200, mimeType: 'text/plain' });
  recordRequest(log, 'r2', { url: 'https://b.test/x', type: 'xhr', status: 201, mimeType: 'application/json' });
  return log;
}

test('L5S5 observe module is release-allowlisted', () => {
  assert.equal(EXTENSION_ALLOWLIST.includes('observe.mjs'), true);
});

test('L5S5 factory requires every shared dependency', () => {
  assert.throws(() => createObserveHandler({}), TypeError);
  assert.throws(() => createObserveHandler({}), /sendCommand is required/);
  const f = directFixture();
  const deps = {
    sendCommand: async () => ({}),
    evaluate: async () => ({}),
    captureScreenshot: async () => ({}),
    dialogState: f.dialogState,
    requestLogs: f.requestLogs,
    consoleLogs: f.consoleLogs,
  };
  for (const name of Object.keys(deps)) {
    const rest = { ...deps };
    delete rest[name];
    assert.throws(
      () => createObserveHandler(rest),
      (error) => error instanceof TypeError && error.message === `${name} is required.`,
      `omitting ${name} must throw a TypeError naming the dependency`,
    );
  }
});

test('L5S5 evaluate runs the script through the shared evaluate helper and bounds the result', async () => {
  const f = directFixture({ evaluateResult: 42 });
  const result = await f.handler.evaluate(7, { script: '1+1' });
  assert.deepEqual(result, { tab_id: 7, result: 42 });
  assert.deepEqual(f.calls.evaluate, [{ tabId: 7, expression: '1+1', frameId: null }]);

  const framed = directFixture({ evaluateResult: 'x' });
  await framed.handler.evaluate(7, { script: 'location.href', frame_id: 'F1' });
  assert.deepEqual(framed.calls.evaluate, [{ tabId: 7, expression: 'location.href', frameId: 'F1' }]);

  const nul = directFixture({ evaluateResult: null });
  assert.deepEqual(await nul.handler.evaluate(7, { script: 'undefined' }), { tab_id: 7, result: null });
});

test('L5S5 evaluate rejects results beyond the bound', async () => {
  const f = directFixture({ evaluateResult: 'x'.repeat(100001) });
  await assert.rejects(f.handler.evaluate(7, { script: 'big' }), /exceeds the 100000-character limit/);
});

test('L5S5 screenshot delegates to the shared captureScreenshot helper', async () => {
  const f = directFixture();
  const params = { format: 'jpeg', quality: 50 };
  const result = await f.handler.screenshot(7, params);
  assert.deepEqual(result, { mimeType: 'image/png', data: 'cG5n' });
  assert.deepEqual(f.calls.captureScreenshot, [{ tabId: 7, params }]);
});

test('L5S5 dialog get returns the open dialog or the closed marker', async () => {
  const empty = directFixture();
  assert.deepEqual(await empty.handler.dialog(7, { action: 'get' }), { open: false });

  const open = directFixture();
  open.dialogState.set(7, { type: 'alert', message: 'hi' });
  assert.deepEqual(await open.handler.dialog(7, { action: 'get' }), { type: 'alert', message: 'hi' });
});

test('L5S5 dialog accept handles the dialog through CDP and clears the state', async () => {
  const f = directFixture();
  f.dialogState.set(7, { type: 'alert', message: 'hi' });
  const result = await f.handler.dialog(7, { action: 'accept' });
  assert.deepEqual(result, { open: false, handled: 'accept' });
  assert.deepEqual(f.calls.sendCommand, [{
    tabId: 7,
    method: 'Page.handleJavaScriptDialog',
    params: { accept: true },
    argc: 3,
  }]);
  assert.equal(f.dialogState.has(7), false, 'the dialog state is cleared after handling');
});

test('L5S5 dialog accept on a prompt forwards prompt_text; dismiss does not', async () => {
  const prompt = directFixture();
  prompt.dialogState.set(7, { type: 'prompt', message: 'name?' });
  await prompt.handler.dialog(7, { action: 'accept', prompt_text: 'answer' });
  assert.deepEqual(prompt.calls.sendCommand[0].params, { accept: true, promptText: 'answer' });

  const dismiss = directFixture();
  dismiss.dialogState.set(7, { type: 'prompt', message: 'name?' });
  const result = await dismiss.handler.dialog(7, { action: 'dismiss', prompt_text: 'ignored' });
  assert.deepEqual(result, { open: false, handled: 'dismiss' });
  assert.deepEqual(dismiss.calls.sendCommand[0].params, { accept: false });
});

test('L5S5 dialog rejects handling when no dialog is open', async () => {
  const f = directFixture();
  await assert.rejects(f.handler.dialog(7, { action: 'accept' }), /No JavaScript dialog is currently open/);
  assert.equal(f.calls.sendCommand.length, 0);
});

test('L5S5 requests lists the retained log with limit and filters', async () => {
  const empty = directFixture();
  assert.deepEqual(await empty.handler.requests(7, {}), []);

  const f = directFixture();
  f.requestLogs.set(7, seededLog());
  const all = await f.handler.requests(7, {});
  assert.equal(all.length, 2);
  assert.deepEqual(all.map((row) => row.requestId), ['r2', 'r1'], 'most recent first');

  const limited = await f.handler.requests(7, { limit: 1 });
  assert.equal(limited.length, 1);

  const byUrl = await f.handler.requests(7, { url_contains: 'a.test' });
  assert.deepEqual(byUrl.map((row) => row.requestId), ['r1']);

  const byType = await f.handler.requests(7, { resource_type: 'xhr' });
  assert.deepEqual(byType.map((row) => row.requestId), ['r2']);
});

test('L5S5 networkGet returns the retained row and rejects unknown ids', async () => {
  const missing = directFixture();
  await assert.rejects(missing.handler.networkGet(7, { request_id: 'nope' }), /Request is no longer retained/);

  const f = directFixture();
  f.requestLogs.set(7, seededLog());
  const result = await f.handler.networkGet(7, { request_id: 'r1' });
  assert.equal(result.requestId, 'r1');
  assert.equal(result.url, 'https://a.test/');
  assert.equal(result.type, 'document');
  assert.equal('response_body' in result, false, 'no body without include_body');
});

test('L5S5 networkGet include_body fetches and redacts the response body', async () => {
  const f = directFixture({
    sendCommandImpl: (method) => {
      if (method === 'Network.getResponseBody') return { body: 'hello body', base64Encoded: false };
      throw new Error(`unexpected ${method}`);
    },
  });
  f.requestLogs.set(7, seededLog());
  const result = await f.handler.networkGet(7, { request_id: 'r1', include_body: true });
  assert.deepEqual(f.calls.sendCommand, [{
    tabId: 7,
    method: 'Network.getResponseBody',
    params: { requestId: 'r1' },
    argc: 3,
  }]);
  assert.equal(result.response_body.includes('hello body'), true);
  assert.equal(typeof result.response_body_truncated, 'boolean');
});

test('L5S5 networkGet include_request_body fetches the post data', async () => {
  const f = directFixture({
    sendCommandImpl: (method) => {
      if (method === 'Network.getRequestPostData') return { postData: 'a=1&b=2' };
      throw new Error(`unexpected ${method}`);
    },
  });
  f.requestLogs.set(7, seededLog());
  const result = await f.handler.networkGet(7, { request_id: 'r2', include_request_body: true });
  assert.deepEqual(f.calls.sendCommand[0], {
    tabId: 7,
    method: 'Network.getRequestPostData',
    params: { requestId: 'r2' },
    argc: 3,
  });
  assert.equal(result.request_body.includes('a=1'), true);
  assert.equal(typeof result.request_body_truncated, 'boolean');
});

test('L5S5 networkGet tolerates body fetch failures', async () => {
  const f = directFixture({
    sendCommandImpl: () => { throw new Error('no body retained'); },
  });
  f.requestLogs.set(7, seededLog());
  const result = await f.handler.networkGet(7, { request_id: 'r1', include_body: true, include_request_body: true });
  assert.equal('response_body' in result, false);
  assert.equal('request_body' in result, false);
});

test('L5S5 clearRequests empties the retained log and acknowledges', async () => {
  const f = directFixture();
  const log = seededLog();
  f.requestLogs.set(7, log);
  const result = await f.handler.clearRequests(7, {});
  assert.deepEqual(result, { tab_id: 7, cleared: true });
  assert.equal(log.rows.length, 0);
  assert.equal(log.byId.size, 0);

  const fresh = directFixture();
  assert.deepEqual(await fresh.handler.clearRequests(7, {}), { tab_id: 7, cleared: true });
  assert.equal(fresh.requestLogs.has(7), true, 'a log is created for tabs without one');
});

test('L5S5 console filters by level and limits to the most recent rows', async () => {
  const empty = directFixture();
  assert.deepEqual(await empty.handler.console(7, {}), []);

  const f = directFixture();
  f.consoleLogs.set(7, [
    { timestamp: 1, level: 'log', text: 'a' },
    { timestamp: 2, level: 'warn', text: 'b' },
    { timestamp: 3, level: 'error', text: 'c' },
  ]);
  assert.equal((await f.handler.console(7, {})).length, 3);
  assert.deepEqual((await f.handler.console(7, { level: 'warn' })).map((row) => row.text), ['b', 'c']);
  assert.deepEqual((await f.handler.console(7, { level: 'error' })).map((row) => row.text), ['c']);
  assert.deepEqual((await f.handler.console(7, { limit: 2 })).map((row) => row.text), ['b', 'c'], 'limit keeps the most recent rows');
  assert.deepEqual((await f.handler.console(7, { level: 'debug' })).length, 3, 'debug is the lowest level');
});
