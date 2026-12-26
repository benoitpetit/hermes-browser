import test from 'node:test';
import assert from 'node:assert/strict';
import { loadBackground } from './extension-background-harness.mjs';

// Adversarial-review cookie hardening (H2 + canonical origin + strict domain).
// These drive the real extension/background.js cookie handlers.

async function attachedEnv(options = {}) {
  const env = await loadBackground({
    tabs: [{ id: 1, url: 'https://app.example.com/login', active: true }],
    ...options,
  });
  await env.request('browser.select', { tab_id: 1, confirm: true });
  return env;
}

function setCookieCommands(env) {
  return env.commands.filter((c) => c.method === 'Storage.setCookies');
}
function clearOriginCommands(env) {
  return env.commands.filter((c) => c.method === 'Storage.clearDataForOrigin');
}

test('H2: cookie.url cross-origin without domain is NOT a confirm bypass', async () => {
  const env = await attachedEnv();
  // CDP Storage.setCookies accepts `url` instead of domain/path. A cookie that
  // only sets url=https://evil.test must be treated as cross-origin.
  await assert.rejects(
    env.request('browser.cookies_set', { tab_id: 1, cookie: { name: 'c', value: 'v', url: 'https://evil.test/' } }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  assert.equal(setCookieCommands(env).length, 0, 'no CDP setCookies may be sent for a rejected cross-origin cookie');
  // With explicit confirm it is allowed.
  const ok = await env.request('browser.cookies_set', { tab_id: 1, cookie: { name: 'c', value: 'v', url: 'https://evil.test/' }, confirm: true });
  assert.equal(ok.set, true);
});

test('H2: cookie.url same-origin is allowed only with confirm', async () => {
  const env = await attachedEnv();
  const args = { tab_id: 1, cookie: { name: 'c', value: 'v', url: 'https://app.example.com/login' } };
  await assert.rejects(env.request('browser.cookies_set', args), (error) => error?.code === 'CONFIRM_REQUIRED');
  assert.equal(setCookieCommands(env).length, 0);
  const ok = await env.request('browser.cookies_set', { ...args, confirm: true });
  assert.equal(ok.set, true);
});

test('H2: cookie.url with non-http(s) scheme is rejected outright', async () => {
  const env = await attachedEnv();
  await assert.rejects(
    env.request('browser.cookies_set', { tab_id: 1, cookie: { name: 'c', value: 'v', url: 'javascript:alert(1)' }, confirm: true }),
    /http|url/i,
  );
  await assert.rejects(
    env.request('browser.cookies_set', { tab_id: 1, cookie: { name: 'c', value: 'v', url: 'file:///etc/passwd' }, confirm: true }),
    /http|url/i,
  );
});

test('strict domain: parent/broader domain requires confirm (not parent-permissive)', async () => {
  const env = await attachedEnv();
  // Tab is app.example.com; a parent-domain cookie (.example.com) is broader
  // than the tab host and must require confirm.
  await assert.rejects(
    env.request('browser.cookies_set', { tab_id: 1, cookie: { name: 'c', value: 'v', domain: '.example.com' } }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  // Exact host is same-origin and allowed only with the universal v3 gate.
  const exact = await env.request('browser.cookies_set', { tab_id: 1, cookie: { name: 'c', value: 'v', domain: 'app.example.com' }, confirm: true });
  assert.equal(exact.set, true);
});

test('canonical origin: cookies_clear sends a canonical origin to CDP, not a raw URL', async () => {
  const env = await attachedEnv();
  // Same-origin clear with a URL that carries a path/query must be canonicalized
  // to the bare origin before being sent to Storage.clearDataForOrigin.
  await env.request('browser.cookies_clear', { tab_id: 1, origin: 'https://app.example.com/some/path?token=secret', confirm: true });
  const clears = clearOriginCommands(env);
  assert.equal(clears.length, 1);
  assert.equal(clears[0].params.origin, 'https://app.example.com', 'CDP must receive the canonical origin, not a raw URL with path/query');
});

test('canonical cookie: cookies_set sends a canonicalized cookie to CDP', async () => {
  const env = await attachedEnv();
  await env.request('browser.cookies_set', { tab_id: 1, cookie: { name: 'c', value: 'v', url: 'https://app.example.com/login' }, confirm: true });
  const sets = setCookieCommands(env);
  assert.equal(sets.length, 1);
  const sent = sets[0].params.cookies[0];
  // The URL sent to CDP must be the validated canonical form (http(s), no creds).
  assert.equal(sent.url, 'https://app.example.com/login');
  assert.equal(sent.name, 'c');
});
