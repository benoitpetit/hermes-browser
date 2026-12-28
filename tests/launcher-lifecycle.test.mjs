import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { BrowserLauncher } from '../src/launcher.mjs';
import { evaluateShutdownStop, readLauncherShutdownState } from '../src/launcher-shutdown.mjs';
import {
  ACTIVE_MARKER_NAME,
  cleanupOldTempDirs,
  evaluateActiveMarker,
} from '../src/cleanup.mjs';
import { registerIsolation } from './test-isolation.mjs';

let nextPid = 950000;

function fakeLaunched(profile, { exitOnStop = true, stopDelayMs = 0 } = {}) {
  mkdirSync(profile, { recursive: true });
  const child = new EventEmitter();
  child.pid = nextPid++;
  child.exitCode = null;
  child.signalCode = null;
  const transport = new EventEmitter();
  const broker = {
    transport,
    closed: false,
    async close() { this.closed = true; },
  };
  const tokenFile = path.join(profile, 'synthetic-cdp.token');
  writeFileSync(tokenFile, 'synthetic-credential\n', { mode: 0o600 });
  const launched = {
    child,
    broker,
    endpoint: 'http://127.0.0.1:43337',
    debugPort: 43337,
    credential: '04'.repeat(32),
    tokenFile,
    transport: 'remote-debugging-pipe',
    stopCalls: 0,
    cleanupCalls: 0,
    async waitForDevTools() {},
    async stop() {
      this.stopCalls += 1;
      if (!exitOnStop) return;
      const exit = () => {
        if (child.exitCode !== null) return;
        child.exitCode = 0;
        child.emit('exit', 0);
      };
      if (stopDelayMs > 0) setTimeout(exit, stopDelayMs);
      else queueMicrotask(exit);
    },
    async cleanup() {
      this.cleanupCalls += 1;
      await broker.close();
      rmSync(tokenFile, { force: true });
    },
  };
  return launched;
}

function launcherFor(iso, launched, options = {}) {
  return new BrowserLauncher({
    extensionDir: '/synthetic/extension',
    extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    token: '05'.repeat(32),
    chromePath: '/synthetic/chrome',
    env: iso.env,
    launchImpl: async () => launched,
    pairImpl: async () => {},
    ...options,
  });
}

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return predicate();
}

test('SEC-08 BrowserLauncher serializes concurrent starts', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launcher-concurrent-' });
  const profile = path.join(iso.root, 'profile');
  const launched = fakeLaunched(profile);
  let release;
  let launches = 0;
  const gate = new Promise((resolve) => { release = resolve; });
  const launcher = new BrowserLauncher({
    extensionDir: '/synthetic/extension',
    extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    token: '05'.repeat(32),
    launchImpl: async () => { launches += 1; await gate; return launched; },
    pairImpl: async () => {},
  });
  t.after(() => launcher.stop());
  const first = launcher.start({ profile, pair: false });
  const second = launcher.start({ profile, pair: false });
  const secondOutcome = second.then(() => ({ ok: true }), (error) => ({ ok: false, error }));
  // Registration is intentionally asynchronous and must finish before the
  // first launch. Wait for that boundary instead of assuming one setImmediate
  // is enough, and always release the gate so teardown cannot deadlock.
  const started = await waitFor(() => launches === 1);
  release();
  assert.equal(started, true, 'first start must reach launchImpl');
  assert.equal(launches, 1, 'second start must wait for the first start');
  await first;
  const outcome = await secondOutcome;
  assert.equal(outcome.ok, false);
  assert.match(outcome.error.message, /already running|serial/i);
  assert.equal(launches, 1);
});

