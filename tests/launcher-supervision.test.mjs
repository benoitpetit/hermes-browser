import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { BrowserLauncher } from '../src/launcher.mjs';
import { evaluateShutdownStop, readLauncherShutdownState } from '../src/launcher-shutdown.mjs';
import { launchChrome, writeCdpCredentialFile } from '../scripts/chrome-launch.mjs';
import { CDP_BROKER_PROOF_PATH } from '../src/cdp-broker-protocol.mjs';
import { ACTIVE_MARKER_NAME, unregisterActiveTempDir } from '../src/cleanup.mjs';
import { registerIsolation } from './test-isolation.mjs';

let nextPid = 970000;

function syntheticChild({ ignoreSignals = [] } = {}) {
  const child = new EventEmitter();
  child.pid = nextPid++;
  child.exitCode = null;
  child.signalCode = null;
  child.signals = [];
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdio = [null, child.stdout, child.stderr, new PassThrough(), new PassThrough()];
  child.kill = (signal) => {
    child.signals.push(signal);
    if ((child.exitCode !== null && child.exitCode !== undefined)
      || (child.signalCode !== null && child.signalCode !== undefined)) return true;
    if (ignoreSignals.includes(signal)) return true;
    child.signalCode = signal;
    child.emit('exit', null, signal);
    return true;
  };
  child.forceExit = () => {
    if ((child.exitCode !== null && child.exitCode !== undefined)
      || (child.signalCode !== null && child.signalCode !== undefined)) return;
    child.exitCode = 0;
    child.emit('exit', 0);
  };
  return child;
}

function syntheticLaunch(profile, child = syntheticChild(), tokenName = 'synthetic-cdp.token') {
  mkdirSync(profile, { recursive: true });
  const transport = new EventEmitter();
  const broker = {
    transport,
    closed: false,
    async close() { this.closed = true; },
  };
  const tokenFile = path.join(profile, tokenName);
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
    async waitForDevTools() {},
    async stop({ signalChild = true } = {}) {
      this.stopCalls += 1;
      if (signalChild) child.kill('SIGTERM');
      await broker.close();
      rmSync(tokenFile, { force: true });
    },
  };
  return launched;
}

function launcherFor(iso, launchImpl, options = {}) {
  return new BrowserLauncher({
    extensionDir: '/synthetic/extension',
    extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    token: '05'.repeat(32),
    chromePath: '/synthetic/chrome',
    env: iso.env,
    tempRoot: iso.root,
    exitTimeoutMs: 50,
    termGraceMs: 10,
    launchImpl,
    pairImpl: async () => {},
    ...options,
  });
}

async function waitFor(predicate, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  return predicate();
}

async function outcome(promise) {
  return promise.then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
}

async function within(promise, timeoutMs = 100) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timeout: true }), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function callSpawnHook(options, launched, profile) {
  if (typeof options.onSpawn !== 'function') return undefined;
  return options.onSpawn(launched.child, {
    detached: options.detached,
    signal: options.signal,
    stop: launched.stop.bind(launched),
    profile,
    tokenFile: launched.tokenFile,
  });
}

test('SEC-08 supervision: stop aborts a pre-spawn hang and cleans without a child', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-supervision-pre-spawn-' });
  const launched = syntheticLaunch(path.join(iso.root, 'unused'));
  let launchOptions;
  let release;
  let spawnSpyCalls = 0;
  const launcher = launcherFor(iso, async (options) => {
    launchOptions = options;
    return new Promise((resolve, reject) => {
      release = () => resolve(launched);
      options.signal?.addEventListener('abort', () => reject(options.signal.reason), { once: true });
    });
  }, { onSpawn: () => { spawnSpyCalls += 1; } });

  const startOutcome = outcome(launcher.start({ pair: false }));
  assert.ok(await waitFor(() => launchOptions), 'launchImpl must start');
  const profile = launchOptions.profile;
  const stopPromise = launcher.stop();
  const stopResult = await within(stopPromise);
  release?.();
  const startResult = await within(startOutcome);
  await within(stopPromise);
  launched.child.forceExit();
  await launcher.stop();

  assert.equal(stopResult.timeout, undefined, 'stop must not wait behind the start queue');
  assert.equal(stopResult.stopped, true);
  assert.equal(startResult.ok, false);
  assert.match(startResult.error?.message ?? '', /abort/i);
  assert.equal(spawnSpyCalls, 0, 'no child exists before spawn');
  assert.equal(launchOptions.detached, false);
  assert.ok(launchOptions.signal instanceof AbortSignal);
  assert.equal(typeof launchOptions.onSpawn, 'function');
  assert.equal(existsSync(profile), false, 'pre-spawn temporary state must be removed');
});

test('SEC-08 supervision: settled pre-spawn cleanup failure remains visible and retryable', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-supervision-settled-cleanup-failure-' });
  let launchOptions;
  const launcher = launcherFor(iso, async (options) => {
    launchOptions = options;
    writeFileSync(path.join(options.profile, 'synthetic-cdp.token'), 'synthetic-credential\n', { mode: 0o600 });
    return new Promise((resolve, reject) => {
      options.signal?.addEventListener('abort', () => reject(options.signal.reason), { once: true });
    });
  }, {
    rmImpl: async () => { throw new Error('synthetic settled profile removal failure'); },
  });

  const startOutcome = outcome(launcher.start({ pair: false }));
  assert.ok(await waitFor(() => launchOptions), 'launchImpl must be pending');
  const profile = launchOptions.profile;
  const tokenFile = path.join(profile, 'synthetic-cdp.token');
  const statusBefore = readLauncherShutdownState(launcher);
  let retryResult;
  try {
    const stopResult = await within(launcher.stop(), 500);
    const statusAfter = readLauncherShutdownState(launcher);
    assert.deepEqual(stopResult, { running: false, stopped: false });
    assert.equal(statusAfter.running, true, 'settled cleanup failure must remain visible after the request leaves');
    assert.equal(launcher.status().running, true, 'public status must not erase retained cleanup state');
    assert.equal(
      evaluateShutdownStop({ stopResult, statusBefore, statusAfter, livePids: [] }).clean,
      false,
    );
    assert.equal(existsSync(profile), true);
    assert.equal(existsSync(tokenFile), true);
  } finally {
    launcher.rmImpl = rm;
    retryResult = await within(launcher.stop(), 500);
  }
  assert.deepEqual(retryResult, { running: false, stopped: true });
  assert.equal(existsSync(profile), false, 'stop must retry the retained detached cleanup');
  assert.equal(launcher.status().running, false);
  assert.equal((await within(startOutcome, 500)).ok, false);
});

