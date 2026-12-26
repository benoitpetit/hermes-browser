import test from 'node:test';
import assert from 'node:assert/strict';
import { loadBackground } from './extension-background-harness.mjs';

// SEC-11 behavioral tests through the real extension/background.js handlers:
// HTTP/HTTPS scheme allowlists on bookmark/window/history entry points, and
// attached-origin binding for cookie set/clear and storage. SEC-13 requires
// confirm:true for every cookie write, including same-origin scopes.

async function attachedEnv(options = {}) {
  const env = await loadBackground({
    tabs: [{ id: 1, url: 'https://app.example.com/', active: true }, { id: 2, url: 'https://other.test/' }],
    ...options,
  });
  await env.request('browser.select', { tab_id: 1, confirm: true });
  return env;
}

test('SEC-11 bookmarks_create rejects active schemes and accepts https', async () => {
  const env = await attachedEnv();
  for (const bad of ['javascript:alert(1)', 'data:text/html,<h1>x</h1>', 'file:///etc/passwd', 'chrome://settings']) {
    await assert.rejects(env.request('browser.bookmarks_create', { title: 'x', url: bad, confirm: true }), /http and https/i, `bookmarks_create should reject ${bad}`);
  }
  const ok = await env.request('browser.bookmarks_create', { title: 'ok', url: 'https://example.com/page', confirm: true });
  assert.equal(ok.url, 'https://example.com/page');
});

test('SEC-11 windows_open rejects active schemes, accepts https, allows omitted url', async () => {
  const env = await attachedEnv();
  await assert.rejects(env.request('browser.windows_open', { url: 'javascript:alert(1)' }), /http and https/i);
  await assert.rejects(env.request('browser.windows_open', { url: 'data:text/html,x' }), /http and https/i);
  const ok = await env.request('browser.windows_open', { url: 'https://example.com/' });
  assert.ok(ok.window_id);
  const blank = await env.request('browser.windows_open', {});
  assert.ok(blank.window_id, 'omitted url keeps the about:blank default');
});

test('SEC-11 history_add and history_delete enforce the http(s) allowlist', async () => {
  const env = await attachedEnv();
  await assert.rejects(env.request('browser.history_add', { url: 'file:///etc/passwd', confirm: true }), /http and https/i);
  await assert.rejects(env.request('browser.history_add', { url: 'javascript:alert(1)', confirm: true }), /http and https/i);
  const added = await env.request('browser.history_add', { url: 'https://example.com/article', confirm: true });
  assert.equal(added.added, true);
  await assert.rejects(env.request('browser.history_delete', { url: 'javascript:alert(1)', confirm: true }), /http and https/i);
});

test('SEC-11/SEC-13 cookies_set binds origin and requires confirmation for every write', async () => {
  const env = await attachedEnv();
  const sameArgs = { tab_id: 1, cookie: { name: 'a', value: '1', domain: 'app.example.com' } };
  const crossArgs = { tab_id: 1, cookie: { name: 'a', value: '1', domain: 'evil.test' } };
  await assert.rejects(env.request('browser.cookies_set', sameArgs), (error) => error?.code === 'CONFIRM_REQUIRED');
  await assert.rejects(env.request('browser.cookies_set', crossArgs), (error) => error?.code === 'CONFIRM_REQUIRED');
  const same = await env.request('browser.cookies_set', { ...sameArgs, confirm: true });
  assert.equal(same.set, true);
  const confirmed = await env.request('browser.cookies_set', { ...crossArgs, confirm: true });
  assert.equal(confirmed.set, true);
});

test('SEC-11/SEC-13 cookies_clear requires confirm for profile-wide, cross-origin, and same-origin scopes', async () => {
  const env = await attachedEnv();
  for (const args of [
    { tab_id: 1, all: true },
    { tab_id: 1, origin: 'https://evil.test' },
    { tab_id: 1, origin: 'https://app.example.com' },
  ]) {
    await assert.rejects(env.request('browser.cookies_clear', args), (error) => error?.code === 'CONFIRM_REQUIRED');
  }
  const sameOrigin = await env.request('browser.cookies_clear', { tab_id: 1, origin: 'https://app.example.com', confirm: true });
  assert.equal(sameOrigin.cleared, true);
  const all = await env.request('browser.cookies_clear', { tab_id: 1, all: true, confirm: true });
  assert.equal(all.cleared, true);
});

test('SEC-11 storage_kv is bound to the attached tab origin (cross-origin rejected)', async () => {
  const env = await attachedEnv();
  await assert.rejects(
    env.request('browser.storage_kv', { tab_id: 1, action: 'keys', storage: 'local_storage', origin: 'https://evil.test' }),
    /does not match the attached tab origin/i,
  );
  const same = await env.request('browser.storage_kv', { tab_id: 1, action: 'keys', storage: 'local_storage', origin: 'https://app.example.com' });
  assert.equal(same.origin, 'https://app.example.com');
});