test('SEC-08 stop timeout preserves live current, marker, and profile', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launcher-timeout-' });
  const profile = path.join(iso.root, 'hermes-browser-launch-timeout');
  const launched = fakeLaunched(profile, { exitOnStop: true, stopDelayMs: 120 });
  const launcher = launcherFor(iso, launched, { exitTimeoutMs: 15, tempRoot: iso.root });
  t.after(() => launcher.stop());
  await launcher.start({ pair: false });
  const selectedProfile = launcher.current?.profile ?? profile;
  const result = await launcher.stop();
  assert.equal(result.stopped, false);
  assert.equal(result.running, true);
  assert.equal(launcher.status().running, true);
  assert.equal(existsSync(selectedProfile), true, 'live profile must not be removed after timeout');
  assert.equal(existsSync(path.join(selectedProfile, ACTIVE_MARKER_NAME)), true, 'live profile must stay marked');

  // Let the synthetic child exit naturally; cleanup may then release state.
  launched.child.exitCode = 0;
  launched.child.emit('exit', 0);
  await waitFor(() => !launcher.status().running);
});

test('SEC-08 dead-child profile cleanup failure is honest and retryable', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launcher-cleanup-failure-' });
  const urlCanary = 'dead-child-url-secret';
  let launched;
  const launcher = launcherFor(iso, null, {
    tempRoot: iso.root,
    launchImpl: async (options) => {
      launched = fakeLaunched(options.profile);
      // Keep the credential in place so recursive profile removal is the
      // operation responsible for deleting it in this fault-injection case.
      launched.cleanup = async () => {};
      return launched;
    },
    rmImpl: async () => { throw new Error('synthetic profile removal failure'); },
  });
  await launcher.start({
    pair: false,
    url: `https://user:pass@example.test/?access_token=${urlCanary}`,
  });
  const profile = launcher.current.profile;
  const tokenFile = launched.tokenFile;
  const statusBefore = readLauncherShutdownState(launcher);
  launched.child.exitCode = 0;
  try {
    const stopResult = await launcher.stop();
    const statusAfter = readLauncherShutdownState(launcher);
    assert.deepEqual(stopResult, { running: false, stopped: false });
    assert.equal(statusAfter.running, true, 'failed cleanup must retain visible launcher state');
    const wireStatus = JSON.parse(JSON.stringify(launcher.status()));
    assert.equal(wireStatus.url, null, 'retained dead-child status must not serialize raw URL secrets');
    assert.equal(JSON.stringify(wireStatus).includes(urlCanary), false);
    assert.equal(JSON.stringify(wireStatus).includes('user:pass'), false);
    assert.equal(launcher.getRemoteConfig(), null, 'dead-child cleanup state must not expose CDP credentials');
    assert.equal(
      evaluateShutdownStop({ stopResult, statusBefore, statusAfter, livePids: [] }).clean,
      false,
      'a dead child does not make failed profile/credential cleanup clean',
    );
    assert.equal(existsSync(profile), true);
    assert.equal(existsSync(tokenFile), true, 'the synthetic credential must remain for honest failure evidence');
  } finally {
    launcher.rmImpl = rm;
    await launcher.stop();
  }
  assert.equal(existsSync(profile), false, 'a later stop must be able to retry failed cleanup');
  assert.equal(launcher.status().running, false);
});

test('SEC-08 retained cleanup status is wire-stable and does not extend raw URL exposure', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launcher-retained-status-' });
  const launcher = launcherFor(iso, null);
  const canary = 'url-secret-canary';
  launcher.cleanupFailure = {
    profile: path.join(iso.root, 'profile'),
    temp: false,
    url: `https://user:pass@example.test/?access_token=${canary}`,
    headless: false,
  };
  const wire = JSON.parse(JSON.stringify(launcher.status()));
  assert.equal(wire.running, true);
  assert.equal(Object.hasOwn(wire, 'pid'), true, 'retained no-child status must keep the pid key');
  assert.equal(wire.pid, null);
  assert.equal(Object.hasOwn(wire, 'url'), true);
  assert.equal(wire.url, null, 'retained cleanup must not extend raw URL credential exposure');
  assert.equal(JSON.stringify(wire).includes(canary), false);
  assert.equal(JSON.stringify(wire).includes('user:pass'), false);
  assert.equal(launcher.getRemoteConfig(), null, 'cleanup-only state must not expose a CDP credential');
});

