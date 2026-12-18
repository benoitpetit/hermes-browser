import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import {
  isPairingTokenConfigured,
  loadOrCreatePairingToken,
  resolvePairingTokenPath,
  rotatePairingToken,
} from './bridge-auth.mjs';
import { bridgeListening } from './setup-command.mjs';
import { DEFAULT_EXTENSION_ID, detectLocalExtensionInstall } from './setup-status.mjs';
import {
  copyToClipboard,
  detectBrowser,
  extensionOptionsUrl,
  installSuggestion,
  openExternal,
  suggestBrowserInstall,
} from './setup-browser.mjs';

export const WIZARD_HELP = `Hermes Browser interactive setup

Usage:
  hermes-browser-setup [--no-install] [--no-open]

Checks Chrome/Chromium (installing only after confirmation), asks whether to
install the bundled Hermes Browser extension, creates or reuses the local
pairing token, copies the extension folder/token to the clipboard, opens the
options page, and can wait until the extension connects.

Options:
  --no-install   Propose browser installation but do not run an installer.
  --no-open      Check and prepare everything, but do not open Extension options.

For automation, JSON, or non-interactive checks use:
  node scripts/setup-bridge.mjs --check
  node scripts/setup-bridge.mjs --json
  node scripts/setup-bridge.mjs --show-token
`;

export function parseWizardOptions(argv) {
  const options = { help: false, noInstall: false, noOpen: false };
  for (const argument of argv) {
    if (argument === '--help' || argument === '-h') options.help = true;
    else if (argument === '--no-install') options.noInstall = true;
    else if (argument === '--no-open') options.noOpen = true;
    else throw new Error(`Unknown option: ${argument}`);
  }
  return options;
}

async function waitForBridgeConnection({ port, timeoutMs = 60000, fetchImpl = fetch, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetchImpl(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(1500) });
      if (response.ok) {
        const payload = await response.json();
        if (payload?.connected === true) return true;
      }
    } catch {
      // The bridge may not be listening yet or may be restarting.
    }
    await sleep(500);
  }
  return false;
}

function describeProfile(profile) {
  return profile?.profile ?? profile?.path ?? 'a browser profile';
}

