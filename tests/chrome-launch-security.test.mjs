import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import path from 'node:path';
import {
  DEFAULT_DEBUG_PORT,
  buildChromeArgs,
  launchChrome,
  pairExtension,
  parseLaunchArgs,
  validateChromeExtraArgs,
  writeCdpCredentialFile,
} from '../scripts/chrome-launch.mjs';
import { callBrowserCdp } from '../src/browser-remote.mjs';
import { skipWindowsLiveTransport, testPosix } from './platform-boundary.mjs';
import { registerIsolation } from './test-isolation.mjs';

let nextPid = 900000;

function syntheticChild() {
  const child = new EventEmitter();
  child.pid = nextPid++;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdio = [null, child.stdout, child.stderr, new PassThrough(), new PassThrough()];
  child.kill = (signal = 'SIGTERM') => {
    if (child.exitCode === null) {
      child.exitCode = 0;
      child.signalCode = signal;
      child.emit('exit', 0, signal);
    }
    return true;
  };
  return child;
}

function syntheticBrokerFactory(calls, port = 43117) {
  return async (options) => {
    calls.push(options);
    return {
      endpoint: `http://127.0.0.1:${port}`,
      webSocketEndpoint: `ws://127.0.0.1:${port}`,
      port,
      async close() { this.closed = true; },
    };
  };
}

async function stopSynthetic(launched) {
  // The injected kill function below never signals a real process group.
  await launched.stop();
}

const noGroupKill = () => { throw new Error('synthetic process group is unavailable'); };

test('SEC-08 launch defaults and args are ephemeral pipe-only', () => {
  assert.equal(DEFAULT_DEBUG_PORT, null);
  assert.equal(parseLaunchArgs([]).debugPort, null);
  assert.throws(() => parseLaunchArgs(['--debug-port', '9222']), /ephemeral|fixed|debug-port/i);
  const args = buildChromeArgs({
    profile: '/synthetic/profile',
    extension: '/synthetic/extension',
    headless: true,
    url: 'about:blank',
  });
  assert.ok(args.includes('--remote-debugging-pipe'));
  assert.ok(!args.some((arg) => arg.startsWith('--remote-debugging-port')));
  assert.ok(!args.some((arg) => arg.startsWith('--remote-debugging-address')));
  assert.ok(!args.includes('--no-sandbox'));
  assert.throws(() => buildChromeArgs({
    profile: '/synthetic/profile',
    extension: '/synthetic/extension',
    debugPort: 9222,
    url: 'about:blank',
  }), /ephemeral|fixed|debug-port|pipe/i);
  assert.throws(() => buildChromeArgs({
    profile: '/synthetic/profile',
    extension: '/synthetic/extension',
    url: '--remote-debugging-port=9222',
  }), /url|flag/i);
});

test('SEC-08 extra args reject debugging, sandbox, and launch-critical overrides', () => {
  const dangerous = [
    '--remote-debugging-address=0.0.0.0',
    '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-address=127.0.0.1 --remote-debugging-port=9222',
    '--remote-debugging-pipe',
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-namespace-sandbox',
    '--user-data-dir=/synthetic/other-profile',
    '--load-extension=/synthetic/other-extension',
    '--headless=new',
    '--remote-allow-origins=*',
    '--url=https://example.test/override',
    '--disable-features=NetworkServiceSandbox',
    '"--remote-debugging-port =9222"',
  ];
  for (const raw of dangerous) {
    assert.throws(() => validateChromeExtraArgs(raw), /remote|debug|sandbox|launch|profile|extension|origin|flag|forbidden/i, raw);
  }
  assert.deepEqual(
    validateChromeExtraArgs('--lang=en-US --window-size=1280,720'),
    ['--lang=en-US', '--window-size=1280,720'],
  );
  assert.deepEqual(
    validateChromeExtraArgs('--user-agent="Synthetic Agent"'),
    ['--user-agent=Synthetic Agent'],
  );
});

test('SEC-08 dangerous CHROME_EXTRA_ARGS are rejected before spawn', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launch-deny-' });
  let spawns = 0;
  const spawnImpl = () => { spawns += 1; return syntheticChild(); };
  for (const extra of ['--remote-debugging-address=0.0.0.0', '--no-sandbox', '--user-data-dir=/synthetic/other']) {
    await assert.rejects(launchChrome({
      chromePath: '/synthetic/chrome',
      profile: path.join(iso.root, 'profile'),
      extension: '/synthetic/extension',
      platform: 'linux', // Injected POSIX policy simulation, not Windows transport evidence.
      env: iso.spawnEnv({ CHROME_EXTRA_ARGS: extra }),
      spawnImpl,
      brokerFactory: syntheticBrokerFactory([]),
      killImpl: noGroupKill,
    }), /remote|debug|sandbox|launch|profile/i);
  }
  assert.equal(spawns, 0);
});

