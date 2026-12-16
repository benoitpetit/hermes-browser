import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  isPairingTokenConfigured,
  resolvePairingTokenPath,
} from '../src/bridge-auth.mjs';
import {
  buildSetupStatus,
  detectLocalExtensionInstall,
} from '../src/setup-status.mjs';

const EXTENSION_ID = 'fljmlgmegdhccacggimenpjgpghifmoh';
const TOKEN = 'a'.repeat(64);

function tempHome() {
  return mkdtempSync(path.join(tmpdir(), 'hermes-browser-setup-'));
}

function writeProfile(home, profileName, extensionPath) {
  const profile = path.join(home, '.config/google-chrome', profileName);
  mkdirSync(profile, { recursive: true });
  const settings = {};
  if (extensionPath) settings[EXTENSION_ID] = { path: extensionPath };
  writeFileSync(path.join(profile, 'Preferences'), JSON.stringify({ extensions: { settings } }));
}

test('detects a registered extension in a Chrome profile', () => {
  const home = tempHome();
  const extensionDir = path.join(home, 'extension');
  mkdirSync(extensionDir, { recursive: true });
  writeFileSync(path.join(extensionDir, 'manifest.json'), '{}');
  writeProfile(home, 'Default', extensionDir);

  const result = detectLocalExtensionInstall({
    homeDirectory: home,
    roots: [path.join(home, '.config/google-chrome')],
  });

  assert.equal(result.detected, true);
  assert.equal(result.profiles.length, 1);
  assert.equal(result.profiles[0].path, extensionDir);
  assert.equal(result.profiles[0].manifestPresent, true);
  rmSync(home, { recursive: true, force: true });
});

test('does not report an extension when the profile has no registration', () => {
  const home = tempHome();
  writeProfile(home, 'Default', null);
  const result = detectLocalExtensionInstall({
    homeDirectory: home,
    roots: [path.join(home, '.config/google-chrome')],
  });
  assert.equal(result.detected, false);
  assert.deepEqual(result.profiles, []);
  rmSync(home, { recursive: true, force: true });
});

test('setup status guides loading the unpacked extension when it is not detected', () => {
  const result = buildSetupStatus({
    broker: { status: () => ({ connected: false, attachedTabs: [] }) },
    extensionDir: '/repo/hermes-browser/extension',
    tokenConfigured: false,
    roots: [],
    detectExtension: () => ({ detected: false, profiles: [], rootsScanned: 0, note: 'none' }),
  });
  assert.equal(result.ready, false);
  assert.equal(result.extension.detected, false);
  assert.equal(result.pairing.tokenConfigured, false);
  assert.match(result.nextSteps.join(' '), /not detected/i);
  assert.match(result.nextSteps.join(' '), /Load the unpacked extension/);
  assert.match(result.nextSteps.join(' '), /\/repo\/hermes-browser\/extension/);
});

test('setup status reports a registered but disconnected extension', () => {
  const result = buildSetupStatus({
    broker: { status: () => ({ connected: false, attachedTabs: [] }) },
    extensionDir: '/repo/extension',
    tokenConfigured: true,
    roots: [],
    detectExtension: () => ({ detected: true, profiles: [{ profile: '/tmp/Default' }], rootsScanned: 1, note: 'registered' }),
  });
  assert.equal(result.ready, false);
  assert.equal(result.extension.detected, true);
  assert.match(result.nextSteps.join(' '), /appears registered/i);
  assert.match(result.nextSteps.join(' '), /chrome:\/\/extensions/);
});

test('setup status reports a connected bridge', () => {
  const result = buildSetupStatus({
    broker: { status: () => ({ connected: true, attachedTabs: [{ id: 7 }] }) },
    extensionDir: '/repo/extension',
    tokenConfigured: true,
    roots: [],
    detectExtension: () => ({ detected: true, profiles: [], rootsScanned: 1, note: 'registered' }),
  });
  assert.equal(result.ready, true);
  assert.equal(result.bridge.connected, true);
  assert.equal(result.bridge.attachedTabs, 1);
  assert.match(result.nextSteps.join(' '), /is connected/i);
});

test('pairing token path and detection honor environment and home overrides', () => {
  const home = tempHome();
  const tokenFile = path.join(home, '.hermes', 'hermes-browser', 'bridge-token');
  assert.equal(resolvePairingTokenPath({ homeDirectory: home, env: {} }), tokenFile);
  assert.equal(isPairingTokenConfigured({ homeDirectory: home, env: {} }), false);

  mkdirSync(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
  writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
  assert.equal(resolvePairingTokenPath({ homeDirectory: home, env: {} }), tokenFile);
  assert.equal(isPairingTokenConfigured({ homeDirectory: home, env: {} }), true);
  assert.equal(isPairingTokenConfigured({ homeDirectory: home, env: { HERMES_BROWSER_TOKEN: TOKEN } }), true);
  assert.equal(resolvePairingTokenPath({ homeDirectory: home, env: { HERMES_BROWSER_TOKEN: TOKEN } }), null);

  rmSync(home, { recursive: true, force: true });
});