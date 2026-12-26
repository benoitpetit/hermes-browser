import assert from 'node:assert/strict';
import test from 'node:test';
import { createDownloadHandler } from '../extension/downloads.mjs';
import { EXTENSION_ALLOWLIST } from '../scripts/release-allowlists.mjs';
import { loadBackground } from './extension-background-harness.mjs';

function directFixture({ cancelResult = true } = {}) {
  const calls = [];
  const downloads = {
    async cancel(id) {
      calls.push({ method: 'cancel', id });
      return cancelResult;
    },
    async show(id) {
      calls.push({ method: 'show', id });
    },
    async erase(query) {
      calls.push({ method: 'erase', query });
      return [{ id: 1 }, { id: 2 }];
    },
  };
  return { calls, handler: createDownloadHandler({ downloads }) };
}

test('MAIN-01 downloads MV3 factory requires the Chrome downloads surface', () => {
  assert.throws(() => createDownloadHandler({}), TypeError);
  assert.throws(() => createDownloadHandler({ downloads: {} }), /downloads\.cancel is required/);
});

test('MAIN-01 downloads MV3 cancel/show/clear preserve API args and result shapes', async () => {
  const f = directFixture();

  const cancelled = await f.handler.cancel({ download_id: '7' });
  assert.deepEqual(f.calls[0], { method: 'cancel', id: 7 }, 'the Chrome call receives Number(download_id)');
  assert.deepEqual(cancelled, { download_id: '7', cancelled: true }, 'the result keeps the original download_id value');

  const shown = await f.handler.show({ download_id: '7' });
  assert.deepEqual(f.calls[1], { method: 'show', id: 7 });
  assert.deepEqual(shown, { download_id: '7', shown: true });

  await assert.rejects(() => f.handler.clear({}), /browser\.downloads_clear requires all: true\./);
  await assert.rejects(() => f.handler.clear({ all: false }), /browser\.downloads_clear requires all: true\./);
  assert.equal(f.calls.length, 2, 'the rejected clear never reaches chrome.downloads.erase');

  const cleared = await f.handler.clear({ all: true });
  assert.deepEqual(f.calls[2], { method: 'erase', query: {} });
  assert.deepEqual(cleared, { removed: [{ id: 1 }, { id: 2 }] });

  const falsy = directFixture({ cancelResult: false });
  const notCancelled = await falsy.handler.cancel({ download_id: '9' });
  assert.deepEqual(notCancelled, { download_id: '9', cancelled: false }, 'a falsy Chrome cancellation result maps to cancelled: false');

  const nan = directFixture();
  const nanResult = await nan.handler.cancel({ download_id: 'abc' });
  assert.equal(Number.isNaN(nan.calls[0].id), true, 'Number() coercion passes NaN through to Chrome exactly as the original');
  assert.deepEqual(nanResult, { download_id: 'abc', cancelled: true }, 'the result keeps the original unparseable download_id');
});

test('MAIN-01 real extension dispatch preserves downloads cancel/show/clear, SEC-13 gates, and release input', async () => {
  assert.equal(EXTENSION_ALLOWLIST.includes('downloads.mjs'), true);
  const env = await loadBackground({ downloads: [{ id: 7, state: 'in_progress', url: 'https://example.test/file' }] });

  for (const [method, params] of [
    ['browser.downloads_cancel', { download_id: '7' }],
    ['browser.downloads_show', { download_id: '7' }],
    ['browser.downloads_clear', { all: true }],
  ]) {
    await assert.rejects(env.request(method, params), (error) => error?.code === 'CONFIRM_REQUIRED', `${method} requires confirmation`);
  }

  const cancelled = await env.request('browser.downloads_cancel', { download_id: '7', confirm: true });
  assert.deepEqual(cancelled, { download_id: '7', cancelled: true });
  const shown = await env.request('browser.downloads_show', { download_id: '7', confirm: true });
  assert.deepEqual(shown, { download_id: '7', shown: true });
  const cleared = await env.request('browser.downloads_clear', { all: true, confirm: true });
  assert.deepEqual(cleared, { removed: [] });

  await assert.rejects(
    env.request('browser.downloads_clear', { confirm: true }),
    /browser\.downloads_clear requires all: true\./,
  );
});

test('MAIN-01 downloads production adapter preserves Chrome API receivers', async () => {
  const env = await loadBackground({ downloads: [{ id: 7, state: 'in_progress', url: 'https://example.test/file' }] });
  const calls = [];
  for (const method of ['cancel', 'show', 'erase']) {
    const original = env.chrome.downloads[method];
    env.chrome.downloads[method] = function (...args) {
      calls.push({ method, receiver: this, args });
      return original.apply(this, args);
    };
  }

  await env.request('browser.downloads_cancel', { download_id: '7', confirm: true });
  await env.request('browser.downloads_show', { download_id: '7', confirm: true });
  await env.request('browser.downloads_clear', { all: true, confirm: true });

  assert.deepEqual(calls.map((call) => call.method), ['cancel', 'show', 'erase']);
  for (const call of calls) {
    assert.equal(call.receiver, env.chrome.downloads, `${call.method} must retain the chrome.downloads receiver`);
  }
});
