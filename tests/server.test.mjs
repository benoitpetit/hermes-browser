import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

import { computeBridgeProof } from '../src/bridge-auth.mjs';
import { selectSyncHealth } from '../scripts/sync-installed-plugin.mjs';
import { installFakeChrome } from './fake-chrome.mjs';
import { registerIsolation } from './test-isolation.mjs';
import { testPosix } from './platform-boundary.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extensionId = 'fljmlgmegdhccacggimenpjgpghifmoh';
const fixtureToken = 'a'.repeat(64);
// SEC-13: the only subprotocol offered is the non-secret hermes-browser-v1;
// the pairing token never appears in handshake headers.
const bridgeProtocols = ['hermes-browser-v1'];

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

function waitForText(stream, find, child, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => finish(new Error(`Timed out waiting for: ${find}`)), timeoutMs);
    const onData = (chunk) => {
      buffer += chunk.toString();
      if (buffer.includes(find)) finish();
    };
    const onExit = (code) => finish(new Error(`Server exited before ready (${code}): ${buffer}`));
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

// Waits for the secret-free listening contract line and captures the ACTUAL
// bound port. The anchored full-line match locks the exact stderr format the
// live harness parses: 'hermes-browser: bridge listening on 127.0.0.1:<port>'.
function waitForListeningPort(child, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => finish(new Error(`Timed out waiting for the bridge listening line. stderr so far: ${buffer}`)), timeoutMs);
    const onData = (chunk) => {
      buffer += chunk.toString();
      const match = buffer.match(/^hermes-browser: bridge listening on 127\.0\.0\.1:(\d+)$/m);
      if (match) finish(null, Number(match[1]));
    };
    const onExit = (code) => finish(new Error(`Server exited before reporting a listening port (${code}): ${buffer}`));
    function finish(error, port) {
      clearTimeout(timer);
      child.stderr.off('data', onData);
      child.off('exit', onExit);
      error ? reject(error) : resolve({ port, stderr: buffer });
    }
    child.stderr.on('data', onData);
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
      const timer = setTimeout(() => reject(new Error('Timed out waiting for MCP response.')), 5000);
      waiters.push((message) => { clearTimeout(timer); resolve(message); });
    });
}

function waitForOpen(socket) {
  return new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('unexpected-response', (_request, response) => reject(new Error(`Unexpected HTTP ${response.statusCode}`)));
    socket.once('error', reject);
  });
}

async function rejectedStatus(socket) {
  return new Promise((resolve, reject) => {
    socket.once('unexpected-response', (_request, response) => {
      response.resume();
      resolve(response.statusCode);
    });
    socket.once('open', () => reject(new Error('Unexpected origin was accepted.')));
    socket.once('error', (error) => reject(error));
  });
}

