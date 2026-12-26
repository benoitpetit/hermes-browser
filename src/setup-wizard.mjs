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
pairing token, and opens the options page. The token is not displayed or copied
by default. Clipboard copy requires an explicit default-no prompt response.

Options:
  --no-install   Propose browser installation but do not run an installer.
  --no-open      Check and prepare everything, but do not open Extension options.

To pair without clipboard access, run this in a private terminal and paste the
revealed token into Extension options:
  node scripts/setup-bridge.mjs --show-token
Clear the clipboard after pairing if you explicitly approved a clipboard copy.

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
    }
    await sleep(500);
  }
  return false;
}

function describeProfile(profile) {
  return profile?.profile ?? profile?.path ?? 'a browser profile';
}

function safeTokenError(error, token = null) {
  let message = error instanceof Error ? error.message : String(error);
  if (token) message = message.split(token).join('[redacted token]');
  return message.replace(/\b[a-f0-9]{64}\b/gi, '[redacted token]');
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
  showToken = false,
  copyToken = false,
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
    const answer = await ask('Install the Hermes Browser extension in Chrome now? [Y/n] ');
    if (/^(n|no)$/i.test(answer)) {
      log('Installation skipped. Load the extension later with chrome://extensions → Load unpacked, then run hermes-browser-setup again.');
      return { exitCode: 1, browser, extension, token: null, tokenPath: null, openedOptions: false, connected: false };
    }
    // Folder paths are printed for manual selection but never copied implicitly.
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
        log(`Could not rotate the token: ${safeTokenError(error)}`);
        return { exitCode: 2, browser, extension, token: null, tokenPath, openedOptions: false };
      }
    }
  }
  const tokenConfiguredBefore = isPairingTokenConfigured({ env, homeDirectory });
  let token;
  try {
    token = await loadToken({ env, homeDirectory });
  } catch (error) {
    log(`Could not obtain a pairing token: ${safeTokenError(error)}`);
    log('Run node scripts/setup-bridge.mjs --rotate-token --show-token or ask Hermes to rotate the token, then try again.');
    return { exitCode: 2, browser, extension, token: null, tokenPath, openedOptions: false };
  }
  const finish = (result) => {
    // Do not retain live token material in caller-visible results. Explicit
    // showToken remains a log/reveal path, not a reason to retain a second copy.
    token = null;
    return { ...result, token: null };
  };
  let tokenCopied = false;
  let clipboardMayContainToken = false;
  const clearClipboardForError = async () => {
    if (!clipboardMayContainToken) return '';
    try {
      // copyToClipboard intentionally rejects an empty string. A single blank
      // replaces the approved token without retaining any token material.
      const cleared = await copyText({ text: ' ' });
      if (cleared === true) {
        clipboardMayContainToken = false;
        return ' Clipboard was cleared.';
      }
    } catch {
    }
    return ' Clear the clipboard manually.';
  };
  try {
    log(rotatedToken ? 'Pairing token: rotated' : tokenConfiguredBefore ? 'Pairing token: reused' : 'Pairing token: created');
    if (typeof copyText === 'function') {
      // The unowned interactive launcher supplies copyText unconditionally, so
      // this default-no gesture is the CLI opt-in. Administrative API callers
      // can set copyToken: true to skip only the prompt; copyText is still required.
      const approved = copyToken === true || /^(y|yes)$/i.test(await ask('Copy the pairing token to the clipboard? [y/N] '));
      if (approved) {
        clipboardMayContainToken = true;
        try {
          tokenCopied = await copyText({ text: token });
        } catch {
          log(`Clipboard copy failed; no token was displayed.${await clearClipboardForError()}`);
        }
      }
    }
    if (showToken === true) log(token);
    else {
      log(`Token file: ${tokenPath ?? 'environment'} (not displayed).`);
      log('To reveal the token explicitly, run node scripts/setup-bridge.mjs --show-token in a private terminal, then paste it into Extension options.');
    }
    if (tokenCopied) log('Pairing token copied after explicit approval. Clear the clipboard after pairing.');
    else if (copyToken === true && typeof copyText !== 'function') log('Clipboard copy was requested, but no clipboard helper is available; use --show-token explicitly.');

    let openedOptions = false;
    if (openOptions) {
      const url = extensionOptionsUrl(extensionId);
      openedOptions = await openUrl({ url, browser });
      if (openedOptions) log(`Opened Extension options: ${url}`);
      else log(`Open this page manually: ${url}`);
      log('In Extension options: paste the token (Ctrl+V), click Save pairing. If you approved clipboard copy, clear the clipboard after saving.');
      if (waitForConnection) {
        log(`Waiting for the extension to connect on 127.0.0.1:${port} ...`);
        const connected = await waitForConnected({ port, timeoutMs: connectionTimeoutMs });
        if (connected) {
          log('Extension connected. Setup complete.');
          return finish({ exitCode: 0, browser, extension, tokenPath, openedOptions, connected: true });
        }
        log(`The extension is not connected yet. Check that the bridge is running, the token is saved in Options, then run browser_status in Hermes.${await clearClipboardForError()}`);
        return finish({ exitCode: 1, browser, extension, tokenPath, openedOptions, connected: false });
      }
    }

    log('Next: confirm with browser_setup/browser_status/browser_tabs in Hermes.');
    return finish({ exitCode: 0, browser, extension, tokenPath, openedOptions, connected: null });
  } catch (error) {
    const detail = safeTokenError(error, token).trim().replace(/\.+$/, '');
    const clipboardNote = await clearClipboardForError();
    token = null;
    throw new Error(`Setup failed; transient token material was cleared${detail ? `: ${detail}` : ''}.${clipboardNote}`);
  }
}
