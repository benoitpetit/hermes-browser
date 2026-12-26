import assert from 'node:assert/strict';
import test from 'node:test';
import { createCookieHandler } from '../extension/cookies.mjs';
import { EXTENSION_ALLOWLIST } from '../scripts/release-allowlists.mjs';
import { loadBackground } from './extension-background-harness.mjs';

const TAB_URL = 'https://app.example.test/login';

function directFixture(overrides = {}) {
  const calls = { getTab: [], sendCommand: [], isolatedContext: [], evaluateInContext: [] };
  const tab = overrides.tab ?? { id: 1, url: TAB_URL };
  const handler = createCookieHandler({
    getTab: async (tabId) => {
      calls.getTab.push(tabId);
      return tab;
    },
    sendCommand: async (tabId, method, params) => {
      calls.sendCommand.push({ tabId, method, params });
      if (method === 'Network.getCookies') return overrides.getCookiesResult ?? { cookies: [] };
      if (method === 'Storage.setCookies') return overrides.setCookiesResult ?? {};
      if (overrides.sendCommandError && method === overrides.sendCommandError.method) {
        throw new Error(overrides.sendCommandError.message);
      }
      return {};
    },
    isolatedContext: async (tabId) => {
      calls.isolatedContext.push(tabId);
      return 42;
    },
    evaluateInContext: async (tabId, expression, contextId) => {
      calls.evaluateInContext.push({ tabId, expression, contextId });
      return overrides.cookieHeader ?? '';
    },
  });
  return { calls, handler };
}

test('MAIN-01 cookies MV3 factory requires its Chrome and isolated-world surfaces', () => {
  assert.throws(() => createCookieHandler({}), TypeError);
  assert.throws(() => createCookieHandler({ getTab: async () => ({}) }), /sendCommand is required/);
  assert.throws(
    () => createCookieHandler({ getTab: async () => ({}), sendCommand: async () => ({}) }),
    /isolatedContext is required/,
  );
  assert.throws(
    () => createCookieHandler({ getTab: async () => ({}), sendCommand: async () => ({}), isolatedContext: async () => 1 }),
    /evaluateInContext is required/,
  );
});