// SEC-13: completes the nonce+HMAC challenge exactly as the extension does.
// Resolves on auth_ok; rejects if the socket closes or errors first.
function performHandshake(socket, token = fixtureToken) {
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

test('MCP plugin starts the local bridge, rejects other origins, and serves tools', async (t) => {
  const iso = registerIsolation(t);
  const port = await freePort();
  // This smoke test targets the live server entry. server/standalone.cjs is a
  // GENERATED esbuild bundle regenerated by the release owner via
  // `npm run build` (scripts/check-standalone-bundle.mjs enforces freshness);
  // it is deliberately not edited here.
  const child = iso.trackChild(spawn(process.execPath, ['server/server.mjs'], {
    cwd: projectRoot,
    env: iso.spawnEnv({
      HERMES_BROWSER_PORT: String(port),
      HERMES_BROWSER_EXTENSION_ID: extensionId,
      HERMES_BROWSER_TOKEN: fixtureToken,
      HERMES_BROWSER_TOKEN_FILE: undefined,
    }),
    stdio: ['pipe', 'pipe', 'pipe'],
  }));

  await waitForText(child.stderr, `127.0.0.1:${port}`, child);
  const health = await fetch(`http://127.0.0.1:${port}/healthz`);
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('access-control-allow-origin'), `chrome-extension://${extensionId}`);
  const healthPayload = await health.json();
  // SEC-13: /healthz serves ONLY what sync-installed-plugin selectSyncHealth
  // consumes — ok, connected, extension.version. Service metadata, timestamps,
  // disconnect reasons, counters, and extension id/name/manifestVersion are
  // deliberately absent.
  assert.deepEqual(healthPayload, { ok: true, connected: false, extension: null });
  assert.deepEqual(Object.keys(healthPayload).sort(), ['connected', 'extension', 'ok']);
  assert.deepEqual(selectSyncHealth(healthPayload), { ok: true, connected: false, extension: { version: null } });
  const readMessage = createLineReader(child.stdout);
  child.stdin.write(`${JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'smoke-test', version: '1' } },
  })}\n`);
  const initialized = await readMessage();
  assert.equal(initialized.id, 1);
  assert.equal(typeof initialized.result?.protocolVersion, 'string');
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

  const blocked = new WebSocket(`ws://127.0.0.1:${port}`, bridgeProtocols, { origin: 'https://example.org' });
  assert.equal(await rejectedStatus(blocked), 403);

  const allowed = new WebSocket(`ws://127.0.0.1:${port}`, bridgeProtocols, { origin: `chrome-extension://${extensionId}` });
  await waitForOpen(allowed);
  await performHandshake(allowed);
  t.after(() => allowed.close());

  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
  const listed = await readMessage();
  const names = listed.result.tools.map((tool) => tool.name);
  const requiredTools = [
    'browser_status', 'browser_tabs', 'browser_select_tab', 'browser_activate_tab',
    'browser_snapshot', 'browser_navigate', 'browser_click', 'browser_type',
    'browser_press', 'browser_scroll', 'browser_requests', 'browser_clear_requests',
  ];
  assert.ok(requiredTools.every((name) => names.includes(name)), 'MCP tools/list should include the required browser tools.');
  const listedTools = new Map(listed.result.tools.map((tool) => [tool.name, tool]));
  assert.equal(listedTools.get('browser_snapshot').annotations.readOnlyHint, true);
  assert.equal(listedTools.get('browser_click').annotations.readOnlyHint, false);

  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'browser_status', arguments: {} } })}\n`);
  const status = await readMessage();
  const statusPayload = JSON.parse(status.result.content[0].text);
  assert.equal(statusPayload.connected, true);
  assert.deepEqual(statusPayload.attachedTabs, []);
  assert.equal(statusPayload.extension, null);
  assert.ok(statusPayload.lastSeenAt > 0);
  assert.ok(statusPayload.counters.connections >= 1);

  const screenshotData = Buffer.alloc(800_000).toString('base64');
  // Deliberate migration note: this test now runs against the CURRENT
  // server/server.mjs source (the generated standalone.cjs bundle is stale
  // until the release owner runs `npm run build`). Current src enforces the
  // SEC-09 attach preflight for browser_screenshot, which fetches the tab
  // inventory over the bridge BEFORE sending browser.screenshot. Answer that
  // inventory request with one synthetic attached+selected tab so the
  // screenshot pipe is still exercised end to end.
  const inventoryReply = (raw) => {
    let request;
    try { request = JSON.parse(raw.toString()); } catch { return; }
    if (request?.type !== 'request' || request.method !== 'browser.tabs') return;
    allowed.send(JSON.stringify({
      type: 'response', id: request.id, ok: true,
      result: [{ id: 1, title: 'Example', url: 'https://example.test/', attached: true, selected: true }],
    }));
  };
  allowed.on('message', inventoryReply);
  t.after(() => allowed.off('message', inventoryReply));
  const screenshotReply = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for screenshot request.')), 5000);
    const onMessage = (raw) => {
      const request = JSON.parse(raw.toString());
      if (request.method !== 'browser.screenshot') return;
      allowed.off('message', onMessage);
      allowed.send(JSON.stringify({
        type: 'response', id: request.id, ok: true,
        result: { mimeType: 'image/png', data: screenshotData },
      }), (error) => {
        clearTimeout(timer);
        error ? reject(error) : resolve();
      });
    };
    allowed.on('message', onMessage);
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'browser_screenshot', arguments: {} } })}\n`);
  const screenshot = await readMessage();
  await screenshotReply;
  assert.equal(screenshot.id, 4);
  assert.deepEqual(screenshot.result.content, [{ type: 'image', mimeType: 'image/png', data: screenshotData }]);
});

