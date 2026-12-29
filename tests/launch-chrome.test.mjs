import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { CDP_BROKER_PROOF_PATH } from '../src/cdp-broker-protocol.mjs';
import { installFakeChrome } from './fake-chrome.mjs';
import { skipWindowsLiveTransport } from './platform-boundary.mjs';
import { registerIsolation } from './test-isolation.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(root, 'scripts', 'launch-chrome.mjs');
const extensionId = 'fljmlgmegdhccacggimenpjgpghifmoh';

function spawnScript(iso, args, { cwd, env = {}, entry = script } = {}) {
  const child = iso.trackChild(spawn(process.execPath, [entry, ...args], {
    cwd: cwd ?? root,
    env: iso.spawnEnv(env),
    stdio: ['ignore', 'pipe', 'pipe'],
  }));
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  return { child, output: () => ({ stdout, stderr }) };
}

/** Resolve with the first parseable JSON stdout line; reject early on exit. */
function waitForJsonLine(child, output, { timeoutMs = 30000, onJson = null } = {}) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      finish(reject, new Error(`Timed out waiting for a JSON status line. stdout=${output().stdout} stderr=${output().stderr}`));
    }, timeoutMs);
    const onData = () => {
      for (const line of output().stdout.split('\n')) {
        if (!line.trim()) continue;
        let value;
        try {
          value = JSON.parse(line);
        } catch {
          // not a JSON line yet
          continue;
        }
        try {
          onJson?.(value);
        } catch (error) {
          finish(reject, error);
          return;
        }
        finish(resolve, value);
        return;
      }
    };
    const onExit = (code) => {
      finish(reject, new Error(`launch-chrome exited early (${code}). stdout=${output().stdout} stderr=${output().stderr}`));
    };
    function finish(callback, value) {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.off('exit', onExit);
      callback(value);
    }
    child.stdout.on('data', onData);
    child.once('exit', onExit);
    onData();
  });
}

function readLaunchCredential(profileDir) {
  const entry = readdirSync(profileDir).find((name) => name.startsWith('.hermes-cdp-') && name.endsWith('.token'));
  assert.ok(entry, 'the launcher should have written a per-launch credential file into the profile');
  return readFileSync(path.join(profileDir, entry), 'utf8').trim();
}