test('MAIN-01 cookies MV3 list preserves the URL guard, result shapes, filters, and redaction', async () => {
  // URL-less tab: rejected before any CDP call.
  {
    const f = directFixture({ tab: { id: 1, url: '' } });
    await assert.rejects(() => f.handler.list(1, {}), /browser\.cookies_list requires a tab with a URL\./);
    assert.equal(f.calls.sendCommand.length, 0, 'no CDP call may be made for a tab without a URL');
    assert.equal(f.calls.isolatedContext.length, 0);
  }
  // Response-shape handling: a raw ARRAY result is used as the stored cookies;
  // the real Chrome OBJECT shape {cookies:[...]} is read through .cookies
  // (3C-4 fix — previously misread as an empty list); anything else yields
  // stored = [] and falls through to the isolated-world fallback.
  {
    const f = directFixture({
      getCookiesResult: [{ name: 'raw', value: 'v1', domain: 'app.example.test', path: '/', httpOnly: true, secure: true }],
    });
    const listed = await f.handler.list(1, { redact: false });
    assert.deepEqual(listed, {
      tab_id: 1,
      cookies: [{ name: 'raw', value: 'v1', domain: 'app.example.test', path: '/', httpOnly: true, secure: true }],
    });
    assert.equal(f.calls.isolatedContext.length, 0, 'a non-empty array result skips the fallback');
    assert.deepEqual(f.calls.sendCommand[0], {
      tabId: 1,
      method: 'Network.getCookies',
      params: { urls: [TAB_URL] },
    });
  }
  // The real Chrome object shape is read through .cookies: CDP/httpOnly
  // cookies are surfaced and the document.cookie fallback does not run.
  {
    const cdpCookies = [{ name: 'cdp_only', value: 'v1', domain: 'app.example.test', path: '/', httpOnly: true, secure: true }];
    const f = directFixture({ getCookiesResult: { cookies: cdpCookies }, cookieHeader: 'a=1; b=2' });
    const listed = await f.handler.list(1, { redact: false });
    assert.deepEqual(listed, { tab_id: 1, cookies: cdpCookies });
    assert.equal(f.calls.isolatedContext.length, 0, 'a non-empty CDP result skips the document.cookie fallback');
    assert.equal(f.calls.evaluateInContext.length, 0);
  }
  // CDP cookies are redacted by default and filtered like fallback cookies.
  {
    const cdpCookies = [{ name: 'session', value: 'secret1', domain: 'app.example.test', path: '/', httpOnly: true }];
    const f = directFixture({ getCookiesResult: { cookies: cdpCookies } });
    const redacted = await f.handler.list(1, {});
    assert.deepEqual(redacted.cookies, [{ name: 'session', value: '[REDACTED]', domain: 'app.example.test', path: '/', httpOnly: true }]);
    const byName = await f.handler.list(1, { redact: false, name: 'other' });
    assert.deepEqual(byName.cookies, [], 'filters apply to CDP cookies too');
  }
  // An EMPTY CDP result still falls through to the SEC-12 isolated-world fallback.
  {
    const f = directFixture({ getCookiesResult: { cookies: [] }, cookieHeader: 'a=1; b=2' });
    const listed = await f.handler.list(1, { redact: false });
    assert.deepEqual(f.calls.isolatedContext, [1], 'an empty CDP result falls through to the isolated world');
    assert.deepEqual(f.calls.evaluateInContext, [{ tabId: 1, expression: 'document.cookie', contextId: 42 }]);
    assert.deepEqual(listed, {
      tab_id: 1,
      cookies: [
        { name: 'a', value: '1', domain: 'app.example.test', path: '/', httpOnly: false, secure: true },
        { name: 'b', value: '2', domain: 'app.example.test', path: '/', httpOnly: false, secure: true },
      ],
    });
  }
  // A malformed (non-array, non-object) result also falls through to the fallback.
  {
    const f = directFixture({ getCookiesResult: 'nope', cookieHeader: 'a=1' });
    const listed = await f.handler.list(1, { redact: false });
    assert.equal(f.calls.isolatedContext.length, 1);
    assert.equal(listed.cookies.length, 1);
  }
  // Redaction default and opt-out.
  {
    const f = directFixture({ cookieHeader: 'session=real123' });
    const redacted = await f.handler.list(1, {});
    assert.deepEqual(redacted.cookies, [
      { name: 'session', value: '[REDACTED]', domain: 'app.example.test', path: '/', httpOnly: false, secure: true },
    ]);
    const raw = await f.handler.list(1, { redact: false });
    assert.equal(raw.cookies[0].value, 'real123');
  }
  // domain/path/name filters are strict equality, not partial matching.
  {
    const f = directFixture({ cookieHeader: 'a=1; ab=2' });
    const byName = await f.handler.list(1, { redact: false, name: 'a' });
    assert.deepEqual(byName.cookies.map((cookie) => cookie.name), ['a'], 'name filter is exact, not a prefix match');
    const byDomain = await f.handler.list(1, { redact: false, domain: 'other.test' });
    assert.deepEqual(byDomain.cookies, []);
    const byParentDomain = await f.handler.list(1, { redact: false, domain: 'example.test' });
    assert.deepEqual(byParentDomain.cookies, [], 'domain filter is exact-host, not parent-permissive');
    const byPath = await f.handler.list(1, { redact: false, path: '/nope' });
    assert.deepEqual(byPath.cookies, []);
    const byRootPath = await f.handler.list(1, { redact: false, path: '/' });
    assert.equal(byRootPath.cookies.length, 2, 'path filter matches the exact fallback path');
  }
  // Non-http(s) tab URL: no fallback even when the stored result is empty.
  {
    const f = directFixture({ tab: { id: 1, url: 'about:blank' }, cookieHeader: 'a=1' });
    const listed = await f.handler.list(1, { redact: false });
    assert.deepEqual(listed, { tab_id: 1, cookies: [] });
    assert.equal(f.calls.isolatedContext.length, 0, 'the fallback only runs on http(s) origins');
  }
});