test('SEC-08 supervision: concurrent detached-cleanup retries are single-flight', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-supervision-cleanup-single-flight-' });
  const profile = path.join(iso.root, 'profile');
  let failLaunch = true;
  let launched = null;
  let unregisterCalls = 0;
  let releaseRetry;
  const retryGate = new Promise((resolve) => { releaseRetry = resolve; });
  const launcher = launcherFor(iso, async () => {
    if (failLaunch) throw new Error('synthetic detached cleanup setup failure');
    return launched;
  }, {
    unregisterTempDirImpl: async (dir) => {
      unregisterCalls += 1;
      if (unregisterCalls === 1) throw new Error('synthetic initial unregister failure');
      await retryGate;
      return unregisterActiveTempDir(dir);
    },
  });
  await assert.rejects(launcher.start({ profile, pair: false }), /cleanup/i);
  assert.ok(launcher.cleanupFailure, 'the fixture must create a retained detached cleanup');

  let stopA = null;
  let stopB = null;
  try {
    stopA = launcher.stop();
    stopB = launcher.stop();
    assert.ok(await waitFor(() => unregisterCalls >= 2), 'the retry must reach unregister');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(unregisterCalls, 2, 'concurrent stop calls must share one detached cleanup');
    releaseRetry();
    const results = await Promise.all([stopA, stopB]);
    assert.deepEqual(results, [
      { running: false, stopped: true },
      { running: false, stopped: true },
    ]);
  } finally {
    releaseRetry();
    await Promise.allSettled([stopA, stopB].filter(Boolean));
  }

  // A new launch may start only after the shared cleanup has finished. No
  // delayed second retry may unregister this new launch's marker or return a
  // stale result after re-reading the new active state.
  failLaunch = false;
  launched = syntheticLaunch(profile);
  await launcher.start({ profile, pair: false });
  assert.equal(existsSync(path.join(profile, ACTIVE_MARKER_NAME)), true);
  const finalStop = await launcher.stop();
  assert.deepEqual(finalStop, { running: false, stopped: true });
  assert.equal(existsSync(path.join(profile, ACTIVE_MARKER_NAME)), false);
  assert.equal(existsSync(profile), true);
});

test('SEC-08 supervision: stop re-reads a new start admitted while an older stop waits', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-supervision-stop-new-start-reread-' });
  const oldProfile = path.join(iso.root, 'old-profile');
  const newProfile = path.join(iso.root, 'new-profile');
  let launchCalls = 0;
  let oldOptions;
  let newStartOutcome = null;
  const launcher = launcherFor(iso, (options) => {
    launchCalls += 1;
    if (launchCalls === 1) {
      oldOptions = options;
      return new Promise((resolve, reject) => {
        options.signal?.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      });
    }
    // The new start remains pre-onSpawn and does not cooperate with abort.
    return new Promise(() => {});
  });

  const oldStartOutcome = outcome(launcher.start({ profile: oldProfile, pair: false }));
  assert.ok(await waitFor(() => oldOptions), 'the older start must be pending');
  const oldRequest = [...launcher.startRequests][0];
  const admitNewStart = () => {
    newStartOutcome = outcome(launcher.start({ profile: newProfile, pair: false }));
  };
  // finishRequest is registered before this reaction, so the old request is
  // settled and a new start is admitted before stop's allSettled continuation.
  oldRequest.operation.then(admitNewStart, admitNewStart);
  let stopResult;
  try {
    stopResult = await within(launcher.stop(), 500);
    assert.ok(await waitFor(() => newStartOutcome), 'the new start must be admitted during stop');
    assert.deepEqual(stopResult, { running: true, stopped: false });
    assert.equal(launcher.getShutdownState().startPending, true);
  } finally {
    await within(launcher.stop(), 500);
    await within(oldStartOutcome, 500);
    if (newStartOutcome) await within(newStartOutcome, 500);
  }
});

test('SEC-08 supervision: stop cleans every distinct handle generation', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-supervision-all-generations-' });
  const profile = path.join(iso.root, 'profile');
  const childA = syntheticChild();
  const childB = syntheticChild();
  const facade = syntheticLaunch(profile, childA, 'credential-A.token');
  const finalHandle = syntheticLaunch(profile, childB, 'credential-B.token');
  const launcher = launcherFor(iso, async (options) => {
    await callSpawnHook(options, facade, profile);
    return finalHandle;
  });

  await launcher.start({ profile, pair: false });
  assert.equal(facade.broker.closed, false);
  assert.equal(finalHandle.broker.closed, false);
  assert.equal(existsSync(facade.tokenFile), true);
  assert.equal(existsSync(finalHandle.tokenFile), true);
  const stopResult = await launcher.stop();
  assert.deepEqual(stopResult, { running: false, stopped: true });
  assert.equal(facade.broker.closed, true, 'the facade broker must not be retired without cleanup');
  assert.equal(finalHandle.broker.closed, true);
  assert.equal(existsSync(facade.tokenFile), false, 'the facade credential must not be orphaned');
  assert.equal(existsSync(finalHandle.tokenFile), false);
  assert.notEqual(childA.signalCode, null, 'the facade child must also be terminated');
  assert.notEqual(childB.signalCode, null);
  assert.equal(existsSync(profile), true);
});

test('SEC-08 supervision: repeated onSpawn cannot replace an earlier resource owner', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-supervision-repeated-spawn-' });
  const profile = path.join(iso.root, 'profile');
  const childA = syntheticChild();
  const childB = syntheticChild();
  const first = syntheticLaunch(profile, childA, 'credential-A.token');
  const second = syntheticLaunch(profile, childB, 'credential-B.token');
  const launcher = launcherFor(iso, async (options) => {
    await callSpawnHook(options, first, profile);
    await callSpawnHook(options, second, profile);
    return second;
  });

  await launcher.start({ profile, pair: false });
  const stopResult = await launcher.stop();
  assert.deepEqual(stopResult, { running: false, stopped: true });
  assert.notEqual(childA.signalCode, null, 'the first onSpawn child must not be orphaned');
  assert.equal(first.broker.closed, true, 'the first onSpawn broker must not be orphaned');
  assert.equal(existsSync(first.tokenFile), false, 'the first onSpawn credential must not be orphaned');
  assert.notEqual(childB.signalCode, null);
  assert.equal(second.broker.closed, true);
  assert.equal(existsSync(second.tokenFile), false);
});

test('SEC-08 supervision: concurrent first onSpawn calls share one resource owner', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-supervision-concurrent-spawn-' });
  const profile = path.join(iso.root, 'profile');
  const childA = syntheticChild();
  const childB = syntheticChild();
  const first = syntheticLaunch(profile, childA, 'credential-A.token');
  const second = syntheticLaunch(profile, childB, 'credential-B.token');
  const observedPids = new Map();
  let launcher;
  launcher = launcherFor(iso, async (options) => {
    await Promise.all([
      callSpawnHook(options, first, profile),
      callSpawnHook(options, second, profile),
    ]);
    return second;
  }, {
    onSpawn: (child) => {
      observedPids.set(child.pid, launcher.status().pid);
    },
  });

  await launcher.start({ profile, pair: false });
  const ownedChildren = launcher.current.resources.map((resource) => resource.launched.child);
  const stopResult = await launcher.stop();
  assert.deepEqual(stopResult, { running: false, stopped: true });
  assert.equal(ownedChildren.includes(childA), true, 'the concurrent first onSpawn owner must be retained');
  assert.equal(ownedChildren.includes(childB), true);
  assert.equal(observedPids.get(childA.pid), childA.pid, 'each external hook must observe its own spawned PID');
  assert.equal(observedPids.get(childB.pid), childB.pid);
  assert.notEqual(childA.signalCode, null);
  assert.equal(first.broker.closed, true);
  assert.equal(existsSync(first.tokenFile), false);
  assert.notEqual(childB.signalCode, null);
  assert.equal(second.broker.closed, true);
  assert.equal(existsSync(second.tokenFile), false);
});

