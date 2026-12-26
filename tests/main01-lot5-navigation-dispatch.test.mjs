import assert from 'node:assert/strict';
import test from 'node:test';
import { loadBackground } from './extension-background-harness.mjs';

// Lot 5 slice 5.3 — dispatch characterization for the navigation domain
// (navigate/back/forward/reload/stop/wait). These tests deliberately do NOT
// import extension/navigation.mjs: they must stay GREEN before the extraction
// (inline baseline in background.js) and after it (thin delegations), proving
// behavior preservation through the real handleRequest path. The module-level
// tests live in tests/main01-lot5-navigation-mv3.test.mjs (RED before
// extraction).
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

test('L5S3 dispatch characterization: navigate normalizes the URL, updates the tab, and returns the redacted URL', async () => {
  const env = await attachedEnv();
  const result = await env.request('browser.navigate', { tab_id: 1, url: 'example.com/path' });
  assert.deepEqual(result, { tab_id: 1, url: 'https://example.com/path' });
  assert.equal(env.state.tabs.get(1).url, 'https://example.com/path', 'the Page.navigate mock records the normalized URL');
});

test('L5S3 dispatch characterization: navigate redacts secret query parameters in the result', async () => {
  const env = await attachedEnv();
  const result = await env.request('browser.navigate', { tab_id: 1, url: 'https://example.com/?token=abc123&page=2' });
  assert.equal(result.tab_id, 1);
  assert.equal(result.url.includes('abc123'), false, 'the secret value never appears in the result');
  assert.equal(result.url.includes('page=2'), true, 'non-secret parameters survive redaction');
});

test('L5S3 dispatch characterization: navigate rejects disallowed URL schemes', async () => {
  const env = await attachedEnv();
  await assert.rejects(
    env.request('browser.navigate', { tab_id: 1, url: 'chrome://extensions' }),
    /Only http, https, file, or about:blank URLs are allowed/,
  );
});

test('L5S3 dispatch characterization: navigate propagates the CDP errorText', async () => {
  const env = await attachedEnv();
  env.state.navigationError = 'net::ERR_NAME_NOT_RESOLVED';
  await assert.rejects(
    env.request('browser.navigate', { tab_id: 1, url: 'https://example.com/' }),
    /Navigation failed: net::ERR_NAME_NOT_RESOLVED/,
  );
});

test('L5S3 dispatch characterization: back/forward report navigated:false when no history entry exists', async () => {
  const env = await attachedEnv();
  // Default harness history: a single entry at index 0, so both offsets miss.
  const back = await env.request('browser.back', { tab_id: 1 });
  assert.deepEqual(back, { tab_id: 1, navigated: false, reason: 'No history entry.' });
  const forward = await env.request('browser.forward', { tab_id: 1 });
  assert.deepEqual(forward, { tab_id: 1, navigated: false, reason: 'No history entry.' });
});

test('L5S3 dispatch characterization: back/forward navigate to the adjacent history entry', async () => {
  const env = await attachedEnv();
  env.state.navigationHistory = {
    entries: [{ id: 1, url: 'https://a.example.test/' }, { id: 2, url: 'https://b.example.test/' }],
    currentIndex: 1,
  };
  const back = await env.request('browser.back', { tab_id: 1 });
  assert.deepEqual(back, { tab_id: 1, navigated: true, url: 'https://a.example.test/' });

  env.state.navigationHistory = {
    entries: [{ id: 1, url: 'https://a.example.test/' }, { id: 2, url: 'https://b.example.test/' }],
    currentIndex: 0,
  };
  const forward = await env.request('browser.forward', { tab_id: 1 });
  assert.deepEqual(forward, { tab_id: 1, navigated: true, url: 'https://b.example.test/' });
});

test('L5S3 dispatch characterization: reload honors ignore_cache and stop acknowledges', async () => {
  const env = await attachedEnv();
  const reloaded = await env.request('browser.reload', { tab_id: 1 });
  assert.deepEqual(reloaded, { tab_id: 1, reloaded: true });
  const reloadedHard = await env.request('browser.reload', { tab_id: 1, ignore_cache: true });
  assert.deepEqual(reloadedHard, { tab_id: 1, reloaded: true });
  const stopped = await env.request('browser.stop', { tab_id: 1 });
  assert.deepEqual(stopped, { tab_id: 1, stopped: true });
});

