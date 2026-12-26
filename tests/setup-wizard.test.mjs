import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyToClipboard, detectBrowser, suggestBrowserInstall } from '../src/setup-browser.mjs';
import { parseWizardOptions, runSetupWizard } from '../src/setup-wizard.mjs';
import { registerIsolation, stripHermesEnv } from './test-isolation.mjs';

// runSetupWizard/runSetup read HERMES_BROWSER_EXTENSION_ID (and these tests build
// the per-call env by spreading process.env) directly from process.env, which a
// per-call env copy cannot override. node --test runs each file in its own process,
// so strip ambient Hermes variables from this process once: the default extension id
// and the token flow stay deterministic and no real Hermes home/token is ever read.
{
  const clean = stripHermesEnv(process.env);
  for (const key of Object.keys(process.env)) if (!(key in clean)) delete process.env[key];
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function answers(values) {
  let index = 0;
  return async () => {
    if (index >= values.length) throw new Error('Unexpected wizard prompt.');
    return values[index++];
  };
}

function extensionState(detected) {
  return {
    detected,
    profiles: detected ? [{ profile: '/tmp/profile', path: '/tmp/ext' }] : [],
    rootsScanned: 1,
    note: detected ? 'registered' : 'not found',
  };
}

// Each interactive-wizard test runs against a synthetic home directory (with a
// sanitized env) so no real Hermes home, token, or browser profile is read/written.
function wizardIsolation(t) {
  return registerIsolation(t, { prefix: 'hermes-wizard-' });
}

test('detectBrowser prefers Chrome and falls back to Chromium', () => {
  const chrome = detectBrowser({
    platform: 'linux',
    env: { PATH: '/usr/bin' },
    exists: () => false,
    run: (command) => (command === 'google-chrome' ? { error: null } : { error: { code: 'ENOENT' } }),
  });
  assert.equal(chrome.installed, true);
  assert.equal(chrome.name, 'Google Chrome');
  assert.equal(chrome.executable, 'google-chrome');

  const chromium = detectBrowser({
    platform: 'linux',
    env: { PATH: '/usr/bin' },
    exists: () => false,
    run: (command) => (command === 'chromium' ? { error: null } : { error: { code: 'ENOENT' } }),
  });
  assert.equal(chromium.installed, true);
  assert.equal(chromium.name, 'Chromium');
  assert.equal(chromium.executable, 'chromium');

  const none = detectBrowser({
    platform: 'linux',
    env: { PATH: '/usr/bin' },
    exists: () => false,
    run: () => ({ error: { code: 'ENOENT' } }),
  });
  assert.equal(none.installed, false);
});

test('detectBrowser finds a macOS app bundle', () => {
  const browser = detectBrowser({
    platform: 'darwin',
    env: {},
    exists: (file) => file === '/Applications/Chromium.app/Contents/MacOS/Chromium',
    run: () => ({ error: { code: 'ENOENT' } }),
  });
  assert.equal(browser.installed, true);
  assert.equal(browser.name, 'Chromium');
  assert.equal(browser.executable, '/Applications/Chromium.app/Contents/MacOS/Chromium');
});

test('suggestBrowserInstall proposes platform-specific installs or downloads', () => {
  assert.match(suggestBrowserInstall({ platform: 'linux', osInfo: { ID: 'ubuntu' } }).command, /apt-get/);
  assert.match(suggestBrowserInstall({ platform: 'linux', osInfo: { ID: 'fedora' } }).command, /dnf/);
  assert.match(suggestBrowserInstall({ platform: 'linux', osInfo: { ID: 'arch' } }).command, /pacman/);
  assert.match(suggestBrowserInstall({ platform: 'darwin', hasBrew: true }).command, /brew/);
  assert.equal(suggestBrowserInstall({ platform: 'darwin' }).kind, 'download');
  assert.match(suggestBrowserInstall({ platform: 'win32', hasWinget: true }).command, /winget/);
  assert.equal(suggestBrowserInstall({ platform: 'win32' }).kind, 'download');
});

test('wizard loads the extension, reuses the token, and opens options', async (t) => {
  const iso = wizardIsolation(t);
  const lines = [];
  let extensionCalls = 0;
  const result = await runSetupWizard({
    pluginRoot: process.cwd(),
    extensionDir: '/tmp/hermes-extension',
    env: { ...process.env, HERMES_BROWSER_TOKEN: 'a'.repeat(64) },
    homeDirectory: iso.homeDirectory,
    detectBrowser: () => ({ installed: true, name: 'Google Chrome', executable: '/usr/bin/google-chrome' }),
    detectExtension: () => {
      extensionCalls += 1;
      return extensionState(extensionCalls > 1);
    },
    bridgeCheck: async () => true,
    loadToken: async () => 'b'.repeat(64),
    showToken: true,
    openUrl: async ({ url }) => {
      lines.push(`OPEN ${url}`);
      return true;
    },
    ask: answers(['y', '']),
    log: (line) => lines.push(line),
  });

  assert.equal(result.exitCode, 0);
  assert.equal(extensionCalls, 2);
  assert.ok(lines.some((line) => line.includes('OPEN chrome://extensions')));
  assert.ok(lines.some((line) => line.includes('chrome-extension://fljmlgmegdhccacggimenpjgpghifmoh/options.html')));
  assert.ok(lines.some((line) => line === 'b'.repeat(64)));
  assert.ok(lines.some((line) => line.includes('Pairing token: reused')));
});

test('copyToClipboard uses a platform helper and reports success', () => {
  const calls = [];
  const spawn = (command, args) => {
    calls.push([command, ...args]);
    return { status: command === 'wl-copy' ? 1 : 0 };
  };
  assert.equal(copyToClipboard({ text: 'abc', platform: 'linux', spawn }), true);
  assert.deepEqual(calls[0], ['wl-copy']);
  assert.deepEqual(calls[1], ['xclip', '-selection', 'clipboard']);
  assert.equal(copyToClipboard({ text: '', platform: 'linux', spawn }), false);
  assert.equal(copyToClipboard({ text: 'abc', platform: 'darwin', spawn: () => ({ status: 0 }) }), true);
  assert.equal(copyToClipboard({ text: 'abc', platform: 'win32', spawn: () => ({ status: 0 }) }), true);
});

test('wizard copies the token only after explicit confirmation and waits for connection', async (t) => {
  const iso = wizardIsolation(t);
  const lines = [];
  const copied = [];
  let extensionCalls = 0;
  const result = await runSetupWizard({
    pluginRoot: process.cwd(),
    extensionDir: '/tmp/hermes-extension',
    env: { ...process.env, HERMES_BROWSER_TOKEN: 'a'.repeat(64) },
    homeDirectory: iso.homeDirectory,
    detectBrowser: () => ({ installed: true, name: 'Google Chrome', executable: '/usr/bin/google-chrome' }),
    detectExtension: () => {
      extensionCalls += 1;
      return extensionState(extensionCalls > 1);
    },
    bridgeCheck: async () => true,
    loadToken: async () => 'b'.repeat(64),
    copyText: async ({ text }) => { copied.push(text); return true; },
    openUrl: async ({ url }) => { lines.push(`OPEN ${url}`); return true; },
    waitForConnection: true,
    waitForConnected: async () => true,
    ask: answers(['y', '', 'y']),
    log: (line) => lines.push(line),
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.connected, true);
  assert.deepEqual(copied, ['b'.repeat(64)]);
  assert.equal(copied.includes('/tmp/hermes-extension'), false);
  assert.ok(lines.some((line) => line.includes('Pairing token copied')));
  assert.equal(lines.includes('b'.repeat(64)), false, 'clipboard approval must not implicitly display the token');
  assert.ok(lines.some((line) => line.includes('Extension connected')));
});

test('wizard can install a missing browser before continuing', async (t) => {
  const iso = wizardIsolation(t);
  const lines = [];
  let browserCalls = 0;
  const result = await runSetupWizard({
    pluginRoot: process.cwd(),
    extensionDir: '/tmp/hermes-extension',
    env: { ...process.env, HERMES_BROWSER_TOKEN: 'c'.repeat(64) },
    homeDirectory: iso.homeDirectory,
    detectBrowser: () => {
      browserCalls += 1;
      return browserCalls === 1
        ? { installed: false }
        : { installed: true, name: 'Chromium', executable: '/usr/bin/chromium' };
    },
    suggestInstall: () => ({ kind: 'command', command: 'sudo install-chromium', fallbackUrl: 'https://example.com' }),
    install: async ({ suggestion }) => {
      lines.push(`INSTALL ${suggestion.command}`);
      return true;
    },
    detectExtension: () => extensionState(true),
    bridgeCheck: async () => true,
    loadToken: async () => 'd'.repeat(64),
    openUrl: async ({ url }) => {
      lines.push(`OPEN ${url}`);
      return true;
    },
    ask: answers(['y']),
    log: (line) => lines.push(line),
  });

  assert.equal(result.exitCode, 0);
  assert.equal(browserCalls, 2);
  assert.ok(lines.includes('INSTALL sudo install-chromium'));
  assert.ok(lines.some((line) => line.includes('chrome-extension://fljmlgmegdhccacggimenpjgpghifmoh/options.html')));
});

test('wizard refuses to install or continue when the bridge is unavailable', async (t) => {
  const iso = wizardIsolation(t);
  const lines = [];
  let bridgeCalls = 0;
  const result = await runSetupWizard({
    pluginRoot: process.cwd(),
    extensionDir: '/tmp/hermes-extension',
    env: { ...process.env, HERMES_BROWSER_TOKEN: 'e'.repeat(64) },
    homeDirectory: iso.homeDirectory,
    detectBrowser: () => ({ installed: true, name: 'Google Chrome', executable: '/usr/bin/google-chrome' }),
    detectExtension: () => extensionState(true),
    bridgeCheck: async () => {
      bridgeCalls += 1;
      return false;
    },
    loadToken: async () => {
      throw new Error('Token should not be loaded when the bridge is down.');
    },
    openUrl: async () => {
      throw new Error('Options should not open when the bridge is down.');
    },
    ask: answers(['']),
    log: (line) => lines.push(line),
  });

  assert.equal(result.exitCode, 1);
  assert.equal(bridgeCalls, 2);
  assert.ok(lines.some((line) => line.includes('bridge is not listening')));
});

test('wizard can be restricted from installing or opening', async (t) => {
  const iso = wizardIsolation(t);
  const result = await runSetupWizard({
    pluginRoot: process.cwd(),
    extensionDir: '/tmp/hermes-extension',
    env: { ...process.env, HERMES_BROWSER_TOKEN: 'f'.repeat(64) },
    homeDirectory: iso.homeDirectory,
    detectBrowser: () => ({ installed: false }),
    suggestInstall: () => ({ kind: 'download', url: 'https://example.com/chrome' }),
    allowInstall: false,
    ask: async () => {
      throw new Error('No prompt should be shown when installation is disabled.');
    },
    log: () => {},
  });
  assert.equal(result.exitCode, 1);

  const opened = await runSetupWizard({
    pluginRoot: process.cwd(),
    extensionDir: '/tmp/hermes-extension',
    env: { ...process.env, HERMES_BROWSER_TOKEN: 'f'.repeat(64) },
    homeDirectory: iso.homeDirectory,
    detectBrowser: () => ({ installed: true, name: 'Google Chrome', executable: '/usr/bin/google-chrome' }),
    detectExtension: () => extensionState(true),
    bridgeCheck: async () => true,
    loadToken: async () => 'f'.repeat(64),
    openUrl: async () => {
      throw new Error('Options should not open when disabled.');
    },
    ask: async () => {
      throw new Error('No prompt should be shown when opening is disabled.');
    },
    openOptions: false,
    log: () => {},
  });
  assert.equal(opened.exitCode, 0);
  assert.equal(opened.openedOptions, false);
});

test('wizard help and options parse', () => {
  assert.equal(parseWizardOptions([]).noInstall, false);
  assert.equal(parseWizardOptions(['--no-install']).noInstall, true);
  assert.equal(parseWizardOptions(['--no-open']).noOpen, true);
  assert.throws(() => parseWizardOptions(['--nope']), /Unknown option/);
  const help = execFileSync(process.execPath, [path.join(root, 'scripts/setup-launch.mjs'), '--help'], {
    encoding: 'utf8',
  });
  assert.match(help, /interactive/);
  assert.match(help, /--no-install/);
});

test('wizard rotates a non-private token when confirmed', async (t) => {
  const iso = wizardIsolation(t);
  const lines = [];
  let rotated = false;
  const result = await runSetupWizard({
    pluginRoot: process.cwd(),
    extensionDir: '/tmp/hermes-extension',
    env: { ...process.env, HERMES_BROWSER_TOKEN_FILE: path.join(iso.root, 'nonprivate-token') },
    homeDirectory: iso.homeDirectory,
    detectBrowser: () => ({ installed: true, name: 'Google Chrome', executable: '/usr/bin/google-chrome' }),
    detectExtension: () => extensionState(true),
    bridgeCheck: async () => true,
    statToken: async () => ({ mode: 0o644 }),
    rotateToken: () => {
      rotated = true;
    },
    loadToken: async () => 'f'.repeat(64),
    showToken: true,
    openUrl: async () => true,
    ask: answers(['y']),
    log: (line) => lines.push(line),
  });

  assert.equal(result.exitCode, 0);
  assert.equal(rotated, true);
  assert.ok(lines.some((line) => line.includes('Pairing token: rotated')));
  assert.ok(lines.some((line) => line === 'f'.repeat(64)));
  assert.ok(lines.some((line) => line.includes('chrome-extension://fljmlgmegdhccacggimenpjgpghifmoh/options.html')));
});

test('wizard creates a private token in a temporary home', async (t) => {
  const iso = wizardIsolation(t);
  const home = iso.homeDirectory;
  const tokenFile = path.join(home, 'bridge-token');
  const result = await runSetupWizard({
    pluginRoot: process.cwd(),
    extensionDir: path.join(process.cwd(), 'extension'),
    env: { ...process.env, HERMES_BROWSER_TOKEN_FILE: tokenFile },
    homeDirectory: home,
    detectBrowser: () => ({ installed: true, name: 'Google Chrome', executable: '/usr/bin/google-chrome' }),
    detectExtension: () => extensionState(true),
    bridgeCheck: async () => true,
    loadToken: async ({ env, homeDirectory: homeDir }) => {
      const { loadOrCreatePairingToken } = await import('../src/bridge-auth.mjs');
      return loadOrCreatePairingToken({ env, homeDirectory: homeDir });
    },
    statToken: async (file) => await import('node:fs/promises').then(({ stat }) => stat(file)),
    openUrl: async () => true,
    ask: async () => {
      throw new Error('No prompt should be shown when everything is ready.');
    },
    log: () => {},
  });
  assert.equal(result.exitCode, 0);
  const { readFile } = await import('node:fs/promises');
  assert.match((await readFile(tokenFile, 'utf8')).trim(), /^[0-9a-f]{64}$/);
});