test('SEC-08 supervision: final error handle is adopted after its onSpawn facade was cleaned', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-supervision-cleaned-facade-final-handle-' });
  const profile = path.join(iso.root, 'profile');
  const child = syntheticChild();
  const facadeLaunched = syntheticLaunch(profile, child);
  let finalLaunched = null;
  let releaseLaunch;
  let failFinalStop = true;
  const launcher = launcherFor(iso, async (options) => {
    await callSpawnHook(options, facadeLaunched, profile);
    return new Promise((resolve, reject) => {
      releaseLaunch = () => {
        finalLaunched = syntheticLaunch(profile, child);
        const baseStop = finalLaunched.stop.bind(finalLaunched);
        finalLaunched.stop = async (...args) => {
          if (failFinalStop) throw new Error('synthetic final-generation stop failure');
          return baseStop(...args);
        };
        const error = new Error('synthetic final handle error');
        Object.defineProperty(error, 'launched', { value: finalLaunched, enumerable: false });
        reject(error);
      };
    });
  }, { exitTimeoutMs: 500 });

  const startOutcome = outcome(launcher.start({ profile, pair: false }));
  assert.ok(await waitFor(() => releaseLaunch && launcher.current), 'the onSpawn facade must exist');
  const facade = launcher.current;
  const statusBefore = readLauncherShutdownState(launcher);
  const stopPromise = launcher.stop();
  assert.ok(await waitFor(() => facade.cleaned), 'the facade must clean before the final handle arrives');
  releaseLaunch();
  let retryResult;
  try {
    const stopResult = await within(stopPromise, 1000);
    const statusAfter = readLauncherShutdownState(launcher);
    assert.deepEqual(stopResult, { running: false, stopped: false });
    assert.equal(statusAfter.running, true, 'the final resource generation must remain visible');
    assert.equal(existsSync(path.join(profile, ACTIVE_MARKER_NAME)), true, 'adoption after a cleaned facade must retain a live-owner marker');
    assert.equal(
      evaluateShutdownStop({ stopResult, statusBefore, statusAfter, livePids: [] }).clean,
      false,
    );
    assert.equal(existsSync(finalLaunched.tokenFile), true);
    assert.equal(finalLaunched.broker.closed, false, 'the late broker must remain as failure evidence');
    assert.equal((await within(startOutcome, 1000)).ok, false);
  } finally {
    failFinalStop = false;
    retryResult = await within(launcher.stop(), 1000);
  }
  assert.deepEqual(retryResult, { running: false, stopped: true });
  assert.equal(existsSync(finalLaunched.tokenFile), false);
  assert.equal(finalLaunched.broker.closed, true);
  assert.equal(existsSync(profile), true);
  assert.equal(launcher.status().running, false);
});

test('SEC-08 supervision: temporary profile rm waits until no final handle can arrive', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-supervision-temp-rm-generation-' });
  const child = syntheticChild();
  let profile;
  let facadeLaunched;
  let finalLaunched = null;
  let releaseLaunch;
  let failFinalStop = true;
  let rmCalls = 0;
  let releaseRm;
  const rmGate = new Promise((resolve) => { releaseRm = resolve; });
  const launcher = launcherFor(iso, async (options) => {
    profile = options.profile;
    facadeLaunched = syntheticLaunch(profile, child, 'facade.token');
    await callSpawnHook(options, facadeLaunched, profile);
    return new Promise((resolve, reject) => {
      releaseLaunch = () => {
        finalLaunched = syntheticLaunch(profile, child, 'final.token');
        const baseStop = finalLaunched.stop.bind(finalLaunched);
        finalLaunched.stop = async (...args) => {
          if (failFinalStop) throw new Error('synthetic temp-generation stop failure');
          return baseStop(...args);
        };
        const error = new Error('synthetic temp-generation handle error');
        Object.defineProperty(error, 'launched', { value: finalLaunched, enumerable: false });
        reject(error);
      };
    });
  }, {
    tempRoot: iso.root,
    exitTimeoutMs: 500,
    rmImpl: async (target, options) => {
      rmCalls += 1;
      await rmGate;
      return rm(target, options);
    },
  });

  const startOutcome = outcome(launcher.start({ pair: false }));
  assert.ok(await waitFor(() => releaseLaunch && launcher.current), 'the temporary onSpawn facade must exist');
  const facade = launcher.current;
  const stopPromise = launcher.stop();
  assert.ok(await waitFor(() => facade.cleaned || rmCalls > 0), 'resource cleanup must reach the defer/rm boundary');
  const rmCallsBeforeFinal = rmCalls;
  releaseLaunch();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  releaseRm();
  let retryResult;
  try {
    const stopResult = await within(stopPromise, 1000);
    assert.equal(rmCallsBeforeFinal, 0, 'temp rm must not start while a final handle can still arrive');
    assert.deepEqual(stopResult, { running: false, stopped: false });
    assert.equal(launcher.status().running, true);
    assert.equal(existsSync(profile), true, 'the new generation profile must not be recursively deleted');
    assert.equal(existsSync(finalLaunched.tokenFile), true);
    assert.equal(existsSync(path.join(profile, ACTIVE_MARKER_NAME)), true);
    assert.equal((await within(startOutcome, 1000)).ok, false);
  } finally {
    failFinalStop = false;
    releaseRm();
    retryResult = await within(launcher.stop(), 1000);
  }
  assert.deepEqual(retryResult, { running: false, stopped: true });
  assert.equal(existsSync(profile), false, 'retry may remove the temp profile after the request has settled');
});

