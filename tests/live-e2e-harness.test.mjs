// Behavioral, synthetic-only tests for the live E2E harness primitives.
// No test in this file imports or runs scripts/live-e2e.mjs: the real browser
// suite is intentionally left for parent integration stabilization.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import * as helpers from '../scripts/live-e2e-helpers.mjs';
import { launchChrome } from '../scripts/chrome-launch.mjs';
import { callBrowserCdp, resolveBrowserRemoteConfig } from '../src/browser-remote.mjs';
import { BrowserLauncher, DEFAULT_LAUNCH_EXIT_TIMEOUT_MS, DEFAULT_LAUNCH_TERM_GRACE_MS } from '../src/launcher.mjs';
import { cdpAuthHeaders } from '../src/cdp-broker.mjs';
import { CDP_BROKER_PROTOCOL } from '../src/cdp-broker-protocol.mjs';
import { startFakeBroker } from './fake-broker.mjs';
import { skipWindowsLiveTransport } from './platform-boundary.mjs';
import { registerIsolation } from './test-isolation.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForPredicate(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(5);
  }
  return predicate();
}

async function listen(server, port = 0) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return server.address().port;
}

async function closeServer(server) {
  if (!server?.listening) return;
  await new Promise((resolve) => server.close(() => resolve()));
}

async function bindable(port) {
  const server = createNetServer();
  try {
    await listen(server, port);
    return true;
  } catch {
    return false;
  } finally {
    await closeServer(server);
  }
}

function waitForExit(child, timeoutMs = 5000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('child did not exit')), timeoutMs);
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
  });
}

test('evaluateCdpWithRetry retries negative readiness values and stops on the first match', async () => {
  const values = ['not-ready', 'not-ready', 'ready'];
  let sends = 0;
  const delays = [];
  const cdp = {
    send: async (method, params) => {
      assert.equal(method, 'Runtime.evaluate');
      assert.equal(params.expression, 'readiness');
      return { result: { value: values[sends++] } };
    },
  };
  const result = await helpers.evaluateCdpWithRetry(cdp, 'readiness', {
    predicate: (value) => value === 'ready',
    attempts: 5,
    delayMs: 25,
    sleepImpl: async (ms) => { delays.push(ms); },
  });
  assert.equal(result, 'ready');
  assert.equal(sends, 3);
  assert.deepEqual(delays, [25, 25]);
});

test('evaluateCdpWithRetry keeps attempts bounded and redacts terminal errors', async () => {
  let sends = 0;
  const cdp = {
    send: async () => {
      sends += 1;
      throw new Error('synthetic-secret');
    },
  };
  await assert.rejects(
    helpers.evaluateCdpWithRetry(cdp, 'readiness', {
      attempts: 2,
      delayMs: 0,
      sleepImpl: async () => {},
      redact: (text) => text.replaceAll('synthetic-secret', '[REDACTED]'),
    }),
    /Could not evaluate.*\[REDACTED\]/,
  );
  assert.equal(sends, 2);
});