test('MAIN-01 cookies MV3 set preserves confirm gates, canonical cookies, and result shape', async () => {
  // Every set requires confirm, including same-origin writes (direct call: the
  // policy module fires; through real dispatch the SEC-13 gate fires first).
  {
    const f = directFixture();
    await assert.rejects(
      () => f.handler.set(1, { cookie: { name: 'c', value: 'v' } }),
      /browser\.cookies_set requires confirm: true for every cookie set, including same-origin writes\./,
    );
    assert.equal(f.calls.sendCommand.length, 0, 'a rejected set never reaches CDP');
  }
  // Cross-origin url without confirm: cross-origin message fires first.
  {
    const f = directFixture();
    await assert.rejects(
      () => f.handler.set(1, { cookie: { name: 'c', value: 'v', url: 'https://evil.test/' } }),
      /cross-origin for the attached tab origin https:\/\/app\.example\.test; cross-origin cookie writes require confirm: true\./,
    );
    assert.equal(f.calls.sendCommand.length, 0);
  }
  // Non-http(s) cookie.url is rejected outright, even with confirm.
  {
    const f = directFixture();
    await assert.rejects(
      () => f.handler.set(1, { cookie: { name: 'c', value: 'v', url: 'javascript:alert(1)' }, confirm: true }),
      /browser\.cookies_set cookie\.url must be an http\(s\) URL\./,
    );
    assert.equal(f.calls.sendCommand.length, 0);
  }
  // Tab-bound cookie (no url, no domain) with confirm: the canonical cookie
  // carries the tab origin as an explicit url; the result derives domain from it.
  {
    const f = directFixture();
    const set = await f.handler.set(1, { cookie: { name: 'c', value: 'v' }, confirm: true });
    assert.deepEqual(f.calls.sendCommand[0], {
      tabId: 1,
      method: 'Storage.setCookies',
      params: { cookies: [{ name: 'c', value: 'v', url: 'https://app.example.test' }] },
    });
    assert.deepEqual(set, { tab_id: 1, set: true, name: 'c', domain: 'app.example.test', path: '/' });
  }
  // Explicit same-origin domain cookie: the domain target is kept canonical
  // (kind 'domain', not 'tab') and no url is added.
  {
    const f = directFixture();
    const set = await f.handler.set(1, { cookie: { name: 'c', value: 'v', domain: 'app.example.test' }, confirm: true });
    assert.deepEqual(f.calls.sendCommand[0].params.cookies, [{ name: 'c', value: 'v', domain: 'app.example.test' }]);
    assert.deepEqual(set, { tab_id: 1, set: true, name: 'c', domain: 'app.example.test', path: '/' });
  }
  // URL-based same-origin cookie: domain/path are dropped, url canonicalized.
  // The CDP result spread comes LAST, so conflicting result keys override the
  // handler-computed fields (pins the spread order).
  {
    const f = directFixture({ setCookiesResult: { name: 'overridden', extra: 'kept' } });
    const set = await f.handler.set(1, {
      cookie: { name: 'c', value: 'v', url: TAB_URL, domain: 'ignored.test', path: '/ignored' },
      confirm: true,
    });
    assert.deepEqual(f.calls.sendCommand[0].params.cookies, [{ name: 'c', value: 'v', url: TAB_URL }]);
    assert.deepEqual(set, { tab_id: 1, set: true, name: 'overridden', domain: 'app.example.test', path: '/', extra: 'kept' });
  }
  // Cross-origin domain with confirm is allowed and canonicalized.
  {
    const f = directFixture();
    const set = await f.handler.set(1, { cookie: { name: 'c', value: 'v', domain: 'evil.test' }, confirm: true });
    assert.deepEqual(f.calls.sendCommand[0].params.cookies, [{ name: 'c', value: 'v', domain: 'evil.test' }]);
    assert.equal(set.domain, 'evil.test');
  }
});