testPosix('standalone bundle rejects unsafe persisted token stores without changing them', async (t) => {
  // Intentionally still targets the GENERATED server/standalone.cjs bundle:
  // the token-store logic under test (loadOrCreatePairingToken) is unchanged
  // by the SEC-13 handshake work, so this stays valid before and after the
  // release owner regenerates the bundle with `npm run build`.
  const cases = [
    { name: 'nonprivate default token directory', directoryMode: 0o755, fileMode: 0o600 },
    { name: 'nonprivate token file', directoryMode: 0o700, fileMode: 0o644 },
  ];

  for (const fixture of cases) {
    await t.test(fixture.name, async (subtest) => {
      const iso = registerIsolation(subtest);
      const homeDirectory = iso.homeDirectory;
      const directory = path.join(homeDirectory, '.hermes', 'hermes-browser');
      mkdirSync(directory, { recursive: true, mode: fixture.directoryMode });
      chmodSync(directory, fixture.directoryMode);
      const tokenFile = path.join(directory, 'bridge-token');
      const token = 'f'.repeat(64);
      writeFileSync(tokenFile, `${token}\n`, { mode: fixture.fileMode });
      chmodSync(tokenFile, fixture.fileMode);

      const port = await freePort();
      const child = iso.trackChild(spawn(process.execPath, ['server/standalone.cjs'], {
        cwd: projectRoot,
        env: iso.spawnEnv({
          HERMES_BROWSER_PORT: String(port),
          HERMES_BROWSER_EXTENSION_ID: extensionId,
          HERMES_BROWSER_TOKEN: undefined,
          HERMES_BROWSER_TOKEN_FILE: undefined,
        }),
        stdio: ['ignore', 'ignore', 'pipe'],
      }));

      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
      const childExit = once(child, 'exit');
      await waitForText(child.stderr, 'Rotate the token and re-pair the extension.', child);
      const [exitCode] = await childExit;

      assert.equal(exitCode, 1, 'unsafe token storage should prevent startup');
      assert.equal(stderr.includes(token), false, 'startup errors must not reveal the stored token');
      assert.equal(statSync(directory).mode & 0o777, fixture.directoryMode);
      assert.equal(statSync(tokenFile).mode & 0o777, fixture.fileMode);
      assert.equal(readFileSync(tokenFile, 'utf8'), `${token}\n`);
    });
  }
});

async function initializeMcp(child, readMessage, clientName) {
  child.stdin.write(`${JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: clientName, version: '1' } },
  })}\n`);
  await readMessage();
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
}

function callTool(child, id, name, args = {}) {
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
}

test('server.mjs resolves extension and vendor resources from the module root under a foreign cwd', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-server-foreign-cwd-' });
  const foreignCwd = path.join(iso.root, 'foreign-cwd');
  mkdirSync(foreignCwd, { recursive: true });
  const port = await freePort();
  const child = iso.trackChild(spawn(process.execPath, [path.join(projectRoot, 'server', 'server.mjs')], {
    cwd: foreignCwd,
    env: iso.spawnEnv({
      HERMES_BROWSER_PORT: String(port),
      HERMES_BROWSER_EXTENSION_ID: extensionId,
      HERMES_BROWSER_TOKEN: fixtureToken,
      HERMES_BROWSER_TOKEN_FILE: undefined,
    }),
    stdio: ['pipe', 'pipe', 'pipe'],
  }));

  await waitForText(child.stderr, `127.0.0.1:${port}`, child);
  const health = await fetch(`http://127.0.0.1:${port}/healthz`);
  assert.equal(health.status, 200);

  const readMessage = createLineReader(child.stdout);
  await initializeMcp(child, readMessage, 'foreign-cwd-test');

  callTool(child, 2, 'browser_setup');
  const setup = await readMessage();
  const setupPayload = JSON.parse(setup.result.content[0].text);
  assert.equal(
    setupPayload.extension.suggestedPath,
    path.join(projectRoot, 'extension'),
    'extension lookup must come from the module resource roots, not the caller cwd',
  );
  assert.equal(JSON.stringify(setupPayload).includes(foreignCwd), false, 'setup output must not depend on the caller cwd');

  callTool(child, 3, 'browser_accessibility_audit');
  const audit = await readMessage();
  const auditText = audit.result.content[0].text;
  assert.equal(
    auditText.includes('axe-core not found'),
    false,
    `axe-core must resolve from the module resource roots, not the caller cwd: ${auditText}`,
  );
  assert.equal(auditText.includes(foreignCwd), false, 'tool errors must not reference the foreign cwd');
});