test('SEC-08 benign extra args survive and launch uses per-launch credentials without leaks', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launch-allow-' });
  const profile = path.join(iso.root, 'profile');
  const spawnCalls = [];
  const brokerCalls = [];
  const spawnImpl = (command, args, options) => {
    const child = syntheticChild();
    spawnCalls.push({ command, args, options, child });
    return child;
  };
  let logged = '';
  const launched = await launchChrome({
    chromePath: '/synthetic/chrome',
    profile,
    extension: '/synthetic/extension',
    platform: 'linux', // Injected POSIX policy simulation, not Windows transport evidence.
    env: iso.spawnEnv({ CHROME_EXTRA_ARGS: '--lang=en-US --window-size=1280,720' }),
    spawnImpl,
    brokerFactory: syntheticBrokerFactory(brokerCalls),
    killImpl: noGroupKill,
    onLog: (chunk) => { logged += chunk; },
  });
  t.after(() => stopSynthetic(launched));

  assert.equal(spawnCalls.length, 1);
  assert.equal(brokerCalls.length, 1);
  const { args, options } = spawnCalls[0];
  assert.ok(args.includes('--remote-debugging-pipe'));
  assert.ok(args.includes('--lang=en-US'));
  assert.ok(args.includes('--window-size=1280,720'));
  assert.ok(!args.some((arg) => arg.startsWith('--remote-debugging-port')));
  assert.ok(!args.some((arg) => /sandbox/i.test(arg) && /disable|^--no-/.test(arg)));
  assert.equal(options.stdio.length, 5);
  assert.equal(options.detached, true);
  assert.equal(launched.endpoint, 'http://127.0.0.1:43117');
  assert.equal(launched.debugPort, 43117);
  assert.equal(launched.credential, brokerCalls[0].credential);
  assert.match(launched.credential, /^[a-f0-9]{64}$/);
  assert.equal(Object.prototype.propertyIsEnumerable.call(launched, 'credential'), false);
  assert.ok(launched.tokenFile.startsWith(profile + path.sep));
  assert.ok(!logged.includes(launched.credential));
  assert.ok(!launched.getLog().includes(launched.credential));

  // Even a noisy synthetic child cannot cause the credential to be logged,
  // including when the canary is split across stream chunks.
  const serialized = JSON.stringify(launched);
  assert.ok(!serialized.includes(launched.credential));
  launched.child.stdout.write(launched.credential.slice(0, 17));
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(!logged.includes(launched.credential.slice(0, 17)));
  assert.ok(!launched.getLog().includes(launched.credential.slice(0, 17)));
  launched.child.stdout.write(launched.credential.slice(17));
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(!logged.includes(launched.credential));
  assert.ok(!launched.getLog().includes(launched.credential));
  launched.child.stdout.write(launched.credential.slice(0, 9));
  await new Promise((resolve) => setImmediate(resolve));
  await launched.stop();
  assert.ok(!logged.includes(launched.credential.slice(0, 9)));
  assert.ok(!launched.getLog().includes(launched.credential.slice(0, 9)));
});

test('SEC-08 credentials and token files are unique across launches', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launch-unique-' });
  const profile = path.join(iso.root, 'profile');
  const brokerCalls = [];
  const common = {
    chromePath: '/synthetic/chrome',
    profile,
    extension: '/synthetic/extension',
    platform: 'linux', // Injected POSIX policy simulation, not Windows transport evidence.
    env: iso.spawnEnv({ CHROME_EXTRA_ARGS: '' }),
    spawnImpl: () => syntheticChild(),
    brokerFactory: syntheticBrokerFactory(brokerCalls),
    killImpl: noGroupKill,
  };
  const first = await launchChrome(common);
  const second = await launchChrome(common);
  t.after(() => stopSynthetic(first));
  t.after(() => stopSynthetic(second));
  assert.notEqual(first.credential, second.credential);
  assert.notEqual(first.tokenFile, second.tokenFile);
});