async function waitForFile(file, { timeoutMs = 10000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(file)) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${file}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function within(promise, timeoutMs, message) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Bundle the REAL standalone entry point while replacing only BrowserLauncher
// with a synthetic controllable handle. This exercises argument parsing,
// signal registration, readiness output, cleanup and process exit behavior
// without adding production test hooks or touching a real browser/profile.
async function buildWithFakeLauncher(iso) {
  const fakeModule = path.join(iso.realRoot, 'fake-launcher.mjs');
  const fakeCiChrome = path.join(iso.realRoot, 'fake-ci-chrome.mjs');
  const entry = path.join(iso.realRoot, 'launch-chrome-under-test.mjs');
  // Bundling would otherwise make ci-chrome's import.meta.url equal the test
  // entry and accidentally run its CLI main. These cleanup tests never pair.
  writeFileSync(fakeCiChrome, 'export async function verifyBrokerProof() { return true; }\n');
  writeFileSync(fakeModule, `
    import { writeFileSync } from 'node:fs';
    export class BrowserLauncher {
      constructor(options = {}) {
        this.options = options;
        this.running = false;
        this.startPending = false;
        if (process.env.FAKE_LAUNCHER_OPTIONS_MARKER) {
          writeFileSync(process.env.FAKE_LAUNCHER_OPTIONS_MARKER, JSON.stringify({ startTimeoutMs: options.startTimeoutMs }));
        }
        // Keep the synthetic standalone process alive until its signal-owned
        // exit, just as a real broker/child would keep the production process.
        this.keepAlive = setTimeout(() => {}, 60000);
      }
      status() {
        return this.running ? { running: true, pid: 4242 } : { running: false };
      }
      getShutdownState() {
        return { running: this.running, startPending: this.startPending };
      }
      async start() {
        this.startPending = true;
        if (process.env.FAKE_LAUNCHER_START_MARKER) {
          writeFileSync(process.env.FAKE_LAUNCHER_START_MARKER, 'started');
        }
        if (process.env.FAKE_LAUNCHER_START_PENDING === '1') {
          await new Promise(() => {});
        }
        this.startPending = false;
        this.running = true;
        if (process.env.FAKE_LAUNCHER_EXIT_AFTER_READY === '1') {
          setTimeout(() => {
            this.running = false;
            this.options.onUnexpectedExit?.({ reason: 'chrome-exited' });
          }, 50);
        }
        return { running: true, pid: 4242, transport: 'remote-debugging-pipe' };
      }
      getRemoteConfig() { return null; }
      async stop() {
        this.running = false;
        if (process.env.FAKE_LAUNCHER_STOP_MARKER) {
          writeFileSync(process.env.FAKE_LAUNCHER_STOP_MARKER, 'stopping');
        }
        if (process.env.FAKE_LAUNCHER_STOP_HANG === '1') {
          await new Promise(() => {});
        }
        if (process.env.FAKE_LAUNCHER_STOP_ERROR === '1') {
          throw new Error(process.env.FAKE_LAUNCHER_STOP_ERROR_MESSAGE || 'synthetic stop failure');
        }
        return JSON.parse(process.env.FAKE_LAUNCHER_STOP_RESULT || '{"running":false,"stopped":true}');
      }
    }
  `);
  await build({
    absWorkingDir: root,
    entryPoints: [script],
    outfile: entry,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    banner: {
      js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    },
    logLevel: 'silent',
    plugins: [{
      name: 'synthetic-launcher',
      setup(builder) {
        builder.onResolve({ filter: /src\/launcher\.mjs$/ }, () => ({ path: fakeModule }));
        builder.onResolve({ filter: /ci-chrome\.mjs$/ }, () => ({ path: fakeCiChrome }));
      },
    }],
  });
  return entry;
}

// Build the real standalone/launcher/broker composition with only proof HTTP
// requests refused. The ci-chrome CLI main check is disabled because bundling
// changes import.meta.url; its real verifyBrokerProof implementation remains.
async function buildWithDeniedBrokerProof(iso) {
  const entry = path.join(iso.realRoot, 'launch-chrome-denied-proof.mjs');
  await build({
    absWorkingDir: root,
    entryPoints: [script],
    outfile: entry,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    banner: {
      js: `
        import { createRequire } from 'node:module';
        import { existsSync as __hermesTestExistsSync, writeFileSync as __hermesTestWriteFileSync } from 'node:fs';
        const require = createRequire(import.meta.url);
        const __hermesTestRealFetch = globalThis.fetch;
        globalThis.fetch = async (input, init) => {
          const url = typeof input === 'string' ? input : input?.url ?? String(input);
          if (url.includes(${JSON.stringify(CDP_BROKER_PROOF_PATH)})) {
            // Do not let fast cleanup win the race before fake Chrome has
            // recorded the synthetic credential whose removal is under test.
            const deadline = Date.now() + 5000;
            while (!__hermesTestExistsSync(process.env.FAKE_CHROME_RECORD_CREDENTIAL)) {
              if (Date.now() >= deadline) throw new Error('synthetic credential observation timed out');
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
            __hermesTestWriteFileSync(process.env.FAKE_PROOF_MARKER, 'denied');
            return new Response('synthetic missing proof', { status: 404 });
          }
          return __hermesTestRealFetch(input, init);
        };
      `,
    },
    logLevel: 'silent',
    plugins: [{
      name: 'deny-broker-proof',
      setup(builder) {
        builder.onLoad({ filter: /ci-chrome\.mjs$/ }, (args) => {
          const source = readFileSync(args.path, 'utf8');
          const contents = source.replace(/const isMain = .*;/, 'const isMain = false;');
          assert.notEqual(contents, source, 'the fixture must disable only the bundled CLI main check');
          return { contents, loader: 'js' };
        });
      },
    }],
  });
  return entry;
}

test('launch-chrome --help works from a foreign cwd and does not advertise fixed debug ports', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launch-help-' });
  const foreignCwd = path.join(iso.realRoot, 'foreign-cwd');
  mkdirSync(foreignCwd, { recursive: true });
  const { child, output } = spawnScript(iso, ['--help'], { cwd: foreignCwd });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
  assert.match(output().stdout, /Usage: node scripts\/launch-chrome\.mjs/);
  assert.equal(output().stdout.includes('--debug-port'), false, 'usage must not advertise the disabled fixed debug port');
  assert.match(output().stdout, /ephemeral|pipe|broker/i);
});