test('server.mjs fails closed on CDP calls without a launch and never leaks canaries', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-server-canary-' });
  const canaryToken = 'b'.repeat(64);
  const canaryCredential = `cdp-canary-${'c'.repeat(48)}`;
  // A canary endpoint that records ANY request. With the lazy remoteConfig
  // provider configured, ambient env endpoint/credential must never be used.
  const seen = [];
  const canaryServer = http.createServer((req, res) => {
    seen.push({ url: req.url ?? '', credential: req.headers['x-hermes-cdp-credential'] ?? null });
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });
  await new Promise((resolve) => canaryServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => canaryServer.close(() => resolve())));
  const canaryPort = canaryServer.address().port;

  const port = await freePort();
  const argvFile = path.join(iso.root, 'chrome-argv.txt');
  const fakeChrome = installFakeChrome(iso.root);
  const child = iso.trackChild(spawn(process.execPath, [path.join(projectRoot, 'server', 'server.mjs')], {
    cwd: projectRoot,
    env: iso.spawnEnv({
      HERMES_BROWSER_PORT: String(port),
      HERMES_BROWSER_EXTENSION_ID: extensionId,
      HERMES_BROWSER_TOKEN: canaryToken,
      HERMES_BROWSER_TOKEN_FILE: undefined,
      // Ambient endpoint+credential canaries: must be ignored while the lazy
      // remoteConfig provider is configured and no browser is launched.
      HERMES_BROWSER_REMOTE_DEBUG_URL: `http://127.0.0.1:${canaryPort}`,
      HERMES_BROWSER_CDP_CREDENTIAL: canaryCredential,
      CHROME_PATH: fakeChrome,
      FAKE_CHROME_RECORD_ARGV: argvFile,
    }),
    stdio: ['pipe', 'pipe', 'pipe'],
  }));
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  await waitForText(child.stderr, `127.0.0.1:${port}`, child);

  const healthText = await (await fetch(`http://127.0.0.1:${port}/healthz`)).text();
  assert.equal(healthText.includes(canaryToken), false, '/healthz must not contain the pairing token');
  assert.equal(healthText.includes(canaryCredential), false, '/healthz must not contain the CDP credential');
  // SEC-13: the minimized payload carries none of the removed metadata keys.
  const healthPayload = JSON.parse(healthText);
  assert.deepEqual(Object.keys(healthPayload).sort(), ['connected', 'extension', 'ok']);
  for (const removed of ['service', 'lastSeenAt', 'disconnectReason', 'counters', 'manifestVersion']) {
    assert.equal(removed in healthPayload, false, `/healthz must not serve ${removed}`);
    assert.equal(healthText.includes(removed), false, `/healthz text must not mention ${removed}`);
  }

  const readMessage = createLineReader(child.stdout);
  await initializeMcp(child, readMessage, 'canary-test');

  // No browser launched: the lazy provider returns null and the CDP-backed
  // tool must fail closed instead of reading the ambient env credential.
  callTool(child, 2, 'browser_set_permission', { origin: 'https://example.org', permission: 'geolocation', confirm: true });
  const permission = await readMessage();
  const permissionText = JSON.stringify(permission.result);
  assert.match(permissionText, /not active|CDP_REMOTE_NOT_ACTIVE|launch/i);
  assert.equal(seen.length, 0, 'the ambient canary endpoint must never be contacted while the provider is inactive');
  assert.equal(permissionText.includes(canaryCredential), false, 'tool output must not contain the CDP credential');
  assert.equal(permissionText.includes(canaryToken), false, 'tool output must not contain the pairing token');

  // A fixed debug port must fail closed before any Chrome launch.
  callTool(child, 3, 'browser_launch', { action: 'start', debug_port: 9222, confirm: true });
  const launch = await readMessage();
  const launchText = JSON.stringify(launch.result);
  assert.match(launchText, /fixed|ephemeral|disabled/i);
  assert.equal(existsSync(argvFile), false, 'Chrome must not be spawned for a fixed debug port');
  assert.equal(launchText.includes(canaryCredential), false);
  assert.equal(launchText.includes(canaryToken), false);

  callTool(child, 4, 'browser_setup');
  const setup = await readMessage();
  const setupText = JSON.stringify(setup.result);
  assert.equal(setupText.includes(canaryCredential), false);
  assert.equal(setupText.includes(canaryToken), false);

  callTool(child, 5, 'browser_launch', { action: 'status' });
  const launchStatus = await readMessage();
  const launchStatusText = JSON.stringify(launchStatus.result);
  assert.equal(launchStatusText.includes(canaryCredential), false, 'browser_launch status must not expose the credential');
  assert.equal(launchStatusText.includes(canaryToken), false);

  assert.equal(stderr.includes(canaryCredential), false, 'server logs must not contain the CDP credential');
  assert.equal(stderr.includes(canaryToken), false, 'server logs must not contain the pairing token');
});