test('closeWebSocketServer terminates real clients before awaiting close', async (t) => {
  const http = createHttpServer((request, response) => response.end('ok'));
  const webSocketServer = new WebSocketServer({ server: http });
  const reservation = await helpers.reservePort(null, { server: http });
  const clients = [];
  t.after(() => {
    for (const client of clients) client.terminate();
    for (const client of webSocketServer.clients) client.terminate();
    http.closeAllConnections?.();
    webSocketServer.close();
    if (http.listening) http.close();
  });
  const url = `ws://127.0.0.1:${reservation.port}`;
  for (let index = 0; index < 2; index += 1) {
    const client = new WebSocket(url);
    clients.push(client);
    await new Promise((resolve, reject) => {
      client.once('open', resolve);
      client.once('error', reject);
    });
  }
  assert.equal(webSocketServer.clients.size, 2);
  let timer;
  try {
    await Promise.race([
      helpers.closeWebSocketServer(webSocketServer, reservation),
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('WebSocket cleanup did not settle')), 2000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  assert.equal(webSocketServer.clients.size, 0);
  assert.equal(http.listening, false);
});

test('reservePort retains listeners and simultaneous reservations are distinct', async () => {
  assert.equal(typeof helpers.reservePort, 'function');
  const first = await helpers.reservePort(null);
  const second = await helpers.listenOnPort(0);
  try {
    assert.notEqual(first.port, second.port, 'two live listeners cannot reserve the same port');
    assert.equal(await bindable(first.port), false, 'the first reservation must still own its port');
    assert.equal(await bindable(second.port), false, 'the second reservation must still own its port');
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
  assert.equal(await bindable(first.port), true);
  assert.equal(await bindable(second.port), true);
});

test('reservePort can bind the actual HTTP server directly to port zero', async () => {
  const server = createHttpServer((request, response) => response.end('synthetic-ok'));
  const reservation = await helpers.reservePort(null, { server });
  try {
    assert.equal(reservation.server, server);
    assert.equal(server.listening, true);
    const response = await fetch(`http://127.0.0.1:${reservation.port}/`);
    assert.equal(await response.text(), 'synthetic-ok');
  } finally {
    await reservation.close();
  }
});

test('occupied explicit port fallback warns and retains the replacement listener', async () => {
  const blocker = createNetServer();
  const occupied = await listen(blocker);
  const warnings = [];
  let reservation;
  try {
    reservation = await helpers.reservePort(occupied, { warn: (message) => warnings.push(String(message)) });
    assert.notEqual(reservation.port, occupied);
    assert.equal(reservation.fellBack, true);
    assert.ok(warnings.some((message) => /occupied|EADDRINUSE|falling back/i.test(message)), 'fallback must be visible to the operator');
    assert.equal(await bindable(reservation.port), false);
  } finally {
    await reservation?.close();
    await closeServer(blocker);
  }
});

test('BoundedLog keeps multibyte tails valid and accounts for dropped bytes', () => {
  const log = new helpers.BoundedLog(5);
  log.append('A🙂B'); // 6 UTF-8 bytes; the five-byte tail is exactly 🙂B.
  assert.equal(log.toString(), '🙂B');
  assert.equal(log.byteLength, 5);
  assert.equal(log.bytesTotal, 6);
  assert.equal(log.bytesDropped, 1);
  assert.equal(log.toString().includes('\uFFFD'), false);

  const tiny = new helpers.BoundedLog(4);
  tiny.append('A🙂B');
  assert.equal(tiny.toString(), 'B');
  assert.ok(tiny.byteLength <= 4);
  assert.equal(tiny.bytesDropped, tiny.bytesTotal - tiny.byteLength);
  assert.equal(tiny.toString().includes('\uFFFD'), false);

  const split = new helpers.BoundedLog(1024);
  const encoded = Buffer.from('A🙂B', 'utf8');
  split.append(encoded.subarray(0, 2));
  split.append(encoded.subarray(2));
  assert.equal(split.toString(), 'A🙂B', 'split UTF-8 Buffer appends must not create replacement characters');
  assert.equal(split.byteLength, encoded.length);
});

test('BoundedLog drops orphaned continuations after a trimmed split code point', () => {
  const log = new helpers.BoundedLog(2);
  // The first chunk ends inside 🙂 and is trimmed as a partial tail. The
  // final continuation arrives in the next chunk, followed by ASCII B. It
  // must not become an orphaned U+FFFD when the retained buffer is under cap.
  log.append(Buffer.from([0xf0, 0x9f, 0x99]));
  log.append(Buffer.from([0x98, 0x42]));
  assert.equal(log.toString(), 'B');
  assert.equal(log.byteLength, 1);
  assert.equal(log.bytesDropped, log.bytesTotal - log.byteLength);
  assert.equal(log.toString().includes('\uFFFD'), false);
});

test('BoundedLog tail handles Unicode and edge arguments without splitting surrogates', () => {
  const log = new helpers.BoundedLog(1024);
  log.append('A🙂B');
  assert.equal(log.tail(0), '');
  assert.equal(log.tail(-4), '');
  assert.equal(log.tail(Number.NaN), '');
  assert.equal(log.tail(2), '🙂B');
  assert.equal(log.tail(Number.POSITIVE_INFINITY), 'A🙂B');
  assert.equal(/[\uD800-\uDBFF]$/.test(log.tail(1)), false, 'tail must not leave a lone high surrogate');
});

test('BoundedEvents always has finite count and byte caps', () => {
  const events = new helpers.BoundedEvents();
  assert.ok(Number.isFinite(events.limit) && events.limit > 0);
  assert.ok(Number.isFinite(events.byteLimit) && events.byteLimit > 0);
  assert.throws(() => new helpers.BoundedEvents({ limit: Number.POSITIVE_INFINITY }), /finite/i);
  assert.throws(() => new helpers.BoundedEvents({ byteLimit: Number.POSITIVE_INFINITY }), /finite/i);
  assert.throws(() => new helpers.BoundedEvents({ limit: Number.NaN }), /finite|positive/i);
});

test('BoundedEvents fails closed and accounts for circular and undefined serialization', () => {
  const events = new helpers.BoundedEvents({ limit: 4, byteLimit: 1024 });
  const circular = { name: 'circular' };
  circular.self = circular;
  assert.throws(() => events.push(circular), /serializ|circular/i);
  assert.throws(() => events.push(undefined), /serializ|undefined/i);
  assert.equal(events.length, 0, 'unserializable values must never enter the retained array');
  assert.ok(events.serializationErrors >= 2, 'both serialization failures must be accounted');
  assert.ok(events.rejectedCount >= 2, 'rejected values must be visible in metadata');
});

test('BoundedEvents defines and enforces oversized-event drop and reject policies', () => {
  const dropping = new helpers.BoundedEvents({ byteLimit: 32, oversizePolicy: 'drop' });
  dropping.push({ data: 'x'.repeat(128) });
  assert.equal(dropping.length, 0);
  assert.equal(dropping.byteLength, 0);
  assert.equal(dropping.oversizedCount, 1);
  assert.equal(dropping.droppedCount, 1);
  assert.equal(dropping.truncated, true);

  const rejecting = new helpers.BoundedEvents({ byteLimit: 32, oversizePolicy: 'reject' });
  assert.throws(() => rejecting.push({ data: 'x'.repeat(128) }), /oversize|too large|byteLimit/i);
  assert.equal(rejecting.length, 0);
  assert.equal(rejecting.oversizedCount, 1);
  assert.equal(rejecting.rejectedCount, 1);
});

test('BoundedEvents preserves Array query callbacks, iterator, at, and snapshots', () => {
  const events = new helpers.BoundedEvents({ limit: 3, byteLimit: 4096 });
  events.push({ seq: 1 });
  events.push({ seq: 2 });
  events.push({ seq: 3 });
  assert.deepEqual(events.map((event, index, array) => [event.seq, index, array.length]), [[1, 0, 3], [2, 1, 3], [3, 2, 3]]);
  assert.deepEqual(events.filter((event, index) => index > 0).map((event) => event.seq), [2, 3]);
  assert.equal(events.some((event, index) => event.seq === 2 && index === 1), true);
  assert.equal(events.find((event) => event.seq === 3)?.seq, 3);
  assert.equal(events.at(-1)?.seq, 3);
  assert.deepEqual([...events].map((event) => event.seq), [1, 2, 3]);
  assert.deepEqual(events.toArray().map((event) => event.seq), [1, 2, 3]);
  assert.equal(events.every((event) => event.seq > 0), true);
  assert.equal(events.includes(events.at(0)), true);
});

test('BoundedLineBuffer accepts a legitimate 8 MiB frame and rejects overflow closed', () => {
  assert.equal(typeof helpers.BoundedLineBuffer, 'function');
  const lines = [];
  const overflows = [];
  const parser = new helpers.BoundedLineBuffer({
    maxBytes: helpers.STDOUT_BUFFER_LIMIT_BYTES,
    onLine: (line) => lines.push(line),
    onOverflow: (error) => overflows.push(error),
  });
  const frame = Buffer.alloc(8 * 1024 * 1024, 0x61);
  parser.push(Buffer.concat([frame, Buffer.from('\n')]));
  assert.equal(lines.length, 1);
  assert.equal(Buffer.byteLength(lines[0]), frame.length);
  assert.equal(parser.byteLength, 0);

  const small = new helpers.BoundedLineBuffer({ maxBytes: 8, onOverflow: (error) => overflows.push(error) });
  small.push(Buffer.from('123456789'));
  assert.equal(small.byteLength, 0, 'an incomplete oversized frame must not remain buffered');
  assert.equal(overflows.length, 1);
  assert.match(String(overflows[0].message), /exceed|overflow|bound/i);
});

test('BoundedLineBuffer discards an overflowed frame through its newline before resynchronizing', () => {
  const lines = [];
  const overflows = [];
  const parser = new helpers.BoundedLineBuffer({
    maxBytes: 8,
    onLine: (line) => lines.push(line),
    onOverflow: (error) => overflows.push(error),
  });
  parser.push(Buffer.from('123456789'));
  parser.push(Buffer.from('tail\nvalid\n'));
  assert.deepEqual(lines, ['valid']);
  assert.equal(overflows.length, 1);
  assert.equal(parser.byteLength, 0);
});

test('request tracker settles and clears response, timeout, and shutdown timers', async () => {
  const tracker = helpers.createRequestTracker({ timeoutMs: 30, label: 'MCP' });
  const resolved = tracker.add('tools/call');
  tracker.resolve(resolved.id, { ok: true });
  assert.deepEqual(await resolved.promise, { ok: true });
  assert.equal(tracker.pending.size, 0);

  const timed = tracker.add('tools/call', 10);
  await assert.rejects(timed.promise, /Timed out waiting for MCP tools\/call/);
  assert.equal(tracker.pending.size, 0);

  const pending = tracker.add('resources/list', 10000);
  tracker.rejectAll(new Error('synthetic shutdown'));
  await assert.rejects(pending.promise, /synthetic shutdown/);
  assert.equal(tracker.pending.size, 0);
});

test('request tracker abort settles once and emits the MCP cancellation ID', async () => {
  const cancellations = [];
  const tracker = helpers.createRequestTracker({
    timeoutMs: 30,
    label: 'MCP',
    onCancel: (id) => cancellations.push(id),
  });
  const controller = new AbortController();
  const pending = tracker.add('tools/call', 30, controller.signal);
  controller.abort(new Error('synthetic cancellation'));
  await assert.rejects(pending.promise, /synthetic cancellation/);
  assert.equal(tracker.pending.size, 0);
  assert.deepEqual(cancellations, [pending.id]);
  tracker.resolve(pending.id, { ok: true });
  controller.abort(new Error('duplicate cancellation'));
  assert.deepEqual(cancellations, [pending.id], 'settled requests must not emit duplicate cancellations');

  const resolved = tracker.add('resources/list', 30, controller.signal);
  await assert.rejects(resolved.promise, /synthetic cancellation|duplicate cancellation/);
  assert.equal(tracker.pending.size, 0, 'an already-aborted signal must not leave a pending request');
  assert.deepEqual(cancellations, [pending.id], 'a pre-aborted, never-sent request must not emit a server cancellation');
});

test('temp policy removes only its owned directory and retries transient rm failures', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-live-e2e-temp-policy-' });
  const root = path.join(iso.root, 'tmp');
  await mkdir(root, { recursive: true });
  const policy = helpers.createTempDirPolicy({ root, maxRetries: 3, retryDelayMs: 1 });
  const directory = await helpers.makeOwnedTempDir(policy);
  await writeFile(path.join(directory, 'fixture.txt'), 'synthetic');
  let attempts = 0;
  const result = await helpers.cleanupOwnedTempDir(directory, policy, {
    rmImpl: async (target, options) => {
      attempts += 1;
      if (attempts < 3) {
        const error = new Error('synthetic transient busy');
        error.code = 'ENOTEMPTY';
        throw error;
      }
      await rm(target, options);
    },
    sleepImpl: () => Promise.resolve(),
  });
  assert.equal(attempts, 3, 'the retry loop must actually invoke rm again');
  assert.equal(result.removed, true);
  assert.equal(existsSync(directory), false);
  const second = await helpers.cleanupOwnedTempDir(directory, policy);
  assert.equal(second.reason, 'already-absent', 'cleanup must be idempotent');
});

test('temp policy keep and foreign-path refusal are explicit and non-destructive', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-live-e2e-temp-keep-' });
  const root = path.join(iso.root, 'tmp');
  const outside = path.join(iso.root, 'outside');
  await mkdir(root, { recursive: true });
  await mkdir(outside, { recursive: true });
  const kept = await helpers.makeOwnedTempDir(helpers.createTempDirPolicy({ root }));
  const keepResult = await helpers.cleanupOwnedTempDir(kept, helpers.createTempDirPolicy({ root, keep: true }));
  assert.equal(keepResult.removed, false);
  assert.equal(keepResult.reason, 'keep');
  assert.equal(existsSync(kept), true);

  let removed = false;
  await assert.rejects(helpers.cleanupOwnedTempDir(outside, helpers.createTempDirPolicy({ root }), {
    rmImpl: async () => { removed = true; },
  }), /owned|outside|prefix|root/i);
  assert.equal(removed, false, 'a foreign path must never reach rm');
  assert.equal(existsSync(outside), true);
});

test('child registry kills and awaits a child registered before launch settles', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-live-e2e-child-registry-' });
  const script = path.join(iso.root, 'launch-in-progress.mjs');
  await writeFile(script, 'setInterval(() => {}, 1000);\n');
  const child = spawn(process.execPath, [script], { env: iso.spawnEnv(), stdio: ['ignore', 'ignore', 'ignore'] });
  iso.trackChild(child);
  const registry = helpers.createChildRegistry({ graceMs: 100 });
  // This is the launch-in-progress case: the child is visible before any
  // launch promise has returned a launched object.
  registry.trackChild(child, { detached: false });
  const closing = registry.close();
  const result = await waitForExit(child);
  await closing;
  assert.notEqual(result.code, 0);
  assert.equal(registry.children.size, 0);
});

