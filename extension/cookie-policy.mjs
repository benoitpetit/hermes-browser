// SEC-11 cookie and storage origin-binding policy.
//
// docs/correction-plan.md SEC-11 and docs/migration-v3.md require cookie
// set/clear and storage operations to be bound to the attached tab's origin.
// Every cookie set/clear is a write and requires explicit `confirm: true`,
// including same-origin operations; cross-origin and profile-wide scopes keep
// their additional origin validation. This is enforced here in the extension
// (application level) so rejection does not depend on Chrome version behavior.
//
// Adversarial-review hardening (H2): the cookie's target is derived CANONICALLY
// from `cookie.url` OR `cookie.domain` (CDP Storage.setCookies accepts either),
// so a cross-origin `cookie.url` can no longer bypass the domain check. Domain
// matching is strict exact-host (not parent-permissive) and scheme-aware, and
// the value handed to CDP is the canonical validated form, never a raw
// unvalidated origin/URL.
//
// This module is pure and behavioral-tested by tests/extension-sec11-cookie.test.mjs
// and tests/extension-sec11-cookie-hardening.test.mjs; extension/background.js
// calls it from the browser.cookies_set, browser.cookies_clear, and
// browser.storage_kv handlers.

import { canonicalCookieHost, domainMatchesOrigin, hostOf, httpOriginOf, sameOrigin } from './url-policy.mjs';

const COOKIE_CLEAR = 'browser.cookies_clear';
const COOKIE_SET = 'browser.cookies_set';
const STORAGE_KV = 'browser.storage_kv';

function requireTabOrigin(tabOrigin, surface) {
  const origin = httpOriginOf(tabOrigin);
  if (!origin) {
    throw new Error(`${surface} requires an attached tab on an http(s) origin.`);
  }
  return origin;
}

/**
 * Canonically derive a cookie's target from `cookie.url` or `cookie.domain`.
 * Returns { kind: 'url'|'domain'|'tab', origin?, host?, scheme?, canonicalUrl?, canonicalDomain? }.
 * Throws on malformed or non-http(s) targets. `kind:'tab'` means no explicit
 * target was given, so the cookie binds to the attached tab origin.
 */
export function deriveCookieTarget(cookie = {}) {
  if (cookie.url != null && String(cookie.url).trim() !== '') {
    let url;
    try {
      url = new URL(String(cookie.url));
    } catch {
      throw new Error('browser.cookies_set cookie.url is not a valid URL.');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('browser.cookies_set cookie.url must be an http(s) URL.');
    }
    if (url.username || url.password) {
      throw new Error('browser.cookies_set cookie.url must not contain credentials.');
    }
    return { kind: 'url', origin: url.origin, host: url.hostname.toLowerCase(), scheme: url.protocol.slice(0, -1), canonicalUrl: url.toString() };
  }
  if (cookie.domain != null && String(cookie.domain).trim() !== '') {
    const host = canonicalCookieHost(cookie.domain);
    if (!host) throw new Error('browser.cookies_set cookie.domain is not a valid host.');
    return { kind: 'domain', host, scheme: cookie.secure === true ? 'https' : null, canonicalDomain: host };
  }
  return { kind: 'tab' };
}

/**
 * Validate a cookie set against the attached tab origin and return the
 * canonical cookie to send to CDP.
 * - Every set write requires `confirm: true`, including same-origin writes.
 * - No explicit url/domain binds to the tab origin; an exact same-origin URL
 *   or domain remains bound to that origin after confirmation.
 * - Broader, narrower, different-host, different-scheme, and insecure-tab
 *   secure-cookie targets are classified as cross-origin and still require
 *   the same explicit confirmation plus origin validation.
 * Returns { scope, origin, crossOrigin, confirmed?, canonicalCookie }.
 */
export function assertCookieSetScope({ tabOrigin, cookie = {}, confirm = false, surface = COOKIE_SET } = {}) {
  const origin = requireTabOrigin(tabOrigin, surface);
  const tabHost = hostOf(origin);
  const tabScheme = new URL(origin).protocol.slice(0, -1);
  const target = deriveCookieTarget(cookie);

  let crossOrigin = false;
  let reason = '';
  if (target.kind === 'url') {
    if (target.origin !== origin) { crossOrigin = true; reason = `url origin ${target.origin}`; }
  } else if (target.kind === 'domain') {
    if (target.host !== tabHost) { crossOrigin = true; reason = `domain ${target.host}`; }
    else if (target.scheme === 'https' && tabScheme !== 'https') { crossOrigin = true; reason = 'a secure cookie on a non-https tab'; }
  }

  if (crossOrigin && confirm !== true) {
    throw new Error(`${surface} cookie ${reason} is cross-origin for the attached tab origin ${origin}; cross-origin cookie writes require confirm: true.`);
  }
  if (confirm !== true) {
    throw new Error(`${surface} requires confirm: true for every cookie set, including same-origin writes.`);
  }

  // Canonical cookie for CDP: validated url/domain only, never a raw unvalidated
  // origin. url-based cookies drop domain/path (CDP derives them from url);
  // domain-based cookies carry the canonical host; tab-bound cookies get the
  // tab origin as an explicit url so CDP always has a validated target.
  let canonicalCookie;
  if (target.kind === 'url') {
    const { domain, path, ...rest } = cookie;
    canonicalCookie = { ...rest, url: target.canonicalUrl };
  } else if (target.kind === 'domain') {
    canonicalCookie = { ...cookie, domain: target.canonicalDomain };
    if (cookie.url != null) delete canonicalCookie.url;
  } else {
    canonicalCookie = { ...cookie, url: origin };
    if (cookie.domain != null) delete canonicalCookie.domain;
  }

  return { scope: crossOrigin ? 'cross-origin' : 'tab-origin', origin, crossOrigin, confirmed: crossOrigin ? true : undefined, target, canonicalCookie };
}

