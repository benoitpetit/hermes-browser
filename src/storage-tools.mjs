import { z } from 'zod';
import { assertStorageOriginScope } from '../extension/cookie-policy.mjs';
import { assertStorageKvConfirmed } from '../extension/storage-kv.mjs';
import { httpOnlyUrl } from './http-only-url.mjs';

/** Ordered storage definition composed into the 107-tool registry. */
export function createStorageToolDefinitions({
  base,
  destructiveAction,
  broker,
  fetchTabInventory,
  resolveAttachedOperationTab,
  findSelectedAttachedTab,
  requireTargetId,
  resolveRemoteOrThrow,
  remoteCdpOptions,
  openSession,
  callCdp,
}) {
  return [
    ['browser_storage', {
      description: 'Inspects or edits browser storage for a tab origin. Actions: quota, caches, service_workers, clear, and keys/get/set/delete for local_storage, session_storage, or indexeddb. Quota, KV keys/get, cache listing, and service-worker listing are read-only and ungated. KV set/delete, clear, cache eviction, and service-worker update/unregister/skip_waiting require confirm:true and support dry_run. KV values are redacted by default when sensitive; redact:false returns exact values (treat them as secret). KV and page controls require an explicitly attached tab; KV is bound to the attached tab origin and cross-origin KV is rejected. Quota/clear use the ephemeral authenticating CDP broker (launch Chrome with browser_launch).',
      annotations: destructiveAction,
      inputSchema: {
        ...base,
        action: z.enum(['quota', 'caches', 'service_workers', 'clear', 'keys', 'get', 'set', 'delete']).optional().default('quota'),
        origin: httpOnlyUrl('browser_storage origin').optional(),
        storage: z.enum(['local_storage', 'session_storage', 'indexeddb']).optional().default('local_storage'),
        store: z.string().min(1).max(200).optional(),
        key: z.string().min(1).max(2000).optional(),
        value: z.string().max(200000).optional(),
        storage_types: z.enum(['all', 'cookies', 'file_systems', 'indexeddb', 'local_storage', 'shader_cache', 'websql', 'service_workers', 'cache_storage']).optional().default('all'),
        confirm: z.literal(true).optional(),
        limit: z.number().int().min(1).max(1000).optional().default(100),
        max_chars: z.number().int().min(1).max(200000).optional().default(20000),
        redact: z.boolean().optional().default(true),
        sw_action: z.enum(['list', 'update', 'unregister', 'skip_waiting']).optional().default('list'),
        scope_url: httpOnlyUrl('browser_storage scope_url').optional(),
        evict: z.boolean().optional().default(false),
        cache_name: z.string().min(1).max(500).optional(),
        all: z.literal(true).optional(),
      },
      handler: async (args, context) => {
        const signal = context?.signal ?? null;
        const dryRunSupported = ['clear', 'set', 'delete'].includes(args.action)
          || (args.action === 'caches' && args.evict === true)
          || (args.action === 'service_workers' && ['update', 'unregister', 'skip_waiting'].includes(args.sw_action));
        if (args.dry_run && !dryRunSupported) {
          throw new Error('browser_storage dry_run supports clear/set/delete, cache eviction, or SW update/unregister/skip_waiting only.');
        }
        if (['keys', 'get', 'set', 'delete'].includes(args.action)) {
          assertStorageKvConfirmed(args.action, args.confirm);
          if (!Number.isInteger(args.tab_id) || args.tab_id < 1) throw new Error('browser_storage KV actions require tab_id.');
          // SEC-09 + SEC-11: the KV tab must be explicitly attached, and storage
          // KV is bound to the attached tab origin — cross-origin KV is rejected
          // outright (it runs inside the tab's own isolated world).
          const inventory = await fetchTabInventory();
          const { tab } = await resolveAttachedOperationTab('browser.storage_kv', { tab_id: args.tab_id }, inventory);
          if (tab) {
            assertStorageOriginScope({ tabOrigin: tab.url, params: { origin: args.origin }, surface: 'browser.storage_kv' });
          }
          return broker.request('browser.storage_kv', {
            tab_id: args.tab_id,
            action: args.action,
            storage: args.storage,
            store: args.store,
            key: args.key,
            value: args.value,
            limit: args.limit,
            max_chars: args.max_chars,
            redact: args.redact ?? true,
            confirm: args.confirm,
            ...(args.origin ? { origin: args.origin } : {}),
          });
        }
        const inventory = await fetchTabInventory();
        // SEC-09: an explicit tab_id must be attached; without one, only the
        // selected ATTACHED tab may drive the operation (never tabs[0] guessing).
        // Browser-level CDP paths with an explicit origin remain tab-free.
        let tab = null;
        if (Number.isInteger(args.tab_id)) {
          const resolved = await resolveAttachedOperationTab('browser.storage', args, inventory);
          if (!resolved.unverifiable) {
            tab = resolved.tab;
            if (!tab) throw new Error('Tab not found. Call browser_tabs and choose a current tab_id.');
          }
        } else {
          tab = findSelectedAttachedTab(inventory);
        }
        const origin = args.origin ?? (tab?.url && /^https?:/i.test(tab.url) ? new URL(tab.url).origin : null);
        if (args.action === 'clear') {
          if (args.confirm !== true) throw new Error('browser_storage action clear is destructive and requires confirm: true.');
          if (!origin) throw new Error('browser_storage clear requires origin or a tab on an http(s) origin.');
          if (tab) {
            const targetId = requireTargetId(tab, 'browser_storage');
            const remote = await resolveRemoteOrThrow(signal);
            const session = await openSession({ targetId, config: remote, signal: context?.signal ?? null });
            try {
              await session.send('Storage.clearDataForOrigin', { origin, storageTypes: args.storage_types }, { signal });
            } finally {
              session.close();
            }
          } else {
            await callCdp('Storage.clearDataForOrigin', { origin, storageTypes: args.storage_types }, await remoteCdpOptions(signal));
          }
          return { origin, cleared: true, storage_types: args.storage_types };
        }
        if (!origin) throw new Error('browser_storage requires origin or a tab on an http(s) origin.');
        if (args.action === 'service_workers') {
          if (!tab) throw new Error('browser_storage service_workers requires a tab.');
          const action = args.sw_action ?? 'list';
          const scopeUrl = args.scope_url ?? args.origin ?? null;
          if (action !== 'list') {
            if (action !== 'update' && args.confirm !== true) {
              throw new Error('browser_storage SW unregister/skip_waiting is destructive and requires confirm: true.');
            }
            if (!scopeUrl) throw new Error('browser_storage service_workers control requires scope_url.');
          }
          const script = `(async () => {
            const registrations = await navigator.serviceWorker.getRegistrations();
            const origin = ${JSON.stringify(origin)};
            const scope = ${JSON.stringify(scopeUrl)};
            const action = ${JSON.stringify(action)};
            const scoped = registrations.filter((registration) => {
              let scopeOrigin;
              try { scopeOrigin = new URL(registration.scope).origin; } catch { return false; }
              if (action === 'list') return scopeOrigin === origin;
              return scope ? registration.scope === scope : scopeOrigin === origin;
            });
            if (action === 'list') {
              return {
                registrations: scoped.slice(0, ${Number.isFinite(args.limit) ? args.limit : 100}).map((registration) => ({
                  scope: registration.scope,
                  script_url: registration.active?.scriptURL ?? registration.installing?.scriptURL ?? registration.waiting?.scriptURL ?? null,
                  state: registration.active ? 'activated' : registration.installing ? 'installing' : registration.waiting ? 'waiting' : 'redundant',
                  update_via_cache: registration.updateViaCache ?? null,
                  has_active: Boolean(registration.active),
                  has_waiting: Boolean(registration.waiting),
                  has_installing: Boolean(registration.installing),
                })),
              };
            }
            const registration = scoped.find((item) => item.scope === scope) ?? scoped[0];
            if (!registration) throw new Error('No service worker registration matched the requested scope/origin.');
            if (action === 'update') {
              await registration.update();
              return { ok: true, action: 'update', scope: registration.scope };
            }
            if (action === 'unregister') {
              const unregistered = await registration.unregister();
              return { ok: true, action: 'unregister', scope: registration.scope, unregistered: Boolean(unregistered) };
            }
            if (action === 'skip_waiting') {
              if (!registration.waiting) {
                return { ok: true, action: 'skip_waiting', scope: registration.scope, skipped: false, reason: 'no waiting worker' };
              }
              registration.waiting.postMessage({ type: 'SKIP_WAITING' });
              return { ok: true, action: 'skip_waiting', scope: registration.scope, skipped: true, waiting: true };
            }
            throw new Error('Unknown service worker action.');
          })()`;
          const evaluated = await broker.request('browser.evaluate', { tab_id: tab.id, script });
          const value = evaluated?.result ?? evaluated ?? {};
          if (action !== 'list') {
            return { origin, action, scope_url: scopeUrl, ok: true, ...(value && typeof value === 'object' ? value : {}) };
          }
          return { origin, service_workers: Array.isArray(value?.registrations) ? value.registrations.slice(0, args.limit) : [] };
        }
        if (args.action === 'caches') {
          if (!tab) throw new Error('browser_storage caches requires a tab.');
          const script = `(async () => {
            const names = await caches.keys();
            if (${args.evict === true}) {
              const requested = ${JSON.stringify(args.cache_name ?? null)};
              const all = ${args.all === true};
              const targets = requested ? names.filter((name) => name === requested) : (all ? names : []);
              if (!all && !requested) throw new Error('browser_storage cache eviction requires cache_name or all: true.');
              if (requested && targets.length === 0) throw new Error('Cache not found: ' + requested);
              const evicted = [];
              for (const name of targets) {
                if (await caches.delete(name)) evicted.push(name);
              }
              const remaining = (await caches.keys()).slice(0, ${Number.isFinite(args.limit) ? args.limit : 100});
              return { caches: remaining, evicted };
            }
            return { caches: names.slice(0, ${Number.isFinite(args.limit) ? args.limit : 100}) };
          })()`;
          const evaluated = await broker.request('browser.evaluate', { tab_id: tab.id, script });
          const value = evaluated?.result ?? evaluated ?? {};
          if (args.evict === true) {
            if (!Array.isArray(value?.evicted) || value.evicted.length === 0) throw new Error('No cache matched the eviction request.');
            return { origin, evicted: value.evicted, remaining: value.caches ?? [] };
          }
          return { origin, caches: Array.isArray(value?.caches) ? value.caches : [] };
        }
        if (tab) {
          const targetId = requireTargetId(tab, 'browser_storage');
          const remote = await resolveRemoteOrThrow(signal);
          const session = await openSession({ targetId, config: remote, signal: context?.signal ?? null });
          try {
            const result = await session.send('Storage.getUsageAndQuota', { origin }, { signal });
            return {
              origin,
              usage_bytes: Number.isFinite(result.usage) ? result.usage : null,
              quota_bytes: Number.isFinite(result.quota) ? result.quota : null,
              override_active: result.overrideActive === true,
            };
          } finally {
            session.close();
          }
        }
        const result = await callCdp('Storage.getUsageAndQuota', { origin }, await remoteCdpOptions(signal));
        return {
          origin,
          usage_bytes: Number.isFinite(result.usage) ? result.usage : null,
          quota_bytes: Number.isFinite(result.quota) ? result.quota : null,
          override_active: result.overrideActive === true,
        };
      },
    }],
  ];
}