test('child registry awaits work registered while close is already in progress', async () => {
  const registry = helpers.createChildRegistry({ graceMs: 20 });
  let releaseFirst;
  let markFirstStarted;
  const firstStarted = new Promise((resolve) => { markFirstStarted = resolve; });
  registry.trackCleanup(() => new Promise((resolve) => {
    releaseFirst = resolve;
    markFirstStarted();
  }));
  const closing = registry.close();
  await firstStarted;
  let secondFinished = false;
  registry.trackCleanup(async () => {
    await sleep(10);
    secondFinished = true;
  });
  releaseFirst();
  await closing;
  assert.equal(secondFinished, true, 'late launch cleanup must be drained before close resolves');
});

test('registered file execution is killable while its promise is still pending', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-live-e2e-registered-file-' });
  const script = path.join(iso.root, 'pending.mjs');
  await writeFile(script, 'setInterval(() => {}, 1000);\n');
  const registry = helpers.createChildRegistry({ graceMs: 50 });
  const pending = helpers.runRegisteredFile(registry, process.execPath, [script], {
    env: iso.spawnEnv(),
    detached: false,
  });
  const rejection = assert.rejects(pending, /SIGTERM|killed|failed|Command/i);
  const closing = registry.close();
  await rejection;
  await closing;
  assert.equal(registry.children.size, 0);
});

