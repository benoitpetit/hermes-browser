import { rotatePairingToken } from './bridge-auth.mjs';
import { LOCAL_TOKEN_PATH_PLACEHOLDER } from '../extension/metadata-policy.mjs';

/**
 * MAIN-01 4B slice 3d: browser_rotate_token + browser_pair (registry
 * indices 2-3), extracted verbatim from the giant inline array in
 * browser-tools.mjs. settings is a before-array const, browserAction a
 * module-level const (rotate_token annotations spread it inline with
 * overrides; pair annotations are an inline literal kept verbatim), and
 * loadToken is the before-array closure over settings — all passed
 * directly. rotatePairingToken and LOCAL_TOKEN_PATH_PLACEHOLDER are
 * imported from the same sources browser-tools.mjs uses. The outermost
 * SEC-13 wrapper stays in browser-tools.mjs.
 */
export function createPairingToolDefinitions({ settings, browserAction, loadToken } = {}) {
  if (!settings || typeof settings !== 'object') throw new TypeError('settings is required.');
  if (!browserAction || typeof browserAction !== 'object') throw new TypeError('browserAction is required.');
  if (typeof loadToken !== 'function') throw new TypeError('loadToken is required.');

  return [
    ['browser_rotate_token', {
      description: 'Rotates the local pairing token file. Requires confirm:true and supports dry_run. It does not return the token. The running server keeps its existing handshake identity until restart; restart Hermes/MCP before using the new token. browser_pair reads the current token file. Destructive.',
      annotations: { ...browserAction, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: {},
      handler: async () => {
        const result = rotatePairingToken({ env: settings.env, homeDirectory: settings.homeDirectory });
        return {
          rotated: true,
          tokenPath: LOCAL_TOKEN_PATH_PLACEHOLDER,
          directoryCreated: result.directoryCreated,
          directoryPermissionsNormalized: result.directoryPermissionsNormalized,
          instructions: 'The token file is rotated. The running server keeps its existing handshake identity until restart. Restart the Hermes MCP server/Hermes before using the new token; browser_pair reads the current token file.',
        };
      },
    }],
    ['browser_pair', {
      description: 'Returns the local bridge pairing token, creating and storing it if missing, so Hermes can guide the user to paste it into Extension options. Requires confirm:true and supports dry_run because it may create or read the token store. The token is a secret; do not share it.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {},
      handler: async () => ({
        token: loadToken(),
        tokenPath: LOCAL_TOKEN_PATH_PLACEHOLDER,
        instructions: 'Paste this token only into the Hermes Browser extension options (Details → Extension options). Never share it or commit it.',
      }),
    }],
  ];
}