test('L5S3 dispatch characterization: wait supports delay and load conditions', async () => {
  const env = await attachedEnv();
  const delay = await env.request('browser.wait', { tab_id: 1, condition: 'delay', delay_ms: 5 });
  assert.deepEqual(delay, { condition: 'delay', met: true });
  const load = await env.request('browser.wait', { tab_id: 1, condition: 'load', timeout_ms: 2000 });
  assert.deepEqual(load, { condition: 'load', met: true });
});

test('L5S3 dispatch characterization: wait rejects a missing reference', async () => {
  const env = await attachedEnv();
  await assert.rejects(
    env.request('browser.wait', { tab_id: 1, condition: 'element', ref: 'e999' }),
    /Reference is missing or expired/,
  );
});

test('L5S3 dispatch characterization: all six methods are SEC-13 transient (no confirmation)', async () => {
  const env = await attachedEnv();
  for (const [method, params] of [
    ['browser.navigate', { tab_id: 1, url: 'https://example.com/' }],
    ['browser.back', { tab_id: 1 }],
    ['browser.forward', { tab_id: 1 }],
    ['browser.reload', { tab_id: 1 }],
    ['browser.stop', { tab_id: 1 }],
    ['browser.wait', { tab_id: 1, condition: 'delay', delay_ms: 1 }],
  ]) {
    const result = await env.request(method, params);
    assert.ok(result !== undefined, `${method} executes without confirmation (transient)`);
  }
});

test('L5S3 dispatch characterization: omitted optional CDP params keep arity 2 at the Chrome boundary', async () => {
  const env = await attachedEnv();

  // Instrument the real Chrome boundary exactly like the page-query adapter
  // contract test: record arguments.length at chrome.debugger.sendCommand.
  const original = env.chrome.debugger.sendCommand;
  const calls = [];
  env.chrome.debugger.sendCommand = function (...args) {
    calls.push({ method: args[1], argc: args.length, params: args[2] });
    return original.apply(this, args);
  };

  await env.request('browser.navigate', { tab_id: 1, url: 'https://example.com/' });
  env.state.navigationHistory = {
    entries: [{ id: 1, url: 'https://a.example.test/' }, { id: 2, url: 'https://b.example.test/' }],
    currentIndex: 1,
  };
  await env.request('browser.back', { tab_id: 1 });
  await env.request('browser.reload', { tab_id: 1 });
  await env.request('browser.stop', { tab_id: 1 });

  const byMethod = (method) => calls.filter((c) => c.method === method);
  assert.equal(byMethod('Page.navigate').length, 1);
  assert.equal(byMethod('Page.navigate')[0].argc, 3, 'Page.navigate keeps its params argument (arity 3, inline baseline)');
  assert.deepEqual(byMethod('Page.navigate')[0].params, { url: 'https://example.com/' });
  assert.equal(byMethod('Page.getNavigationHistory').length, 1);
  assert.equal(byMethod('Page.getNavigationHistory')[0].argc, 2, 'Page.getNavigationHistory keeps the omitted optional params argument (arity 2, inline baseline)');
  assert.equal(byMethod('Page.getNavigationHistory')[0].params, undefined);
  assert.equal(byMethod('Page.navigateToHistoryEntry').length, 1);
  assert.equal(byMethod('Page.navigateToHistoryEntry')[0].argc, 3, 'Page.navigateToHistoryEntry keeps its params argument (arity 3, inline baseline)');
  assert.deepEqual(byMethod('Page.navigateToHistoryEntry')[0].params, { entryId: 1 });
  assert.equal(byMethod('Page.reload').length, 1);
  assert.equal(byMethod('Page.reload')[0].argc, 3, 'Page.reload keeps its params argument (arity 3, inline baseline)');
  assert.deepEqual(byMethod('Page.reload')[0].params, { ignoreCache: false });
  assert.equal(byMethod('Page.stopLoading').length, 1);
  assert.equal(byMethod('Page.stopLoading')[0].argc, 2, 'Page.stopLoading keeps the omitted optional params argument (arity 2, inline baseline)');
  assert.equal(byMethod('Page.stopLoading')[0].params, undefined);
});
