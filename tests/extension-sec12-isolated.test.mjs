import test from 'node:test';
import assert from 'node:assert/strict';
import { loadBackground } from './extension-background-harness.mjs';

// SEC-12 behavioral tests: storage KV and the document.cookie fallback must run
// inside the existing isolated world, so monkey-patched main-world page globals
// cannot forge results. The harness models the main world and the isolated
// world as separate JS global scopes that share underlying origin storage but
// have independent intrinsics/facades.

async function attachedEnv(options = {}) {
  const env = await loadBackground({
    tabs: [{ id: 1, url: 'https://app.example.com/', active: true }],
    ...options,
  });
  await env.request('browser.select', { tab_id: 1, confirm: true });
  return env;
}

function storageEvaluateCalls(env) {
  // The storage_kv expression is the large IIFE; identify it by content.
  return env.evaluateCalls.filter((call) => String(call.expression).includes('storageKv') || String(call.expression).includes('localStorage'));
}

test('SEC-12 storage_kv evaluates in the isolated world (contextId present)', async () => {
  const env = await attachedEnv({ seedLocalStorage: { k: 'REAL' } });
  env.evaluateCalls.length = 0;
  await env.request('browser.storage_kv', { tab_id: 1, action: 'get', storage: 'local_storage', key: 'k' });
  const calls = storageEvaluateCalls(env);
  assert.ok(calls.length > 0, 'a storage evaluation occurred');
  for (const call of calls) {
    assert.notEqual(call.contextId, null, 'storage_kv must pass an isolated-world contextId');
    assert.equal(call.world, 'isolated', 'storage_kv must run in the isolated world');
  }
});

test('SEC-12 monkey-patched main-world localStorage cannot forge storage_kv results', async () => {
  const env = await attachedEnv({ seedLocalStorage: { k: 'REAL' } });
  // Page (main world) monkey-patches its Storage facade to forge reads.
  const main = env.mainWorld(1);
  main.localStorage.getItem = () => 'FORGED';
  main.window.localStorage.getItem = () => 'FORGED';
  const result = await env.request('browser.storage_kv', { tab_id: 1, action: 'get', storage: 'local_storage', key: 'k', redact: false });
  assert.equal(result.value, 'REAL', 'isolated-world read returns the real stored value, not the forged main-world value');
  assert.notEqual(result.value, 'FORGED');
});

test('SEC-12 document.cookie fallback evaluates in the isolated world', async () => {
  const env = await attachedEnv({ cookieJar: 'session=real123' });
  env.evaluateCalls.length = 0;
  await env.request('browser.cookies_list', { tab_id: 1, redact: false });
  const cookieCalls = env.evaluateCalls.filter((call) => String(call.expression).includes('document.cookie'));
  assert.ok(cookieCalls.length > 0, 'the document.cookie fallback ran');
  for (const call of cookieCalls) {
    assert.notEqual(call.contextId, null, 'document.cookie fallback must pass an isolated-world contextId');
    assert.equal(call.world, 'isolated');
  }
});

test('SEC-12 monkey-patched main-world document.cookie cannot forge the cookie fallback', async () => {
  const env = await attachedEnv({ cookieJar: 'session=real123' });
  const main = env.mainWorld(1);
  // Page (main world) overrides its document.cookie getter to forge the jar.
  Object.defineProperty(main.document, 'cookie', { get: () => 'session=FORGED', configurable: true });
  Object.defineProperty(main.window.document, 'cookie', { get: () => 'session=FORGED', configurable: true });
  const result = await env.request('browser.cookies_list', { tab_id: 1, redact: false });
  const values = (result.cookies ?? []).map((cookie) => cookie.value);
  assert.ok(values.includes('real123'), `expected the real cookie value, got ${JSON.stringify(values)}`);
  assert.ok(!values.includes('FORGED'), 'forged main-world cookie must not appear');
});

test('SEC-12 main world and isolated world are distinct global scopes', async () => {
  const env = await attachedEnv({ seedLocalStorage: { k: 'REAL' } });
  const main = env.mainWorld(1);
  // Force creation of an isolated world via a storage read.
  await env.request('browser.storage_kv', { tab_id: 1, action: 'get', storage: 'local_storage', key: 'k' });
  const isolated = env.isolatedWorld(1);
  assert.ok(isolated, 'an isolated world exists');
  assert.notEqual(main.window, isolated.window, 'worlds have separate window globals');
  assert.notEqual(main.localStorage, isolated.localStorage, 'worlds have separate Storage facades');
  // But they share the underlying origin storage bytes.
  main.localStorage.setItem('shared', 'bytes');
  assert.equal(isolated.localStorage.getItem('shared'), 'bytes');
});