test('server.mjs runs temp cleanup only after readiness; a STATE_LOCKED second instance deletes nothing', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-server-cleanup-order-' });
  const stateDir = path.join(iso.root, 'shared-state');
  const tmpFirst = path.join(iso.root, 'tmp-first');
  const tmpSecond = path.join(iso.root, 'tmp-second');
  mkdirSync(tmpFirst, { recursive: true });
  mkdirSync(tmpSecond, { recursive: true });

  // An aged fixture with an approved cleanup prefix inside the SECOND
  // instance's TMPDIR. A correct server never deletes it when readiness
  // (state/single-writer acquisition) fails.
  const fixture = path.join(tmpSecond, 'hermes-browser-launch-fixture');
  mkdirSync(fixture, { recursive: true });
  writeFileSync(path.join(fixture, 'profile-marker.txt'), 'active profile fixture');
  const aged = new Date(Date.now() - 25 * 60 * 60 * 1000);
  utimesSync(fixture, aged, aged);

  const serverEntry = path.join(projectRoot, 'server', 'server.mjs');
  const port1 = await freePort();
  const first = iso.trackChild(spawn(process.execPath, [serverEntry], {
    cwd: projectRoot,
    env: iso.spawnEnv({
      HERMES_BROWSER_PORT: String(port1),
      HERMES_BROWSER_EXTENSION_ID: extensionId,
      HERMES_BROWSER_TOKEN: fixtureToken,
      HERMES_BROWSER_TOKEN_FILE: undefined,
      HERMES_BROWSER_STATE_DIR: stateDir,
      TMPDIR: tmpFirst,
    }),
    stdio: ['pipe', 'pipe', 'pipe'],
  }));
  await waitForText(first.stderr, `127.0.0.1:${port1}`, first);

  // Wait until the first instance holds the state writer lock.
  const lockFile = path.join(stateDir, 'state.lock');
  const lockDeadline = Date.now() + 10000;
  while (!existsSync(lockFile) && Date.now() < lockDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(existsSync(lockFile), 'first instance should hold the state writer lock');

  const port2 = await freePort();
  const second = iso.trackChild(spawn(process.execPath, [serverEntry], {
    cwd: projectRoot,
    env: iso.spawnEnv({
      HERMES_BROWSER_PORT: String(port2),
      HERMES_BROWSER_EXTENSION_ID: extensionId,
      HERMES_BROWSER_TOKEN: fixtureToken,
      HERMES_BROWSER_TOKEN_FILE: undefined,
      HERMES_BROWSER_STATE_DIR: stateDir,
      TMPDIR: tmpSecond,
    }),
    stdio: ['pipe', 'pipe', 'pipe'],
  }));
  let secondStderr = '';
  second.stderr.on('data', (chunk) => { secondStderr += chunk.toString(); });
  // Capture the exit promise at spawn time: the process may exit before any
  // later listener is attached.
  const secondExit = once(second, 'exit').then(() => true);
  await waitForText(second.stderr, 'State writer lock', second).catch(() => {});
  // Give any incorrectly-ordered in-flight cleanup a chance to run.
  await new Promise((resolve) => setTimeout(resolve, 750));

  assert.match(secondStderr, /State writer lock|STATE_LOCKED/i, 'second instance should fail readiness on the held state lock');
  assert.ok(
    existsSync(fixture),
    'a second instance that fails readiness must perform zero temp deletions',
  );
  assert.equal(readFileSync(path.join(fixture, 'profile-marker.txt'), 'utf8'), 'active profile fixture');

  // Readiness failure must also shut the half-started bridge down so the
  // process exits instead of hanging with a listening socket.
  const exited = await Promise.race([
    secondExit,
    new Promise((resolve) => setTimeout(() => resolve(false), 5000)),
  ]);
  assert.equal(exited, true, 'a server that fails readiness must exit rather than hang');
});

