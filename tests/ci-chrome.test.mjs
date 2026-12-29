import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  extensionIdFromManifest,
  parseCandidates,
  probeChrome as probeChromeImplementation,
  resolveCandidate,
  verifyBrokerProof,
} from '../scripts/ci-chrome.mjs';
import {
  DEFAULT_EXTENSION_ID,
  buildChromeArgs,
  validateChromeExtraArgs,
} from '../scripts/chrome-launch.mjs';
import {
  CDP_BROKER_PROOF_PATH,
  CDP_BROKER_PROTOCOL,
} from '../src/cdp-broker-protocol.mjs';
import { startFakeBroker } from './fake-broker.mjs';
import { installFakeChrome } from './fake-chrome.mjs';
import { skipWindowsLiveTransport } from './platform-boundary.mjs';
import { registerIsolation } from './test-isolation.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Existing probe tests exercise broker/extension behavior. Sandbox-specific
// tests below use probeChromeImplementation directly and prove fail-closed
// behavior instead of bypassing it with this synthetic success double.
const probeChrome = (options = {}) => probeChromeImplementation({
  sandboxProofImpl: async () => ({ ok: true, method: 'synthetic-test', failures: [] }),
  ...options,
});

/** Run probeChrome with TMPDIR inside the isolation root (synthetic profiles). */
async function withSyntheticTmp(iso, fn) {
  const previousTmp = process.env.TMPDIR;
  process.env.TMPDIR = iso.root;
  try {
    return await fn();
  } finally {
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
  }
}

/** A launched-browser double whose endpoint is a contract-faithful fake broker. */
function fakeLaunched(broker, credential) {
  return {
    endpoint: broker.endpoint,
    credential,
    transport: 'remote-debugging-pipe',
    waitForDevTools: async () => ({}),
    stop: async () => {},
    getLog: () => '',
  };
}

test('ci-chrome derives the extension ID from the manifest key', () => {
  const manifest = JSON.parse(readFileSync(path.join(root, 'extension/manifest.json'), 'utf8'));
  assert.equal(extensionIdFromManifest(manifest), DEFAULT_EXTENSION_ID);
  assert.equal(extensionIdFromManifest({ name: 'no key' }), null);
});

test('ci-chrome parses candidate lists and defaults', () => {
  assert.deepEqual(parseCandidates('', ''), [
    'google-chrome',
    'chromium',
    'google-chrome-stable',
    'chromium-browser',
    'chrome',
  ]);
  assert.deepEqual(parseCandidates('chrome : chromium', ''), ['chrome', 'chromium']);
  assert.deepEqual(parseCandidates('', '/usr/bin/google-chrome'), ['/usr/bin/google-chrome']);
  assert.deepEqual(parseCandidates('chromium', 'chrome'), ['chrome', 'chromium']);
});

test('CI-03 candidate lists preserve Chrome stable paths with spaces and drive letters', () => {
  const mac = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const windows = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  assert.deepEqual(parseCandidates(mac, ''), [mac]);
  assert.deepEqual(parseCandidates(`${windows};D:\\Chrome\\chrome.exe`, '', ';'), [windows, 'D:\\Chrome\\chrome.exe']);
  assert.deepEqual(parseCandidates('/usr/bin/google-chrome-stable', mac), [mac, '/usr/bin/google-chrome-stable']);
});

test('CI-03 candidate resolution supports Windows drive-letter PATH and executable extensions', () => {
  const existing = new Set(['C:\\Tools\\chrome.exe', 'D:\\Chrome\\chrome.cmd']);
  const accessImpl = (entry) => {
    if (!existing.has(entry)) throw new Error(`ENOENT ${entry}`);
  };
  assert.equal(resolveCandidate('chrome', {
    platform: 'win32',
    env: { PATH: 'C:\\Tools;D:\\Chrome' },
    accessImpl,
  }), 'C:\\Tools\\chrome.exe', 'win32');
  assert.equal(resolveCandidate('chrome', {
    platform: 'win32',
    env: { PATH: 'D:\\Chrome' },
    accessImpl,
  }), 'D:\\Chrome\\chrome.cmd', 'win32');
  assert.equal(resolveCandidate('C:\\Tools\\chrome.exe', {
    platform: 'win32',
    env: { PATH: '' },
    accessImpl,
  }), 'C:\\Tools\\chrome.exe', 'win32');
});

