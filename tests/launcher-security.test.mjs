import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { BrowserLauncher } from '../src/launcher.mjs';
import { registerIsolation, SYNTHETIC_EXTENSION_ID, SYNTHETIC_TOKEN } from './test-isolation.mjs';
import { testPosix } from './platform-boundary.mjs';

function fakeLaunched(profile) {
  const child = new EventEmitter();
  child.pid = 901234;
  child.exitCode = null;
  child.once('exit', () => {});
  return {
    child,
    profile,
    endpoint: 'http://127.0.0.1:43229',
    debugPort: 43229,
    credential: 'ab'.repeat(32),
    tokenFile: path.join(profile, 'synthetic-cdp.token'),
    async waitForDevTools() {},
    async stop() { child.exitCode = 0; child.emit('exit', 0); },
  };
}

test('BrowserLauncher wires the ephemeral endpoint and credential without exposing them in status', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launcher-' });
  const profile = path.join(iso.root, 'profile');
  const launchCalls = [];
  const pairCalls = [];
  const launcher = new BrowserLauncher({
    extensionDir: '/synthetic/extension',
    extensionId: SYNTHETIC_EXTENSION_ID,
    token: SYNTHETIC_TOKEN,
    chromePath: '/bin/false',
    env: iso.env,
    launchImpl: async (options) => {
      launchCalls.push(options);
      return fakeLaunched(profile);
    },
    pairImpl: async (options) => { pairCalls.push(options); },
  });
  t.after(() => launcher.stop());

  const status = await launcher.start({ profile, pair: true });
  assert.equal(status.endpoint, 'http://127.0.0.1:43229');
  assert.equal(status.debug_port, 43229);
  assert.equal(status.paired, true);
  assert.equal(launchCalls.length, 1);
  assert.equal(launchCalls[0].debugPort, undefined);
  assert.equal(pairCalls.length, 1);
  assert.equal(pairCalls[0].endpoint, 'http://127.0.0.1:43229');
  assert.equal(pairCalls[0].credential, 'ab'.repeat(32));
  assert.ok(!JSON.stringify(status).includes('ab'.repeat(32)));
  assert.deepEqual(launcher.getRemoteConfig(), {
    endpoint: 'http://127.0.0.1:43229',
    credential: 'ab'.repeat(32),
    tokenFile: path.join(profile, 'synthetic-cdp.token'),
  });
});

testPosix('BrowserLauncher creates an explicit private 0700 profile', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launcher-mode-' });
  const profile = path.join(iso.root, 'profile');
  const launcher = new BrowserLauncher({
    extensionDir: '/synthetic/extension',
    extensionId: SYNTHETIC_EXTENSION_ID,
    token: SYNTHETIC_TOKEN,
    chromePath: '/bin/false',
    env: iso.env,
    launchImpl: async () => fakeLaunched(profile),
    pairImpl: async () => {},
  });
  t.after(() => launcher.stop());
  await launcher.start({ profile, pair: false });
  assert.equal(statSync(profile).mode & 0o777, 0o700);
});

test('BrowserLauncher refuses win32 before profile, marker, or launch side effects', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launcher-win32-refusal-' });
  const profile = path.join(iso.root, 'profile');
  const calls = [];
  const launcher = new BrowserLauncher({
    extensionDir: '/synthetic/extension',
    extensionId: SYNTHETIC_EXTENSION_ID,
    token: SYNTHETIC_TOKEN,
    chromePath: '/synthetic/chrome',
    platform: 'win32',
    mkdtempImpl: async () => { calls.push('mkdtemp'); throw new Error('unexpected mkdtemp'); },
    mkdirImpl: async () => { calls.push('mkdir'); throw new Error('unexpected mkdir'); },
    chmodImpl: async () => { calls.push('chmod'); },
    registerTempDirImpl: async () => { calls.push('register'); },
    launchImpl: async () => { calls.push('launch'); return fakeLaunched(profile); },
    pairImpl: async () => { calls.push('pair'); },
  });
  t.after(() => launcher.stop());
  await assert.rejects(launcher.start({ profile, pair: false }), /win32|pipe|support/i);
  assert.deepEqual(calls, []);
  assert.equal(existsSync(profile), false);
});

test('BrowserLauncher rejects fixed debug ports before launching', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launcher-port-' });
  let launches = 0;
  const launcher = new BrowserLauncher({
    extensionDir: '/synthetic/extension',
    extensionId: SYNTHETIC_EXTENSION_ID,
    token: SYNTHETIC_TOKEN,
    chromePath: '/bin/false',
    launchImpl: async () => { launches += 1; return fakeLaunched(path.join(iso.root, 'profile')); },
    pairImpl: async () => {},
  });
  await assert.rejects(launcher.start({
    profile: path.join(iso.root, 'profile'),
    debugPort: 9222,
    pair: false,
  }), /ephemeral|fixed|debug-port/i);
  assert.equal(launches, 0);
});

test('CI-03 BrowserLauncher resolves a lazy pairing token only for a paired launch', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launcher-lazy-token-' });
  const profile = path.join(iso.root, 'profile');
  let providerCalls = 0;
  let pairedToken = null;
  const launcher = new BrowserLauncher({
    extensionDir: '/synthetic/extension',
    extensionId: SYNTHETIC_EXTENSION_ID,
    tokenProvider: () => {
      providerCalls += 1;
      return SYNTHETIC_TOKEN;
    },
    chromePath: '/bin/false',
    env: iso.env,
    launchImpl: async () => fakeLaunched(profile),
    pairImpl: async (options) => { pairedToken = options.token; },
  });
  t.after(() => launcher.stop());
  assert.equal(providerCalls, 0, 'construction must not create or read a pairing token');

  await launcher.start({ profile, pair: true });
  assert.equal(providerCalls, 1);
  assert.equal(pairedToken, SYNTHETIC_TOKEN);
  await launcher.stop();

  let unpairedProviderCalls = 0;
  const unpaired = new BrowserLauncher({
    extensionDir: '/synthetic/extension',
    extensionId: SYNTHETIC_EXTENSION_ID,
    tokenProvider: () => {
      unpairedProviderCalls += 1;
      throw new Error('an unpaired launch must not resolve a token');
    },
    chromePath: '/bin/false',
    env: iso.env,
    launchImpl: async () => fakeLaunched(profile),
    pairImpl: async () => { throw new Error('unexpected pair'); },
  });
  t.after(() => unpaired.stop());
  await unpaired.start({ profile, pair: false });
  assert.equal(unpairedProviderCalls, 0);
});