/**
 * Validate a cookie clear against the attached tab origin and return the
 * canonical scope to send to CDP.
 * - Every clear requires `confirm: true`, including same-origin scopes.
 * - `origin` / `domain` scopes exactly matching the attached tab origin stay
 *   bound to that tab after confirmation.
 * - Cross-origin and profile-wide (`all: true`) scopes require the same
 *   confirmation; profile-wide clearing needs no tab origin.
 * Returns { scope, crossOrigin, confirmed?, canonicalOrigin?, canonicalDomain? }.
 */
export function assertCookieClearScope({ tabOrigin, params = {}, surface = COOKIE_CLEAR } = {}) {
  const confirm = params.confirm === true;

  if (params.all === true) {
    if (!confirm) {
      throw new Error(`${surface} profile-wide clear (all: true) is destructive and requires confirm: true.`);
    }
    return { scope: 'profile-wide', crossOrigin: true, confirmed: true };
  }

  const origin = requireTabOrigin(tabOrigin, surface);

  if (params.origin) {
    const targetOrigin = httpOriginOf(params.origin);
    if (!targetOrigin) {
      throw new Error(`${surface} origin must be an http(s) origin.`);
    }
    if (!sameOrigin(targetOrigin, origin)) {
      if (!confirm) {
        throw new Error(`${surface} origin ${targetOrigin} is cross-origin for the attached tab origin ${origin}; cross-origin clearing requires confirm: true.`);
      }
      return { scope: 'cross-origin', origin, crossOrigin: true, confirmed: true, canonicalOrigin: targetOrigin };
    }
    if (!confirm) {
      throw new Error(`${surface} requires confirm: true for every cookie clear, including same-origin scopes.`);
    }
    return { scope: 'tab-origin', origin, crossOrigin: false, canonicalOrigin: targetOrigin };
  }

  if (params.domain) {
    const host = canonicalCookieHost(params.domain);
    if (!host) throw new Error(`${surface} domain is not a valid host.`);
    if (!domainMatchesOrigin(host, origin)) {
      if (!confirm) {
        throw new Error(`${surface} domain ${host} is cross-origin for the attached tab origin ${origin}; cross-origin clearing requires confirm: true.`);
      }
      return { scope: 'cross-origin', origin, crossOrigin: true, confirmed: true, canonicalDomain: host };
    }
    if (!confirm) {
      throw new Error(`${surface} requires confirm: true for every cookie clear, including same-origin scopes.`);
    }
    return { scope: 'tab-origin', origin, crossOrigin: false, canonicalDomain: host };
  }

  throw new Error(`${surface} requires all: true, origin, or domain.`);
}

/**
 * Validate a storage KV operation against the attached tab origin.
 * - The tab must be on an http(s) origin.
 * - An explicit `params.origin` must equal the tab origin.
 *
 * Storage KV evaluates inside the attached tab's own isolated world
 * (extension/background.js browser.storage_kv), so it can only ever read or
 * write THAT origin's storage. Unlike cookie set/clear (which use the CDP
 * Storage domain and can target other origins), a cross-origin storage KV
 * request is unfulfillable through this tab and is therefore rejected outright
 * rather than merely confirm-gated. This is the "bound to the attached tab
 * origin" rule from docs/migration-v3.md SEC-11.
 * Returns the bound tab origin string.
 */
export function assertStorageOriginScope({ tabOrigin, params = {}, surface = STORAGE_KV } = {}) {
  const origin = requireTabOrigin(tabOrigin, surface);
  if (params.origin) {
    const requested = httpOriginOf(params.origin);
    if (!requested) {
      throw new Error(`${surface} origin must be an http(s) origin.`);
    }
    if (requested !== origin) {
      throw new Error(`${surface} origin ${requested} does not match the attached tab origin ${origin}. Storage KV runs inside the attached tab's isolated world and can only access that origin.`);
    }
  }
  return origin;
}