test('launch-chrome rejects --debug-port before spawning Chrome', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launch-fixed-' });
  const fake = installFakeChrome(iso.realRoot);
  const argvFile = path.join(iso.realRoot, 'argv.txt');
  const { child, output } = spawnScript(iso, ['--debug-port', '9222'], {
    env: { CHROME_PATH: fake, FAKE_CHROME_RECORD_ARGV: argvFile },
  });
  const [code] = await once(child, 'exit');
  assert.equal(code, 1);
  assert.match(output().stderr, /fixed|disabled|ephemeral/i);
  assert.equal(existsSync(argvFile), false, 'Chrome must not be spawned for a fixed debug port');
});

test('launch-chrome launches through the ephemeral pipe broker and prints a secret-free status', async (t) => {
  if (skipWindowsLiveTransport(t)) return;
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launch-pipe-' });
  const fake = installFakeChrome(iso.realRoot);
  const foreignCwd = path.join(iso.realRoot, 'foreign-cwd');
  mkdirSync(foreignCwd, { recursive: true });
  const profile = path.join(iso.realRoot, 'profile');
  const argvFile = path.join(iso.realRoot, 'argv.txt');
  const { child, output } = spawnScript(iso, ['--profile', profile, '--headless', '--json'], {
    cwd: foreignCwd,
    env: { CHROME_PATH: fake, FAKE_CHROME_RECORD_ARGV: argvFile },
  });

  // Kill in the stdout handler itself, before promise continuations can run,
  // and subscribe to exit before sending the signal. This exercises the
  // readiness/signal boundary without introducing a test-side missed-exit race.
  const exited = once(child, 'exit');
  let credential = null;
  const status = await waitForJsonLine(child, output, {
    onJson: () => {
      credential = readLaunchCredential(profile);
      child.kill('SIGTERM');
    },
  });
  assert.equal(status.running, true);
  assert.equal(status.paired, false);
  assert.equal(status.transport, 'remote-debugging-pipe');
  assert.match(status.endpoint, /^http:\/\/127\.0\.0\.1:\d+$/, 'status must report the ephemeral broker endpoint');
  assert.equal(Number.isInteger(status.pid), true);
  assert.equal(status.profile, profile);

  // The real per-launch credential must never appear in any output.
  assert.equal(output().stdout.includes(credential), false, 'stdout must not contain the CDP credential');
  assert.equal(output().stderr.includes(credential), false, 'stderr must not contain the CDP credential');
  assert.equal(JSON.stringify(status).includes(credential), false);

  // The fake Chrome recorded its real argv: pipe transport, no fixed port,
  // and the extension resolved from the module root despite the foreign cwd.
  const argv = readFileSync(argvFile, 'utf8');
  assert.ok(argv.includes('--remote-debugging-pipe'), 'Chrome must be spawned with remote-debugging-pipe');
  assert.equal(argv.includes('--remote-debugging-port'), false, 'no fixed debugging port may be passed');
  assert.ok(argv.includes(`--load-extension=${path.join(root, 'extension')}`), 'extension must resolve from the module root, not cwd');
  assert.ok(argv.includes(`--user-data-dir=${profile}`));

  const [code, signal] = await exited;
  assert.equal(signal, null, 'orderly cleanup must exit normally rather than by signal');
  assert.equal(code, 0);
  assert.equal(
    readdirSync(profile).some((name) => name.startsWith('.hermes-cdp-')),
    false,
    'stopping must remove the per-launch credential file',
  );
});

