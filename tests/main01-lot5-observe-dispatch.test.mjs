import assert from 'node:assert/strict';
import test from 'node:test';
import { loadBackground } from './extension-background-harness.mjs';

// Lot 5 slice 5.5 — dispatch characterization for the observe domain
// (evaluate/screenshot/dialog/requests/network.list/network.get/
// clear_requests/console). These tests deliberately do NOT import
// extension/observe.mjs: they must stay GREEN before the extraction (inline
// baseline in background.js) and after it (thin delegations), proving behavior
// preservation through the real handleRequest path. The module-level tests
// live in tests/main01-lot5-observe-mv3.test.mjs (RED before extraction).
//
// The synthetic harness fires no network/console/dialog events, so the
// dispatch characterization covers the empty-log and error paths; populated
// behavior is covered by the module-level tests with seeded maps.
//
// NOTE: loadBackground reinstalls the global `chrome` on every call, so each
// test owns exactly one environment and never interleaves two.

async function attachedEnv() {
  const env = await loadBackground({
    tabs: [{ id: 1, url: 'https://app.example.test/', title: 'Synthetic page', active: true }],
  });
  await env.request('browser.select', { tab_id: 1, confirm: true });
  return env;
}

test('L5S5 dispatch characterization: evaluate runs the script and returns the bounded result', async () => {
  const env = await attachedEnv();
  const numeric = await env.request('browser.evaluate', { tab_id: 1, script: '1+1' });
  assert.deepEqual(numeric, { tab_id: 1, result: 2 });
  const text = await env.request('browser.evaluate', { tab_id: 1, script: "'hello'" });
  assert.deepEqual(text, { tab_id: 1, result: 'hello' });
});

test('L5S5 dispatch characterization: screenshot captures with the overlay kept visible', async () => {
  const env = await attachedEnv();
  // include_overlay keeps the Hermes overlay visible: the synthetic harness
  // does not simulate the overlay-hide handshake, so this is the success path.
  const png = await env.request('browser.screenshot', { tab_id: 1, include_overlay: true });
  assert.deepEqual(png, { mimeType: 'image/png', data: 'cG5n' });
  const jpeg = await env.request('browser.screenshot', { tab_id: 1, format: 'jpeg', quality: 50, include_overlay: true });
  assert.deepEqual(jpeg, { mimeType: 'image/jpeg', data: 'cG5n' });
});

test('L5S5 dispatch characterization: dialog get reports no open dialog and accept rejects', async () => {
  const env = await attachedEnv();
  assert.deepEqual(await env.request('browser.dialog', { tab_id: 1, action: 'get' }), { open: false });
  await assert.rejects(
    env.request('browser.dialog', { tab_id: 1, action: 'accept' }),
    /No JavaScript dialog is currently open/,
  );
});

test('L5S5 dispatch characterization: requests and network.list return the retained log', async () => {
  const env = await attachedEnv();
  assert.deepEqual(await env.request('browser.requests', { tab_id: 1 }), []);
  assert.deepEqual(await env.request('browser.network.list', { tab_id: 1, limit: 10 }), []);
});

test('L5S5 dispatch characterization: network.get rejects an unknown request id', async () => {
  const env = await attachedEnv();
  await assert.rejects(
    env.request('browser.network.get', { tab_id: 1, request_id: 'nope' }),
    /Request is no longer retained/,
  );
});