test('SEC-08 supervision: final handle arriving during facade cleanup cannot be cleared by the old generation', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-supervision-facade-cleanup-in-flight-' });
  const profile = path.join(iso.root, 'profile');
  const child = syntheticChild();
  const facadeLaunched = syntheticLaunch(profile, child);
  let finalLaunched = null;
  let releaseLaunch;
  let failFinalStop = true;
  let resourceCleanupStarted = false;
  let releaseResourceCleanup;
  const resourceCleanupGate = new Promise((resolve) => { releaseResourceCleanup = resolve; });
  const baseFacadeStop = facadeLaunched.stop.bind(facadeLaunched);
  facadeLaunched.stop = async (...args) => {
    const result = await baseFacadeStop(...args);
    resourceCleanupStarted = true;
    await resourceCleanupGate;
    return result;
  };
  const launcher = launcherFor(iso, async (options) => {
    await callSpawnHook(options, facadeLaunched, profile);
    return new Promise((resolve, reject) => {
      releaseLaunch = () => {
        finalLaunched = syntheticLaunch(profile, child);
        const baseStop = finalLaunched.stop.bind(finalLaunched);
        finalLaunched.stop = async (...args) => {
          if (failFinalStop) throw new Error('synthetic in-flight final stop failure');
          return baseStop(...args);
        };
        const error = new Error('synthetic in-flight final handle error');
        Object.defineProperty(error, 'launched', { value: finalLaunched, enumerable: false });
        reject(error);
      };
    });
  }, { exitTimeoutMs: 500 });

  const startOutcome = outcome(launcher.start({ profile, pair: false }));
  assert.ok(await waitFor(() => releaseLaunch && launcher.current), 'the onSpawn facade must exist');
  const facade = launcher.current;
  const statusBefore = readLauncherShutdownState(launcher);
  const stopPromise = launcher.stop();
  assert.ok(await waitFor(() => resourceCleanupStarted), 'facade resource cleanup must be blocked before completion');
  assert.equal(facade.cleaned, false);
  releaseLaunch();
  // Flush the final error/catch reactions while the old resource cleanup is gated.
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  releaseResourceCleanup();
  let retryResult;
  try {
    const stopResult = await within(stopPromise, 1000);
    const statusAfter = readLauncherShutdownState(launcher);
    assert.deepEqual(stopResult, { running: false, stopped: false });
    assert.equal(statusAfter.running, true, 'the new generation must survive the old cleanup');
    assert.equal(
      evaluateShutdownStop({ stopResult, statusBefore, statusAfter, livePids: [] }).clean,
      false,
    );
    assert.equal(existsSync(path.join(profile, ACTIVE_MARKER_NAME)), true, 'the new generation must retain its active marker');
    assert.equal(existsSync(finalLaunched.tokenFile), true);
    assert.equal(finalLaunched.broker.closed, false);
    assert.equal((await within(startOutcome, 1000)).ok, false);
  } finally {
    failFinalStop = false;
    releaseResourceCleanup();
    retryResult = await within(launcher.stop(), 1000);
  }
  assert.deepEqual(retryResult, { running: false, stopped: true });
  assert.equal(existsSync(finalLaunched.tokenFile), false);
  assert.equal(finalLaunched.broker.closed, true);
  assert.equal(existsSync(path.join(profile, ACTIVE_MARKER_NAME)), false);
  assert.equal(existsSync(profile), true);
});

test('SEC-08 supervision: spawn failure cannot erase explicit-profile credential cleanup failure', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-supervision-spawn-credential-failure-' });
  const profile = path.join(iso.root, 'profile');
  const urlCanary = 'adopted-url-secret';
  let failRm = true;
  let rmCalls = 0;
  let rejectFirstRm;
  const firstRm = new Promise((_, reject) => { rejectFirstRm = reject; });
  const launcher = launcherFor(iso, (options) => launchChrome({
    ...options,
    platform: 'linux',
    credentialFactory: () => '06'.repeat(32),
    spawnImpl: () => { throw new Error('synthetic spawn failure before onSpawn'); },
    rmImpl: async (target, rmOptions) => {
      rmCalls += 1;
      if (rmCalls === 1) await firstRm;
      if (failRm) throw new Error('synthetic explicit credential removal failure');
      return rm(target, rmOptions);
    },
  }), { exitTimeoutMs: 500 });

  const startOutcome = outcome(launcher.start({
    profile,
    pair: false,
    url: `https://user:pass@example.test/?access_token=${urlCanary}`,
  }));
  assert.ok(await waitFor(() => rmCalls === 1), 'the real credential writer and failing rm must be reached');
  const credentialName = readdirSync(profile).find((name) => name.startsWith('.hermes-cdp-') && name.endsWith('.token'));
  assert.ok(credentialName, 'a real credential must exist before spawn failure cleanup');
  const tokenFile = path.join(profile, credentialName);
  const statusBefore = readLauncherShutdownState(launcher);
  const stopPromise = launcher.stop();
  rejectFirstRm(new Error('release the controlled credential removal failure'));
  let retryResult;
  try {
    const stopResult = await within(stopPromise, 1000);
    const statusAfter = readLauncherShutdownState(launcher);
    assert.deepEqual(stopResult, { running: false, stopped: false });
    assert.equal(statusAfter.running, true, 'the no-child credential handle must remain visible');
    const wireStatus = JSON.parse(JSON.stringify(launcher.status()));
    assert.equal(wireStatus.url, null, 'adopted no-child status must not serialize raw URL secrets');
    assert.equal(JSON.stringify(wireStatus).includes(urlCanary), false);
    assert.equal(JSON.stringify(wireStatus).includes('user:pass'), false);
    assert.equal(
      evaluateShutdownStop({ stopResult, statusBefore, statusAfter, livePids: [] }).clean,
      false,
    );
    assert.equal(existsSync(tokenFile), true);
    assert.equal((await within(startOutcome, 1000)).ok, false);
  } finally {
    failRm = false;
    launcher.rmImpl = rm;
    retryResult = await within(launcher.stop(), 1000);
  }
  assert.deepEqual(retryResult, { running: false, stopped: true });
  assert.equal(existsSync(tokenFile), false, 'retry must remove the explicit-profile credential');
  assert.equal(existsSync(profile), true, 'explicit profiles must be preserved');
  assert.equal(launcher.status().running, false);
});

test('SEC-08 supervision: abort during credential writing cannot memoize away late cleanup', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-supervision-late-credential-write-' });
  const profile = path.join(iso.root, 'profile');
  const tokenFile = path.join(profile, '.hermes-cdp-late.token');
  let writerCalled = false;
  let releaseWriter;
  let failRm = true;
  let rmCalls = 0;
  const writerGate = new Promise((resolve) => {
    releaseWriter = () => {
      writeFileSync(tokenFile, `${'06'.repeat(32)}\n`, { mode: 0o600 });
      resolve(tokenFile);
    };
  });
  const launcher = launcherFor(iso, (options) => launchChrome({
    ...options,
    platform: 'linux',
    credentialFactory: () => '06'.repeat(32),
    credentialWriterImpl: () => {
      writerCalled = true;
      return writerGate;
    },
    spawnImpl: () => { throw new Error('spawn must not be reached before the aborted writer settles'); },
    rmImpl: async (target, rmOptions) => {
      rmCalls += 1;
      if (failRm) throw new Error('synthetic late credential removal failure');
      return rm(target, rmOptions);
    },
  }), { exitTimeoutMs: 500 });

  const startOutcome = outcome(launcher.start({ profile, pair: false }));
  assert.ok(await waitFor(() => writerCalled), 'the controlled credential writer must be pending');
  const statusBefore = readLauncherShutdownState(launcher);
  const stopPromise = launcher.stop();
  // Let the early abort stop settle while tokenFile is still null.
  await new Promise((resolve) => setImmediate(resolve));
  releaseWriter();
  let retryResult;
  try {
    const stopResult = await within(stopPromise, 1000);
    const statusAfter = readLauncherShutdownState(launcher);
    assert.ok(rmCalls > 0, 'late credential cleanup must actually be attempted');
    assert.deepEqual(stopResult, { running: false, stopped: false });
    assert.equal(statusAfter.running, true, 'late credential failure must not disappear behind a resolved stop');
    assert.equal(
      evaluateShutdownStop({ stopResult, statusBefore, statusAfter, livePids: [] }).clean,
      false,
    );
    assert.equal(existsSync(tokenFile), true);
    assert.equal((await within(startOutcome, 1000)).ok, false);
  } finally {
    failRm = false;
    launcher.rmImpl = rm;
    retryResult = await within(launcher.stop(), 1000);
  }
  assert.deepEqual(retryResult, { running: false, stopped: true });
  assert.equal(existsSync(tokenFile), false, 'retry must remove the late-written credential');
  assert.equal(existsSync(profile), true);
  assert.equal(launcher.status().running, false);
});

