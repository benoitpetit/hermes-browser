import net from 'node:net';
import { homedir } from 'node:os';
import {
  isPairingTokenConfigured,
  loadOrCreatePairingToken,
  resolvePairingTokenPath,
  rotatePairingToken,
} from './bridge-auth.mjs';
import { DEFAULT_EXTENSION_ID, detectLocalExtensionInstall } from './setup-status.mjs';

const HELP = `Hermes Browser setup

Checks the local bridge, generates or reuses the pairing token, and scans standard
Chrome/Chromium profiles for the pinned extension. It works from a checkout or an
installed plugin without running npm install/npm run setup.

Usage:
  node scripts/setup-bridge.mjs [--show-token] [--rotate-token] [--check] [--json]
  node scripts/setup-bridge.mjs --port <port>
  node scripts/setup-bridge.mjs --extension-id <32-char-id>

Options:
  --show-token       Print the pairing token. The token is a secret; omit this by default.
  --rotate-token     Replace the local token with a new one. The old pairing stops working.
                     Restart the Hermes MCP server/Hermes, then pair the extension again.
                     Combine with --show-token to display the new token.
  --check            Read-only report. Exit 1 when the token is not configured or the bridge
                     is not listening / the extension is not detected.
  --json             Print a JSON report instead of the human-readable report.
  --port <port>      Bridge port (default: $HERMES_BROWSER_PORT or 8766).
  --extension-id <id> Chrome extension ID to scan for (default: the pinned Hermes Browser ID).

In Hermes, use the MCP tools instead of this CLI:
  browser_setup          read-only status/next steps (never returns the token)
  browser_pair           creates/returns the token for pasting into Extension options
  browser_rotate_token   destructive token rotation (then restart Hermes and call browser_pair)

The CLI can also be run from an installed plugin without npm:
  node /path/to/plugin/scripts/setup-bridge.mjs --show-token
Find the plugin directory with: hermes plugins show hermes-browser
or: find ~/.hermes/plugins -maxdepth 3 -name setup-bridge.mjs
`;

function parseOptions(argv) {
  const options = {
    showToken: false,
    rotateToken: false,
    check: false,
    json: false,
    help: false,
    port: undefined,
    extensionId: undefined,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--show-token') options.showToken = true;
    else if (argument === '--rotate-token') options.rotateToken = true;
    else if (argument === '--check') options.check = true;
    else if (argument === '--json') options.json = true;
    else if (argument === '--help' || argument === '-h') options.help = true;
    else if (argument === '--port') {
      const value = Number(argv[index + 1]);
      if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error('--port must be an integer between 1 and 65535.');
      options.port = value;
      index += 1;
    } else if (argument === '--extension-id') {
      const value = argv[index + 1];
      if (!/^[a-p]{32}$/.test(value ?? '')) throw new Error('--extension-id must be a 32-character Chrome extension ID.');
      options.extensionId = value;
      index += 1;
    } else if (argument.startsWith('-')) {
      throw new Error(`Unknown option: ${argument}`);
    } else {
      throw new Error(`Unexpected argument: ${argument}`);
    }
  }
  if (options.rotateToken && options.check) throw new Error('--rotate-token and --check cannot be combined.');
  return options;
}

export function bridgeListening(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const finish = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(700);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
  });
}

function tokenSource({ env, tokenPath, rotated, created }) {
  if (Object.hasOwn(env, 'HERMES_BROWSER_TOKEN')) return 'HERMES_BROWSER_TOKEN';
  if (rotated) return 'rotated token file';
  if (created) return 'created token file';
  return tokenPath ? 'existing token file' : 'unknown';
}

function nextSteps({ bridge, extension, extensionDir, tokenConfigured, rotated, showToken, check }) {
  const steps = [];
  if (!bridge.listening) steps.push('Start Hermes or the hermes-browser MCP server so the bridge listens on 127.0.0.1:8766.');
  if (!extension.detected) steps.push(`Load the unpacked extension from ${extension.suggestedPath ?? extensionDir} in chrome://extensions (Developer mode → Load unpacked), enable its site access, then run setup again.`);
  if (!tokenConfigured) steps.push('No usable pairing token is configured. Run setup again to create one, or call browser_pair in Hermes.');
  if (rotated) steps.push('The token file is rotated. A running Hermes MCP server/Hermes keeps its existing handshake identity until restart; restart it before using the new token, then paste the token into Extension options → Details → Extension options → Save pairing.');
  if (rotated && !showToken) steps.push('Run with --show-token to display the new token, or call browser_pair in Hermes.');
  if (check) steps.push('This was a read-only check; run setup without --check to create or rotate a token when needed.');
  if (!steps.length) steps.push('The bridge, extension, and token look ready. Use browser_tabs/browser_status to verify the connection, or ask Hermes to use the browser.');
  return steps;
}