test('server.mjs HERMES_BROWSER_PORT=0 binds an ephemeral loopback port and reports the actual endpoint', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-server-port-zero-' });
  const child = iso.trackChild(spawn(process.execPath, [path.join(projectRoot, 'server', 'server.mjs')], {
    cwd: projectRoot,
    env: iso.spawnEnv({
      HERMES_BROWSER_PORT: '0',
      HERMES_BROWSER_EXTENSION_ID: extensionId,
      HERMES_BROWSER_TOKEN: fixtureToken,
      HERMES_BROWSER_TOKEN_FILE: undefined,
    }),
    stdio: ['pipe', 'pipe', 'pipe'],
  }));

  // Port 0 must bind successfully (no probe-release handoff) and the stderr
  // contract line must carry the ACTUAL OS-selected port, never 0.
  const { port: actualPort, stderr } = await waitForListeningPort(child);
  assert.ok(
    Number.isInteger(actualPort) && actualPort > 0 && actualPort <= 65535,
    `port 0 must resolve to a real ephemeral port, got ${actualPort}`,
  );
  assert.match(
    stderr,
    /^hermes-browser: bridge listening on 127\.0\.0\.1:\d+$/m,
    'the listening line must keep the exact secret-free format the live harness parses',
  );
  assert.equal(stderr.includes(fixtureToken), false, 'the listening line must not leak the pairing token');

  // The reported endpoint must be the real bound listener (no probe-release race).
  const health = await fetch(`http://127.0.0.1:${actualPort}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, connected: false, extension: null });

  // The actual port must flow into createBrowserTools and surface in status.
  const readMessage = createLineReader(child.stdout);
  await initializeMcp(child, readMessage, 'port-zero-test');
  callTool(child, 2, 'browser_setup');
  const setup = await readMessage();
  const setupPayload = JSON.parse(setup.result.content[0].text);
  assert.equal(
    setupPayload.bridge.port,
    actualPort,
    'browser_setup status must report the actual bound port, not the requested 0',
  );
});

test('server.mjs rejects invalid HERMES_BROWSER_PORT values before binding or touching state', async (t) => {
  const cases = [
    { name: 'negative port', value: '-1' },
    { name: 'port above 65535', value: '65536' },
    { name: 'non-numeric port', value: 'abc' },
    { name: 'non-integer port', value: '1.5' },
    { name: 'empty port', value: '' },
  ];
  for (const fixture of cases) {
    await t.test(fixture.name, async (subtest) => {
      const iso = registerIsolation(subtest);
      const child = iso.trackChild(spawn(process.execPath, [path.join(projectRoot, 'server', 'server.mjs')], {
        cwd: projectRoot,
        env: iso.spawnEnv({
          HERMES_BROWSER_PORT: fixture.value,
          HERMES_BROWSER_EXTENSION_ID: extensionId,
          HERMES_BROWSER_TOKEN: fixtureToken,
          HERMES_BROWSER_TOKEN_FILE: undefined,
        }),
        stdio: ['ignore', 'ignore', 'pipe'],
      }));
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
      const [exitCode] = await once(child, 'exit');
      assert.equal(
        exitCode,
        1,
        `HERMES_BROWSER_PORT=${JSON.stringify(fixture.value)} must fail startup; stderr: ${stderr}`,
      );
      assert.match(
        stderr,
        /HERMES_BROWSER_PORT must be an integer between 0 and 65535/,
        'the rejection must document the accepted range including ephemeral 0',
      );
      assert.equal(stderr.includes('bridge listening'), false, 'an invalid port must never bind a listener');
      assert.equal(stderr.includes(fixtureToken), false, 'rejection output must not leak the pairing token');
      assert.equal(
        existsSync(iso.stateDir),
        false,
        'an invalid port must be rejected before any state directory is created',
      );
    });
  }
});

test('server.mjs fails controlled on an occupied bridge port: concise named error, no stack, no leaks, full cleanup', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-server-eaddrinuse-' });
  const canaryToken = 'd'.repeat(64);
  const canaryCredential = `cdp-canary-${'e'.repeat(48)}`;

  // Hold a loopback port open so the bridge bind fails with EADDRINUSE.
  const occupier = net.createServer();
  occupier.listen(0, '127.0.0.1');
  await once(occupier, 'listening');
  const occupiedPort = occupier.address().port;
  t.after(() => new Promise((resolve) => occupier.close(() => resolve())));

  const child = iso.trackChild(spawn(process.execPath, [path.join(projectRoot, 'server', 'server.mjs')], {
    cwd: projectRoot,
    env: iso.spawnEnv({
      HERMES_BROWSER_PORT: String(occupiedPort),
      HERMES_BROWSER_EXTENSION_ID: extensionId,
      HERMES_BROWSER_TOKEN: canaryToken,
      HERMES_BROWSER_TOKEN_FILE: undefined,
      // Ambient credential canary: a controlled failure must never disclose it.
      HERMES_BROWSER_REMOTE_DEBUG_URL: 'http://127.0.0.1:9',
      HERMES_BROWSER_CDP_CREDENTIAL: canaryCredential,
    }),
    stdio: ['ignore', 'ignore', 'pipe'],
  }));

  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  // A process still holding any listener/child/state handle would NOT exit;
  // exiting promptly is the behavioral proof that startup cleaned up fully.
  const outcome = await Promise.race([
    once(child, 'exit').then(([code]) => ({ exited: true, code })),
    new Promise((resolve) => setTimeout(() => resolve({ exited: false, code: null }), 8000)),
  ]);

  assert.equal(
    outcome.exited,
    true,
    `occupied-port startup must exit rather than hang on a lingering handle; stderr: ${stderr}`,
  );
  assert.notEqual(outcome.code, 0, 'occupied-port startup must exit nonzero');

  // Exactly one concise, named, controlled error line — not an uncaught stack.
  assert.match(
    stderr,
    /^hermes-browser: listen EADDRINUSE/m,
    `expected a concise named EADDRINUSE line from the controlled path; stderr: ${stderr}`,
  );
  assert.equal(
    stderr.includes('bridge listening'),
    false,
    'an occupied port must never report a listening endpoint',
  );
  assert.equal(
    /Unhandled 'error' event|throw er;|node:events|\n\s+at\s+\S/.test(stderr),
    false,
    `startup failure must not print an uncaught stack trace; stderr: ${stderr}`,
  );

  // No credential or token disclosure in the failure output.
  assert.equal(stderr.includes(canaryToken), false, 'startup failure must not leak the pairing token');
  assert.equal(stderr.includes(canaryCredential), false, 'startup failure must not leak the CDP credential');

  // No state handles: createBrowserTools (state dir + single-writer lock) runs
  // only after a successful bind, so an occupied port must leave none behind.
  assert.equal(existsSync(iso.stateDir), false, 'occupied-port failure must not create a state directory');
  assert.equal(
    existsSync(path.join(iso.stateDir, 'state.lock')),
    false,
    'occupied-port failure must not hold a state writer lock',
  );
});

test('CI-03 required-audit readiness failure creates no token, WebSocket, or listening announcement', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-server-audit-ready-' });
  const port = await freePort();
  const auditBlocker = 'SYNTHETIC-AUDIT-INITIALIZATION-BLOCKER\n';
  writeFileSync(iso.auditDir, auditBlocker, { mode: 0o600 });
  const child = iso.trackChild(spawn(process.execPath, [path.join(projectRoot, 'server', 'server.mjs')], {
    cwd: projectRoot,
    env: iso.spawnEnv({
      HERMES_BROWSER_PORT: String(port),
      HERMES_BROWSER_EXTENSION_ID: extensionId,
      HERMES_BROWSER_TOKEN: undefined,
      HERMES_BROWSER_TOKEN_FILE: iso.tokenFile,
      HERMES_BROWSER_AUDIT_DIR: iso.auditDir,
    }),
    stdio: ['pipe', 'pipe', 'pipe'],
  }));
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  const exited = await Promise.race([
    once(child, 'exit').then(([code]) => ({ exited: true, code })),
    new Promise((resolve) => setTimeout(() => resolve({ exited: false, code: null }), 10000)),
  ]);

  assert.equal(exited.exited, true, `readiness failure must not hang; stderr: ${stderr}`);
  assert.notEqual(exited.code, 0);
  assert.match(stderr, /audit/i, stderr);
  assert.equal(existsSync(iso.tokenFile), false, 'token creation must be deferred until after tools.ready');
  assert.equal(stderr.includes('bridge listening'), false, 'readiness failure must not announce a listening endpoint');
  assert.equal(readFileSync(iso.auditDir, 'utf8'), auditBlocker);
});

testPosix('server browser_pair rereads rotation while handshake identity remains restart-bound', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-server-pair-rotate-' });
  const child = iso.trackChild(spawn(process.execPath, [path.join(projectRoot, 'server', 'server.mjs')], {
    cwd: projectRoot,
    env: iso.spawnEnv({
      HERMES_BROWSER_PORT: '0',
      HERMES_BROWSER_EXTENSION_ID: extensionId,
      HERMES_BROWSER_TOKEN: undefined,
      HERMES_BROWSER_TOKEN_FILE: iso.tokenFile,
    }),
    stdio: ['pipe', 'pipe', 'pipe'],
  }));
  const listening = await waitForListeningPort(child, 10000);
  assert.ok(listening.port > 0, 'The test server did not bind an ephemeral port.');
  const readMessage = createLineReader(child.stdout);
  let nextId = 1;
  const request = async (method, params = {}) => {
    const id = nextId++;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    const message = await readMessage();
    assert.equal(message.id, id);
    return message;
  };
  const callTool = async (name, args = {}) => {
    const message = await request('tools/call', { name, arguments: args });
    assert.notEqual(message.result?.isError, true, JSON.stringify(message));
    return JSON.parse(message.result.content[0].text);
  };

  await request('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'pair-rotation-regression', version: '1' },
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  const first = await callTool('browser_pair', { confirm: true });
  assert.match(first.token, /^[0-9a-f]{64}$/);
  const rotated = await callTool('browser_rotate_token', { confirm: true });
  assert.equal(rotated.rotated, true);
  assert.equal('token' in rotated, false);
  assert.match(rotated.instructions, /running server keeps its existing handshake identity until restart/i);
  const second = await callTool('browser_pair', { confirm: true });
  assert.notEqual(second.token, first.token, 'browser_pair returned the stale cached token after rotation');
  assert.equal(second.token, readFileSync(iso.tokenFile, 'utf8').trim());

  const oldIdentity = new WebSocket(`ws://127.0.0.1:${listening.port}`, bridgeProtocols, {
    origin: `chrome-extension://${extensionId}`,
  });
  try {
    await waitForOpen(oldIdentity);
    await performHandshake(oldIdentity, first.token);
  } finally {
    oldIdentity.close();
  }
  const newIdentity = new WebSocket(`ws://127.0.0.1:${listening.port}`, bridgeProtocols, {
    origin: `chrome-extension://${extensionId}`,
  });
  try {
    await waitForOpen(newIdentity);
    await assert.rejects(performHandshake(newIdentity, second.token), /Socket closed during handshake/);
  } finally {
    newIdentity.close();
  }
});
