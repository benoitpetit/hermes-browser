// SEC-08 turn4 server-side launch supervision tests (synthetic only).
//
// BrowserLauncher (src/launcher.mjs, owned by the launcher worker) now
// supports constructor/per-start onSpawn(child, context), detached:false,
// signal, and an actual-exit-aware stop() with termGraceMs=1000 /
// exitTimeoutMs=5000. The SERVER composition (server/server.mjs, owned here)
// must:
//   - register every spawned child PID immediately via onSpawn (a spy /
//     backstop for shutdown accounting);
//   - AWAIT launcher.stop() on shutdown and evaluate the result honestly:
//     a stopped:false result must never be logged or reported as clean
//     termination (exit code 0 + silence is reserved for clean stops);
//   - keep the process-group backstop (launcher-side detached:false) and the
//     port-0/EADDRINUSE controlled-startup behavior.
//
// The pure supervision helpers are exported from src/browser-tools.mjs (the
// owned, import-safe composition module that already owns the launcher
// relationship) so they are unit-testable without importing the auto-starting
// server entry. End-to-end tests spawn server/server.mjs with the synthetic
// fake Chrome (tests/fake-chrome.mjs); no real Chrome is ever launched.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { EventEmitter } from 'node:events';
import { mkdirSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as browserToolsModule from '../src/browser-tools.mjs';
import { writeShutdownWarningSync } from '../src/launcher-shutdown.mjs';
import { installFakeChrome } from './fake-chrome.mjs';
import { skipWindowsLiveTransport, testPosix } from './platform-boundary.mjs';
import { registerIsolation } from './test-isolation.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extensionId = 'fljmlgmegdhccacggimenpjgpghifmoh';
const fixtureToken = 'a'.repeat(64);

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

function waitForText(stream, find, child, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => finish(new Error(`Timed out waiting for: ${find}. So far: ${buffer}`)), timeoutMs);
    const onData = (chunk) => {
      buffer += chunk.toString();
      if (buffer.includes(find)) finish();
    };
    const onExit = (code) => finish(new Error(`Server exited early (${code}): ${buffer}`));
    function finish(error) {
      clearTimeout(timer);
      stream.off('data', onData);
      child.off('exit', onExit);
      error ? reject(error) : resolve(buffer);
    }
    stream.on('data', onData);
    child.on('exit', onExit);
  });
}

function createLineReader(stream) {
  const queue = [];
  const waiters = [];
  let buffer = '';
  stream.on('data', (chunk) => {
    buffer += chunk.toString();
    while (buffer.includes('\n')) {
      const index = buffer.indexOf('\n');
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      const value = JSON.parse(line);
      const waiter = waiters.shift();
      if (waiter) waiter(value);
      else queue.push(value);
    }
  });
  return () => queue.length
    ? Promise.resolve(queue.shift())
    : new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for MCP response.')), 15000);
      waiters.push((message) => { clearTimeout(timer); resolve(message); });
    });
}

async function initializeMcp(child, readMessage) {
  child.stdin.write(`${JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'sec08-shutdown-test', version: '1' } },
  })}\n`);
  await readMessage();
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
}

function callTool(child, id, name, args = {}) {
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
}

function fakeChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  return child;
}

test('SEC-08 registry: spawned child PIDs are tracked immediately and untracked on exit', () => {
  const createChildProcessRegistry = browserToolsModule.createChildProcessRegistry;
  assert.equal(typeof createChildProcessRegistry, 'function', 'browser-tools.mjs must export createChildProcessRegistry');

  const registry = createChildProcessRegistry({ isAlive: () => true });
  const child = fakeChild(4242);
  registry.track(child, { detached: false, profile: '/synthetic/profile' });
  assert.deepEqual(registry.pids(), [4242], 'the PID is visible immediately after onSpawn');
  assert.deepEqual(registry.livePids(), [4242]);
  assert.equal(registry.size(), 1);

  child.emit('exit', 0, null);
  assert.deepEqual(registry.pids(), [], 'an exited child is untracked');
  assert.deepEqual(registry.livePids(), []);

  // Synthetic/invalid children never guess a real OS PID.
  assert.equal(registry.track(null), null);
  assert.equal(registry.track({}), null);
  assert.equal(registry.track({ pid: 'not-an-int' }), null);
  assert.equal(registry.size(), 0);
});

test('SEC-08 registry: liveness fails closed (unverifiable counts as still alive)', () => {
  const createChildProcessRegistry = browserToolsModule.createChildProcessRegistry;
  const registry = createChildProcessRegistry({ isAlive: () => null });
  registry.track(fakeChild(4343));
  assert.deepEqual(registry.livePids(), [4343], 'an unverifiable liveness probe must not report a clean shutdown');

  const dead = createChildProcessRegistry({ isAlive: () => false });
  dead.track(fakeChild(4444));
  assert.deepEqual(dead.livePids(), [], 'a confirmed-dead PID is not live');
});