export async function runSetupWizard({
  pluginRoot,
  extensionDir,
  env = process.env,
  homeDirectory = homedir(),
  port = Number(env.HERMES_BROWSER_PORT ?? 8766),
  extensionId = process.env.HERMES_BROWSER_EXTENSION_ID ?? DEFAULT_EXTENSION_ID,
  detectBrowser: detectBrowserImpl = detectBrowser,
  suggestInstall = suggestBrowserInstall,
  install = installSuggestion,
  detectExtension = detectLocalExtensionInstall,
  openUrl = openExternal,
  bridgeCheck = bridgeListening,
  loadToken = loadOrCreatePairingToken,
  rotateToken = rotatePairingToken,
  statToken = stat,
  ask,
  log = console.log,
  allowInstall = true,
  openOptions = true,
  showToken = true,
  copyText = null,
  waitForConnection = false,
  waitForConnected = waitForBridgeConnection,
  connectionTimeoutMs = 60000,
} = {}) {
  if (typeof ask !== 'function') throw new Error('ask is required for the interactive wizard.');
  if (!pluginRoot) throw new Error('pluginRoot is required.');

  log('Hermes Browser setup');
  log('This wizard checks Chrome/Chromium, the extension, and the pairing token, then opens Extension options.');

  let browser = detectBrowserImpl({ env });
  if (!browser.installed) {
    const suggestion = suggestInstall();
    log('Chrome/Chromium was not found.');
    if (suggestion.kind === 'command') log(`Suggested install: ${suggestion.command}`);
    else log(`Download page: ${suggestion.url}`);
    if (suggestion.note) log(suggestion.note);
    if (!allowInstall) {
      log('Install Chrome/Chromium, then run this command again.');
      return { exitCode: 1, browser, extension: null, token: null, tokenPath: null, openedOptions: false };
    }
    const answer = await ask('Run the suggested installer or open the download page? [y/N] ');
    if (!/^(y|yes)$/i.test(answer)) {
      log('Not installed. Install Chrome/Chromium, then run this command again.');
      return { exitCode: 1, browser, extension: null, token: null, tokenPath: null, openedOptions: false };
    }
    const installed = await install({ suggestion, log });
    browser = detectBrowserImpl({ env });
    if (!browser.installed) {
      log('Chrome/Chromium is still not available. Close and reopen your terminal if it was just installed, then run this command again.');
      return { exitCode: 1, browser, extension: null, token: null, tokenPath: null, openedOptions: false };
    }
    log(`Using ${browser.name}: ${browser.executable}`);
  } else {
    log(`Using ${browser.name}: ${browser.executable}`);
  }

  let extension = detectExtension({
    extensionId,
    homeDirectory,
    suggestedPath: extensionDir,
  });
  if (!extension.detected) {
    log('The Hermes Browser extension was not found in the scanned browser profiles.');
    log(`Extension folder: ${extensionDir}`);
    log('Chrome/Chromium install is a one-time manual step: chrome://extensions → Load unpacked → select the extension folder → enable Allow access to all sites.');
    const answer = await ask('Installer l’extension Hermes Browser dans Chrome maintenant ? [Y/n] ');
    if (/^(n|no)$/i.test(answer)) {
      log('Installation skipped. Load the extension later with chrome://extensions → Load unpacked, then run hermes-browser-setup again.');
      return { exitCode: 1, browser, extension, token: null, tokenPath: null, openedOptions: false, connected: false };
    }
    if (copyText) {
      const copied = await copyText({ text: extensionDir });
      if (copied) log('Extension folder path copied to the clipboard.');
    }
    const opened = await openUrl({ url: 'chrome://extensions', browser });
    if (!opened) log('Could not open chrome://extensions; open it manually.');
    log(`1) Enable Developer mode. 2) Click Load unpacked. 3) Paste or select: ${extensionDir}`);
    await ask('Load the extension, then press Enter when done. ');
    extension = detectExtension({
      extensionId,
      homeDirectory,
      suggestedPath: extensionDir,
    });
    if (!extension.detected) {
      log('The extension is still not detected. Make sure it is enabled and loaded from this plugin/repo extension folder; standard profile scans may miss portable/snap/flatpak installs.');
      return { exitCode: 1, browser, extension, token: null, tokenPath: null, openedOptions: false, connected: false };
    }
    log(`Extension found: ${describeProfile(extension.profiles?.[0])}`);
  } else {
    log(`Extension found: ${describeProfile(extension.profiles?.[0])}`);
  }

  if (!(await bridgeCheck(port))) {
    log(`The bridge is not listening on 127.0.0.1:${port}.`);
    log('Start Hermes or the hermes-browser MCP server, then press Enter once it is listening.');
    await ask('Press Enter once the bridge is listening. ');
    if (!(await bridgeCheck(port))) {
      log('The bridge is still not listening. Start Hermes/MCP and run this command again; the options page will reconnect when the bridge is available.');
      return { exitCode: 1, browser, extension, token: null, tokenPath: null, openedOptions: false };
    }
  }
  log(`Bridge: listening on 127.0.0.1:${port}`);

  const tokenPath = resolvePairingTokenPath({ env, homeDirectory });
  let rotatedToken = false;
  if (tokenPath) {
    let stats;
    try {
      stats = await statToken(tokenPath);
    } catch {
      stats = null;
    }
    if (stats && (stats.mode & 0o077) !== 0) {
      log(`Warning: token file permissions are not private (${tokenPath}).`);
      const answer = await ask('Rotate the token now? [y/N] ');
      if (!/^(y|yes)$/i.test(answer)) {
        log('Fix the token file permissions, or rotate it with node scripts/setup-bridge.mjs --rotate-token --show-token, then run this command again.');
        return { exitCode: 1, browser, extension, token: null, tokenPath, openedOptions: false };
      }
      try {
        rotateToken({ env, homeDirectory });
        rotatedToken = true;
      } catch (error) {
        log(`Could not rotate the token: ${error instanceof Error ? error.message : String(error)}`);
        return { exitCode: 2, browser, extension, token: null, tokenPath, openedOptions: false };
      }
    }
  }
  const tokenConfiguredBefore = isPairingTokenConfigured({ env, homeDirectory });
  let token;
  try {
    token = await loadToken({ env, homeDirectory });
  } catch (error) {
    log(`Could not obtain a pairing token: ${error instanceof Error ? error.message : String(error)}`);
    log('Run node scripts/setup-bridge.mjs --rotate-token --show-token or ask Hermes to rotate the token, then try again.');
    return { exitCode: 2, browser, extension, token: null, tokenPath, openedOptions: false };
  }
  log(rotatedToken ? 'Pairing token: rotated' : tokenConfiguredBefore ? 'Pairing token: reused' : 'Pairing token: created');
  const tokenCopied = copyText ? await copyText({ text: token }) : false;
  if (showToken) log(token);
  else log(`Token file: ${tokenPath ?? 'environment'} (not displayed).`);
  if (tokenCopied) log('Pairing token copied to the clipboard.');

  let openedOptions = false;
  if (openOptions) {
    const url = extensionOptionsUrl(extensionId);
    openedOptions = await openUrl({ url, browser });
    if (openedOptions) log(`Opened Extension options: ${url}`);
    else log(`Open this page manually: ${url}`);
    log('In Extension options: paste the token (Ctrl+V), click Save pairing.');
    if (waitForConnection) {
      log(`Waiting for the extension to connect on 127.0.0.1:${port} ...`);
      const connected = await waitForConnected({ port, timeoutMs: connectionTimeoutMs });
      if (connected) {
        log('Extension connected. Setup complete.');
        return { exitCode: 0, browser, extension, token, tokenPath, openedOptions, connected: true };
      }
      log('The extension is not connected yet. Check that the bridge is running, the token is saved in Options, then run browser_status in Hermes.');
      return { exitCode: 1, browser, extension, token, tokenPath, openedOptions, connected: false };
    }
  }

  log('Next: confirm with browser_setup/browser_status/browser_tabs in Hermes.');
  return { exitCode: 0, browser, extension, token, tokenPath, openedOptions, connected: null };
}