test('MAIN-01 cookies MV3 clear preserves scope gates, canonical targets, and branch results', async () => {
  // No scope at all.
  {
    const f = directFixture();
    await assert.rejects(() => f.handler.clear(1, {}), /browser\.cookies_clear requires all: true, origin, or domain\./);
    assert.equal(f.calls.sendCommand.length, 0);
  }
  // Profile-wide clear requires confirm.
  {
    const f = directFixture();
    await assert.rejects(
      () => f.handler.clear(1, { all: true }),
      /browser\.cookies_clear profile-wide clear \(all: true\) is destructive and requires confirm: true\./,
    );
    assert.equal(f.calls.sendCommand.length, 0);
  }
  // Same-origin origin scope requires confirm.
  {
    const f = directFixture();
    await assert.rejects(
      () => f.handler.clear(1, { origin: 'https://app.example.test' }),
      /browser\.cookies_clear requires confirm: true for every cookie clear, including same-origin scopes\./,
    );
    assert.equal(f.calls.sendCommand.length, 0);
  }
  // Cross-origin origin scope without confirm.
  {
    const f = directFixture();
    await assert.rejects(
      () => f.handler.clear(1, { origin: 'https://evil.test' }),
      /cross-origin for the attached tab origin https:\/\/app\.example\.test; cross-origin clearing requires confirm: true\./,
    );
    assert.equal(f.calls.sendCommand.length, 0);
  }
  // Origin scope with confirm: the canonical bare origin reaches CDP (a raw
  // URL with path/query is canonicalized), and the result echoes it.
  {
    const f = directFixture();
    const cleared = await f.handler.clear(1, { origin: 'https://app.example.test/some/path?token=secret', confirm: true });
    assert.deepEqual(f.calls.sendCommand[0], {
      tabId: 1,
      method: 'Storage.clearDataForOrigin',
      params: { origin: 'https://app.example.test', storageTypes: 'cookies' },
    });
    assert.deepEqual(cleared, { tab_id: 1, origin: 'https://app.example.test', cleared: true });
  }
  // Domain scope with confirm: both schemes are attempted; a failing scheme is
  // swallowed by the per-call catch and the branch still reports cleared.
  {
    const f = directFixture({
      sendCommandError: { method: 'Storage.clearDataForOrigin', message: 'synthetic scheme failure' },
    });
    const cleared = await f.handler.clear(1, { domain: 'app.example.test', confirm: true });
    assert.deepEqual(
      f.calls.sendCommand.map((call) => call.params.origin),
      ['https://app.example.test', 'http://app.example.test'],
      'both schemes are attempted even when the first fails',
    );
    assert.deepEqual(cleared, { tab_id: 1, domain: 'app.example.test', cleared: true });
  }
  // Profile-wide clear with confirm.
  {
    const f = directFixture();
    const cleared = await f.handler.clear(1, { all: true, confirm: true });
    assert.deepEqual(f.calls.sendCommand[0], { tabId: 1, method: 'Storage.clearCookies', params: {} });
    assert.deepEqual(cleared, { tab_id: 1, cleared: true, all: true });
  }
});