test('readBoundedBody accepts small echo bodies and returns 413-sized errors above the cap', async () => {
  const server = createHttpServer(async (request, response) => {
    try {
      const body = await helpers.readBoundedBody(request, { limitBytes: 16 });
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end(body.toString('utf8'));
    } catch (error) {
      response.writeHead(error.statusCode ?? 500, { 'content-type': 'text/plain', connection: 'close' });
      response.end(error.code ?? 'error');
    }
  });
  const port = await listen(server);
  try {
    const small = await fetch(`http://127.0.0.1:${port}/api/echo`, { method: 'POST', body: 'small' });
    assert.equal(small.status, 200);
    assert.equal(await small.text(), 'small');
    const large = await fetch(`http://127.0.0.1:${port}/api/echo`, { method: 'POST', body: 'x'.repeat(17) });
    assert.equal(large.status, 413);
    assert.equal(await large.text(), 'ERR_BODY_TOO_LARGE');
  } finally {
    await closeServer(server);
  }
});

test('explicit attachment tracker requires confirmation and never attaches implicitly', () => {
  const tracker = helpers.createTabAttachmentTracker();
  assert.throws(() => tracker.assertAttached(7), /not attached|select_tab|attach/i);
  assert.throws(() => tracker.select(7), /confirm/i);
  assert.equal(tracker.attached.has(7), false, 'select without confirmation must not attach');
  tracker.select(7, { confirm: true });
  assert.equal(tracker.assertAttached(7), 7);
  assert.equal(tracker.assertAttached(), 7);
  tracker.detach(7);
  assert.throws(() => tracker.assertAttached(7), /not attached|select_tab|attach/i);
});

test('REA synthetic environment is explicit and strips ambient executable overrides', () => {
  const root = path.join(path.sep, 'synthetic', 'rea-root');
  const env = helpers.createReaEnvironment({ REA_CLI: '/ambient/must-not-run', KEEP_ME: 'yes' }, root);
  assert.equal(env.HERMES_BROWSER_INPUT_ROOT, root);
  assert.equal(env.HERMES_BROWSER_OUTPUT_ROOT, root);
  assert.equal(env.KEEP_ME, 'yes');
  assert.equal(Object.hasOwn(env, 'REA_CLI'), false);
  assert.throws(() => helpers.createReaRunArgs({ captureDir: root, confirm: false }), /confirm/i);
  assert.deepEqual(helpers.createReaRunArgs({ captureDir: root, outDir: path.join(root, 'out'), confirm: true }), [root, '--run', '--confirm', '--json', '--out-dir', path.join(root, 'out')]);
});

test('new chrome-launch rejects debugPort before creating a profile or spawning', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-live-e2e-launch-reject-' });
  const profile = path.join(iso.root, 'profile');
  await assert.rejects(launchChrome({ profile, debugPort: 9222 }), /debugPort|fixed|ephemeral/i);
  assert.equal(existsSync(profile), false, 'validation must happen before profile creation');
});