test('SEC-08 supervision: writer rejection after file creation preserves credential cleanup state', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-supervision-writer-rejection-' });
  const profile = path.join(iso.root, 'profile');
  let createdPath = null;
  let syncStarted = false;
  let rejectSync;
  let failRm = true;
  let rmCalls = 0;
  const syncGate = new Promise((_, reject) => { rejectSync = reject; });
  const openImpl = async (filePath) => {
    createdPath = filePath;
    writeFileSync(filePath, 'partial-synthetic-credential\n', { mode: 0o600 });
    return {
      chmod: async () => {},
      stat: async () => ({ mode: 0o600 }),
      writeFile: async () => {},
      sync: () => {
        syncStarted = true;
        return syncGate;
      },
      close: async () => {},
    };
  };
  const rmImpl = async (target, options) => {
    rmCalls += 1;
    if (failRm) throw new Error('synthetic writer cleanup removal failure');
    return rm(target, options);
  };
  const launcher = launcherFor(iso, (options) => launchChrome({
    ...options,
    platform: 'linux',
    credentialFactory: () => '06'.repeat(32),
    credentialWriterImpl: (writerProfile, credential, writerOptions) => writeCdpCredentialFile(
      writerProfile,
      credential,
      { platform: writerOptions.platform, open: openImpl, rm: rmImpl },
    ),
    rmImpl,
    spawnImpl: () => { throw new Error('spawn must not follow a rejected writer'); },
  }), { exitTimeoutMs: 500 });

  const startOutcome = outcome(launcher.start({ profile, pair: false }));
  assert.ok(await waitFor(() => syncStarted), 'the real writer must create its file and pend in sync');
  assert.ok(createdPath && existsSync(createdPath), 'the writer fixture must create a real credential file');
  const statusBefore = readLauncherShutdownState(launcher);
  const pendingRequest = [...launcher.startRequests][0];
  const stopPromise = launcher.stop();
  rejectSync(new Error('synthetic post-create sync failure'));
  let retryResult;
  try {
    const stopResult = await within(stopPromise, 1000);
    const startResult = await within(startOutcome, 1000);
    const operationResult = await outcome(pendingRequest.operation);
    const statusAfter = readLauncherShutdownState(launcher);
    assert.ok(rmCalls > 0, 'writer and launcher cleanup must attempt removal');
    assert.deepEqual(stopResult, { running: false, stopped: false }, JSON.stringify({
      startError: String(startResult.error),
      operationError: String(operationResult.error),
      credentialFile: operationResult.error?.credentialFile ?? null,
      cleanupError: String(operationResult.error?.cleanupError ?? null),
      hasLaunched: Boolean(operationResult.error?.launched),
      createdPath,
      state: launcher.getShutdownState(),
      rmCalls,
    }));
    assert.equal(statusAfter.running, true, 'post-create writer failure must retain resource state');
    assert.equal(
      evaluateShutdownStop({ stopResult, statusBefore, statusAfter, livePids: [] }).clean,
      false,
    );
    assert.equal(existsSync(createdPath), true);
    assert.equal(startResult.ok, false);
  } finally {
    failRm = false;
    launcher.rmImpl = rm;
    retryResult = await within(launcher.stop(), 1000);
  }
  assert.deepEqual(retryResult, { running: false, stopped: true });
  assert.equal(existsSync(createdPath), false, 'retry must remove the post-create writer credential');
  assert.equal(existsSync(profile), true);
  assert.equal(launcher.status().running, false);
});

test('SEC-08 supervision: start timeout bounds a never-settling launch and late settlement is cleaned', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-supervision-start-timeout-' });
  const profile = path.join(iso.root, 'profile');
  const launched = syntheticLaunch(profile);
  let releaseLaunch;
  const launcher = launcherFor(iso, () => new Promise((resolve) => {
    releaseLaunch = () => resolve(launched);
  }), { startTimeoutMs: 40 });

  const startOutcome = outcome(launcher.start({ profile, pair: false }));
  const startResult = await within(startOutcome, 500);
  assert.equal(startResult.ok, false, 'a never-settling launch must not hang the public start promise');
  assert.equal(startResult.error?.code, 'LAUNCH_TIMEOUT');
  assert.match(startResult.error?.message ?? '', /did not settle/i);
  assert.equal(launcher.getShutdownState().startPending, true, 'the underlying launch remains tracked');
  assert.equal(existsSync(path.join(profile, ACTIVE_MARKER_NAME)), true, 'marked state is retained while a late handle may appear');
  assert.equal(await within(launcher.stop(), 500).then((result) => result.stopped), false, 'stop stays honest instead of claiming cleanup');

  releaseLaunch();
  assert.ok(await waitFor(() => launched.stopCalls > 0 && launcher.status().running === false), 'late handle must be adopted and stopped');
  assert.equal(launched.child.signals.includes('SIGTERM'), true);
  assert.equal(existsSync(path.join(profile, ACTIVE_MARKER_NAME)), false);
  assert.equal(existsSync(launched.tokenFile), false);
  assert.equal(launcher.getShutdownState().startPending, false);
});

test('SEC-08 supervision: late pre-spawn resolution is adopted and terminated before cleanup', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-supervision-late-spawn-' });
  const profile = path.join(iso.root, 'profile');
  const launched = syntheticLaunch(profile);
  let releaseLaunch;
  const launcher = launcherFor(iso, () => new Promise((resolve) => {
    releaseLaunch = () => resolve(launched);
  }));

  const startOutcome = outcome(launcher.start({ profile, pair: false }));
  assert.ok(await waitFor(() => releaseLaunch), 'launchImpl must be pending');
  const shutdownState = () => ({
    running: launcher.status().running,
    startPending: [...launcher.startRequests].some((request) => !request.settled),
  });
  const statusBefore = shutdownState();
  const stopResult = await within(launcher.stop());
  const startResult = await within(startOutcome);
  const statusAfter = shutdownState();
  assert.deepEqual(stopResult, { running: false, stopped: false });
  assert.equal(startResult.ok, false);
  assert.equal(statusBefore.startPending, true);
  assert.equal(statusAfter.startPending, true);
  assert.equal(
    evaluateShutdownStop({ stopResult, statusBefore, statusAfter, livePids: [] }).clean,
    false,
    'a pending pre-spawn launch must not be reported as idle clean shutdown',
  );
  assert.equal(existsSync(path.join(profile, ACTIVE_MARKER_NAME)), true, 'pending launch state must remain marked');

  releaseLaunch();
  assert.ok(await waitFor(() => launched.stopCalls > 0 && !launcher.status().running), 'late child must be stopped');
  assert.equal(launched.child.signals.includes('SIGTERM'), true);
  assert.equal(existsSync(path.join(profile, ACTIVE_MARKER_NAME)), false);
  assert.equal(existsSync(launched.tokenFile), false);
  assert.equal(existsSync(profile), true, 'explicit profiles are preserved');
});