test('L5S5 dispatch characterization: clear_requests is SEC-13 gated and clears with confirm', async () => {
  const env = await attachedEnv();
  await assert.rejects(
    env.request('browser.clear_requests', { tab_id: 1 }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  assert.deepEqual(
    await env.request('browser.clear_requests', { tab_id: 1, confirm: true }),
    { tab_id: 1, cleared: true },
  );
});

test('L5S5 dispatch characterization: console returns the retained log with level filtering', async () => {
  const env = await attachedEnv();
  assert.deepEqual(await env.request('browser.console', { tab_id: 1 }), []);
  assert.deepEqual(await env.request('browser.console', { tab_id: 1, level: 'error' }), []);
});

test('L5S5 dispatch characterization: read-only observe methods need no confirmation', async () => {
  const env = await attachedEnv();
  for (const [method, params] of [
    ['browser.evaluate', { tab_id: 1, script: '1+1' }],
    ['browser.screenshot', { tab_id: 1, include_overlay: true }],
    ['browser.dialog', { tab_id: 1, action: 'get' }],
    ['browser.requests', { tab_id: 1 }],
    ['browser.network.list', { tab_id: 1 }],
    ['browser.console', { tab_id: 1 }],
  ]) {
    const result = await env.request(method, params);
    assert.ok(result !== undefined, `${method} executes without confirmation`);
  }
});

test('L5S5 dispatch characterization: observe CDP calls keep their params argument (arity 3)', async () => {
  const env = await attachedEnv();

  // Instrument the real Chrome boundary exactly like the action adapter
  // contract test: record arguments.length at chrome.debugger.sendCommand.
  const original = env.chrome.debugger.sendCommand;
  const calls = [];
  env.chrome.debugger.sendCommand = function (...args) {
    calls.push({ method: args[1], argc: args.length, params: args[2] });
    return original.apply(this, args);
  };

  await env.request('browser.evaluate', { tab_id: 1, script: '1+1' });
  await env.request('browser.screenshot', { tab_id: 1, include_overlay: true });

  const runtime = calls.filter((call) => call.method === 'Runtime.evaluate');
  assert.equal(runtime.length >= 1, true, 'evaluate reaches Runtime.evaluate');
  for (const call of runtime) {
    assert.equal(call.argc, 3, 'Runtime.evaluate keeps its params argument (arity 3, inline baseline)');
    assert.notEqual(call.params, undefined);
  }
  const capture = calls.filter((call) => call.method === 'Page.captureScreenshot');
  assert.equal(capture.length, 1);
  assert.equal(capture[0].argc, 3, 'Page.captureScreenshot keeps its params argument (arity 3, inline baseline)');
  assert.equal(capture[0].params.format, 'png');
});

test('L5S5 dispatch characterization: dialog and network body CDP wrappers keep defined params (arity 3)', async () => {
  const env = await attachedEnv();
  env.state.events.debuggerEvent.fire({ tabId: 1 }, 'Page.javascriptDialogOpening', {
    type: 'alert',
    message: 'Synthetic dialog',
    defaultPrompt: '',
  });
  env.state.events.debuggerEvent.fire({ tabId: 1 }, 'Network.requestWillBeSent', {
    requestId: 'r1',
    request: {
      url: 'https://app.example.test/api',
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
    },
    type: 'XHR',
  });
  env.state.events.debuggerEvent.fire({ tabId: 1 }, 'Network.responseReceived', {
    requestId: 'r1',
    response: {
      url: 'https://app.example.test/api',
      status: 200,
      mimeType: 'text/plain',
      headers: {},
    },
    type: 'XHR',
  });

  const original = env.chrome.debugger.sendCommand;
  const calls = [];
  env.chrome.debugger.sendCommand = function (...args) {
    const call = { method: args[1], argc: args.length, params: args[2] };
    calls.push(call);
    if (call.method === 'Network.getResponseBody') return Promise.resolve({ body: 'response body', base64Encoded: false });
    if (call.method === 'Network.getRequestPostData') return Promise.resolve({ postData: 'request body' });
    return original.apply(this, args);
  };

  await env.request('browser.dialog', { tab_id: 1, action: 'accept' });
  await env.request('browser.network.get', {
    tab_id: 1,
    request_id: 'r1',
    include_body: true,
    include_request_body: true,
  });

  const observed = calls.filter((call) => [
    'Page.handleJavaScriptDialog',
    'Network.getResponseBody',
    'Network.getRequestPostData',
  ].includes(call.method));
  assert.deepEqual(observed, [
    { method: 'Page.handleJavaScriptDialog', argc: 3, params: { accept: true } },
    { method: 'Network.getResponseBody', argc: 3, params: { requestId: 'r1' } },
    { method: 'Network.getRequestPostData', argc: 3, params: { requestId: 'r1' } },
  ]);
});
