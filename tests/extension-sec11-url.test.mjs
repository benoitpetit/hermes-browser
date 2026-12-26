import test from 'node:test';
import assert from 'node:assert/strict';

import {
  HTTP_ONLY_SURFACES,
  assertHttpOnlyUrl,
  assertOptionalHttpOnlyUrl,
  httpOriginOf,
  sameOrigin,
  domainMatchesOrigin,
} from '../extension/url-policy.mjs';

test('SEC-11 bookmark/window/history surfaces are HTTP/HTTPS only', () => {
  for (const surface of HTTP_ONLY_SURFACES) {
    assert.equal(typeof surface, 'string');
  }
  assert.deepEqual([...HTTP_ONLY_SURFACES].sort(), [
    'browser.bookmarks_create',
    'browser.history_add',
    'browser.history_delete',
    'browser.windows_open',
  ]);
});

test('SEC-11 allowlist accepts http and https and normalizes bare hosts', () => {
  assert.equal(assertHttpOnlyUrl('https://example.com/path', { surface: 'browser.bookmarks_create' }), 'https://example.com/path');
  assert.equal(assertHttpOnlyUrl('http://127.0.0.1:8080/x'), 'http://127.0.0.1:8080/x');
  assert.equal(assertHttpOnlyUrl('example.com'), 'https://example.com/');
});

test('SEC-11 allowlist rejects active and ambiguous schemes', () => {
  for (const bad of ['javascript:alert(1)', 'data:text/html,<h1>x</h1>', 'file:///etc/passwd', 'chrome://settings', 'about:blank', 'blob:https://example.com/id', 'filesystem:https://example.com/t', 'vbscript:msgbox(1)', 'JaVaScRiPt:alert(1)']) {
    assert.throws(() => assertHttpOnlyUrl(bad, { surface: 'browser.windows_open' }), /http and https/i, `should reject ${bad}`);
  }
});

test('SEC-11 allowlist rejects credentials and missing hosts', () => {
  assert.throws(() => assertHttpOnlyUrl('https://user:pass@example.com/'), /http and https|credentials/i);
  assert.throws(() => assertHttpOnlyUrl('https://'), /http and https|invalid/i);
});

test('SEC-11 optional URL allows an omitted value but still filters schemes', () => {
  assert.equal(assertOptionalHttpOnlyUrl(undefined, { surface: 'browser.windows_open' }), undefined);
  assert.equal(assertOptionalHttpOnlyUrl('', { surface: 'browser.windows_open' }), undefined);
  assert.equal(assertOptionalHttpOnlyUrl('https://ok.test/', { surface: 'browser.windows_open' }), 'https://ok.test/');
  assert.throws(() => assertOptionalHttpOnlyUrl('data:text/html,x', { surface: 'browser.windows_open' }), /http and https/i);
});

test('SEC-11 origin helpers identify http(s) origins only', () => {
  assert.equal(httpOriginOf('https://example.com:443/a'), 'https://example.com');
  assert.equal(httpOriginOf('http://example.com:8080/a'), 'http://example.com:8080');
  assert.equal(httpOriginOf('file:///etc/passwd'), null);
  assert.equal(httpOriginOf('javascript:alert(1)'), null);
  assert.equal(sameOrigin('https://example.com/a', 'https://example.com/b'), true);
  assert.equal(sameOrigin('https://example.com/a', 'http://example.com/a'), false);
  assert.equal(sameOrigin('https://example.com/a', 'https://other.com/a'), false);
});

test('SEC-11 domain matching is strict exact-host (not parent-permissive)', () => {
  assert.equal(domainMatchesOrigin('example.com', 'https://example.com/'), true);
  assert.equal(domainMatchesOrigin('.example.com', 'https://example.com/'), true, 'leading dot canonicalized for the exact host');
  assert.equal(domainMatchesOrigin('.example.com', 'https://sub.example.com/'), false, 'parent domain is broader than the tab host');
  assert.equal(domainMatchesOrigin('sub.example.com', 'https://example.com/'), false, 'subdomain is a different host');
  assert.equal(domainMatchesOrigin('other.com', 'https://example.com/'), false);
  assert.equal(domainMatchesOrigin('', 'https://example.com/'), false);
  assert.equal(domainMatchesOrigin('bad..host', 'https://example.com/'), false);
});