test('ci-chrome resolves executable candidates on PATH', (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-ci-path-' });
  const fake = path.join(iso.root, 'fake-chrome');
  writeFileSync(fake, 'synthetic candidate fixture\n', { mode: 0o755 });
  const previous = process.env.PATH;
  process.env.PATH = `${iso.root}${path.delimiter}${previous}`;
  try {
    assert.equal(resolveCandidate('fake-chrome'), fake);
    assert.equal(resolveCandidate(fake), fake);
    assert.equal(resolveCandidate('no-such-chrome-binary'), null);
  } finally {
    process.env.PATH = previous;
  }
});

test('verifyBrokerProof accepts the contract proof without presenting a credential', async (t) => {
  const broker = await startFakeBroker({ credential: 'x'.repeat(64) });
  t.after(() => broker.close());
  await verifyBrokerProof(broker.endpoint);
  assert.equal(broker.requests.length, 1);
  assert.equal(broker.requests[0].kind, 'proof');
  assert.equal(broker.requests[0].url, undefined);
  assert.equal(broker.requests[0].credentialPresented, false, 'the proof request must not carry a credential');
});

test('verifyBrokerProof fails closed on foreign or missing proofs', async (t) => {
  for (const proof of ['foreign', 'missing']) {
    const broker = await startFakeBroker({ credential: 'x'.repeat(64), proof });
    await assert.rejects(verifyBrokerProof(broker.endpoint), /proof/i);
    assert.ok(
      broker.requests.every((entry) => entry.kind === 'proof'),
      `no credentialed request may follow a ${proof} proof`,
    );
    await broker.close();
  }
});

test('ci-chrome probe verifies the proof before the credential and negotiates the subprotocol', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-ci-proof-flow-' });
  const canary = `ci-canary-${'e'.repeat(48)}`;
  const broker = await startFakeBroker({ credential: canary });
  t.after(() => broker.close());
  let launchOptions = null;
  const result = await withSyntheticTmp(iso, () => probeChrome({
    chromePath: '/synthetic/chrome',
    extensionId: DEFAULT_EXTENSION_ID,
    platform: 'linux',
    launchImpl: async (options) => {
      launchOptions = options;
      return fakeLaunched(broker, canary);
    },
  }));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(launchOptions?.platform, 'linux', 'the launcher and sandbox proof must share the injected platform');
  assert.equal(result.endpoint, broker.endpoint);
  assert.equal(result.transport, 'remote-debugging-pipe');

  // Ordering: the public proof is fetched first, without any credential.
  assert.equal(broker.requests[0].kind, 'proof');
  assert.equal(broker.requests[0].credentialPresented, false);
  // Every subsequent broker call presents the per-launch credential.
  const credentialed = broker.requests.slice(1);
  assert.ok(credentialed.length > 0, 'the probe should make credentialed broker calls after the proof');
  assert.ok(credentialed.every((entry) => entry.credentialPresented === true));
  // The WebSocket leg offers the broker subprotocol.
  const ws = broker.requests.find((entry) => entry.kind === 'ws');
  assert.ok(ws, 'the probe should open a broker WebSocket');
  assert.ok(ws.offeredSubprotocol.includes(CDP_BROKER_PROTOCOL));
  // The options page was opened through the broker.
  assert.ok(broker.requests.some((entry) => entry.url === '/json/new'));
  // The credential never appears in the result.
  assert.equal(JSON.stringify(result).includes(canary), false);
});