test('launch-chrome pairing uses the broker proof flow and never leaks secrets', async (t) => {
  if (skipWindowsLiveTransport(t)) return;
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launch-pair-' });
  // Proof-served phase: full authenticated pairing must complete. The next
  // test independently refuses proof and proves the fail-closed cleanup path.
  const fake = installFakeChrome(iso.realRoot);
  const profile = path.join(iso.realRoot, 'profile');
  const canaryToken = 'd'.repeat(64);
  const tokenFile = path.join(iso.realRoot, 'pair-token');
  writeFileSync(tokenFile, `${canaryToken}\n`, { mode: 0o600 });
  const methodsFile = path.join(iso.realRoot, 'methods.jsonl');
  const argvFile = path.join(iso.realRoot, 'argv.txt');
  const { child, output } = spawnScript(iso, [
    '--profile', profile,
    '--headless',
    '--json',
    '--pair-token-file', tokenFile,
  ], {
    env: {
      CHROME_PATH: fake,
      FAKE_CHROME_RECORD_METHODS: methodsFile,
      FAKE_CHROME_RECORD_ARGV: argvFile,
      HERMES_BROWSER_EXTENSION_ID: extensionId,
    },
  });

  // Signal in the JSON handler and subscribe to exit before killing.
  const exited = once(child, 'exit');
  let credential = null;
  const status = await waitForJsonLine(child, output, {
    onJson: () => {
      credential = readLaunchCredential(profile);
      child.kill('SIGTERM');
    },
  });
  assert.equal(status.paired, true, 'pairing should complete through the authenticated broker');
  assert.match(status.endpoint, /^http:\/\/127\.0\.0\.1:\d+$/);

  const [code, signal] = await exited;
  assert.equal(signal, null, 'orderly pairing cleanup must exit normally rather than by signal');
  assert.equal(code, 0);
  const allOutput = output().stdout + output().stderr;
  assert.equal(allOutput.includes(credential), false, 'output must not contain the CDP credential');
  assert.equal(allOutput.includes(canaryToken), false, 'output must not contain the pairing token');
  assert.equal(
    readdirSync(profile).some((name) => name.startsWith('.hermes-cdp-')),
    false,
    'pairing cleanup must remove the per-launch credential file',
  );

  // The authenticated pairing flow really ran: the extension options page was
  // opened through the broker and driven over CDP.
  const methods = readFileSync(methodsFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const created = methods.find((entry) => entry.method === 'Target.createTarget');
  assert.ok(created, 'pairing should open the extension options page via Target.createTarget');
  assert.equal(created.url, `chrome-extension://${extensionId}/options.html`);
  assert.ok(methods.some((entry) => entry.method === 'Runtime.evaluate'), 'pairing should evaluate in the options page');
});

test('launch-chrome missing broker proof fails closed and removes the real launch credential', async (t) => {
  if (skipWindowsLiveTransport(t)) return;
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launch-denied-proof-' });
  const fake = installFakeChrome(iso.realRoot);
  const entry = await buildWithDeniedBrokerProof(iso);
  const profile = path.join(iso.realRoot, 'profile');
  const canaryToken = 'c'.repeat(64);
  const tokenFile = path.join(iso.realRoot, 'pair-token');
  writeFileSync(tokenFile, `${canaryToken}\n`, { mode: 0o600 });
  const argvFile = path.join(iso.realRoot, 'argv.txt');
  const pidFile = path.join(iso.realRoot, 'chrome.pid');
  const credentialRecord = path.join(iso.realRoot, 'credential-record');
  const proofMarker = path.join(iso.realRoot, 'proof-denied');
  const { child, output } = spawnScript(iso, [
    '--extension', path.join(root, 'extension'),
    '--profile', profile,
    '--headless',
    '--json',
    '--pair-token-file', tokenFile,
  ], {
    entry,
    env: {
      CHROME_PATH: fake,
      FAKE_CHROME_RECORD_ARGV: argvFile,
      FAKE_CHROME_RECORD_PID: pidFile,
      FAKE_CHROME_RECORD_CREDENTIAL: credentialRecord,
      FAKE_PROOF_MARKER: proofMarker,
      HERMES_BROWSER_EXTENSION_ID: extensionId,
    },
  });

  const [code, signal] = await within(once(child, 'exit'), 15000, 'missing-proof launch did not exit');
  assert.equal(signal, null);
  assert.equal(code, 1);
  assert.equal(readFileSync(proofMarker, 'utf8'), 'denied', 'the fixture must exercise the proof-refusal path');
  assert.match(output().stderr, /FAIL|proof/i);
  assert.equal(output().stdout.includes('"status":"ready"'), false);
  const credential = readFileSync(credentialRecord, 'utf8').trim();
  assert.match(credential, /^[a-f0-9]{64}$/, 'the fixture must prove a real credential existed before cleanup');
  const allOutput = output().stdout + output().stderr;
  assert.equal(allOutput.includes(credential), false, 'the CDP credential must not leak');
  assert.equal(allOutput.includes(canaryToken), false, 'the pairing token must not leak');
  assert.doesNotMatch(allOutput, /[a-f0-9]{64}/);
  assert.equal(
    readdirSync(profile).some((name) => name.startsWith('.hermes-cdp-')),
    false,
    'the real launcher must remove its credential after fail-closed pairing',
  );
  const chromePid = Number(readFileSync(pidFile, 'utf8'));
  assert.throws(() => process.kill(chromePid, 0), { code: 'ESRCH' }, 'the synthetic browser must be reaped');
});

test('launch-chrome SIGTERM during a pending start never treats stopped:false as idle', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launch-pending-signal-' });
  const entry = await buildWithFakeLauncher(iso);
  const started = path.join(iso.realRoot, 'start-pending');
  const { child, output } = spawnScript(iso, ['--headless', '--json'], {
    entry,
    env: {
      CHROME_PATH: path.join(iso.realRoot, 'unused-chrome'),
      FAKE_LAUNCHER_START_PENDING: '1',
      FAKE_LAUNCHER_START_MARKER: started,
      FAKE_LAUNCHER_STOP_RESULT: '{"running":false,"stopped":false}',
    },
  });
  await waitForFile(started);
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  const [code, signal] = await within(exited, 10000, 'pending standalone launch did not exit after SIGTERM');
  assert.equal(signal, null);
  assert.equal(code, 1, 'a pending start is not the idle nothing-to-stop case');
  assert.match(output().stderr, /shutdown incomplete/i);
  assert.equal(output().stdout.includes('"status":"ready"'), false);
});

