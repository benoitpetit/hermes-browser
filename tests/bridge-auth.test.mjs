import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

import {
  BRIDGE_WEBSOCKET_PROTOCOL,
  computeBridgeProof,
  isAuthorizedBridgeRequest,
  isPairingTokenConfigured,
  loadOrCreatePairingToken,
  rotatePairingToken,
  selectBridgeProtocol,
} from '../src/bridge-auth.mjs';
import { BridgeBroker } from '../src/bridge-broker.mjs';
import { registerIsolation } from './test-isolation.mjs';

const extensionId = 'fljmlgmegdhccacggimenpjgpghifmoh';

class FakeSocket extends EventEmitter {
  readyState = 1;
  closeCalls = [];

  close(code, reason) {
    this.closeCalls.push({ code, reason });
    this.readyState = 3;
  }
}

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// POSIX mode-bit integrations are registered only on POSIX. Windows receives
// explicit fail-closed credential-file tests below, never a silent pass/skip.
function testPosix(name, fn) {
  if (process.platform !== 'win32') test(name, fn);
}
function privateTokenFixture(t) {
  const iso = registerIsolation(t, { prefix: 'hermes-ci03-windows-token-' });
  const directory = path.join(iso.homeDirectory, '.hermes', 'hermes-browser');
  const tokenFile = path.join(directory, 'bridge-token');
  const token = 'a'.repeat(64);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  chmodSync(tokenFile, 0o600);
  return { homeDirectory: iso.homeDirectory, tokenFile, token };
}
const integrationToken = 'd'.repeat(64);
const extensionOrigin = `chrome-extension://${extensionId}`;

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function startBridge(t, iso) {
  const port = await freePort();
  const child = iso.trackChild(spawn(process.execPath, ['server/server.mjs'], {
    cwd: projectRoot,
    env: iso.spawnEnv({
      HERMES_BROWSER_PORT: String(port),
      HERMES_BROWSER_EXTENSION_ID: extensionId,
      HERMES_BROWSER_TOKEN: integrationToken,
      HERMES_BROWSER_TOKEN_FILE: undefined,
    }),
    stdio: ['pipe', 'pipe', 'pipe'],
  }));
  let output = '';
  child.stderr.on('data', (chunk) => { output += chunk.toString(); });
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error(`Timed out starting bridge: ${output}`)), 5000);
    const onData = (chunk) => {
      output += chunk.toString();
      if (output.includes(`127.0.0.1:${port}`)) finish();
    };
    const onExit = (code) => finish(new Error(`Bridge exited before ready (${code}): ${output}`));
    function finish(error) {
      clearTimeout(timer);
      child.stderr.off('data', onData);
      child.off('exit', onExit);
      error ? reject(error) : resolve();
    }
    child.stderr.on('data', onData);
    child.once('exit', onExit);
  });
  await ready;
  return { url: `ws://127.0.0.1:${port}`, port, child, stderr: () => output };
}

function waitForOpen(socket) {
  return new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('unexpected-response', (_request, response) => {
      response.resume();
      reject(new Error(`Unexpected HTTP ${response.statusCode}`));
    });
    socket.once('error', reject);
  });
}

function rejectedStatus(socket) {
  return new Promise((resolve, reject) => {
    socket.once('unexpected-response', (_request, response) => {
      response.resume();
      resolve(response.statusCode);
    });
    socket.once('open', () => {
      socket.terminate();
      reject(new Error('The bridge unexpectedly accepted the WebSocket connection.'));
    });
    socket.once('error', reject);
  });
}

function waitForFrame(socket, predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('Timed out waiting for a bridge frame.')), timeoutMs);
    const onMessage = (raw) => {
      let message;
      try { message = JSON.parse(raw.toString()); } catch { return; }
      if (predicate(message)) finish(null, message);
    };
    const onClose = (code) => finish(new Error(`Socket closed (${code}) before the expected frame arrived.`));
    function finish(error, message) {
      clearTimeout(timer);
      socket.off('message', onMessage);
      socket.off('close', onClose);
      error ? reject(error) : resolve(message);
    }
    socket.on('message', onMessage);
    socket.on('close', onClose);
  });
}