test('browser-remote proves the broker before credentials and negotiates the required subprotocol', async () => {
  const credential = 'ab'.repeat(32);
  const broker = await startFakeBroker({ credential });
  try {
    const remoteConfig = await resolveBrowserRemoteConfig({ endpoint: broker.endpoint, credential, env: {} });
    await callBrowserCdp('Browser.setPermission', {
      origin: 'http://127.0.0.1:1234',
      permission: { name: 'geolocation' },
      setting: 'granted',
    }, { remoteConfig: () => remoteConfig, env: {} });
    assert.equal(broker.requests[0]?.kind, 'proof', 'the public proof must be the first request');
    assert.equal(broker.requests[0]?.credentialPresented, false, 'proof must not receive the credential');
    const socketRequest = broker.requests.find((request) => request.kind === 'ws');
    assert.ok(socketRequest, 'the authenticated CDP socket must be opened');
    assert.match(String(socketRequest.offeredSubprotocol), new RegExp(CDP_BROKER_PROTOCOL));
    await assert.rejects(callBrowserCdp('Browser.getVersion', {}, { endpoint: broker.endpoint, env: {} }), /credential/i);
    await assert.rejects(resolveBrowserRemoteConfig({
      remoteConfig: () => null,
      env: {
        HERMES_BROWSER_REMOTE_DEBUG_URL: broker.endpoint,
        HERMES_BROWSER_CDP_CREDENTIAL: credential,
      },
    }), /not active|remote debugging/i);
    const unauthenticated = await fetch(`${broker.endpoint}/json/version`);
    assert.equal(unauthenticated.status, 401);
    const authenticated = await fetch(`${broker.endpoint}/json/version`, { headers: cdpAuthHeaders(credential) });
    assert.equal(authenticated.status, 200);
  } finally {
    await broker.close();
  }
});

test('CI-03 server staging selects a junction for Windows dependency links', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-live-e2e-staging-junction-' });
  const sourceRoot = path.join(iso.root, 'source');
  const destinationRoot = path.join(iso.root, `${helpers.TEMP_DIR_PREFIX}staged-junction`);
  for (const directory of ['server', 'scripts', 'src', 'vendor', 'node_modules']) {
    await mkdir(path.join(sourceRoot, directory), { recursive: true });
  }
  await writeFile(path.join(sourceRoot, 'package.json'), '{"name":"synthetic-stage","type":"commonjs"}\n');
  await writeFile(path.join(sourceRoot, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}\n');
  const links = [];
  const staged = helpers.stageServerResources({
    sourceRoot,
    destinationRoot,
    platform: 'win32',
    symlinkImpl: (...args) => { links.push(args); },
  });
  assert.deepEqual(links, [[
    path.join(sourceRoot, 'node_modules'),
    path.join(destinationRoot, 'node_modules'),
    'junction',
  ]]);
  assert.equal(staged.serverPath, path.join(destinationRoot, 'server', 'standalone.cjs'));
});