test('SEC-08 evaluateShutdownStop: honest clean/not-clean matrix', () => {
  const evaluateShutdownStop = browserToolsModule.evaluateShutdownStop;
  assert.equal(typeof evaluateShutdownStop, 'function', 'browser-tools.mjs must export evaluateShutdownStop');

  // Never launched: the launcher answers { running:false, stopped:false }
  // ("nothing to stop") — that is CLEAN, not a failure.
  assert.deepEqual(
    evaluateShutdownStop({ stopResult: { running: false, stopped: false }, statusBefore: { running: false }, livePids: [] }).clean,
    true,
    'a server that never launched a browser shuts down clean',
  );
  // Launched and stopped cleanly.
  assert.equal(
    evaluateShutdownStop({ stopResult: { running: false, stopped: true }, statusBefore: { running: true }, livePids: [] }).clean,
    true,
  );
  // stopped:false while a browser was running is NOT clean.
  const incomplete = evaluateShutdownStop({ stopResult: { running: true, stopped: false }, statusBefore: { running: true }, livePids: [] });
  assert.equal(incomplete.clean, false);
  assert.ok(incomplete.reasons.length > 0);
  // running:false + stopped:false after a launch (cleanup failed) is NOT clean.
  assert.equal(
    evaluateShutdownStop({ stopResult: { running: false, stopped: false }, statusBefore: { running: true }, livePids: [] }).clean,
    false,
    'an incomplete stop after a launch must not be reported as clean',
  );
  // A registered child still alive is NOT clean even if the launcher claims otherwise.
  assert.equal(
    evaluateShutdownStop({ stopResult: { running: false, stopped: true }, statusBefore: { running: true }, livePids: [4242] }).clean,
    false,
    'the PID registry backstop overrides a false-clean launcher result',
  );
  // A stop error is NOT clean.
  assert.equal(
    evaluateShutdownStop({ stopResult: { running: true, stopped: false, error: new Error('boom') }, statusBefore: { running: true }, livePids: [] }).clean,
    false,
  );
  // A pending start is not the idle exception even before a child/PID exists.
  const pending = evaluateShutdownStop({
    stopResult: { running: false, stopped: false },
    statusBefore: { running: false, startPending: true },
    statusAfter: { running: false, startPending: true },
    livePids: [],
  });
  assert.equal(pending.clean, false, 'pending start state must fail closed during shutdown');
  // A false stopped:true cannot override a late current/pending state after stop.
  assert.equal(
    evaluateShutdownStop({
      stopResult: { running: false, stopped: true },
      statusBefore: { running: false, startPending: true },
      statusAfter: { running: true, startPending: false },
      livePids: [],
    }).clean,
    false,
    'the after-stop launcher state is a false-clean backstop',
  );
  // The same pending start is clean once stop actually settles all state.
  assert.equal(
    evaluateShutdownStop({
      stopResult: { running: false, stopped: true },
      statusBefore: { running: false, startPending: true },
      statusAfter: { running: false, startPending: false },
      livePids: [],
    }).clean,
    true,
  );
});

test('SEC-08 reportShutdownStop: clean is silent exit 0; not-clean is a secret-free warning with exit 1', () => {
  const reportShutdownStop = browserToolsModule.reportShutdownStop;
  assert.equal(typeof reportShutdownStop, 'function', 'browser-tools.mjs must export reportShutdownStop');

  const cleanWrites = [];
  const cleanCode = reportShutdownStop({ clean: true, reasons: [] }, { write: (text) => cleanWrites.push(text) });
  assert.equal(cleanCode, 0);
  assert.deepEqual(cleanWrites, [], 'a clean shutdown writes no warning');

  const dirtyWrites = [];
  const dirtyCode = reportShutdownStop(
    { clean: false, reasons: ['launcher-stop-incomplete'], stopResult: { running: true, stopped: false }, livePids: [4242] },
    { write: (text) => dirtyWrites.push(text) },
  );
  assert.equal(dirtyCode, 1, 'a stopped:false result must produce a nonzero exit code');
  assert.equal(dirtyWrites.length, 1);
  assert.match(dirtyWrites[0], /shutdown incomplete|not a clean termination|did not stop cleanly/i);
  assert.equal(dirtyWrites[0].includes('/synthetic'), false, 'the warning must not leak paths');
  assert.equal(dirtyWrites[0].includes(fixtureToken), false, 'the warning must not leak secrets');

  let errorCode;
  assert.doesNotThrow(() => {
    errorCode = reportShutdownStop(
      { clean: false, reasons: ['launcher-stop-incomplete'] },
      { write: () => { throw new Error('synthetic stderr failure'); } },
    );
  }, 'a stderr failure must not bypass the honest nonzero return');
  assert.equal(errorCode, 1);
});