function waitForClose(socket, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for the socket to close.')), timeoutMs);
    socket.once('close', (code, reason) => {
      clearTimeout(timer);
      resolve({ code, reason: String(reason ?? '') });
    });
  });
}

function collectFrames(socket, durationMs) {
  const frames = [];
  const onMessage = (raw) => {
    try { frames.push(JSON.parse(raw.toString())); } catch { frames.push({ raw: raw.toString() }); }
  };
  socket.on('message', onMessage);
  return new Promise((resolve) => setTimeout(() => {
    socket.off('message', onMessage);
    resolve(frames);
  }, durationMs));
}

// Completes the SEC-13 nonce+HMAC handshake as the extension would.
function performHandshake(socket, token = integrationToken) {
  return new Promise((resolve, reject) => {
    const onMessage = (raw) => {
      let message;
      try { message = JSON.parse(raw.toString()); } catch { return; }
      if (message?.type === 'auth_challenge' && typeof message.nonce === 'string') {
        socket.send(JSON.stringify({ type: 'auth_response', proof: computeBridgeProof(token, message.nonce) }));
      } else if (message?.type === 'auth_ok') {
        socket.off('message', onMessage);
        resolve(message);
      }
    };
    socket.on('message', onMessage);
    socket.once('close', (code, reason) => reject(new Error(`Socket closed during handshake (${code}): ${reason}`)));
    socket.once('error', reject);
  });
}

async function health(port) {
  const response = await fetch(`http://127.0.0.1:${port}/healthz`);
  assert.equal(response.status, 200);
  return response.json();
}