test('port-zero actual endpoint handoff retains the listener and stages the extension afterward', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-live-e2e-port0-handoff-' });
  const sourceRoot = path.join(iso.root, 'source');
  const destinationRoot = path.join(iso.root, `${helpers.TEMP_DIR_PREFIX}staged`);
  for (const directory of ['server', 'scripts', 'src', 'vendor', 'extension', 'node_modules']) {
    await mkdir(path.join(sourceRoot, directory), { recursive: true });
  }
  await mkdir(destinationRoot, { recursive: true });
  await writeFile(path.join(sourceRoot, 'package.json'), '{"name":"synthetic-live-root","type":"commonjs"}\n');
  await writeFile(path.join(sourceRoot, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}\n');
  await writeFile(path.join(sourceRoot, 'scripts', 'fixture.txt'), 'synthetic script resource\n');
  await writeFile(path.join(sourceRoot, 'src', 'fixture.txt'), 'synthetic source resource\n');
  await writeFile(path.join(sourceRoot, 'vendor', 'fixture.txt'), 'synthetic vendor resource\n');
  await writeFile(path.join(sourceRoot, 'node_modules', 'fixture.txt'), 'synthetic dependency resource\n');
  await writeFile(path.join(sourceRoot, 'extension', 'background.js'), 'const DEFAULT_BRIDGE_PORT = 8766;\n');
  await writeFile(path.join(sourceRoot, 'server', 'standalone.cjs'), `
const http = require('node:http');
const server = http.createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ ok: true, port: server.address().port }));
});
server.listen(0, '127.0.0.1', () => {
  const line = 'hermes-browser: bridge listening on 127.0.0.1:' + server.address().port + '\\n';
  process.stderr.write(line.slice(0, 19));
  setTimeout(() => process.stderr.write(line.slice(19)), 20);
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
setInterval(() => {}, 1000);
`);

  const staged = helpers.stageServerResources({ sourceRoot, destinationRoot });
  assert.equal(existsSync(path.join(destinationRoot, 'extension')), false, 'the extension must not be staged before the actual port is known');
  assert.equal(await readFile(staged.serverPath, 'utf8'), await readFile(path.join(sourceRoot, 'server', 'standalone.cjs'), 'utf8'), 'the shipped artifact must be copied byte-for-byte');
  assert.equal(await readFile(path.join(destinationRoot, 'src', 'fixture.txt'), 'utf8'), 'synthetic source resource\n', 'script imports must also have an isolated staged resource root');

  const child = spawn(process.execPath, [staged.serverPath], {
    cwd: destinationRoot,
    env: { ...iso.spawnEnv(), HERMES_BROWSER_PORT: '0' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  iso.trackChild(child);
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const actual = await helpers.waitForBridgeEndpoint(child, { timeoutMs: 3000 });
  assert.ok(actual.port > 0);
  assert.equal(actual.endpoint, `http://127.0.0.1:${actual.port}`);
  assert.equal(await bindable(actual.port), false, 'the actual server must still own its port; no probe-release handoff is allowed');

  const extensionDir = helpers.stageExtensionDirectory({ sourceRoot, destinationRoot, port: actual.port });
  assert.equal(extensionDir, path.join(destinationRoot, 'extension'));
  const stagedBackground = await readFile(path.join(extensionDir, 'background.js'), 'utf8');
  const sourceBackground = await readFile(path.join(sourceRoot, 'extension', 'background.js'), 'utf8');
  assert.ok(stagedBackground.includes(String(actual.port)));
  assert.equal(stagedBackground.includes('8766'), false);
  assert.ok(sourceBackground.includes('8766'), 'staging must never rewrite the shipped extension');

  const response = await fetch(`${actual.endpoint}/healthz`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, port: actual.port });
  child.kill('SIGTERM');
  await waitForExit(child);
  assert.equal(await bindable(actual.port), true, 'the same actual listener must be released only when the server exits');
  const cleaned = await helpers.cleanupOwnedTempDir(destinationRoot, helpers.createTempDirPolicy({ root: iso.root }));
  assert.equal(cleaned.removed, true);
  assert.equal(existsSync(path.join(sourceRoot, 'node_modules', 'fixture.txt')), true, 'temp cleanup must not follow the dependency symlink into the source tree');
});

test('bridge endpoint parsing is strict, actual-port, loopback-only, and secret-free', () => {
  assert.equal(helpers.parseBridgeListeningLine('hermes-browser: ordinary diagnostic'), null);
  assert.deepEqual(
    helpers.parseBridgeListeningLine('hermes-browser: bridge listening on 127.0.0.1:34567'),
    { endpoint: 'http://127.0.0.1:34567', port: 34567 },
  );
  assert.deepEqual(
    helpers.parseBridgeListeningLine('hermes-browser: bridge listening on http://127.0.0.1:34568'),
    { endpoint: 'http://127.0.0.1:34568', port: 34568 },
  );
  for (const line of [
    'hermes-browser: bridge listening on 127.0.0.1:0',
    'hermes-browser: bridge listening on 0.0.0.0:34567',
    'hermes-browser: bridge listening on https://127.0.0.1:34567',
    'hermes-browser: bridge listening on http://user:pass@127.0.0.1:34567',
    'hermes-browser: bridge listening on http://127.0.0.1:34567/?token=canary',
  ]) {
    assert.throws(() => helpers.parseBridgeListeningLine(line), /endpoint|loopback|invalid|secret/i);
  }
});

test('CI-03 launch credential files fail closed on win32 before directory enumeration', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-live-e2e-win32-credential-' });
  const profileDir = path.join(iso.root, 'profile');
  await mkdir(profileDir, { recursive: true });
  await writeFile(path.join(profileDir, `.hermes-cdp-${'a'.repeat(32)}.token`), 'synthetic\n', { mode: 0o600 });
  await assert.rejects(
    helpers.findLaunchCredentialFile(profileDir, {
      platform: 'win32',
      readdir: async () => { throw new Error('directory enumeration must not occur'); },
    }),
    /not supported on win32.*ACL/i,
  );
});

test('server-owned launch activates lazy config from its private profile and preserves the idle checkpoint', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-live-e2e-server-owned-launch-' });
  const profileDir = path.join(iso.root, 'profile');
  await mkdir(profileDir, { recursive: true });
  const credential = 'cd'.repeat(32);
  const tokenFile = path.join(profileDir, `.hermes-cdp-${'a'.repeat(32)}.token`);
  await writeFile(tokenFile, `${credential}\n`, { mode: 0o600 });
  const url = 'http://127.0.0.1:45679/live.html';
  const endpoint = 'http://127.0.0.1:45678';
  let current = null;
  const calls = [];
  const controller = new AbortController();
  let launchChannelOptions;
  const publicStatus = () => ({
    running: true,
    pid: 456789,
    profile: profileDir,
    endpoint,
    url,
    headless: true,
    paired: false,
    transport: 'remote-debugging-pipe',
  });
  const callTool = async (name, args = {}, options = {}) => {
    assert.equal(name, 'browser_launch');
    calls.push({ name, args });
    if (args.action === 'start') {
      launchChannelOptions = options;
      current = { tokenFile, status: publicStatus() };
      return publicStatus();
    }
    if (args.action === 'stop') {
      current = null;
      return { running: false, stopped: true };
    }
    return current ? publicStatus() : { running: false };
  };
  const lazyProvider = () => current ? { endpoint, tokenFile: current.tokenFile } : null;
  const credentialLstat = async (file) => {
    const info = await lstat(file);
    return file === tokenFile
      ? { ...info, mode: 0o600, isFile: () => true, isSymbolicLink: () => false }
      : info;
  };
  const launched = await helpers.startServerOwnedLaunch({
    callTool,
    profileDir,
    headless: true,
    url,
    timeoutMs: 1234,
    platform: 'linux',
    lstat: credentialLstat,
    resolveConfig: async (options) => {
      assert.equal(options.tokenFile, tokenFile);
      assert.deepEqual(options.env, {});
      return resolveBrowserRemoteConfig({ endpoint: options.endpoint, credential, env: {} });
    },
    signal: controller.signal,
  });
  assert.equal(launched.status.running, true);
  assert.equal(launched.remoteConfig.endpoint, endpoint);
  assert.equal(launched.remoteConfig.credential, credential);
  assert.equal(lazyProvider() === null, false, 'server-owned start must activate the lazy provider');
  assert.equal(JSON.stringify(launched.status).includes(credential), false, 'tool status must not expose the credential');
  assert.deepEqual(calls[0].args, {
    action: 'start', profile: profileDir, headless: true, url, timeout_ms: 1234, pair: false, confirm: true,
  });
  assert.equal(Object.hasOwn(calls[0].args, 'debug_port'), false);
  assert.equal(Object.hasOwn(calls[0].args, 'env'), false);
  assert.equal(launchChannelOptions.signal, controller.signal, 'the exact AbortSignal must reach the launch channel');

  const stopped = await helpers.stopServerOwnedLaunch({ callTool });
  assert.equal(stopped.running, false);
  assert.equal((await callTool('browser_launch', { action: 'status' })).running, false, 'the existing idle checkpoint must remain true after the initial managed launch is stopped');
  assert.equal(lazyProvider(), null);
});

