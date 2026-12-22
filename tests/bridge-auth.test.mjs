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
  isAuthorizedBridgeRequest,
  loadOrCreatePairingToken,
  selectBridgeProtocol,
} from '../src/bridge-auth.mjs';
import { BridgeBroker } from '../src/bridge-broker.mjs';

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

async function startBridge(t) {
  const port = await freePort();
  const child = spawn(process.execPath, ['server/server.mjs'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      HERMES_BROWSER_PORT: String(port),
      HERMES_BROWSER_EXTENSION_ID: extensionId,
      HERMES_BROWSER_TOKEN: integrationToken,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let output = '';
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
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise((resolve) => {
      const timer = setTimeout(() => child.kill('SIGKILL'), 250);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill('SIGTERM');
    });
  });
  await ready;
  return { url: `ws://127.0.0.1:${port}`, child };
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

function authenticatedSocket(url, token = integrationToken, origin = extensionOrigin) {
  return new WebSocket(url, [BRIDGE_WEBSOCKET_PROTOCOL, `hb.${token}`], { origin });
}

test('creates one persistent pairing token with private directory and file permissions', (t) => {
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

test('refuses a nonprivate existing token file without reading or changing it', (t) => {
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

test('refuses a token in a nonprivate existing default directory without changing it', (t) => {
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

test('reuses a private pairing token', (t) => {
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

test('authenticates the exact extension origin and both required WebSocket protocols', () => {
  const token = 'a'.repeat(64);
  assert.equal(isAuthorizedBridgeRequest({
    origin: `chrome-extension://${extensionId}`,
    extensionId,
    protocolHeader: `hermes-browser-v1, hb.${token}`,
    pairingToken: token,
  }), true);
});

test('rejects invalid bridge origins, tokens, and protocol offers', () => {
  const token = 'a'.repeat(64);
  const request = {
    origin: `chrome-extension://${extensionId}`,
    extensionId,
    protocolHeader: `hermes-browser-v1, hb.${token}`,
    pairingToken: token,
  };

  assert.equal(isAuthorizedBridgeRequest({ ...request, origin: 'https://example.com' }), false);
  assert.equal(isAuthorizedBridgeRequest({ ...request, protocolHeader: `hermes-browser-v1, hb.${'b'.repeat(64)}` }), false);
  assert.equal(isAuthorizedBridgeRequest({ ...request, protocolHeader: `hermes-browser-v1, hb.${'A'.repeat(64)}` }), false);
  assert.equal(isAuthorizedBridgeRequest({ ...request, protocolHeader: `hermes-browser-v1, hb.${token}, unknown` }), false);
  assert.equal(isAuthorizedBridgeRequest({ ...request, protocolHeader: `hb.${token}` }), false);
});

test('negotiates only the non-secret bridge protocol', () => {
  assert.equal(selectBridgeProtocol(new Set(['hermes-browser-v1', `hb.${'a'.repeat(64)}`])), BRIDGE_WEBSOCKET_PROTOCOL);
  assert.equal(selectBridgeProtocol(new Set([`hb.${'a'.repeat(64)}`])), false);
});

test('pairing CLI hides the token by default and prints it with --show-token', (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'hermes-browser-cli-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const tokenFile = path.join(directory, 'private', 'bridge-token');
  const script = fileURLToPath(new URL('../scripts/pair-bridge.mjs', import.meta.url));
  const env = { ...process.env, HERMES_BROWSER_TOKEN_FILE: tokenFile };
  delete env.HERMES_BROWSER_TOKEN;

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
  const token = 'c'.repeat(64);
  const script = fileURLToPath(new URL('../scripts/pair-bridge.mjs', import.meta.url));
  const env = { ...process.env, HERMES_BROWSER_TOKEN: token };
  delete env.HERMES_BROWSER_TOKEN_FILE;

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

test('server rejects missing or invalid pairing tokens and non-extension origins', async (t) => {
  const { url } = await startBridge(t);

  assert.equal(await rejectedStatus(new WebSocket(url, [BRIDGE_WEBSOCKET_PROTOCOL], { origin: extensionOrigin })), 403);
  assert.equal(await rejectedStatus(authenticatedSocket(url, 'e'.repeat(64))), 403);
  assert.equal(await rejectedStatus(authenticatedSocket(url, integrationToken, 'https://example.com')), 403);
});

test('server negotiates only hermes-browser-v1 for an authenticated extension', async (t) => {
  const { url } = await startBridge(t);
  const socket = authenticatedSocket(url);
  t.after(() => socket.terminate());

  await waitForOpen(socket);

  assert.equal(socket.protocol, BRIDGE_WEBSOCKET_PROTOCOL);
});

test('server replaces the connected extension socket with a newer one', async (t) => {
  const { url } = await startBridge(t);
  const firstSocket = authenticatedSocket(url);
  t.after(() => firstSocket.terminate());
  await waitForOpen(firstSocket);

  const closed = new Promise((resolve) => firstSocket.once('close', resolve));
  const duplicate = authenticatedSocket(url);
  t.after(() => duplicate.terminate());
  await waitForOpen(duplicate);

  await closed;
  assert.equal(firstSocket.readyState, WebSocket.CLOSED);
  assert.equal(duplicate.readyState, WebSocket.OPEN);
});
