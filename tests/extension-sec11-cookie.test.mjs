import test from 'node:test';
import assert from 'node:assert/strict';

import {
  assertCookieSetScope,
  assertCookieClearScope,
  assertStorageOriginScope,
  deriveCookieTarget,
} from '../extension/cookie-policy.mjs';

const TAB = 'https://app.example.com';

test('SEC-11/SEC-13 cookie set on the tab origin still requires confirmation', () => {
  assert.throws(
    () => assertCookieSetScope({ tabOrigin: TAB, cookie: { name: 'a', domain: 'app.example.com' } }),
    /every cookie set.*same-origin/i,
  );
  const sameHost = assertCookieSetScope({ tabOrigin: TAB, cookie: { name: 'a', domain: 'app.example.com' }, confirm: true });
  assert.equal(sameHost.crossOrigin, false);
  const noDomain = assertCookieSetScope({ tabOrigin: TAB, cookie: { name: 'a' }, confirm: true });
  assert.equal(noDomain.scope, 'tab-origin');
  const sameOriginUrl = assertCookieSetScope({ tabOrigin: TAB, cookie: { name: 'a', url: 'https://app.example.com/x' }, confirm: true });
  assert.equal(sameOriginUrl.crossOrigin, false);
});

test('SEC-11 parent/broader cookie domain is cross-origin and requires confirm (strict, not parent-permissive)', () => {
  // Tab is app.example.com; a parent-domain cookie (.example.com) is broader
  // than the tab host and must be confirm-gated.
  assert.throws(
    () => assertCookieSetScope({ tabOrigin: TAB, cookie: { name: 'a', domain: '.example.com' } }),
    /cross-origin.*confirm: true/i,
  );
  const confirmed = assertCookieSetScope({ tabOrigin: TAB, cookie: { name: 'a', domain: '.example.com' }, confirm: true });
  assert.equal(confirmed.crossOrigin, true);
});

test('SEC-11 cross-origin cookie set requires confirm: true (domain and url)', () => {
  assert.throws(
    () => assertCookieSetScope({ tabOrigin: TAB, cookie: { name: 'a', domain: 'evil.test' } }),
    /cross-origin.*confirm: true/i,
  );
  // H2: a cross-origin cookie.url (no domain) must not bypass the check.
  assert.throws(
    () => assertCookieSetScope({ tabOrigin: TAB, cookie: { name: 'a', url: 'https://evil.test/' } }),
    /cross-origin.*confirm: true/i,
  );
  const confirmed = assertCookieSetScope({ tabOrigin: TAB, cookie: { name: 'a', domain: 'evil.test' }, confirm: true });
  assert.equal(confirmed.crossOrigin, true);
  assert.equal(confirmed.confirmed, true);
});

test('SEC-11 deriveCookieTarget canonicalizes url/domain and rejects bad targets', () => {
  assert.deepEqual(deriveCookieTarget({ url: 'https://App.Example.com:443/x' }).origin, 'https://app.example.com');
  assert.equal(deriveCookieTarget({ domain: '.Example.COM' }).canonicalDomain, 'example.com');
  assert.equal(deriveCookieTarget({}).kind, 'tab');
  assert.throws(() => deriveCookieTarget({ url: 'javascript:alert(1)' }), /http\(s\)/i);
  assert.throws(() => deriveCookieTarget({ url: 'https://user:pass@example.com/' }), /credentials/i);
  assert.throws(() => deriveCookieTarget({ domain: 'bad..host' }), /valid host/i);
});

test('SEC-11 cookie set requires an http(s) tab origin', () => {
  assert.throws(() => assertCookieSetScope({ tabOrigin: 'file:///tmp/x', cookie: { name: 'a' } }), /http\(s\) origin/i);
  assert.throws(() => assertCookieSetScope({ tabOrigin: 'about:blank', cookie: { name: 'a' } }), /http\(s\) origin/i);
});

test('SEC-11/SEC-13 cookie clear on the tab origin still requires confirmation', () => {
  assert.throws(
    () => assertCookieClearScope({ tabOrigin: TAB, params: { origin: 'https://app.example.com' } }),
    /every cookie clear.*same-origin/i,
  );
  const byOrigin = assertCookieClearScope({ tabOrigin: TAB, params: { origin: 'https://app.example.com', confirm: true } });
  assert.equal(byOrigin.crossOrigin, false);
  const byDomain = assertCookieClearScope({ tabOrigin: TAB, params: { domain: 'app.example.com', confirm: true } });
  assert.equal(byDomain.crossOrigin, false);
});

test('SEC-11 cross-origin cookie clear requires confirm: true', () => {
  assert.throws(
    () => assertCookieClearScope({ tabOrigin: TAB, params: { origin: 'https://evil.test' } }),
    /cross-origin.*confirm: true/i,
  );
  assert.throws(
    () => assertCookieClearScope({ tabOrigin: TAB, params: { domain: 'evil.test' } }),
    /cross-origin.*confirm: true/i,
  );
  const confirmed = assertCookieClearScope({ tabOrigin: TAB, params: { origin: 'https://evil.test', confirm: true } });
  assert.equal(confirmed.confirmed, true);
});

test('SEC-11 profile-wide cookie clear always requires confirm: true', () => {
  assert.throws(() => assertCookieClearScope({ tabOrigin: TAB, params: { all: true } }), /profile-wide.*confirm: true/i);
  const confirmed = assertCookieClearScope({ tabOrigin: TAB, params: { all: true, confirm: true } });
  assert.equal(confirmed.scope, 'profile-wide');
  assert.equal(confirmed.confirmed, true);
});

test('SEC-11 cookie clear rejects a missing scope and non-http origin', () => {
  assert.throws(() => assertCookieClearScope({ tabOrigin: TAB, params: {} }), /all: true, origin, or domain/i);
  assert.throws(() => assertCookieClearScope({ tabOrigin: TAB, params: { origin: 'file:///etc' } }), /http\(s\) origin/i);
});

test('SEC-11 storage KV is bound to the attached tab origin', () => {
  assert.equal(assertStorageOriginScope({ tabOrigin: TAB, params: {} }), 'https://app.example.com');
  assert.equal(assertStorageOriginScope({ tabOrigin: TAB, params: { origin: 'https://app.example.com' } }), 'https://app.example.com');
});

test('SEC-11 cross-origin storage operation is rejected (bound to the tab isolated world)', () => {
  // Storage KV evaluates inside the attached tab's isolated world, so it can
  // only ever touch that origin; cross-origin is unfulfillable and rejected
  // outright (not merely confirm-gated like cookie set/clear).
  assert.throws(
    () => assertStorageOriginScope({ tabOrigin: TAB, params: { origin: 'https://evil.test' } }),
    /does not match the attached tab origin/i,
  );
  assert.throws(
    () => assertStorageOriginScope({ tabOrigin: TAB, params: { origin: 'https://evil.test', confirm: true } }),
    /does not match the attached tab origin/i,
  );
});

test('SEC-11 storage KV rejects a non-http(s) tab origin', () => {
  assert.throws(() => assertStorageOriginScope({ tabOrigin: 'file:///tmp/x', params: {} }), /http\(s\) origin/i);
});
