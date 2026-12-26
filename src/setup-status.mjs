import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export const DEFAULT_EXTENSION_ID = 'fljmlgmegdhccacggimenpjgpghifmoh';

export function browserRoots(homeDirectory = homedir()) {
  if (process.platform === 'darwin') {
    return [
      path.join(homeDirectory, 'Library/Application Support/Google/Chrome'),
      path.join(homeDirectory, 'Library/Application Support/Chromium'),
    ];
  }
  if (process.platform === 'win32') {
    return [
      path.join(homeDirectory, 'AppData/Local/Google/Chrome/User Data'),
      path.join(homeDirectory, 'AppData/Local/Chromium/User Data'),
    ];
  }
  return [
    path.join(homeDirectory, '.config/google-chrome'),
    path.join(homeDirectory, '.config/chromium'),
    path.join(homeDirectory, '.config/google-chrome-beta'),
    path.join(homeDirectory, '.config/google-chrome-unstable'),
    path.join(homeDirectory, '.config/BraveSoftware/Brave-Browser'),
    path.join(homeDirectory, '.config/microsoft-edge'),
  ];
}

function profileDirectories(root) {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && (entry.name === 'Default' || entry.name.startsWith('Profile ')))
    .map((entry) => path.join(root, entry.name));
}

export function detectLocalExtensionInstall({
  homeDirectory = homedir(),
  extensionId = DEFAULT_EXTENSION_ID,
  roots = browserRoots(homeDirectory),
} = {}) {
  const found = [];
  for (const root of roots) {
    for (const profile of profileDirectories(root)) {
      const preferencesPath = path.join(profile, 'Preferences');
      let settings;
      try {
        const parsed = JSON.parse(readFileSync(preferencesPath, 'utf8'));
        settings = parsed.extensions?.settings?.[extensionId];
      } catch {
        continue;
      }
      if (!settings) continue;
      const installedPath = typeof settings.path === 'string' ? settings.path : null;
      found.push({
        profile,
        root,
        path: installedPath,
        manifestPresent: installedPath ? existsSync(path.join(installedPath, 'manifest.json')) : null,
      });
    }
  }
  const profiles = [...new Map(found.map((entry) => [entry.profile, entry])).values()];
  return {
    detected: profiles.length > 0,
    profiles,
    rootsScanned: roots.length,
    note: profiles.length > 0
      ? 'The extension is registered in at least one browser profile. The bridge connection is authoritative for whether it is enabled, paired, and controllable.'
      : 'No browser profile registration was found in the standard Chrome/Chromium locations. Load the unpacked extension before pairing.',
  };
}

export function buildSetupStatus({
  broker,
  extensionId = DEFAULT_EXTENSION_ID,
  extensionDir,
  tokenConfigured = false,
  homeDirectory = homedir(),
  roots,
  port,
  detectExtension = detectLocalExtensionInstall,
}) {
  const status = broker?.status?.() ?? { connected: false, attachedTabs: [] };
  const extension = detectExtension({ homeDirectory, extensionId, roots });
  const connected = status.connected === true;
  const bridgePort = port ?? 8766;
  const nextSteps = [];

  if (connected) {
    nextSteps.push('The Chrome extension is connected. Use browser_tabs to list tabs, then browser_snapshot or another browser tool on the selected tab.');
  } else if (extension.detected) {
    nextSteps.push(`The extension appears registered in a browser profile but is not connected. Open chrome://extensions, enable or reload Hermes Browser, confirm the bridge is listening on 127.0.0.1:${bridgePort}, then pair or reconnect if needed.`);
  } else {
    nextSteps.push(`The extension was not detected in the scanned browser profiles. Load the unpacked extension from ${extensionDir} in chrome://extensions (Developer mode → Load unpacked), enable its site access, then generate and pair a token.`);
  }
  if (!tokenConfigured) {
    nextSteps.push('No pairing token is configured yet. Ask Hermes to generate one, or run the setup/pairing command in the Hermes Browser project, then paste it into Extension options.');
  }
  if (!connected) {
    nextSteps.push('Fastest path: run hermes-browser-setup in a terminal; it checks Chrome, asks before installing the bundled extension, and waits for pairing. The pairing token is not displayed or copied by default: clipboard copy requires an explicit default-no approval, and the token is revealed only on demand via node scripts/setup-bridge.mjs --show-token. If you approved a copy, clear the clipboard after pairing.');
  }

  return {
    ready: connected,
    bridge: {
      connected,
      attachedTabs: status.attachedTabs?.length ?? 0,
      port,
    },
    extension: {
      ...extension,
      suggestedPath: extensionDir,
    },
    pairing: { tokenConfigured },
    nextSteps,
  };
}