test('SEC-08 stop reports broker and credential cleanup failures and permits retry', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launch-cleanup-errors-' });
  let fail = true;
  let closeCalls = 0;
  let rmCalls = 0;
  const launched = await launchChrome({
    chromePath: '/synthetic/chrome',
    profile: path.join(iso.root, 'profile'),
    extension: '/synthetic/extension',
    platform: 'linux',
    env: iso.spawnEnv({ CHROME_EXTRA_ARGS: '' }),
    spawnImpl: () => syntheticChild(),
    brokerFactory: async () => ({
      endpoint: 'http://127.0.0.1:43117',
      webSocketEndpoint: 'ws://127.0.0.1:43117',
      port: 43117,
      async close() {
        closeCalls += 1;
        if (fail) throw new Error('synthetic broker close failure');
      },
    }),
    rmImpl: async (target, options) => {
      rmCalls += 1;
      if (fail) throw new Error('synthetic credential removal failure');
      return rmSync(target, options);
    },
    killImpl: noGroupKill,
  });
  t.after(async () => {
    fail = false;
    await launched.stop().catch(() => {});
  });
  const tokenFile = launched.tokenFile;
  await assert.rejects(launched.stop(), /cleanup/i);
  assert.equal(closeCalls, 1, 'broker cleanup must be attempted');
  assert.equal(rmCalls, 1, 'credential cleanup must still be attempted after broker failure');
  assert.equal(existsSync(tokenFile), true, 'failed credential removal must remain visible');

  fail = false;
  await launched.stop();
  assert.equal(closeCalls, 2, 'a failed stop must not memoize a permanent false success');
  assert.equal(rmCalls, 2, 'credential removal must be retryable');
  assert.equal(existsSync(tokenFile), false);
});

testPosix('SEC-08 credential error metadata cannot escape the profile through symlink/..', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-credential-metadata-symlink-' });
  const profile = path.join(iso.root, 'profile');
  const outside = path.join(iso.root, 'outside');
  const target = path.join(outside, 'child');
  mkdirSync(profile, { recursive: true });
  mkdirSync(target, { recursive: true });
  symlinkSync(target, path.join(profile, 'link'), 'dir');
  const filename = `.hermes-cdp-${'a'.repeat(32)}.token`;
  const sentinel = path.join(outside, filename);
  writeFileSync(sentinel, 'synthetic-outside-sentinel\n', { mode: 0o600 });
  // Keep link/.. literal: path.resolve() would lexically hide the traversal.
  const candidate = `${profile}/link/../${filename}`;
  let rmCalls = 0;
  await assert.rejects(launchChrome({
    chromePath: '/synthetic/chrome',
    profile,
    extension: '/synthetic/extension',
    platform: 'linux',
    env: iso.spawnEnv({ CHROME_EXTRA_ARGS: '' }),
    credentialFactory: () => '06'.repeat(32),
    credentialWriterImpl: async () => {
      const error = new Error('synthetic forged writer metadata');
      Object.defineProperty(error, 'credentialFile', { value: candidate, enumerable: false });
      throw error;
    },
    spawnImpl: () => { throw new Error('spawn must not follow forged metadata'); },
    rmImpl: async (targetPath, options) => {
      rmCalls += 1;
      return rm(targetPath, options);
    },
    killImpl: noGroupKill,
  }), /forged writer metadata/);
  assert.equal(rmCalls, 0, 'lexically normalized symlink/.. metadata must not authorize deletion');
  assert.equal(existsSync(sentinel), true, 'the out-of-profile sentinel must survive');
});

testPosix('SEC-08 credential writer creates unique private 0600 files', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-credential-writer-' });
  const profile = path.join(iso.root, 'profile');
  mkdirSync(profile, { recursive: true });
  const first = await writeCdpCredentialFile(profile, 'a'.repeat(64));
  const second = await writeCdpCredentialFile(profile, 'b'.repeat(64));
  assert.notEqual(first, second);
  for (const file of [first, second]) {
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.match(readFileSync(file, 'utf8').trim(), /^[a-f0-9]{64}$/);
  }
});

test('SEC-08 credential writer refuses win32 before open or file creation', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-credential-win32-refusal-' });
  const profile = path.join(iso.root, 'profile');
  mkdirSync(profile, { recursive: true });
  let opens = 0;
  await assert.rejects(writeCdpCredentialFile(profile, 'a'.repeat(64), {
    platform: 'win32',
    open: async () => {
      opens += 1;
      throw new Error('the win32 refusal must happen before open');
    },
  }), /win32|ACL|credential/i);
  assert.equal(opens, 0);
  assert.deepEqual(readdirSync(profile), []);
});