test('SEC-08 natural child exit cleans broker, token, marker, current, and temp profile', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launcher-natural-' });
  const launched = fakeLaunched(path.join(iso.root, 'placeholder'));
  const launcher = launcherFor(iso, launched, { tempRoot: iso.root });
  await launcher.start({ pair: false });
  const profile = launcher.current.profile;
  const marker = path.join(profile, ACTIVE_MARKER_NAME);
  assert.equal(existsSync(marker), true);

  launched.child.exitCode = 0;
  launched.child.emit('exit', 0);
  assert.ok(await waitFor(() => !launcher.status().running));
  assert.equal(launched.broker.closed, true);
  assert.equal(existsSync(launched.tokenFile), false);
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(profile), false);
});

test('SEC-08 natural transport exit stops and cleans the launch', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launcher-transport-' });
  const launched = fakeLaunched(path.join(iso.root, 'placeholder'));
  const launcher = launcherFor(iso, launched, { tempRoot: iso.root });
  await launcher.start({ pair: false });
  const profile = launcher.current.profile;
  launched.broker.transport.emit('close');
  assert.ok(await waitFor(() => !launcher.status().running));
  assert.equal(launched.stopCalls > 0, true);
  assert.equal(launched.broker.closed, true);
  assert.equal(existsSync(profile), false);
});

test('SEC-08 active marker protects a live profile and stop unregisters before rm', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launcher-marker-' });
  const events = [];
  const launched = fakeLaunched(path.join(iso.root, 'placeholder'));
  const launcher = launcherFor(iso, launched, {
    tempRoot: iso.root,
    unregisterTempDirImpl: async (dir) => {
      events.push(`unregister:${existsSync(dir)}`);
      const { unregisterActiveTempDir } = await import('../src/cleanup.mjs');
      return unregisterActiveTempDir(dir);
    },
    rmImpl: async (dir, options) => {
      events.push(`rm:${existsSync(path.join(dir, ACTIVE_MARKER_NAME))}`);
      const { rm } = await import('node:fs/promises');
      return rm(dir, options);
    },
  });
  await launcher.start({ pair: false });
  const profile = launcher.current.profile;
  const markerPath = path.join(profile, ACTIVE_MARKER_NAME);
  const marker = JSON.parse(readFileSync(markerPath, 'utf8'));
  assert.equal(marker.purpose, 'browser-profile');
  assert.equal(marker.pid, process.pid);
  assert.deepEqual(await evaluateActiveMarker(profile, { isProcessAlive: () => true }), { status: 'live', pid: process.pid });

  const cleanup = await cleanupOldTempDirs({
    roots: [iso.root],
    maxAgeMs: 0,
    now: Date.now() + 25 * 60 * 60 * 1000,
    isProcessAlive: () => true,
  });
  assert.equal(existsSync(profile), true, 'live active profile must survive startup cleanup');
  assert.ok(cleanup.skipped.some((entry) => entry.path === profile && entry.reason === 'active-marker-live'));

  const result = await launcher.stop();
  assert.equal(result.stopped, true);
  assert.equal(existsSync(markerPath), false);
  assert.equal(existsSync(profile), false);
  assert.deepEqual(events, ['unregister:true', 'rm:false']);
});

test('SEC-08 registration failure fails closed before launch and cleans temporary state', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launcher-register-fail-' });
  let launches = 0;
  const events = [];
  const launcher = new BrowserLauncher({
    extensionDir: '/synthetic/extension',
    extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    token: '05'.repeat(32),
    tempRoot: iso.root,
    launchImpl: async () => { launches += 1; throw new Error('must not launch'); },
    registerTempDirImpl: async () => { throw new Error('synthetic registration failure'); },
    unregisterTempDirImpl: async (dir) => { events.push(`unregister:${dir}`); },
    rmImpl: async (dir) => { events.push(`rm:${dir}`); rmSync(dir, { recursive: true, force: true }); },
  });
  await assert.rejects(launcher.start({ pair: false }), /registration/i);
  assert.equal(launches, 0);
  assert.equal(events.length, 2);
  assert.match(events[0], /^unregister:/);
  assert.match(events[1], /^rm:/);
  assert.equal(launcher.status().running, false);
});