export async function runSetup({
  pluginRoot,
  extensionDir,
  env = process.env,
  homeDirectory = homedir(),
  port = Number(env.HERMES_BROWSER_PORT ?? 8766),
  extensionId = process.env.HERMES_BROWSER_EXTENSION_ID ?? DEFAULT_EXTENSION_ID,
  showToken = false,
  rotateToken = false,
  check = false,
  json = false,
  log = (line) => console.log(line),
  detectExtension = detectLocalExtensionInstall,
  rotate = rotatePairingToken,
  loadToken = loadOrCreatePairingToken,
} = {}) {
  const tokenPath = resolvePairingTokenPath({ env, homeDirectory });
  const tokenConfiguredBefore = isPairingTokenConfigured({ env, homeDirectory });
  const bridge = { listening: await bridgeListening(port), port };
  let token;
  let rotated = false;
  let created = false;
  let rotateResult;
  let tokenConfigured = tokenConfiguredBefore;
  let tokenError;

  if (rotateToken) {
    try {
      rotateResult = rotate({ env, homeDirectory });
      token = rotateResult.token;
      rotated = true;
      tokenConfigured = true;
      created = false;
    } catch (error) {
      tokenError = error instanceof Error ? error.message : String(error);
    }
  } else if (check) {
    tokenConfigured = tokenConfiguredBefore;
  } else {
    try {
      token = loadToken({ env, homeDirectory });
      tokenConfigured = true;
      created = !tokenConfiguredBefore;
    } catch (error) {
      tokenError = error instanceof Error ? error.message : String(error);
    }
  }

  const extension = detectExtension({
    extensionId,
    homeDirectory,
    suggestedPath: extensionDir,
  });
  const ready = Boolean(tokenConfigured && bridge.listening && extension.detected);
  const ok = !tokenError && (!check || ready);
  const report = {
    ok,
    ready,
    check,
    bridge,
    extension: {
      detected: extension.detected,
      profiles: extension.profiles ?? [],
      rootsScanned: extension.rootsScanned ?? 0,
      suggestedPath: extensionDir,
      note: extension.note ?? '',
    },
    token: {
      configured: tokenConfigured,
      path: tokenPath,
      source: tokenError ? 'unknown' : tokenSource({ env, tokenPath, rotated, created }),
      rotated,
      shown: showToken && Boolean(token),
      value: showToken && token ? token : undefined,
      error: tokenError,
      directoryCreated: rotateResult?.directoryCreated ?? false,
      directoryPermissionsNormalized: rotateResult?.directoryPermissionsNormalized ?? false,
    },
    nextSteps: nextSteps({ bridge, extension, extensionDir, tokenConfigured, rotated, showToken, check }),
  };
  if (tokenError) report.ok = false;

  if (json) {
    log(JSON.stringify(report, null, 2));
  } else {
    log('Hermes Browser setup');
    log(`Bridge server: ${bridge.listening ? 'listening' : 'not listening'} on 127.0.0.1:${bridge.port}`);
    log(`Extension registration: ${extension.detected ? 'found' : 'not found'} in scanned browser profiles`);
    for (const profile of extension.profiles ?? []) {
      log(`  - ${profile.profile ?? profile}${profile.path ? ` -> ${profile.path}` : ''}`);
    }
    if (tokenError) {
      log(`Pairing token: unavailable (${tokenError})`);
    } else if (showToken && token) {
      log(`Pairing token: ${token}`);
    } else {
      log(`Pairing token: stored at ${tokenPath ?? 'environment'} (mode 0600). Use --show-token to display it.`);
    }
    log(`Token source: ${report.token.source}`);
    if (rotated) log('Token rotated: the previous pairing is invalid until Hermes/the MCP server is restarted and the extension re-paired.');
    if (report.token.directoryPermissionsNormalized) log('Token directory permissions normalized to 0700.');
    log('');
    for (const step of report.nextSteps) log(`- ${step}`);
  }

  return {
    ok: report.ok,
    ready,
    report,
    exitCode: tokenError ? 2 : check && !ready ? 1 : 0,
  };
}

export { HELP, parseOptions };