test('SEC-08 supervision: stop rechecks a late current and propagates its failed stop', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-supervision-late-stop-result-' });
  const profile = path.join(iso.root, 'profile');
  const child = syntheticChild({ ignoreSignals: ['SIGTERM', 'SIGKILL'] });
  const launched = syntheticLaunch(profile, child);
  let releaseLaunch;
  // The pending wait and the late child stop have independent budgets in this
  // deterministic interleaving: the late stop fails first, then the pending
  // wait settles and must re-read current instead of inventing stopped:true.
  const launcher = launcherFor(iso, () => new Promise((resolve) => {
    releaseLaunch = () => resolve(launched);
  }), { exitTimeoutMs: 200 });

  const startOutcome = outcome(launcher.start({ profile, pair: false }));
  assert.ok(await waitFor(() => releaseLaunch), 'launchImpl must be pending');
  const statusBefore = { running: false, startPending: true };
  const stopPromise = launcher.stop();
  launcher.exitTimeoutMs = 20;
  releaseLaunch();
  try {
    const stopResult = await within(stopPromise, 500);
    const startResult = await within(startOutcome, 500);
    const statusAfter = { running: launcher.status().running, startPending: false };
    assert.equal(startResult.ok, false);
    assert.deepEqual(stopResult, { running: true, stopped: false });
    assert.equal(statusAfter.running, true);
    assert.equal(
      evaluateShutdownStop({ stopResult, statusBefore, statusAfter, livePids: [] }).clean,
      false,
    );
    assert.equal(existsSync(launched.tokenFile), true, 'a live late child keeps its credential');
    assert.equal(existsSync(path.join(profile, ACTIVE_MARKER_NAME)), true, 'a live late child keeps its marker');
  } finally {
    child.forceExit();
    launcher.exitTimeoutMs = 50;
    await launcher.stop();
  }
});

test('SEC-08 supervision: late error handle does not restart failed termination for the same child', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-supervision-same-child-retry-' });
  const profile = path.join(iso.root, 'profile');
  const child = syntheticChild({ ignoreSignals: ['SIGTERM', 'SIGKILL'] });
  const facadeLaunched = syntheticLaunch(profile, child, 'facade.token');
  let finalLaunched = null;
  let releaseLaunch;
  const launcher = launcherFor(iso, async (options) => {
    await callSpawnHook(options, facadeLaunched, profile);
    return new Promise((resolve, reject) => {
      releaseLaunch = () => {
        finalLaunched = syntheticLaunch(profile, child, 'final.token');
        const error = new Error('synthetic late same-child handle');
        Object.defineProperty(error, 'launched', { value: finalLaunched, enumerable: false });
        reject(error);
      };
    });
  }, { exitTimeoutMs: 30, termGraceMs: 1 });

  const startOutcome = outcome(launcher.start({ profile, pair: false }));
  assert.ok(await waitFor(() => releaseLaunch && launcher.current));
  const pendingRequest = [...launcher.startRequests][0];
  const firstStop = await launcher.stop();
  assert.deepEqual(firstStop, { running: true, stopped: false });
  assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL']);
  assert.ok(await waitFor(() => launcher.current?.stopPromise === null), 'the failed initial stop must fully settle before late adoption');

  releaseLaunch();
  assert.equal((await within(startOutcome, 500)).ok, false);
  await within(outcome(pendingRequest.operation), 500);
  assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL'], 'adoption must not automatically retry a failed live-child stop');
  assert.equal(launcher.status().running, true);
  assert.equal(existsSync(path.join(profile, ACTIVE_MARKER_NAME)), true);

  child.forceExit();
  const finalStop = await launcher.stop();
  assert.deepEqual(finalStop, { running: false, stopped: true });
  assert.equal(facadeLaunched.broker.closed, true);
  assert.equal(finalLaunched.broker.closed, true);
  assert.equal(existsSync(facadeLaunched.tokenFile), false);
  assert.equal(existsSync(finalLaunched.tokenFile), false);
  assert.equal(launcher.status().running, false);
});

test('SEC-08 supervision: one stop generation signals a shared child once but a later explicit stop may retry', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-supervision-stop-generation-' });
  const profile = path.join(iso.root, 'profile');
  const child = syntheticChild({ ignoreSignals: ['SIGTERM', 'SIGKILL'] });
  const facadeLaunched = syntheticLaunch(profile, child, 'facade.token');
  const finalLaunched = syntheticLaunch(profile, child, 'final.token');
  const launcher = launcherFor(iso, async (options) => {
    await callSpawnHook(options, facadeLaunched, profile);
    return finalLaunched;
  }, { exitTimeoutMs: 30, termGraceMs: 1 });

  await launcher.start({ profile, pair: false });
  const firstStop = await launcher.stop();
  assert.deepEqual(firstStop, { running: true, stopped: false });
  assert.ok(await waitFor(() => launcher.current?.stopPromise === null));
  assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL'], 'one stop generation must not replay a shared child');

  const secondStop = await launcher.stop();
  assert.deepEqual(secondStop, { running: true, stopped: false });
  assert.ok(await waitFor(() => launcher.current?.stopPromise === null));
  assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL', 'SIGTERM', 'SIGKILL'], 'a separate explicit stop must remain retryable');

  child.forceExit();
  assert.ok(await waitFor(() => !launcher.status().running));
  assert.equal(facadeLaunched.broker.closed, true);
  assert.equal(finalLaunched.broker.closed, true);
  assert.equal(existsSync(facadeLaunched.tokenFile), false);
  assert.equal(existsSync(finalLaunched.tokenFile), false);
});