test('SEC-08 launch rejection with a live child preserves marked state until actual exit', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launcher-error-live-' });
  const launched = fakeLaunched(path.join(iso.root, 'placeholder'), { exitOnStop: false });
  const launcher = launcherFor(iso, launched, {
    exitTimeoutMs: 15,
    tempRoot: iso.root,
    launchImpl: async () => {
      const error = new Error('synthetic post-spawn launch failure');
      Object.defineProperty(error, 'launched', { value: launched, enumerable: false });
      throw error;
    },
  });
  t.after(async () => {
    if (launched.child.exitCode === null) {
      launched.child.exitCode = 0;
      launched.child.emit('exit', 0);
    }
    await launcher.stop();
  });

  await assert.rejects(launcher.start({ pair: false }), /post-spawn/);
  const profile = launcher.current?.profile;
  assert.ok(profile, 'live post-spawn failure must remain visible as current');
  assert.equal(launcher.status().running, true);
  assert.equal(existsSync(path.join(profile, ACTIVE_MARKER_NAME)), true);
  assert.equal(existsSync(profile), true);

  launched.child.exitCode = 0;
  launched.child.emit('exit', 0);
  assert.ok(await waitFor(() => !launcher.status().running));
  assert.equal(existsSync(profile), false);
});

test('SEC-08 synchronous transport close cannot re-enter stop or cleanup', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launcher-reentrant-' });
  const launched = fakeLaunched(path.join(iso.root, 'placeholder'));
  const baseStop = launched.stop.bind(launched);
  let closeEmitted = false;
  launched.stop = async () => {
    if (!closeEmitted) {
      closeEmitted = true;
      launched.broker.transport.emit('close');
    }
    return baseStop();
  };
  const launcher = launcherFor(iso, launched, { tempRoot: iso.root });
  t.after(() => launcher.stop());
  await launcher.start({ pair: false });
  const result = await launcher.stop();
  assert.equal(result.stopped, true);
  assert.equal(launched.stopCalls, 1, 'synchronous close must share the in-flight stop');
  assert.equal(launched.cleanupCalls, 1, 'exit and stop must share one cleanup');
});

test('SEC-08 unexpected Chrome exit after readiness notifies once after cleanup', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launcher-unexpected-exit-' });
  const profile = path.join(iso.root, 'profile-unexpected');
  const launched = fakeLaunched(profile, { exitOnStop: false });
  const events = [];
  const launcher = launcherFor(iso, launched, {
    onUnexpectedExit: (info) => events.push(info),
  });
  t.after(() => launcher.stop());
  await launcher.start({ profile, pair: false });
  assert.equal(launcher.status().running, true);
  launched.child.exitCode = 0;
  launched.child.emit('exit', 0);
  assert.equal(await waitFor(() => events.length === 1), true);
  assert.deepEqual(events, [{ reason: 'chrome-exited' }]);
  assert.equal(await waitFor(() => launcher.status().running === false), true);
  assert.equal(launched.broker.closed, true, 'broker cleanup must complete before the notification');
  assert.equal(existsSync(launched.tokenFile), false, 'credential cleanup must complete before the notification');
  // Duplicate exit events or a later stop never replay the notification.
  launched.child.emit('exit', 0);
  await launcher.stop();
  assert.equal(events.length, 1);
});

test('SEC-08 stop-initiated exit does not trigger onUnexpectedExit', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launcher-expected-stop-' });
  const profile = path.join(iso.root, 'profile-expected');
  const launched = fakeLaunched(profile, { exitOnStop: true });
  const events = [];
  const launcher = launcherFor(iso, launched, {
    onUnexpectedExit: (info) => events.push(info),
  });
  t.after(() => launcher.stop());
  await launcher.start({ profile, pair: false });
  const result = await launcher.stop();
  assert.equal(result.stopped, true);
  assert.equal(events.length, 0, 'a requested stop is expected, not an unexpected loss');
});