test('launch-chrome passes a bounded start timeout to the launcher', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launch-start-timeout-option-' });
  const entry = await buildWithFakeLauncher(iso);
  const optionsMarker = path.join(iso.realRoot, 'launcher-options.json');
  const { child, output } = spawnScript(iso, ['--headless', '--json'], {
    entry,
    env: {
      CHROME_PATH: path.join(iso.realRoot, 'unused-chrome'),
      FAKE_LAUNCHER_OPTIONS_MARKER: optionsMarker,
    },
  });
  await waitForJsonLine(child, output);
  assert.equal(existsSync(optionsMarker), true);
  const options = JSON.parse(readFileSync(optionsMarker, 'utf8'));
  assert.equal(options.startTimeoutMs, 90000, 'standalone launches must be bounded by default');
  child.kill('SIGTERM');
  const [code] = await within(once(child, 'exit'), 10000, 'graceful stop did not exit');
  assert.equal(code, 0, `graceful stop exited ${code}\nstdout=${output().stdout}\nstderr=${output().stderr}`);
});

test('launch-chrome second termination signal forces exit when cleanup is stuck', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launch-second-signal-' });
  const entry = await buildWithFakeLauncher(iso);
  const stopMarker = path.join(iso.realRoot, 'stop-started');
  const { child, output } = spawnScript(iso, ['--headless', '--json'], {
    entry,
    env: {
      CHROME_PATH: path.join(iso.realRoot, 'unused-chrome'),
      FAKE_LAUNCHER_STOP_MARKER: stopMarker,
      FAKE_LAUNCHER_STOP_HANG: '1',
    },
  });
  const exited = once(child, 'exit');
  await waitForJsonLine(child, output);
  child.kill('SIGTERM');
  await waitForFile(stopMarker);
  child.kill('SIGTERM');
  const [code, signal] = await within(exited, 10000, 'second termination signal did not force standalone exit');
  assert.equal(signal, null, 'forced exit must be a normal nonzero exit, not death by signal');
  assert.equal(code, 1);
  assert.match(output().stderr, /second termination signal/i);
  const allOutput = output().stdout + output().stderr;
  assert.equal(allOutput.includes(iso.realRoot), false, 'forced-exit output must not leak synthetic paths');
  assert.equal(allOutput.includes('unused-chrome'), false);
});

test('launch-chrome reports a nonzero sanitized exit when Chrome dies after readiness', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launch-unexpected-exit-' });
  const entry = await buildWithFakeLauncher(iso);
  const { child, output } = spawnScript(iso, ['--headless', '--json'], {
    entry,
    env: {
      CHROME_PATH: path.join(iso.realRoot, 'unused-chrome'),
      FAKE_LAUNCHER_EXIT_AFTER_READY: '1',
    },
  });
  const exited = once(child, 'exit');
  const ready = await waitForJsonLine(child, output);
  assert.equal(ready.status, 'ready');
  const [code, signal] = await within(exited, 10000, 'standalone launch did not exit after unexpected Chrome loss');
  assert.equal(signal, null, 'unexpected-loss cleanup must exit normally rather than by signal');
  assert.equal(code, 1, 'Chrome loss after readiness is not a clean stop');
  assert.match(output().stderr, /FAIL Chrome exited unexpectedly after launch\./);
  assert.doesNotMatch(output().stderr, /hermes-sec08-launch-unexpected-exit/);
  assert.equal(output().stdout.includes('"status":"ready"'), true);
});