test('ci-chrome probe fails closed on a foreign proof without presenting the credential', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-ci-foreign-proof-' });
  const canary = `ci-canary-${'f'.repeat(48)}`;
  const broker = await startFakeBroker({ credential: canary, proof: 'foreign' });
  t.after(() => broker.close());
  const result = await withSyntheticTmp(iso, () => probeChrome({
    chromePath: '/synthetic/chrome',
    extensionId: DEFAULT_EXTENSION_ID,
    launchImpl: async () => fakeLaunched(broker, canary),
  }));
  assert.equal(result.ok, false);
  assert.match(result.reason, /proof/i);
  assert.ok(
    broker.requests.every((entry) => entry.kind === 'proof'),
    'no credentialed request may follow a foreign proof',
  );
  assert.equal(JSON.stringify(result).includes(canary), false);
});

test('ci-chrome probe fails closed on a missing proof without presenting the credential', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-ci-missing-proof-' });
  const canary = `ci-canary-${'a'.repeat(48)}`;
  const broker = await startFakeBroker({ credential: canary, proof: 'missing' });
  t.after(() => broker.close());
  const result = await withSyntheticTmp(iso, () => probeChrome({
    chromePath: '/synthetic/chrome',
    extensionId: DEFAULT_EXTENSION_ID,
    launchImpl: async () => fakeLaunched(broker, canary),
  }));
  assert.equal(result.ok, false);
  assert.match(result.reason, /proof/i);
  assert.ok(broker.requests.every((entry) => entry.kind === 'proof'));
  assert.equal(JSON.stringify(result).includes(canary), false);
});

test('ci-chrome probe fails closed on a broker subprotocol mismatch', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-ci-subprotocol-' });
  const canary = `ci-canary-${'b'.repeat(48)}`;
  const broker = await startFakeBroker({ credential: canary, subprotocol: null });
  t.after(() => broker.close());
  const result = await withSyntheticTmp(iso, () => probeChrome({
    chromePath: '/synthetic/chrome',
    extensionId: DEFAULT_EXTENSION_ID,
    extensionCheckMs: 2500,
    launchImpl: async () => fakeLaunched(broker, canary),
  }));
  assert.equal(result.ok, false);
  assert.match(result.reason, /subprotocol/i);
  assert.equal(JSON.stringify(result).includes(canary), false);
});

test('ci-chrome probe reports a browser that does not load the extension', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-ci-noext-' });
  const canary = `ci-canary-${'c'.repeat(48)}`;
  const broker = await startFakeBroker({ credential: canary, extensionLoaded: false });
  t.after(() => broker.close());
  const result = await withSyntheticTmp(iso, () => probeChrome({
    chromePath: '/synthetic/chrome',
    extensionId: DEFAULT_EXTENSION_ID,
    extensionCheckMs: 2500,
    launchImpl: async () => fakeLaunched(broker, canary),
  }));
  assert.equal(result.ok, false);
  assert.match(result.reason, /extension is not loaded/i);
});

test('ci-chrome probe reports an options page without the pairing form', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-ci-noform-' });
  const canary = `ci-canary-${'d'.repeat(48)}`;
  const broker = await startFakeBroker({ credential: canary, pairingForm: false });
  t.after(() => broker.close());
  const result = await withSyntheticTmp(iso, () => probeChrome({
    chromePath: '/synthetic/chrome',
    extensionId: DEFAULT_EXTENSION_ID,
    extensionCheckMs: 2500,
    launchImpl: async () => fakeLaunched(broker, canary),
  }));
  assert.equal(result.ok, false);
  assert.match(result.reason, /pairing form/i);
});