test('MAIN-01 real extension dispatch preserves cookies list/set/clear, SEC-13 gates, and release input', async () => {
  assert.equal(EXTENSION_ALLOWLIST.includes('cookies.mjs'), true);
  const env = await loadBackground({
    tabs: [{ id: 1, url: 'https://app.example.com/login', active: true }],
    cookieJar: 'session=real123',
  });
  await env.request('browser.select', { tab_id: 1, confirm: true });

  // List first (CDP store still empty): the SEC-12 isolated-world document.cookie
  // fallback runs and cannot be forged from the main world.
  const main = env.mainWorld(1);
  Object.defineProperty(main.document, 'cookie', { get: () => 'session=FORGED', configurable: true });
  const listed = await env.request('browser.cookies_list', { tab_id: 1, redact: false });
  const values = (listed.cookies ?? []).map((cookie) => cookie.value);
  assert.ok(values.includes('real123'), `expected the real cookie value, got ${JSON.stringify(values)}`);
  assert.ok(!values.includes('FORGED'), 'forged main-world cookie must not appear');
  const cookieCalls = env.evaluateCalls.filter((call) => String(call.expression).includes('document.cookie'));
  assert.ok(cookieCalls.length > 0, 'the document.cookie fallback ran');
  for (const call of cookieCalls) {
    assert.notEqual(call.contextId, null, 'document.cookie fallback must pass an isolated-world contextId');
    assert.equal(call.world, 'isolated');
  }

  // SEC-13 gate fires before the handler for unconfirmed writes.
  await assert.rejects(
    env.request('browser.cookies_set', { tab_id: 1, cookie: { name: 'c', value: 'v' } }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  await assert.rejects(
    env.request('browser.cookies_clear', { tab_id: 1, all: true }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  assert.equal(env.commands.filter((c) => c.method === 'Storage.setCookies').length, 0);
  assert.equal(env.commands.filter((c) => c.method === 'Storage.clearCookies').length, 0);

  // Confirmed set: canonical tab-origin cookie reaches CDP.
  const set = await env.request('browser.cookies_set', { tab_id: 1, cookie: { name: 'c', value: 'v' }, confirm: true });
  assert.deepEqual(set, { tab_id: 1, set: true, name: 'c', domain: 'app.example.com', path: '/' });
  const setCommands = env.commands.filter((c) => c.method === 'Storage.setCookies');
  assert.equal(setCommands.length, 1);
  assert.deepEqual(setCommands[0].params.cookies, [{ name: 'c', value: 'v', url: 'https://app.example.com' }]);

  // 3C-4 fix: once the CDP store holds cookies, list surfaces them (the
  // document.cookie fallback no longer runs while the CDP list is non-empty).
  const afterSet = await env.request('browser.cookies_list', { tab_id: 1, redact: false });
  assert.ok(
    afterSet.cookies.some((cookie) => cookie.name === 'c' && cookie.value === 'v'),
    `the set cookie is listed from the CDP store, got ${JSON.stringify(afterSet.cookies)}`,
  );

  // Confirmed clears: canonical origin, domain (both schemes), and profile-wide.
  const clearedOrigin = await env.request('browser.cookies_clear', {
    tab_id: 1,
    origin: 'https://app.example.com/some/path?token=secret',
    confirm: true,
  });
  assert.deepEqual(clearedOrigin, { tab_id: 1, origin: 'https://app.example.com', cleared: true });
  const originCommands = env.commands.filter((c) => c.method === 'Storage.clearDataForOrigin');
  assert.equal(originCommands[0].params.origin, 'https://app.example.com');

  const clearedDomain = await env.request('browser.cookies_clear', { tab_id: 1, domain: 'app.example.com', confirm: true });
  assert.deepEqual(clearedDomain, { tab_id: 1, domain: 'app.example.com', cleared: true });

  const clearedAll = await env.request('browser.cookies_clear', { tab_id: 1, all: true, confirm: true });
  assert.deepEqual(clearedAll, { tab_id: 1, cleared: true, all: true });

  // URL-less tab: rejected before any CDP call. (Kept before the second
  // loadBackground below: each load reassigns the global chrome, so env must
  // stay the most recently loaded environment while it is driven.)
  env.state.tabs.get(1).url = '';
  env.commands.length = 0;
  await assert.rejects(env.request('browser.cookies_list', { tab_id: 1 }), /url|origin|http/i);
  const cdpCalls = env.commands.filter((c) => c.method === 'Network.getCookies' || c.method === 'Runtime.evaluate');
  assert.equal(cdpCalls.length, 0, 'no CDP call may be made for a tab without a URL');

  // 3C-4 fix: a seeded CDP-store cookie (httpOnly) is surfaced by list.
  const env3 = await loadBackground({
    tabs: [{ id: 1, url: 'https://app.example.com/', active: true }],
    cookies: [{ name: 'http_only', value: 'cdpvalue', domain: 'app.example.com', path: '/', httpOnly: true, secure: true }],
  });
  await env3.request('browser.select', { tab_id: 1, confirm: true });
  const cdpListed = await env3.request('browser.cookies_list', { tab_id: 1, redact: false });
  assert.deepEqual(cdpListed.cookies, [
    { name: 'http_only', value: 'cdpvalue', domain: 'app.example.com', path: '/', httpOnly: true, secure: true },
  ]);
  const cdpRedacted = await env3.request('browser.cookies_list', { tab_id: 1 });
  assert.equal(cdpRedacted.cookies[0].value, '[REDACTED]', 'CDP cookies are redacted by default');
});