test('server-owned launch rejects insecure credentials and status leaks without ambient fallback', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-live-e2e-launch-credential-policy-' });
  const profileDir = path.join(iso.root, 'profile');
  await mkdir(profileDir, { recursive: true });
  const credential = 'ef'.repeat(32);
  const tokenFile = path.join(profileDir, `.hermes-cdp-${'b'.repeat(32)}.token`);
  await writeFile(tokenFile, `${credential}\n`, { mode: 0o600 });
  await chmod(tokenFile, 0o644);
  const endpoint = 'http://127.0.0.1:45680';
  const status = {
    running: true, pid: 456790, profile: profileDir, endpoint,
    paired: false, transport: 'remote-debugging-pipe',
  };
  const resolveConfig = async (options) => {
    assert.deepEqual(options.env, {}, 'ambient endpoint or credential configuration must never be consulted');
    return resolveBrowserRemoteConfig(options);
  };
  let credentialMode = 0o644;
  const credentialLstat = async (file) => {
    const info = await lstat(file);
    return file === tokenFile
      ? { ...info, mode: credentialMode, isFile: () => true, isSymbolicLink: () => false }
      : info;
  };
  await assert.rejects(helpers.startServerOwnedLaunch({
    callTool: async () => status,
    profileDir,
    headless: true,
    url: 'about:blank',
    platform: 'linux',
    lstat: credentialLstat,
    resolveConfig,
  }), /0600|private|credential/i);

  credentialMode = 0o600;
  await chmod(tokenFile, 0o600);
  await assert.rejects(helpers.startServerOwnedLaunch({
    callTool: async () => ({ ...status, credential }),
    profileDir,
    headless: true,
    url: 'about:blank',
    platform: 'linux',
    lstat: credentialLstat,
    resolveConfig,
  }), (error) => {
    assert.equal(error.message.includes(credential), false, 'the error itself must not repeat leaked credential material');
    return /status|credential|secret/i.test(error.message);
  });
});

test('server process-group cleanup awaits a SIGTERM-ignoring server-owned Chrome', async (t) => {
  if (skipWindowsLiveTransport(t)) return;
  const iso = registerIsolation(t, { prefix: 'hermes-live-e2e-server-group-' });
  const script = path.join(iso.root, 'server-with-chrome.mjs');
  await writeFile(script, `
import { spawn } from 'node:child_process';
const chrome = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"], {
  stdio: ['ignore', 'pipe', 'ignore'],
  detached: false,
});
chrome.stdout.once('data', () => console.log(JSON.stringify({ chromePid: chrome.pid })));
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 1000);
`);
  const server = spawn(process.execPath, [script], {
    env: iso.spawnEnv(),
    stdio: ['ignore', 'pipe', 'ignore'],
    detached: true,
  });
  iso.trackChild(server);
  t.after(() => { try { process.kill(-server.pid, 'SIGKILL'); } catch {} });
  const registry = helpers.createChildRegistry({ graceMs: 60 });
  registry.trackChild(server, { detached: true, awaitGroup: true });
  const chromePid = await new Promise((resolve, reject) => {
    let text = '';
    const timer = setTimeout(() => reject(new Error('synthetic Chrome did not start')), 3000);
    server.stdout.setEncoding('utf8');
    server.stdout.on('data', function onData(chunk) {
      text += chunk;
      const newline = text.indexOf('\n');
      if (newline < 0) return;
      clearTimeout(timer);
      server.stdout.off('data', onData);
      resolve(JSON.parse(text.slice(0, newline)).chromePid);
    });
  });
  const result = await registry.close();
  assert.deepEqual(result.errors, []);
  let chromeAlive = true;
  try { process.kill(chromePid, 0); } catch (error) { if (error.code === 'ESRCH') chromeAlive = false; }
  assert.equal(chromeAlive, false, 'cleanup must not resolve while a server-owned Chrome remains alive');
});

test('SEC-08 supervision keeps server-group and Chrome registrations distinct', () => {
  const registrations = [];
  const registry = {
    trackChild: (child, options) => { registrations.push({ child, options }); },
  };
  const server = { pid: 987600 };
  const chrome = { pid: 987601 };
  registry.trackChild(server, { detached: true, awaitGroup: true });
  const supervision = helpers.createLaunchSupervision(registry);
  supervision.onSpawn(chrome, { detached: false, signal: new AbortController().signal });
  assert.deepEqual(registrations, [
    { child: server, options: { detached: true, awaitGroup: true } },
    { child: chrome, options: { detached: false, awaitGroup: false } },
  ]);
});