test('ci-chrome real-broker probe verifies proof before credential and never leaks it', async (t) => {
  if (skipWindowsLiveTransport(t)) return;
  if (process.platform === 'darwin') {
    // The synthetic fake-broker transport is covered on Linux/Windows; macOS
    // exercises the same broker with the real Chromium in the live jobs.
    t.skip('synthetic fake-broker transport is covered on Linux/Windows; macOS uses real Chromium in live jobs');
    return;
  }
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-ci-real-broker-' });
  const fake = installFakeChrome(iso.root);
  const canary = `ci-canary-${'e'.repeat(48)}`;
  const seen = [];
  const fetchImpl = async (url, options = {}) => {
    seen.push({
      url: String(url),
      credential: options.headers?.['x-hermes-cdp-credential'] ?? null,
    });
    return fetch(url, options);
  };
  const argvFile = path.join(iso.root, 'argv.txt');
  const result = await withSyntheticTmp(iso, () => probeChrome({
    chromePath: fake,
    extensionId: DEFAULT_EXTENSION_ID,
    timeoutMs: 30000,
    extensionCheckMs: 5000,
    env: { ...iso.env, FAKE_CHROME_RECORD_ARGV: argvFile },
    fetchImpl,
    credentialFactory: () => canary,
  }));

  const proofIndex = seen.findIndex((entry) => entry.url.endsWith(CDP_BROKER_PROOF_PATH));
  assert.ok(proofIndex >= 0, 'the probe must request the public broker proof');
  assert.equal(seen[proofIndex].credential, null, 'the proof request must not carry the credential');
  const credentialedAfterProof = seen.slice(proofIndex + 1).filter((entry) => entry.credential !== null);

  if (!result.ok && /proof/i.test(result.reason ?? '')) {
    // Fail-closed phase: the real broker does not serve the proof yet
    // (broker-owner dependency). No credential may follow the failed proof.
    assert.equal(
      credentialedAfterProof.length,
      0,
      'no credential may be presented after a failed proof',
    );
    assert.equal(JSON.stringify(result).includes(canary), false);
    const argv = readFileSync(argvFile, 'utf8');
    assert.ok(argv.includes('--remote-debugging-pipe'));
    assert.equal(argv.includes('--remote-debugging-port'), false);
    return;
  }

  // Proof-served phase: the full authenticated probe must complete.
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.match(result.endpoint, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(credentialedAfterProof.length > 0, 'credentialed broker calls must follow a valid proof');
  assert.ok(credentialedAfterProof.every((entry) => entry.credential === canary));
  assert.equal(JSON.stringify(result).includes(canary), false, 'probe result must not contain the credential');
  const argv = readFileSync(argvFile, 'utf8');
  assert.ok(argv.includes('--remote-debugging-pipe'), 'probe must launch Chrome with remote-debugging-pipe');
  assert.equal(argv.includes('--remote-debugging-port'), false, 'probe must not pass a fixed debugging port');
});

test('ci-chrome probe reports a Chrome that exits before DevTools', async (t) => {
  if (skipWindowsLiveTransport(t)) return;
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-ci-exits-' });
  const fake = installFakeChrome(iso.root);
  const result = await withSyntheticTmp(iso, () => probeChrome({
    chromePath: fake,
    extensionId: DEFAULT_EXTENSION_ID,
    timeoutMs: 5000,
    extensionCheckMs: 1000,
    env: { ...iso.env, FAKE_CHROME_EXIT_IMMEDIATELY: '1' },
  }));
  assert.equal(result.ok, false);
  assert.match(result.reason, /exited before DevTools/i);
});

test('ci-chrome probe rejects a fixed debug port before spawning Chrome', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-ci-fixed-' });
  const fake = installFakeChrome(iso.root);
  const argvFile = path.join(iso.root, 'argv.txt');
  await withSyntheticTmp(iso, async () => {
    await assert.rejects(
      probeChrome({
        chromePath: fake,
        extensionId: DEFAULT_EXTENSION_ID,
        debugPort: 9222,
        timeoutMs: 2000,
        env: { ...iso.env, FAKE_CHROME_RECORD_ARGV: argvFile },
      }),
      /fixed|ephemeral|disabled|pipe/i,
    );
  });
  assert.equal(existsSync(argvFile), false, 'Chrome must not be spawned for a fixed debug port');
});