test('SEC-08 reportShutdownStop: synchronous warning handles partial writes and contains fd errors', () => {
  const chunks = [];
  const written = writeShutdownWarningSync('abcdef', (data) => {
    const part = data.subarray(0, 2);
    chunks.push(Buffer.from(part).toString('utf8'));
    return part.length;
  });
  assert.equal(written, true);
  assert.equal(chunks.join(''), 'abcdef');
  assert.equal(writeShutdownWarningSync('abcdef', () => 0), false);
  assert.equal(writeShutdownWarningSync('abcdef', () => { throw new Error('synthetic fd error'); }), false);
});

testPosix('SEC-08 e2e: a server that never launched a browser exits 0 on SIGTERM (stopped:false is not a false alarm)', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-shutdown-idle-' });
  const port = await freePort();
  const tmpDir = path.join(iso.root, 'tmp');
  mkdirSync(tmpDir, { recursive: true });
  const child = iso.trackChild(spawn(process.execPath, [path.join(projectRoot, 'server', 'server.mjs')], {
    cwd: projectRoot,
    env: iso.spawnEnv({
      HERMES_BROWSER_PORT: String(port),
      HERMES_BROWSER_EXTENSION_ID: extensionId,
      HERMES_BROWSER_TOKEN: fixtureToken,
      HERMES_BROWSER_TOKEN_FILE: undefined,
      TMPDIR: tmpDir,
    }),
    stdio: ['pipe', 'pipe', 'pipe'],
  }));
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  await waitForText(child.stderr, `127.0.0.1:${port}`, child);

  // Signal handlers are registered at the end of start(), after the MCP
  // transport connects. Completing the initialize handshake proves the
  // server is fully started, so SIGTERM is handled (exit 0) rather than
  // killing the process with the default signal action.
  const readMessage = createLineReader(child.stdout);
  await initializeMcp(child, readMessage);

  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  const [code, signal] = await exited;
  assert.equal(signal, null, `the server must exit via its handler, not the signal itself; stderr: ${stderr}`);
  assert.equal(code, 0, `an idle server must exit 0 on SIGTERM; stderr: ${stderr}`);
  assert.doesNotMatch(stderr, /shutdown incomplete|not a clean termination|did not stop cleanly/i, 'an idle server must not be reported as not-clean');
});

test('SEC-08 e2e: SIGTERM awaits launcher stop and reaps the spawned browser child (fake Chrome)', async (t) => {
  if (skipWindowsLiveTransport(t)) return;
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-shutdown-launched-' });
  const fakeChrome = installFakeChrome(iso.root);
  const port = await freePort();
  const tmpDir = path.join(iso.root, 'tmp');
  mkdirSync(tmpDir, { recursive: true });
  const child = iso.trackChild(spawn(process.execPath, [path.join(projectRoot, 'server', 'server.mjs')], {
    cwd: projectRoot,
    env: iso.spawnEnv({
      HERMES_BROWSER_PORT: String(port),
      HERMES_BROWSER_EXTENSION_ID: extensionId,
      HERMES_BROWSER_TOKEN: fixtureToken,
      HERMES_BROWSER_TOKEN_FILE: undefined,
      TMPDIR: tmpDir,
      CHROME_PATH: fakeChrome,
    }),
    stdio: ['pipe', 'pipe', 'pipe'],
  }));
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  await waitForText(child.stderr, `127.0.0.1:${port}`, child);

  const readMessage = createLineReader(child.stdout);
  await initializeMcp(child, readMessage);
  callTool(child, 2, 'browser_launch', { action: 'start', pair: false, confirm: true });
  const launch = await readMessage();
  assert.equal(launch.result?.isError, undefined, `browser_launch must succeed: ${JSON.stringify(launch.result)}`);
  const launchPayload = JSON.parse(launch.result.content[0].text);
  assert.equal(launchPayload.running, true, `the synthetic browser launched: ${JSON.stringify(launchPayload)}`);
  assert.ok(Number.isInteger(launchPayload.pid) && launchPayload.pid > 0, 'the launched child PID is reported');
  const browserPid = launchPayload.pid;
  assert.equal(isProcessAlive(browserPid), true, 'the fake Chrome child is alive before shutdown');

  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  const [code, signal] = await exited;
  assert.equal(signal, null, `the server must exit via its handler, not the signal itself; stderr: ${stderr}`);
  assert.equal(code, 0, `a cleanly stopped browser must exit 0; stderr: ${stderr}`);
  assert.doesNotMatch(stderr, /shutdown incomplete|not a clean termination|did not stop cleanly/i);

  // The server awaited the actual-exit-aware stop: the child is reaped by the
  // time the server exits (poll briefly for the kernel to release the PID).
  const deadline = Date.now() + 5000;
  while (isProcessAlive(browserPid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(isProcessAlive(browserPid), false, 'the spawned browser child is reaped on server shutdown');
});

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}