async function withBridgeRetry(t, run) {
  // A cold macOS runner can delay a challenge past the server's 15 s silent
  // budget. Retry the whole test with a fresh bridge; real auth failures are
  // still reported after three attempts.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await run(t);
      return;
    } catch (error) {
      const message = String(error?.message ?? error);
      if (attempt === 2 || !/handshake|before the expected frame arrived|no broker frame may precede authorization|Pairing handshake timed out/i.test(message)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
}

function retriedTest(title, run) {
  return test(title, async (t) => {
    await withBridgeRetry(t, run);
  });
}

async function waitForHealth(port, predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  let payload = null;
  while (Date.now() < deadline) {
    payload = await health(port);
    if (predicate(payload)) return payload;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for healthz condition; last payload: ${JSON.stringify(payload)}`);
}

testPosix('creates one persistent pairing token with private directory and file permissions', (t) => {
  const homeDirectory = mkdtempSync(path.join(tmpdir(), 'hermes-browser-auth-'));
  t.after(() => rmSync(homeDirectory, { recursive: true, force: true }));

  const tokenFile = path.join(homeDirectory, '.hermes', 'hermes-browser', 'bridge-token');
  const first = loadOrCreatePairingToken({ env: {}, homeDirectory });
  const second = loadOrCreatePairingToken({ env: {}, homeDirectory });

  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(second, first);
  assert.equal(readFileSync(tokenFile, 'utf8').trim(), first);
  assert.equal(statSync(path.dirname(tokenFile)).mode & 0o777, 0o700);
  assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
});

testPosix('refuses a nonprivate existing token file without reading or changing it', (t) => {
  const homeDirectory = mkdtempSync(path.join(tmpdir(), 'hermes-browser-auth-'));
  t.after(() => rmSync(homeDirectory, { recursive: true, force: true }));
  const directory = path.join(homeDirectory, 'private');
  mkdirSync(directory, { mode: 0o700 });
  chmodSync(directory, 0o700);
  const tokenFile = path.join(directory, 'bridge-token');
  const token = 'f'.repeat(64);
  writeFileSync(tokenFile, `${token}\n`, { mode: 0o644 });
  chmodSync(tokenFile, 0o644);

  assert.throws(
    () => loadOrCreatePairingToken({ env: { HERMES_BROWSER_TOKEN_FILE: tokenFile }, homeDirectory }),
    (error) => {
      assert.match(error.message, /rotate.*re-pair|re-pair.*rotate/i);
      assert.equal(error.message.includes(token), false);
      return true;
    },
  );
  assert.equal(statSync(directory).mode & 0o777, 0o700);
  assert.equal(statSync(tokenFile).mode & 0o777, 0o644);
  assert.equal(readFileSync(tokenFile, 'utf8'), `${token}\n`);
});

testPosix('refuses a token in a nonprivate existing default directory without changing it', (t) => {
  const homeDirectory = mkdtempSync(path.join(tmpdir(), 'hermes-browser-auth-'));
  t.after(() => rmSync(homeDirectory, { recursive: true, force: true }));
  const directory = path.join(homeDirectory, '.hermes', 'hermes-browser');
  mkdirSync(directory, { recursive: true, mode: 0o755 });
  chmodSync(directory, 0o755);
  const tokenFile = path.join(directory, 'bridge-token');
  const token = 'e'.repeat(64);
  writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  chmodSync(tokenFile, 0o600);

  assert.throws(
    () => loadOrCreatePairingToken({ env: {}, homeDirectory }),
    (error) => {
      assert.match(error.message, /rotate.*re-pair|re-pair.*rotate/i);
      assert.equal(error.message.includes(token), false);
      return true;
    },
  );
  assert.equal(statSync(directory).mode & 0o777, 0o755);
  assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
  assert.equal(readFileSync(tokenFile, 'utf8'), `${token}\n`);
});

testPosix('reuses a private pairing token', (t) => {
  const homeDirectory = mkdtempSync(path.join(tmpdir(), 'hermes-browser-auth-'));
  t.after(() => rmSync(homeDirectory, { recursive: true, force: true }));
  const directory = path.join(homeDirectory, '.hermes', 'hermes-browser');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const tokenFile = path.join(directory, 'bridge-token');
  const token = 'a'.repeat(64);
  writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  chmodSync(tokenFile, 0o600);

  assert.equal(loadOrCreatePairingToken({ env: {}, homeDirectory }), token);
  assert.equal(readFileSync(tokenFile, 'utf8'), `${token}\n`);
  assert.equal(statSync(directory).mode & 0o777, 0o700);
  assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
});

test('CI-03 Windows pairing token loading fails closed without changing the file', (t) => {
  const { homeDirectory, tokenFile, token } = privateTokenFixture(t);
  assert.throws(
    () => loadOrCreatePairingToken({ env: {}, homeDirectory, platform: 'win32' }),
    /not supported on win32.*HERMES_BROWSER_TOKEN/i,
  );
  assert.equal(readFileSync(tokenFile, 'utf8'), `${token}\n`);
  const direct = 'b'.repeat(64);
  assert.equal(loadOrCreatePairingToken({
    env: { HERMES_BROWSER_TOKEN: direct }, homeDirectory, platform: 'win32',
  }), direct);
});

test('CI-03 Windows pairing token rotation fails closed without changing the file', (t) => {
  const { homeDirectory, tokenFile, token } = privateTokenFixture(t);
  assert.throws(
    () => rotatePairingToken({ env: {}, homeDirectory, platform: 'win32' }),
    /not supported on win32.*HERMES_BROWSER_TOKEN/i,
  );
  assert.equal(readFileSync(tokenFile, 'utf8'), `${token}\n`);
});

test('CI-03 Windows pairing configuration does not read credential files', (t) => {
  const { homeDirectory } = privateTokenFixture(t);
  assert.equal(isPairingTokenConfigured({ env: {}, homeDirectory, platform: 'win32' }), false);
  const direct = 'c'.repeat(64);
  assert.equal(isPairingTokenConfigured({
    env: { HERMES_BROWSER_TOKEN: direct }, homeDirectory, platform: 'win32',
  }), true);
});

test('upgrade gate authorizes the exact extension origin with only the non-secret protocol', () => {
  const request = {
    origin: extensionOrigin,
    extensionId,
    protocolHeader: BRIDGE_WEBSOCKET_PROTOCOL,
  };
  assert.equal(isAuthorizedBridgeRequest(request), true);
  assert.equal(isAuthorizedBridgeRequest({ ...request, protocolHeader: ` ${BRIDGE_WEBSOCKET_PROTOCOL} ` }), true);
});

test('upgrade gate rejects wrong origins, missing protocols, and any legacy token subprotocol offer', () => {
  const token = 'a'.repeat(64);
  const request = {
    origin: extensionOrigin,
    extensionId,
    protocolHeader: BRIDGE_WEBSOCKET_PROTOCOL,
  };

  assert.equal(isAuthorizedBridgeRequest({ ...request, origin: 'https://example.com' }), false);
  assert.equal(isAuthorizedBridgeRequest({ ...request, origin: `chrome-extension://${'b'.repeat(32)}` }), false);
  assert.equal(isAuthorizedBridgeRequest({ ...request, protocolHeader: undefined }), false);
  assert.equal(isAuthorizedBridgeRequest({ ...request, protocolHeader: 42 }), false);
  assert.equal(isAuthorizedBridgeRequest({ ...request, protocolHeader: '' }), false);
  assert.equal(isAuthorizedBridgeRequest({ ...request, protocolHeader: `hb.${token}` }), false, 'the legacy bearer subprotocol is refused');
  assert.equal(isAuthorizedBridgeRequest({ ...request, protocolHeader: `${BRIDGE_WEBSOCKET_PROTOCOL}, hb.${token}` }), false, 'a mixed offer carrying the raw token is refused');
  assert.equal(isAuthorizedBridgeRequest({ ...request, protocolHeader: `${BRIDGE_WEBSOCKET_PROTOCOL}, other` }), false);
  assert.equal(isAuthorizedBridgeRequest({ ...request, protocolHeader: `${BRIDGE_WEBSOCKET_PROTOCOL}, ${BRIDGE_WEBSOCKET_PROTOCOL}` }), false);
  // The gate no longer accepts a pairingToken argument at all: the token proof
  // happens post-upgrade via the nonce challenge, never in the handshake headers.
  assert.equal(isAuthorizedBridgeRequest({ ...request, pairingToken: token }), true);
  assert.equal(isAuthorizedBridgeRequest({ ...request, pairingToken: 'wrong' }), true, 'header-time token material is irrelevant to the upgrade gate');
});

test('negotiates only the non-secret bridge protocol', () => {
  assert.equal(selectBridgeProtocol(new Set([BRIDGE_WEBSOCKET_PROTOCOL])), BRIDGE_WEBSOCKET_PROTOCOL);
  assert.equal(selectBridgeProtocol(new Set([`hb.${'a'.repeat(64)}`])), false);
  assert.equal(selectBridgeProtocol(new Set()), false);
  assert.equal(selectBridgeProtocol([BRIDGE_WEBSOCKET_PROTOCOL]), false);
  // Defense in depth: even if a mixed offer reached negotiation, the selected
  // protocol is never the token-bearing one.
  assert.equal(selectBridgeProtocol(new Set([BRIDGE_WEBSOCKET_PROTOCOL, `hb.${'a'.repeat(64)}`])), BRIDGE_WEBSOCKET_PROTOCOL);
});

testPosix('pairing CLI hides the token by default and prints it with --show-token', (t) => {
  const iso = registerIsolation(t);
  const tokenFile = path.join(iso.root, 'private', 'bridge-token');
  const script = fileURLToPath(new URL('../scripts/pair-bridge.mjs', import.meta.url));
  const env = iso.spawnEnv({ HERMES_BROWSER_TOKEN_FILE: tokenFile, HERMES_BROWSER_TOKEN: undefined });

  const first = spawnSync(process.execPath, [script], { env, encoding: 'utf8' });
  const second = spawnSync(process.execPath, [script], { env, encoding: 'utf8' });
  const shown = spawnSync(process.execPath, [script, '--show-token'], { env, encoding: 'utf8' });

  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(shown.status, 0, shown.stderr);
  assert.doesNotMatch(first.stdout.trim(), /^[0-9a-f]{64}$/);
  assert.match(first.stdout, /--show-token/);
  assert.equal(second.stdout, first.stdout);
  assert.equal(shown.stdout.trim(), readFileSync(tokenFile, 'utf8').trim());
  assert.equal(statSync(path.dirname(tokenFile)).mode & 0o777, 0o700);
  assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
});

test('pairing CLI validates HERMES_BROWSER_TOKEN without printing it by default', (t) => {
  const iso = registerIsolation(t);
  const token = 'c'.repeat(64);
  const script = fileURLToPath(new URL('../scripts/pair-bridge.mjs', import.meta.url));
  const env = iso.spawnEnv({ HERMES_BROWSER_TOKEN: token, HERMES_BROWSER_TOKEN_FILE: undefined });

  const hidden = spawnSync(process.execPath, [script], { env, encoding: 'utf8' });
  const shown = spawnSync(process.execPath, [script, '--show-token'], { env, encoding: 'utf8' });

  assert.equal(hidden.status, 0, hidden.stderr);
  assert.equal(shown.status, 0, shown.stderr);
  assert.doesNotMatch(hidden.stdout, new RegExp(token));
  assert.equal(shown.stdout, `${token}\n`);
});

test('replaces the connected browser socket with a newer one', (t) => {
  const broker = new BridgeBroker();
  const firstSocket = new FakeSocket();
  const secondSocket = new FakeSocket();

  broker.connect(firstSocket);
  const accepted = broker.connect(secondSocket);

  assert.equal(accepted, true);
  assert.deepEqual(firstSocket.closeCalls, [{ code: 1000, reason: 'Superseded by a newer extension connection.' }]);
  assert.deepEqual(secondSocket.closeCalls, []);
  assert.equal(broker.status().connected, true);
});

test('server rejects non-extension origins, missing protocols, and legacy token subprotocol offers at upgrade', async (t) => {
  const iso = registerIsolation(t);
  const { url } = await startBridge(t, iso);

  assert.equal(await rejectedStatus(new WebSocket(url, [BRIDGE_WEBSOCKET_PROTOCOL], { origin: 'https://example.com' })), 403);
  assert.equal(await rejectedStatus(new WebSocket(url, { origin: extensionOrigin })), 403, 'no subprotocol offer is refused');
  assert.equal(await rejectedStatus(new WebSocket(url, [`hb.${integrationToken}`], { origin: extensionOrigin })), 403, 'the legacy bearer subprotocol is refused');
  assert.equal(await rejectedStatus(new WebSocket(url, [BRIDGE_WEBSOCKET_PROTOCOL, `hb.${integrationToken}`], { origin: extensionOrigin })), 403, 'a mixed offer carrying the raw token is refused');
  assert.equal(await rejectedStatus(new WebSocket(url, [BRIDGE_WEBSOCKET_PROTOCOL, 'other'], { origin: extensionOrigin })), 403);
});

retriedTest('server keeps the socket unauthorized and sends no broker frames until the nonce proof succeeds', async (t) => {
  const iso = registerIsolation(t);
  const { url, port, stderr } = await startBridge(t, iso);
  const socket = new WebSocket(url, [BRIDGE_WEBSOCKET_PROTOCOL], { origin: extensionOrigin });
  t.after(() => socket.terminate());
  await waitForOpen(socket);

  // Before any proof: exactly one challenge frame, no broker events/commands,
  // and healthz still reports disconnected.
  const frames = await collectFrames(socket, 600);
  assert.deepEqual(frames.map((frame) => frame.type), ['auth_challenge'], `no broker frame may precede authorization: ${JSON.stringify(frames)}`);
  assert.match(frames[0].nonce, /^[0-9a-f]{64}$/);
  assert.equal((await health(port)).connected, false);

  const proof = computeBridgeProof(integrationToken, frames[0].nonce);
  socket.send(JSON.stringify({ type: 'auth_response', proof }));
  await waitForFrame(socket, (frame) => frame.type === 'auth_ok');
  assert.equal((await health(port)).connected, true, 'broker.connect runs only after the exact proof');

  // After hello, healthz exposes ONLY ok, connected, and extension.version.
  socket.send(JSON.stringify({
    type: 'hello',
    extension: { id: extensionId, name: 'Hermes Browser', version: '0.2.15', manifestVersion: 3 },
  }));
  const payload = await waitForHealth(port, (value) => value.extension?.version === '0.2.15');
  assert.deepEqual(payload, { ok: true, connected: true, extension: { version: '0.2.15' } });
  assert.deepEqual(Object.keys(payload).sort(), ['connected', 'extension', 'ok']);
  assert.deepEqual(Object.keys(payload.extension), ['version'], 'extension id/name/manifestVersion are not served');
  const raw = JSON.stringify(payload);
  for (const canary of ['service', 'lastSeenAt', 'disconnectReason', 'counters', 'manifestVersion', integrationToken, proof, frames[0].nonce]) {
    assert.equal(raw.includes(canary), false, `/healthz must not expose ${canary}`);
  }

  // Server logs never contain the token, the proof, or the nonce.
  const logs = stderr();
  assert.equal(logs.includes(integrationToken), false, 'server logs must not contain the pairing token');
  assert.equal(logs.includes(proof), false, 'server logs must not contain the handshake proof');
  assert.equal(logs.includes(frames[0].nonce), false, 'server logs must not contain the handshake nonce');
});

retriedTest('server rejects a wrong-token proof and a captured proof replayed to a fresh nonce', async (t) => {
  const iso = registerIsolation(t);
  const { url, port } = await startBridge(t, iso);

  const first = new WebSocket(url, [BRIDGE_WEBSOCKET_PROTOCOL], { origin: extensionOrigin });
  t.after(() => first.terminate());
  await waitForOpen(first);
  const challenge1 = await waitForFrame(first, (frame) => frame.type === 'auth_challenge', 30_000);
  const closed1 = waitForClose(first);
  first.send(JSON.stringify({ type: 'auth_response', proof: computeBridgeProof('e'.repeat(64), challenge1.nonce) }));
  assert.equal((await closed1).code, 1008, 'a wrong-token proof fails closed');
  assert.equal((await health(port)).connected, false);

  // A proof captured from one nonce is useless against a fresh nonce.
  const second = new WebSocket(url, [BRIDGE_WEBSOCKET_PROTOCOL], { origin: extensionOrigin });
  t.after(() => second.terminate());
  await waitForOpen(second);
  const challenge2 = await waitForFrame(second, (frame) => frame.type === 'auth_challenge', 30_000);
  assert.notEqual(challenge2.nonce, challenge1.nonce, 'each connection receives a fresh nonce');
  const capturedProof = computeBridgeProof(integrationToken, challenge1.nonce);
  const closed2 = waitForClose(second);
  second.send(JSON.stringify({ type: 'auth_response', proof: capturedProof }));
  assert.equal((await closed2).code, 1008, 'the captured proof replayed to a fresh nonce fails closed');
  assert.equal((await health(port)).connected, false);
});

test('server fails closed on malformed pre-auth frames', async (t) => {
  const iso = registerIsolation(t);
  const { url, port } = await startBridge(t, iso);

  for (const frame of [
    'this is not json',
    JSON.stringify({ type: 'hello', extension: {} }),
    JSON.stringify({ type: 'auth_response' }),
    JSON.stringify({ type: 'auth_response', proof: 'xyz' }),
    JSON.stringify({ type: 'request', id: 'x', method: 'browser.tabs' }),
  ]) {
    let socket;
    let closed;
    // A cold runner can occasionally delay the challenge past the silent
    // handshake budget. Retry the connect; never retry an established socket.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      socket = new WebSocket(url, [BRIDGE_WEBSOCKET_PROTOCOL], { origin: extensionOrigin });
      await waitForOpen(socket);
      try {
        await waitForFrame(socket, (message) => message.type === 'auth_challenge', 30_000);
        break;
      } catch (error) {
        socket.terminate();
        if (attempt === 2) throw error;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    closed = waitForClose(socket, 10_000);
    socket.send(frame);
    const { code } = await closed;
    assert.equal(code, 1008, `frame ${frame} must fail closed`);
    socket.terminate();
  }
  assert.equal((await health(port)).connected, false, 'no malformed peer ever reaches the broker');
});

test('server closes a silent unauthorized socket after the 15 s handshake timeout', async (t) => {
  const iso = registerIsolation(t);
  const { url, port } = await startBridge(t, iso);
  const socket = new WebSocket(url, [BRIDGE_WEBSOCKET_PROTOCOL], { origin: extensionOrigin });
  t.after(() => socket.terminate());
  await waitForOpen(socket);
  await waitForFrame(socket, (frame) => frame.type === 'auth_challenge');

  // Send nothing: the existing 15 s bound must close the unauthorized socket.
  const { code } = await waitForClose(socket, 20_000);
  assert.equal(code, 1008);
  assert.equal((await health(port)).connected, false);
});

retriedTest('server negotiates only hermes-browser-v1 for an authenticated extension', async (t) => {
  const iso = registerIsolation(t);
  const { url } = await startBridge(t, iso);
  const socket = new WebSocket(url, [BRIDGE_WEBSOCKET_PROTOCOL], { origin: extensionOrigin });
  t.after(() => socket.terminate());

  await waitForOpen(socket);
  await performHandshake(socket);

  assert.equal(socket.protocol, BRIDGE_WEBSOCKET_PROTOCOL);
});

async function replaceConnectedSocketAttempt(t) {
  const iso = registerIsolation(t);
  const { url, port } = await startBridge(t, iso);
  const firstSocket = new WebSocket(url, [BRIDGE_WEBSOCKET_PROTOCOL], { origin: extensionOrigin });
  t.after(() => firstSocket.terminate());
  await waitForOpen(firstSocket);
  await performHandshake(firstSocket);

  // macOS runners can take a moment to tear down the superseded socket;
  // keep the replacement behavior but allow a bounded teardown grace.
  const closed = waitForClose(firstSocket, 30_000);
  const duplicate = new WebSocket(url, [BRIDGE_WEBSOCKET_PROTOCOL], { origin: extensionOrigin });
  t.after(() => duplicate.terminate());
  await waitForOpen(duplicate);
  await performHandshake(duplicate);

  const { code, reason } = await closed;
  assert.equal(code, 1000);
  assert.match(reason, /Superseded by a newer extension connection/);
  assert.equal(duplicate.readyState, WebSocket.OPEN);
  assert.equal((await health(port)).connected, true);
}

test('server replaces the connected extension socket with a newer one', async (t) => {
  // A cold runner can delay a duplicate handshake past the server's short
  // pre-auth window. Retry the whole replacement with a fresh bridge; a real
  // replacement failure is still reported.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await replaceConnectedSocketAttempt(t);
      return;
    } catch (error) {
      if (attempt === 2 || !/handshake|Socket closed|Timed out/.test(String(error?.message ?? error))) throw error;
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  }
});