test('ci-chrome probe resolves the default extension from the module root under a foreign cwd', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-ci-foreign-' });
  const canary = `ci-canary-${'a'.repeat(48)}`;
  const broker = await startFakeBroker({ credential: canary });
  t.after(() => broker.close());
  const foreignCwd = path.join(iso.root, 'foreign-cwd');
  mkdirSync(foreignCwd, { recursive: true });
  const previousCwd = process.cwd();
  process.chdir(foreignCwd);
  let launchedOptions = null;
  try {
    const result = await withSyntheticTmp(iso, () => probeChrome({
      chromePath: '/synthetic/chrome',
      extensionId: DEFAULT_EXTENSION_ID,
      launchImpl: async (options) => {
        launchedOptions = options;
        return fakeLaunched(broker, canary);
      },
    }));
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(
      launchedOptions.extension,
      path.join(root, 'extension'),
      'default extension must resolve from the module root, not the caller cwd',
    );
    assert.equal(launchedOptions.debugPort, undefined, 'no fixed debug port may be passed to the launcher');
  } finally {
    process.chdir(previousCwd);
  }
});

test('ci-chrome unsafe extra args are rejected instead of passed through', () => {
  assert.throws(
    () => validateChromeExtraArgs('--disable-namespace-sandbox --flag=value'),
    /sandbox/i,
  );
  assert.deepEqual(validateChromeExtraArgs('--flag=value'), ['--flag=value']);
});

test('ci-chrome fixed 9222/native TCP args are deliberately unsupported', () => {
  assert.throws(() => buildChromeArgs({
    profile: '/synthetic/profile',
    extension: '/synthetic/extension',
    debugPort: 9222,
    url: 'about:blank',
  }), /fixed|ephemeral|pipe/i);
  const args = buildChromeArgs({
    profile: '/synthetic/profile',
    extension: '/synthetic/extension',
    url: 'about:blank',
  });
  assert.ok(args.includes('--remote-debugging-pipe'));
  assert.ok(!args.some((arg) => arg.startsWith('--remote-debugging-port')));
});

test('CI-03 ci-chrome requires active sandbox proof by default', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-ci03-default-sandbox-' });
  const canary = `ci-canary-${'1'.repeat(48)}`;
  const broker = await startFakeBroker({ credential: canary });
  t.after(() => broker.close());
  const result = await withSyntheticTmp(iso, () => probeChromeImplementation({
    chromePath: '/synthetic/chrome',
    extensionId: DEFAULT_EXTENSION_ID,
    platform: 'linux',
    launchImpl: async () => fakeLaunched(broker, canary),
    sandboxProofTimeoutMs: 1,
    sandboxProofRetryDelayMs: 1,
  }));
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.match(result.reason, /sandbox|proof|pid/i);
  assert.equal(JSON.stringify(result).includes(canary), false);
});

test('CI-03 ci-chrome blocks selection when the active sandbox proof fails', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-ci03-failed-sandbox-' });
  const canary = `ci-canary-${'2'.repeat(48)}`;
  const broker = await startFakeBroker({ credential: canary });
  t.after(() => broker.close());
  let proofCalls = 0;
  const result = await withSyntheticTmp(iso, () => probeChromeImplementation({
    chromePath: '/synthetic/chrome',
    extensionId: DEFAULT_EXTENSION_ID,
    platform: 'linux',
    launchImpl: async () => fakeLaunched(broker, canary),
    sandboxProofImpl: async () => {
      proofCalls += 1;
      throw new Error('synthetic inactive renderer');
    },
  }));
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(proofCalls, 1);
  assert.match(result.reason, /sandbox|inactive/i);
  assert.equal(JSON.stringify(result).includes(canary), false);
});

test('CI-03 ci-chrome returns method-specific evidence only after a successful proof', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-ci03-success-sandbox-' });
  const canary = `ci-canary-${'3'.repeat(48)}`;
  const broker = await startFakeBroker({ credential: canary });
  t.after(() => broker.close());
  const result = await withSyntheticTmp(iso, () => probeChromeImplementation({
    chromePath: '/synthetic/chrome',
    extensionId: DEFAULT_EXTENSION_ID,
    platform: 'linux',
    launchImpl: async () => fakeLaunched(broker, canary),
    sandboxProofImpl: async () => ({ ok: true, method: 'linux-proc', failures: [] }),
  }));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.sandboxProof.method, 'linux-proc');
  assert.equal(result.sandboxProof.ok, true);
  assert.equal(JSON.stringify(result).includes(canary), false);
});