test('SEC-08 supervision: onSpawn precedes readiness and stop kills a ready-hung child', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-supervision-ready-hang-' });
  const profile = path.join(iso.root, 'profile');
  const launched = syntheticLaunch(profile);
  const events = [];
  let releaseReady;
  let launchOptions;
  let spawnContext;
  launched.waitForDevTools = () => {
    events.push('ready');
    return new Promise((resolve) => { releaseReady = resolve; });
  };
  const launcher = launcherFor(iso, async (options) => {
    launchOptions = options;
    await callSpawnHook(options, launched, profile);
    return launched;
  }, {
    onSpawn: (child, context) => {
      events.push('spawn');
      assert.equal(child, launched.child);
      spawnContext = context;
    },
  });

  const startOutcome = outcome(launcher.start({ profile, pair: false }));
  assert.ok(await waitFor(() => releaseReady), 'readiness must be pending');
  const stopPromise = launcher.stop();
  const stopResult = await within(stopPromise);
  releaseReady?.();
  const startResult = await within(startOutcome);
  await within(stopPromise);
  launched.child.forceExit();
  await launcher.stop();

  assert.equal(stopResult.timeout, undefined);
  assert.equal(stopResult.stopped, true);
  assert.equal(startResult.ok, false);
  assert.match(startResult.error?.message ?? '', /abort/i);
  assert.deepEqual(events.slice(0, 2), ['spawn', 'ready']);
  assert.equal(launchOptions.detached, false);
  assert.equal(spawnContext.detached, false);
  assert.equal(spawnContext.signal, launchOptions.signal);
  assert.equal(typeof spawnContext.stop, 'function');
  assert.equal(existsSync(path.join(profile, ACTIVE_MARKER_NAME)), false);
  assert.equal(existsSync(launched.tokenFile), false);
  assert.equal(existsSync(profile), true, 'explicit profiles are preserved');
});

test('SEC-08 supervision: stop aborts pairing and cleans the spawned launch', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-supervision-pairing-' });
  const profile = path.join(iso.root, 'profile');
  const launched = syntheticLaunch(profile);
  let releasePair;
  let pairSignal;
  const launcher = launcherFor(iso, async (options) => {
    await callSpawnHook(options, launched, profile);
    return launched;
  }, {
    pairImpl: ({ signal }) => {
      pairSignal = signal;
      return new Promise((resolve) => { releasePair = resolve; });
    },
  });

  const startOutcome = outcome(launcher.start({ profile, pair: true }));
  assert.ok(await waitFor(() => releasePair), 'pairing must be pending');
  const stopPromise = launcher.stop();
  const stopResult = await within(stopPromise);
  releasePair?.();
  const startResult = await within(startOutcome);
  await within(stopPromise);
  launched.child.forceExit();
  await launcher.stop();

  assert.equal(stopResult.timeout, undefined);
  assert.equal(stopResult.stopped, true);
  assert.equal(startResult.ok, false);
  assert.match(startResult.error?.message ?? '', /abort/i);
  assert.ok(pairSignal instanceof AbortSignal);
  assert.equal(pairSignal.aborted, true);
  assert.equal(existsSync(path.join(profile, ACTIVE_MARKER_NAME)), false);
  assert.equal(existsSync(launched.tokenFile), false);
  assert.equal(existsSync(profile), true, 'explicit profiles are preserved');
});

test('SEC-08 supervision: concurrent start/stop cannot release a queued second launch', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-supervision-concurrent-stop-' });
  const profile = path.join(iso.root, 'profile');
  const launched = syntheticLaunch(profile);
  let releaseReady;
  let launches = 0;
  launched.waitForDevTools = () => new Promise((resolve) => { releaseReady = resolve; });
  const launcher = launcherFor(iso, async (options) => {
    launches += 1;
    await callSpawnHook(options, launched, profile);
    return launched;
  });

  const firstOutcome = outcome(launcher.start({ profile, pair: false }));
  const secondOutcome = outcome(launcher.start({ profile, pair: false }));
  assert.ok(await waitFor(() => releaseReady), 'first readiness must be pending');
  const stopPromise = launcher.stop();
  const stopResult = await within(stopPromise);
  releaseReady?.();
  const first = await within(firstOutcome);
  const second = await within(secondOutcome);
  await within(stopPromise);
  launched.child.forceExit();
  await launcher.stop();

  assert.equal(stopResult.timeout, undefined);
  assert.equal(stopResult.stopped, true);
  assert.equal(first.ok, false);
  assert.equal(second.ok, false);
  assert.equal(launches, 1, 'the queued second start must never spawn');
  assert.equal(existsSync(path.join(profile, ACTIVE_MARKER_NAME)), false);
  assert.equal(existsSync(launched.tokenFile), false);
  assert.equal(existsSync(profile), true, 'explicit profiles are preserved');
});

test('SEC-08 supervision: natural exit settles an in-progress start and cleans once', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-supervision-natural-exit-' });
  const profile = path.join(iso.root, 'profile');
  const launched = syntheticLaunch(profile);
  let releaseReady;
  launched.waitForDevTools = () => new Promise((resolve) => { releaseReady = resolve; });
  const launcher = launcherFor(iso, async (options) => {
    await callSpawnHook(options, launched, profile);
    return launched;
  });

  const startOutcome = outcome(launcher.start({ profile, pair: false }));
  assert.ok(await waitFor(() => releaseReady));
  launched.child.forceExit();
  const earlyStartResult = await within(startOutcome);
  releaseReady?.();
  const finalStartResult = await within(startOutcome);
  await launcher.stop();

  assert.equal(earlyStartResult.timeout, undefined, 'natural exit must not leave start pending');
  assert.equal(earlyStartResult.ok, false);
  assert.equal(finalStartResult.ok, false);
  assert.equal(launched.broker.closed, true);
  assert.equal(existsSync(launched.tokenFile), false);
  assert.equal(existsSync(path.join(profile, ACTIVE_MARKER_NAME)), false);
  assert.equal(existsSync(profile), true, 'explicit profiles are preserved');
});

test('SEC-08 supervision: ignored SIGTERM escalates to SIGKILL within the bounded budget', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-supervision-escalation-' });
  const profile = path.join(iso.root, 'profile');
  const child = syntheticChild({ ignoreSignals: ['SIGTERM'] });
  const launched = syntheticLaunch(profile, child);
  const launcher = launcherFor(iso, async () => launched);
  await launcher.start({ profile, pair: false });
  let stopResult;
  try {
    stopResult = await within(launcher.stop());
    assert.equal(stopResult.timeout, undefined);
    assert.deepEqual(stopResult, { running: false, stopped: true });
    assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL']);
    assert.equal(existsSync(path.join(profile, ACTIVE_MARKER_NAME)), false);
    assert.equal(existsSync(launched.tokenFile), false);
    assert.equal(existsSync(profile), true, 'explicit profiles are preserved');
  } finally {
    child.forceExit();
    await launcher.stop();
  }
});

test('SEC-08 supervision: ignored SIGKILL is an honest failure and preserves live state', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-supervision-kill-failure-' });
  const profile = path.join(iso.root, 'profile');
  const child = syntheticChild({ ignoreSignals: ['SIGTERM', 'SIGKILL'] });
  const launched = syntheticLaunch(profile, child);
  const launcher = launcherFor(iso, async () => launched);
  await launcher.start({ profile, pair: false });
  try {
    const stopResult = await within(launcher.stop());
    assert.equal(stopResult.timeout, undefined);
    assert.deepEqual(stopResult, { running: true, stopped: false });
    assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL']);
    assert.equal(launcher.status().running, true);
    assert.equal(launched.broker.closed, false, 'live child keeps its broker state');
    assert.equal(existsSync(launched.tokenFile), true, 'live child keeps its credential state');
    assert.equal(existsSync(profile), true);
    assert.equal(existsSync(path.join(profile, ACTIVE_MARKER_NAME)), true);
  } finally {
    child.forceExit();
    await launcher.stop();
  }
  assert.ok(await waitFor(() => !launcher.status().running));
  assert.equal(existsSync(path.join(profile, ACTIVE_MARKER_NAME)), false);
  assert.equal(existsSync(profile), true, 'explicit profiles are preserved');
});

