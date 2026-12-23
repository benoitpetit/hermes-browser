import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extensionId = 'fljmlgmegdhccacggimenpjgpghifmoh';
const fixtureToken = 'a'.repeat(64);
const bridgeProtocols = ['hermes-browser-v1', `hb.${fixtureToken}`];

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

test('MCP plugin starts the local bridge, rejects other origins, and serves tools', async (t) => {
  const port = await freePort();
  const child = spawn(process.execPath, ['server/standalone.cjs'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      HERMES_BROWSER_PORT: String(port),
      HERMES_BROWSER_EXTENSION_ID: extensionId,
      HERMES_BROWSER_TOKEN: fixtureToken,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => { if (!child.killed) child.kill('SIGTERM'); });

  await waitForText(child.stderr, `127.0.0.1:${port}`, child);
  const health = await fetch(`http://127.0.0.1:${port}/healthz`);
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('access-control-allow-origin'), `chrome-extension://${extensionId}`);
  assert.deepEqual(await health.json(), {
    ok: true,
    service: 'hermes-browser',
    connected: false,
    lastSeenAt: null,
    extension: null,
    disconnectReason: null,
    counters: { connections: 0, messages: 0, commands: 0, events: 0 },
  });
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

test('standalone bundle rejects unsafe persisted token stores without changing them', async (t) => {
  const cases = [
    { name: 'nonprivate default token directory', directoryMode: 0o755, fileMode: 0o600 },
    { name: 'nonprivate token file', directoryMode: 0o700, fileMode: 0o644 },
  ];

  for (const fixture of cases) {
    await t.test(fixture.name, async (subtest) => {
      const homeDirectory = mkdtempSync(path.join(tmpdir(), 'hermes-browser-server-'));
      subtest.after(() => rmSync(homeDirectory, { recursive: true, force: true }));
      const directory = path.join(homeDirectory, '.hermes', 'hermes-browser');
      mkdirSync(directory, { recursive: true, mode: fixture.directoryMode });
      chmodSync(directory, fixture.directoryMode);
      const tokenFile = path.join(directory, 'bridge-token');
      const token = 'f'.repeat(64);
      writeFileSync(tokenFile, `${token}\n`, { mode: fixture.fileMode });
      chmodSync(tokenFile, fixture.fileMode);

      const port = await freePort();
      const env = {
        ...process.env,
        HOME: homeDirectory,
        HERMES_BROWSER_PORT: String(port),
        HERMES_BROWSER_EXTENSION_ID: extensionId,
      };
      delete env.HERMES_BROWSER_TOKEN;
      delete env.HERMES_BROWSER_TOKEN_FILE;
      const child = spawn(process.execPath, ['server/standalone.cjs'], {
        cwd: projectRoot,
        env,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      subtest.after(async () => {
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