test('SEC-08 synthetic fd3/fd4 Chrome works end-to-end without a native TCP argument', async (t) => {
  if (skipWindowsLiveTransport(t)) return;
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launch-pipe-e2e-' });
  const profile = path.join(iso.root, 'profile');
  const record = path.join(iso.root, 'args.json');
  const executable = path.join(iso.root, 'synthetic-chrome.cjs');
  const script = String.raw`#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(process.env.SYNTHETIC_ARG_RECORD, JSON.stringify(process.argv.slice(2)));
const input = fs.createReadStream(null, { fd: 3 });
const output = fs.createWriteStream(null, { fd: 4 });
let pending = '';
const separator = String.fromCharCode(0);
input.on('data', (chunk) => {
  pending += chunk.toString('utf8');
  let end = pending.indexOf(separator);
  while (end !== -1) {
    const frame = pending.slice(0, end);
    pending = pending.slice(end + 1);
    if (frame) {
      const message = JSON.parse(frame);
      const result = message.method === 'Browser.getVersion'
        ? { product: 'SyntheticPipe', protocolVersion: '1.3' }
        : message.method === 'Target.getTargets' ? { targetInfos: [] } : {};
      output.write(JSON.stringify({ id: message.id, result }) + separator);
    }
    end = pending.indexOf(separator);
  }
});
input.on('error', () => process.exit(2));
output.on('error', () => process.exit(3));
setInterval(() => {}, 1000);
`;
  writeFileSync(executable, script, { mode: 0o700 });
  chmodSync(executable, 0o700);
  let spawnedArgs = null;
  const spawnImpl = (command, args, options) => {
    spawnedArgs = args;
    return spawn(command, args, options);
  };
  let launched = null;
  t.after(async () => { if (launched) await launched.stop(); });
  launched = await launchChrome({
    chromePath: executable,
    profile,
    extension: '/synthetic/extension',
    env: iso.spawnEnv({ CHROME_EXTRA_ARGS: '', SYNTHETIC_ARG_RECORD: record }),
    timeoutMs: 5000,
    detached: false,
    spawnImpl,
  });
  const version = await launched.waitForDevTools();
  assert.equal(version.product, 'SyntheticPipe');
  const remote = await callBrowserCdp('Browser.getVersion', {}, {
    endpoint: launched.endpoint,
    credential: launched.credential,
  });
  assert.equal(remote.product, 'SyntheticPipe');
  const unauthorized = await fetch(`${launched.endpoint}/json/version`);
  assert.equal(unauthorized.status, 401);
  const recordedArgs = JSON.parse(readFileSync(record, 'utf8'));
  assert.deepEqual(recordedArgs, spawnedArgs);
  assert.ok(spawnedArgs.includes('--remote-debugging-pipe'));
  assert.ok(!spawnedArgs.some((arg) => arg.startsWith('--remote-debugging-port')));
  assert.equal(launched.nativeEndpoint, null);
  assert.equal(statSync(launched.tokenFile).mode & 0o777, 0o600);
  assert.equal(Object.prototype.propertyIsEnumerable.call(launched, 'credential'), false);
  await launched.stop();
  launched = null;
});

test('SEC-08 direct fixed-port launch is rejected before spawn', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launch-fixed-' });
  let spawns = 0;
  await assert.rejects(launchChrome({
    chromePath: '/synthetic/chrome',
    profile: path.join(iso.root, 'profile'),
    extension: '/synthetic/extension',
    debugPort: 9222,
    env: iso.spawnEnv({ CHROME_EXTRA_ARGS: '' }),
    spawnImpl: () => { spawns += 1; return syntheticChild(); },
  }), /fixed|ephemeral/i);
  assert.equal(spawns, 0);
});

test('SEC-08 unsupported pipe platforms fail closed before spawn', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launch-platform-' });
  const profile = path.join(iso.root, 'profile');
  let spawns = 0;
  await assert.rejects(launchChrome({
    chromePath: '/synthetic/chrome',
    profile,
    extension: '/synthetic/extension',
    env: iso.spawnEnv({ CHROME_EXTRA_ARGS: '' }),
    platform: 'win32',
    spawnImpl: () => { spawns += 1; return syntheticChild(); },
  }), /win32|pipe|TCP/i);
  assert.equal(spawns, 0);
  assert.equal(existsSync(profile), false, 'the transport refusal must precede profile creation');
});

test('SEC-08 pairing rejects a non-loopback endpoint before fetching', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-pair-endpoint-' });
  let fetches = 0;
  await assert.rejects(pairExtension({
    endpoint: 'http://example.test:9222',
    credential: 'ab'.repeat(32),
    token: '22'.repeat(32),
    fetchImpl: () => { fetches += 1; },
  }), /loopback/i);
  assert.equal(fetches, 0);
});
