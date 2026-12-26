import { z } from 'zod';
import { ERROR_CODES, toolError } from './errors.mjs';

/**
 * MAIN-01 extension tool definition, composed into browser-tools.mjs at the
 * original registry position (index 104). Every dep (base, destructiveAction,
 * broker) is defined before this factory runs in browser-tools.mjs, so they
 * are passed directly. The outermost SEC-13 confirmation wrapper stays in
 * browser-tools.mjs and keeps wrapping the composed definition; only the
 * handler-level open_page/reload gates live here.
 */
export function createExtensionToolDefinitions({ base, destructiveAction, broker } = {}) {
  if (!base || typeof base !== 'object') throw new TypeError('base is required.');
  if (!destructiveAction || typeof destructiveAction !== 'object') throw new TypeError('destructiveAction is required.');
  if (!broker || typeof broker !== 'object') throw new TypeError('broker is required.');
  if (typeof broker.request !== 'function') throw new TypeError('broker.request is required.');

  return [
    ['browser_extension', {
      description: 'Reports the loaded Chrome extension identity/version and offers confirmed update actions: open the chrome://extensions page for the extension or reload it. Reloading resets extension state and briefly drops the bridge. Status is read-only; open_page/reload require confirm: true. It never installs from the Web Store silently.',
      annotations: destructiveAction,
      inputSchema: {
        ...base,
        action: z.enum(['status', 'open_page', 'reload']).optional().default('status'),
        confirm: z.literal(true).optional(),
      },
      handler: async (args) => {
        if (args.action === 'open_page' || args.action === 'reload') {
          if (args.confirm !== true) throw toolError(ERROR_CODES.CONFIRM_REQUIRED, `browser_extension ${args.action} requires confirm: true.`);
        }
        return broker.request('browser.extension', { action: args.action ?? 'status', ...(args.confirm === true ? { confirm: true } : {}) });
      },
    }],
  ];
}
