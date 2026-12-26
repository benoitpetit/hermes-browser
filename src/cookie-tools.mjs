import { z } from 'zod';
import { assertCookieClearScope, assertCookieSetScope } from '../extension/cookie-policy.mjs';
import { httpOnlyUrl } from './http-only-url.mjs';

/** Ordered cookie definitions composed into the 107-tool registry. */
export function createCookieToolDefinitions({ base, readOnly, browserAction, destructiveAction, broker, fetchTabInventory, resolveAttachedOperationTab }) {
  return [
    ['browser_cookies_list', {
      description: 'Lists cookies visible to the tab, optionally filtered by domain, path, or name. Cookie values are redacted by default; set redact:false to receive them (treat the result as secret).',
      annotations: readOnly,
      inputSchema: {
        ...base,
        domain: z.string().max(255).optional(),
        path: z.string().max(255).optional(),
        name: z.string().max(255).optional(),
        redact: z.boolean().optional().default(true),
      },
      handler: async (args) => broker.request('browser.cookies_list', { ...args, redact: args.redact ?? true }),
    }],
    ['browser_cookies_set', {
      description: 'Sets one cookie bound to the attached tab origin or an explicitly confirmed cross-origin target. Every cookie set, including same-origin, requires confirm:true and supports dry_run. Cookie values are sensitive; prefer setting a test cookie and clearing it after use. Requires an explicitly attached tab (browser_select_tab with confirm: true).',
      annotations: browserAction,
      inputSchema: {
        ...base,
        cookie: z.object({
          name: z.string().min(1).max(255),
          value: z.string().max(4000).optional(),
          domain: z.string().max(255).optional(),
          path: z.string().max(255).optional(),
          secure: z.boolean().optional(),
          httpOnly: z.boolean().optional(),
          sameSite: z.enum(['Strict', 'Lax', 'None', 'unspecified']).optional(),
          expires: z.number().optional(),
          sameParty: z.boolean().optional(),
          sourceScheme: z.enum(['https', 'http']).optional(),
          sourcePort: z.number().int().min(1).max(65535).optional(),
        }),
        confirm: z.literal(true).optional().describe('Required for every cookie set, including same-origin and cross-origin scopes.'),
      },
      handler: async (args) => {
        const { tab_id, cookie, confirm } = args ?? {};
        const inventory = await fetchTabInventory();
        // SEC-09: the tab must be explicitly attached; no auto-select fallback.
        const { tabId, tab } = await resolveAttachedOperationTab('browser.cookies_set', { tab_id }, inventory);
        // SEC-11: bind the cookie write to the attached tab origin (mirrors
        // extension/cookie-policy.mjs; the extension re-enforces authoritatively).
        if (tab) {
          assertCookieSetScope({ tabOrigin: tab.url, cookie: cookie ?? {}, confirm: confirm === true, surface: 'browser.cookies_set' });
        }
        return broker.request('browser.cookies_set', {
          tab_id: tabId ?? undefined,
          cookie,
          ...(confirm === true ? { confirm: true } : {}),
        });
      },
    }],
    ['browser_cookies_clear', {
      description: 'Clears cookies for the attached tab origin (origin/domain scope), a confirmed cross-origin scope, or all profile cookies (all: true). Every clear, including same-origin, requires confirm:true and supports dry_run. This is destructive and requires an explicitly attached tab (browser_select_tab with confirm: true).',
      annotations: destructiveAction,
      inputSchema: {
        ...base,
        all: z.literal(true).optional(),
        origin: httpOnlyUrl('browser_cookies_clear origin').optional(),
        domain: z.string().min(1).max(255).optional(),
        confirm: z.literal(true).optional().describe('Required for every cookie clear, including same-origin, cross-origin, and profile-wide scopes.'),
      },
      handler: async (args) => {
        const inventory = await fetchTabInventory();
        const { tabId, tab } = await resolveAttachedOperationTab('browser.cookies_clear', { tab_id: args?.tab_id }, inventory);
        // SEC-11: bind clearing to the attached tab origin; cross-origin scopes
        // and profile-wide all: true require explicit confirm: true.
        if (tab) {
          assertCookieClearScope({
            tabOrigin: tab.url,
            params: { all: args.all, origin: args.origin, domain: args.domain, confirm: args.confirm === true },
            surface: 'browser.cookies_clear',
          });
        } else if (args.all === true) {
          // Profile-wide clear never needs a tab origin, but always needs confirm.
          assertCookieClearScope({ tabOrigin: null, params: { all: true, confirm: args.confirm === true }, surface: 'browser.cookies_clear' });
        }
        return broker.request('browser.cookies_clear', {
          tab_id: tabId ?? undefined,
          all: args.all,
          origin: args.origin,
          domain: args.domain,
          ...(args.confirm === true ? { confirm: true } : {}),
        });
      },
    }],
  ];
}