test('SEC-08 supervision: outer stop deadline includes abort listener delay', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-supervision-outer-deadline-' });
  const profile = path.join(iso.root, 'profile');
  const child = syntheticChild({ ignoreSignals: ['SIGTERM', 'SIGKILL'] });
  const launched = syntheticLaunch(profile, child);
  let launchOptions;
  launched.waitForDevTools = () => new Promise(() => {});
  const launcher = launcherFor(iso, async (options) => {
    launchOptions = options;
    options.signal.addEventListener('abort', () => {
      const end = Date.now() + 200;
      while (Date.now() < end) {
        // Deliberately occupy the thread inside the outer stop deadline.
      }
    }, { once: true });
    await callSpawnHook(options, launched, profile);
    return launched;
  }, { exitTimeoutMs: 300, termGraceMs: 10 });

  const startOutcome = outcome(launcher.start({ profile, pair: false }));
  assert.ok(await waitFor(() => launchOptions && launcher.status().running), 'current launch must be ready-hung');
  try {
    // Start the external timer before stop() runs its synchronous abort hooks.
    const stopResult = await within(Promise.resolve().then(() => launcher.stop()), 400);
    assert.equal(stopResult.timeout, undefined, 'the initial-current wait must share the outer deadline');
    assert.deepEqual(stopResult, { running: true, stopped: false });
  } finally {
    child.forceExit();
    await within(launcher.stop(), 1000);
    await within(startOutcome, 1000);
  }
});

test('SEC-08 supervision: real launch composition registers before proof and shares escalation', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-supervision-composition-' });
  const profile = path.join(iso.root, 'profile');
  const child = syntheticChild({ ignoreSignals: ['SIGTERM'] });
  const events = [];
  const transport = new EventEmitter();
  const broker = {
    endpoint: 'http://127.0.0.1:43337',
    webSocketEndpoint: 'ws://127.0.0.1:43337',
    port: 43337,
    transport,
    closed: false,
    async close() { this.closed = true; },
  };
  let proofStarted;
  const proofPending = new Promise((resolve) => { proofStarted = resolve; });
  let spawnContext;
  let spawnOptions;
  const launcher = launcherFor(iso, (options) => launchChrome({
    ...options,
    platform: 'linux', // Injected POSIX policy simulation; no real transport.
    credentialFactory: () => '06'.repeat(32),
    spawnImpl: (_command, _args, options) => {
      spawnOptions = options;
      events.push('spawn');
      return child;
    },
    onSpawn: (spawned, context) => {
      events.push('onSpawn');
      assert.equal(spawned, child);
      spawnContext = context;
      return options.onSpawn?.(spawned, context);
    },
    brokerFactory: async () => {
      events.push('broker');
      return broker;
    },
    fetchImpl: (url) => {
      if (url.endsWith(CDP_BROKER_PROOF_PATH)) {
        events.push('proof');
        proofStarted();
        return new Promise(() => {});
      }
      throw new Error(`unexpected credentialed request after abort: ${url}`);
    },
    killImpl: () => { throw new Error('synthetic process group unavailable'); },
  }), {
    onSpawn: () => { events.push('observed'); },
  });

  const startOutcome = outcome(launcher.start({ profile, pair: false }));
  await proofPending;
  const stopResult = await within(launcher.stop());
  const startResult = await within(startOutcome);
  child.forceExit();
  await launcher.stop();

  assert.equal(stopResult.timeout, undefined);
  assert.deepEqual(stopResult, { running: false, stopped: true });
  assert.equal(startResult.ok, false);
  assert.match(startResult.error?.message ?? '', /abort/i);
  assert.deepEqual(events.slice(0, 4), ['spawn', 'onSpawn', 'observed', 'broker']);
  assert.equal(events[4], 'proof');
  assert.equal(spawnOptions.detached, false);
  assert.equal(spawnContext.detached, false);
  assert.equal(typeof spawnContext.terminate, 'function');
  assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(broker.closed, true);
  assert.equal(existsSync(spawnContext.tokenFile), false);
  assert.equal(existsSync(path.join(profile, ACTIVE_MARKER_NAME)), false);
  assert.equal(existsSync(profile), true, 'explicit profiles are preserved');
});

test('SEC-08 supervision: real launch failure preserves all state until natural exit', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-supervision-composition-failure-' });
  const profile = path.join(iso.root, 'profile');
  const child = syntheticChild({ ignoreSignals: ['SIGTERM', 'SIGKILL'] });
  const broker = {
    endpoint: 'http://127.0.0.1:43337',
    webSocketEndpoint: 'ws://127.0.0.1:43337',
    port: 43337,
    transport: new EventEmitter(),
    closed: false,
    async close() { this.closed = true; },
  };
  let proofStarted;
  const proofPending = new Promise((resolve) => { proofStarted = resolve; });
  let tokenFile;
  const launcher = launcherFor(iso, (options) => launchChrome({
    ...options,
    platform: 'linux', // Injected POSIX policy simulation; no real transport.
    credentialFactory: () => '06'.repeat(32),
    spawnImpl: () => child,
    brokerFactory: async () => broker,
    fetchImpl: (url) => {
      if (url.endsWith(CDP_BROKER_PROOF_PATH)) {
        proofStarted();
        return new Promise(() => {});
      }
      throw new Error(`unexpected credentialed request: ${url}`);
    },
    killImpl: () => { throw new Error('synthetic process group unavailable'); },
  }), {
    onSpawn: (_child, context) => { tokenFile = context.tokenFile; },
  });

  const startOutcome = outcome(launcher.start({ profile, pair: false }));
  await proofPending;
  try {
    const stopResult = await within(launcher.stop());
    const startResult = await within(startOutcome);
    assert.equal(stopResult.timeout, undefined);
    assert.deepEqual(stopResult, { running: true, stopped: false });
    assert.equal(startResult.ok, false);
    assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL']);
    assert.equal(launcher.status().running, true);
    assert.equal(broker.closed, false);
    assert.equal(existsSync(tokenFile), true);
    assert.equal(existsSync(path.join(profile, ACTIVE_MARKER_NAME)), true);
    assert.equal(existsSync(profile), true);
  } finally {
    child.forceExit();
  }
  assert.ok(await waitFor(() => !launcher.status().running));
  assert.equal(broker.closed, true);
  assert.equal(existsSync(tokenFile), false);
  assert.equal(existsSync(path.join(profile, ACTIVE_MARKER_NAME)), false);
  assert.equal(existsSync(profile), true, 'explicit profiles are preserved');
});

test('SEC-08 supervision: default ratification values are 1000 ms TERM grace and 5000 ms total', () => {
  const launcher = new BrowserLauncher();
  assert.equal(launcher.termGraceMs, 1000);
  assert.equal(launcher.exitTimeoutMs, 5000);
});
