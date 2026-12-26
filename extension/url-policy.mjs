// SEC-11 URL scheme allowlist policy for extension entry points.
//
// docs/correction-plan.md SEC-11 requires replacing generic `.url()` acceptance
// with scheme allowlists for the affected bookmark/window/history (and import)
// surfaces, rejecting `javascript:`, `data:`, and other active/ambiguous
// content. Application-level rejection must not depend on Chrome version
// behavior, so the allowlist is enforced here in the extension before any
// Chrome API is called.
//
// The allowlist is HTTP/HTTPS only for these surfaces. `file:` and `about:`
// remain available to the page-navigation surface (normalizeBrowserUrl in
// helpers.mjs) but are NOT accepted for bookmark/window/history entry points,
// where an active or local-file scheme could smuggle executable or local
// content into a trusted surface.

import { normalizeHttpUrl } from './helpers.mjs';

// Surfaces that must accept HTTP/HTTPS only.
export const HTTP_ONLY_SURFACES = Object.freeze([
  'browser.bookmarks_create',
  'browser.windows_open',
  'browser.history_add',
  'browser.history_delete',
]);

/**
 * Normalize and validate a URL for an HTTP/HTTPS-only surface.
 * Throws a TypeError for non-http(s) schemes (javascript:, data:, file:,
 * chrome:, about:, blob:, filesystem:, ...), credentials, or missing host.
 * Returns the normalized URL string on success.
 */
export function assertHttpOnlyUrl(value, { surface = 'url' } = {}) {
  let normalized;
  try {
    normalized = normalizeHttpUrl(value);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new TypeError(`${surface} only allows http and https URLs (${message})`);
  }
  return normalized;
}

/**
 * Validate an optional URL for a surface. When the value is undefined/null/empty
 * it returns undefined (the caller applies its default, e.g. about:blank for a
 * new window). Otherwise it enforces the HTTP/HTTPS allowlist.
 */
export function assertOptionalHttpOnlyUrl(value, { surface = 'url' } = {}) {
  if (value === undefined || value === null || String(value).trim() === '') return undefined;
  return assertHttpOnlyUrl(value, { surface });
}

/**
 * Return the normalized origin string for an http(s) URL, or null when the URL
 * is not http(s). Used to bind cookie/storage operations to the attached tab.
 */
export function httpOriginOf(value) {
  try {
    const url = new URL(String(value));
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * Compare two origins for equality, tolerating a missing port default.
 * Returns true only when scheme, host, and effective port all match.
 */
export function sameOrigin(a, b) {
  const originA = httpOriginOf(a);
  const originB = httpOriginOf(b);
  if (!originA || !originB) return false;
  return originA === originB;
}

/**
 * Return the canonical lowercase hostname for an http(s) origin/URL, or null.
 */
export function hostOf(value) {
  try {
    const url = new URL(String(value));
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Canonicalize a cookie domain to a bare lowercase host (strip leading/trailing
 * dots). Returns null when the result is not a plausible host name.
 */
export function canonicalCookieHost(cookieDomain) {
  const host = String(cookieDomain ?? '').toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '');
  if (!host || host.length > 255 || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host) || host.includes('..')) return null;
  return host;
}

/**
 * Strict cookie-domain match: the cookie host must EQUAL the tab host
 * (canonicalized). Parent domains (`.example.com` from `app.example.com`),
 * subdomains, and unrelated hosts are NOT a match — they are broader or
 * different scope and must be confirm-gated by the caller. This replaces the
 * earlier parent-permissive suffix match flagged in adversarial review.
 */
export function domainMatchesOrigin(cookieDomain, origin) {
  const originHost = hostOf(origin);
  const domain = canonicalCookieHost(cookieDomain);
  if (!originHost || !domain) return false;
  return originHost === domain;
}