test('launch-chrome reports a nonzero sanitized exit when a launched browser does not stop', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launch-stop-incomplete-' });
  const entry = await buildWithFakeLauncher(iso);
  const { child, output } = spawnScript(iso, ['--headless', '--json'], {
    entry,
    env: {
      CHROME_PATH: path.join(iso.realRoot, 'unused-chrome'),
      FAKE_LAUNCHER_STOP_RESULT: '{"running":false,"stopped":false}',
    },
  });
  const exited = once(child, 'exit');
  await waitForJsonLine(child, output, { onJson: () => { child.kill('SIGTERM'); } });
  const [code, signal] = await within(exited, 10000, 'standalone launch did not exit after incomplete stop');
  assert.equal(signal, null);
  assert.equal(code, 1, 'stopped:false after a real launch must not be reported as success');
  assert.match(output().stderr, /shutdown incomplete/i);
  assert.match(output().stderr, /launcher-stop-incomplete/);
});

test('launch-chrome stop errors are nonzero and never serialize error secrets', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launch-stop-error-' });
  const entry = await buildWithFakeLauncher(iso);
  const canary = 'e'.repeat(64);
  const { child, output } = spawnScript(iso, ['--headless', '--json'], {
    entry,
    env: {
      CHROME_PATH: path.join(iso.realRoot, 'unused-chrome'),
      FAKE_LAUNCHER_STOP_ERROR: '1',
      FAKE_LAUNCHER_STOP_ERROR_MESSAGE: `synthetic failure ${canary} at ${iso.realRoot}`,
    },
  });
  const exited = once(child, 'exit');
  await waitForJsonLine(child, output, { onJson: () => { child.kill('SIGTERM'); } });
  const [code, signal] = await within(exited, 10000, 'standalone launch did not exit after stop error');
  assert.equal(signal, null);
  assert.equal(code, 1);
  assert.match(output().stderr, /shutdown incomplete/i);
  const allOutput = output().stdout + output().stderr;
  assert.equal(allOutput.includes(canary), false, 'stop errors must not leak credential-shaped text');
  assert.equal(allOutput.includes(iso.realRoot), false, `stop errors must not leak synthetic paths: ${JSON.stringify(output())}`);
  assert.doesNotMatch(allOutput, /[a-f0-9]{64}/);
});

test('launch-chrome SIGTERM during start exits bounded and removes temporary credentials and profile', async (t) => {
  if (skipWindowsLiveTransport(t)) return;
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-launch-pre-ready-signal-' });
  const fake = installFakeChrome(iso.realRoot);
  const argvFile = path.join(iso.realRoot, 'argv.txt');
  const pidFile = path.join(iso.realRoot, 'chrome.pid');
  const { child, output } = spawnScript(iso, ['--headless', '--json'], {
    env: {
      CHROME_PATH: fake,
      FAKE_CHROME_RECORD_ARGV: argvFile,
      FAKE_CHROME_RECORD_PID: pidFile,
      FAKE_CHROME_START_DELAY_MS: '60000',
    },
  });

  // The credential is written before spawn and argv/PID are recorded before
  // the fake browser blocks. No ready JSON has been emitted at this point.
  await waitForFile(pidFile);
  await waitForFile(argvFile);
  const chromePid = Number(readFileSync(pidFile, 'utf8'));
  assert.ok(Number.isInteger(chromePid) && chromePid > 0);
  const argv = readFileSync(argvFile, 'utf8').split('\n');
  const profileArg = argv.find((arg) => arg.startsWith('--user-data-dir='));
  assert.ok(profileArg, 'the fake browser must record its temporary profile');
  const profile = profileArg.slice('--user-data-dir='.length);
  const credential = readLaunchCredential(profile);
  assert.equal(output().stdout.includes('"status":"ready"'), false);

  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  const [code, signal] = await within(exited, 15000, 'pre-ready SIGTERM hung the standalone launcher');
  assert.equal(signal, null, 'pre-ready cleanup must exit normally rather than by signal');
  assert.equal(code, 0);
  assert.equal(output().stdout.includes('"status":"ready"'), false);
  assert.equal((output().stdout + output().stderr).includes(credential), false);
  assert.equal(existsSync(profile), false, 'a temporary profile must be removed after pre-ready cancellation');
  assert.throws(() => process.kill(chromePid, 0), { code: 'ESRCH' }, 'the synthetic browser must not remain alive');
});
