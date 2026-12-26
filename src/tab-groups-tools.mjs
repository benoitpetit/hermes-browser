import { z } from 'zod';
import { ERROR_CODES, toolError } from './errors.mjs';

/**
 * MAIN-01 tab_groups tool definition, composed into browser-tools.mjs at the
 * original registry position (index 103). Every dep (base, browserAction,
 * broker) is defined before this factory runs in browser-tools.mjs, so they
 * are passed directly. The SEC-09 attach preflight and the outermost SEC-13
 * confirmation wrapper stay in browser-tools.mjs and keep wrapping the
 * composed definition; only the handler-level save gate lives here.
 */
export function createTabGroupsToolDefinitions({ base, browserAction, broker } = {}) {
  if (!base || typeof base !== 'object') throw new TypeError('base is required.');
  if (!browserAction || typeof browserAction !== 'object') throw new TypeError('browserAction is required.');
  if (!broker || typeof broker !== 'object') throw new TypeError('broker is required.');
  if (typeof broker.request !== 'function') throw new TypeError('broker.request is required.');

  return [
    ['browser_tab_groups', {
      description: 'Saves, lists, restores, deletes, updates, and reorders named Chrome tab groups (title/color/URLs) in local extension storage. action:list is read-only and ungated; every save/restore/delete/update/reorder write requires confirm:true and supports dry_run. Restoring opens saved tabs in a new group without lending attach approval; saved URLs may contain sensitive query strings.',
      annotations: browserAction,
      inputSchema: {
        ...base,
        action: z.enum(['save', 'list', 'restore', 'delete', 'update', 'reorder']).optional().default('list'),
        group_id: z.number().int().min(1).optional(),
        saved_id: z.string().min(1).max(120).optional(),
        tab_id: z.number().int().positive().optional(),
        name: z.string().min(1).max(80).optional(),
        color: z.string().min(1).max(20).optional(),
        tab_order: z.array(z.string().min(1).max(4000)).min(1).max(100).optional(),
        confirm: z.literal(true).optional().describe('Required for save/restore/delete/update/reorder; list remains read-only.'),
      },
      handler: async (args) => {
        const action = args.action ?? 'list';
        if (action === 'save') {
          if (args.confirm !== true) {
            throw toolError(ERROR_CODES.CONFIRM_REQUIRED, 'browser_tab_groups save requires confirm: true.');
          }
          return broker.request('browser.tab_groups', { ...args, action, confirm: true });
        }
        return broker.request('browser.tab_groups', args);
      },
    }],
  ];
}
