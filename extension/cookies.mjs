import { redactCookie } from './helpers.mjs';
import { assertCookieSetScope, assertCookieClearScope } from './cookie-policy.mjs';

/** MV3 cookie commands, composed into background.js dispatch. */
export function createCookieHandler({ getTab, sendCommand, isolatedContext, evaluateInContext } = {}) {
  for (const [name, dependency] of Object.entries({ getTab, sendCommand, isolatedContext, evaluateInContext })) {
    if (typeof dependency !== 'function') throw new TypeError(`${name} is required.`);
  }

  return {
    async list(tabId, params = {}) {
      const tab = await getTab(tabId);
      // Reject a falsy tab URL before any CDP call (a URL-less tab has no cookie
      // scope; never issue Network.getCookies/Runtime.evaluate for it).
      if (!tab.url || typeof tab.url !== 'string') throw new Error('browser.cookies_list requires a tab with a URL.');
      const cookies = await sendCommand(tabId, 'Network.getCookies', { urls: [tab.url] });
      // Network.getCookies resolves to { cookies: [...] } in Chrome; read that
      // object shape (and keep tolerating a raw array) so CDP/httpOnly cookies
      // are surfaced. Any other shape falls through to the isolated-world
      // document.cookie fallback below.
      const stored = Array.isArray(cookies)
        ? cookies
        : (Array.isArray(cookies?.cookies) ? cookies.cookies : []);
      let result = stored;
      if (stored.length === 0 && tab.url && /^https?:/i.test(tab.url)) {
        // SEC-12: read document.cookie inside the existing isolated world so a
        // monkey-patched main-world document.cookie getter cannot forge the
        // fallback. Isolated worlds share the document but have clean intrinsics.
        const contextId = await isolatedContext(tabId);
        const cookieHeader = await evaluateInContext(tabId, 'document.cookie', contextId);
        result = String(cookieHeader ?? '').split(';')
          .map((part) => part.trim())
          .filter(Boolean)
          .map((part) => {
            const index = part.indexOf('=');
            return { name: index === -1 ? part : part.slice(0, index), value: index === -1 ? '' : part.slice(index + 1), domain: new URL(tab.url).hostname, path: '/', httpOnly: false, secure: new URL(tab.url).protocol === 'https:' };
          });
      }
      const filtered = result.filter((cookie) => (
        (!params.domain || cookie.domain === params.domain)
        && (!params.path || cookie.path === params.path)
        && (!params.name || cookie.name === params.name)
      ));
      return { tab_id: tabId, cookies: (params.redact === false ? filtered : filtered.map(redactCookie)) };
    },

    async set(tabId, params = {}) {
      const tab = await getTab(tabId);
      const cookie = params.cookie ?? {};
      // SEC-11 (H2): derive the cookie target canonically from url OR domain so
      // a cross-origin cookie.url cannot bypass the domain check; send only the
      // canonical validated cookie to CDP.
      const scope = assertCookieSetScope({ tabOrigin: tab.url, cookie, confirm: params.confirm === true, surface: 'browser.cookies_set' });
      const result = await sendCommand(tabId, 'Storage.setCookies', { cookies: [scope.canonicalCookie] });
      const sentDomain = scope.canonicalCookie.domain ?? (scope.canonicalCookie.url ? new URL(scope.canonicalCookie.url).hostname : '');
      return {
        tab_id: tabId,
        set: true,
        name: String(scope.canonicalCookie.name ?? ''),
        domain: String(sentDomain ?? ''),
        path: String(scope.canonicalCookie.path ?? '/'),
        ...(result ?? {}),
      };
    },

    async clear(tabId, params = {}) {
      const tab = await getTab(tabId);
      // SEC-11/SEC-13: bind clearing to the attached tab origin. Every clear
      // requires explicit confirm:true, including same-origin, cross-origin,
      // and profile-wide scopes. Only canonical validated targets reach CDP.
      const scope = assertCookieClearScope({ tabOrigin: tab.url, params, surface: 'browser.cookies_clear' });
      if (params.origin) {
        await sendCommand(tabId, 'Storage.clearDataForOrigin', { origin: scope.canonicalOrigin, storageTypes: 'cookies' });
        return { tab_id: tabId, origin: scope.canonicalOrigin, cleared: true };
      }
      if (params.domain) {
        const domain = scope.canonicalDomain;
        for (const scheme of ['https', 'http']) {
          await sendCommand(tabId, 'Storage.clearDataForOrigin', { origin: `${scheme}://${domain}`, storageTypes: 'cookies' }).catch(() => {});
        }
        return { tab_id: tabId, domain, cleared: true };
      }
      if (params.all === true) {
        await sendCommand(tabId, 'Storage.clearCookies', {});
        return { tab_id: tabId, cleared: true, all: true };
      }
      throw new Error('browser_cookies_clear requires all: true, origin, or domain.');
    },
  };
}