test('SEC-08 supervision registers onSpawn immediately and awaits actual exit', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-live-e2e-supervision-exit-' });
  const registry = helpers.createChildRegistry({ graceMs: 20 });
  const supervision = helpers.createLaunchSupervision(registry);
  const profile = path.join(iso.root, 'profile');
  await mkdir(profile, { recursive: true });
  const child = new EventEmitter();
  child.pid = 987601;
  child.exitCode = null;
  child.signalCode = null;
  child.signals = [];
  child.kill = (signal) => { child.signals.push(signal); return true; };
  child.forceExit = () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.exitCode = 0;
    child.emit('exit', 0, null);
  };
  const transport = new EventEmitter();
  let markReady;
  const ready = new Promise((resolve) => { markReady = resolve; });
  const launched = {
    child,
    broker: { transport },
    endpoint: 'http://127.0.0.1:45681',
    credential: '12'.repeat(32),
    tokenFile: null,
    transport: 'remote-debugging-pipe',
    waitForDevTools: ({ signal } = {}) => {
      markReady();
      return new Promise((resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    },
    terminate: (signal) => child.kill(signal),
    stop: async () => {},
    cleanup: async () => {},
  };
  let launchOptions;
  const launcher = new BrowserLauncher({
    extensionDir: path.join(iso.root, 'extension'),
    extensionId: 'a'.repeat(32),
    token: 'b'.repeat(32),
    chromePath: '/synthetic/chrome',
    env: iso.spawnEnv(),
    tempRoot: iso.root,
    launchImpl: async (options) => {
      launchOptions = options;
      await options.onSpawn(child, {
        detached: options.detached,
        signal: options.signal,
        stop: launched.stop,
        terminate: launched.terminate,
        profile,
        tokenFile: null,
      });
      return launched;
    },
    pairImpl: async () => {},
    onSpawn: supervision.onSpawn,
    registerTempDirImpl: async () => {},
    unregisterTempDirImpl: async () => {},
    termGraceMs: DEFAULT_LAUNCH_TERM_GRACE_MS,
    exitTimeoutMs: DEFAULT_LAUNCH_EXIT_TIMEOUT_MS,
  });
  assert.equal(launcher.termGraceMs, DEFAULT_LAUNCH_TERM_GRACE_MS);
  assert.equal(launcher.exitTimeoutMs, DEFAULT_LAUNCH_EXIT_TIMEOUT_MS);
  const startOutcome = launcher.start({ profile, pair: false }).then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, error }),
  );
  assert.equal(await waitForPredicate(() => launchOptions && registry.children.has(child)), true, 'onSpawn must register before readiness');
  await ready;
  assert.equal(launchOptions.detached, false);
  assert.ok(launchOptions.signal instanceof AbortSignal);
  assert.deepEqual(registry.children.get(child), { detached: false, awaitGroup: false });

  let stopCompleted = false;
  const stopPromise = supervision.stopLauncher(launcher).then((result) => {
    stopCompleted = true;
    return result;
  });
  assert.equal(await waitForPredicate(() => child.signals.includes('SIGTERM')), true);
  assert.equal(stopCompleted, false, 'stop must not settle before the actual child exit');
  assert.equal(child.exitCode, null);
  child.forceExit();
  assert.deepEqual(await stopPromise, { running: false, stopped: true });
  assert.equal(child.exitCode, 0);
  assert.equal((await startOutcome).ok, false, 'the readiness wait must be cancelled by stop');
  assert.deepEqual((await registry.close()).errors, []);
});

test('SEC-08 supervision refuses stopped:false and preserves live-child registration', async () => {
  const registry = helpers.createChildRegistry({ graceMs: 20 });
  const supervision = helpers.createLaunchSupervision(registry);
  const child = new EventEmitter();
  child.pid = 987602;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = () => true;
  supervision.onSpawn(child, { detached: false, signal: new AbortController().signal });
  await assert.rejects(
    supervision.stopLauncher({ stop: async () => ({ running: false, stopped: false }) }),
    /stopped:false|clean/i,
  );
  assert.equal(registry.children.has(child), true, 'a failed stop must leave the live child visible to cleanup');
  assert.throws(
    () => supervision.onSpawn({ pid: 987603 }, { detached: true }),
    /detached:false/,
    'a detached Chrome must never be registered as sharing the server group',
  );
  assert.equal(registry.children.size, 1, 'rejected spawn registration must not add another child');
  child.exitCode = 0;
  child.emit('exit', 0, null);
  assert.deepEqual((await registry.close()).errors, []);
});

test('live cleanup is idempotent after a confirmed stop and aborts only when required', async () => {
  const controller = new AbortController();
  const reason = new Error('synthetic cleanup cancellation');
  const calls = [];
  const callTool = async (name, args) => {
    calls.push({ name, args });
    return { running: false, stopped: true };
  };

  const idle = await helpers.cleanupServerOwnedLaunch({
    required: false,
    controller,
    reason,
    callTool,
  });
  assert.deepEqual(idle, { running: false, stopped: true, alreadyStopped: true });
  assert.equal(calls.length, 0, 'an already confirmed stop must not be issued again');
  assert.equal(controller.signal.aborted, false, 'idle cleanup must not abort a later launch controller');

  const stopped = await helpers.cleanupServerOwnedLaunch({
    required: true,
    controller,
    reason,
    callTool,
  });
  assert.deepEqual(stopped, { running: false, stopped: true });
  assert.equal(controller.signal.aborted, true);
  assert.equal(controller.signal.reason, reason);
  assert.deepEqual(calls, [{ name: 'browser_launch', args: { action: 'stop', confirm: true } }]);
});

test('live cleanup preserves stopped:false as a cleanup failure', async () => {
  await assert.rejects(
    helpers.cleanupServerOwnedLaunch({
      required: true,
      controller: new AbortController(),
      callTool: async () => ({ running: false, stopped: false }),
    }),
    /stopped:false|clean/i,
  );
});

test('server-owned stop rejects stopped:false instead of declaring clean cleanup', async () => {
  await assert.rejects(
    helpers.stopServerOwnedLaunch({ callTool: async () => ({ running: false, stopped: false }) }),
    /stopped:false|clean/i,
  );
  const stopped = await helpers.stopServerOwnedLaunch({
    callTool: async () => ({ running: false, stopped: true }),
  });
  assert.deepEqual(stopped, { running: false, stopped: true });
});

test('staged project REA entry point resolves from the synthetic resource root', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-live-e2e-staged-rea-import-' });
  const sourceRoot = fileURLToPath(new URL('..', import.meta.url));
  const destinationRoot = path.join(iso.root, 'staged');
  await mkdir(destinationRoot, { recursive: true });
  const staged = helpers.stageServerResources({ sourceRoot, destinationRoot });
  const entry = path.join(staged.resourceRoot, 'scripts', 'capture-rea.mjs');
  const imported = await import(pathToFileURL(entry).href);
  assert.equal(typeof imported.createHandoffIndex, 'function');
  assert.equal(typeof imported.main, 'function');
  assert.equal(existsSync(path.join(staged.resourceRoot, 'src', 'rea-path-policy.mjs')), true);
  assert.equal(existsSync(path.join(staged.resourceRoot, 'node_modules', 'rea-agents', 'package.json')), true);
  const stagedHelpers = await import(pathToFileURL(path.join(staged.resourceRoot, 'scripts', 'live-e2e-helpers.mjs')).href);
  assert.equal(typeof stagedHelpers.createLaunchSupervision, 'function', 'the staged helper must resolve its launcher API dependency');
});
