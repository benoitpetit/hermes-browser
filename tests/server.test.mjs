import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extensionId = 'fljmlgmegdhccacggimenpjgpghifmoh';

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
    env: { ...process.env, HERMES_BROWSER_PORT: String(port), HERMES_BROWSER_EXTENSION_ID: extensionId },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => { if (!child.killed) child.kill('SIGTERM'); });

  await waitForText(child.stderr, `127.0.0.1:${port}`, child);
  const readMessage = createLineReader(child.stdout);
  child.stdin.write(`${JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'smoke-test', version: '1' } },
  })}\n`);
  const initialized = await readMessage();
  assert.equal(initialized.id, 1);
  assert.equal(typeof initialized.result?.protocolVersion, 'string');
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

  const blocked = new WebSocket(`ws://127.0.0.1:${port}`, { origin: 'https://example.org' });
  assert.equal(await rejectedStatus(blocked), 403);

  const allowed = new WebSocket(`ws://127.0.0.1:${port}`, { origin: `chrome-extension://${extensionId}` });
  await waitForOpen(allowed);
  t.after(() => allowed.close());

  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
  const listed = await readMessage();
  const names = listed.result.tools.map((tool) => tool.name);
  assert.deepEqual(names, [
    'browser_status', 'browser_tabs', 'browser_select_tab', 'browser_activate_tab',
    'browser_snapshot', 'browser_navigate', 'browser_click', 'browser_type',
    'browser_press', 'browser_scroll', 'browser_requests', 'browser_clear_requests',
  ]);
  const listedTools = new Map(listed.result.tools.map((tool) => [tool.name, tool]));
  assert.equal(listedTools.get('browser_snapshot').annotations.readOnlyHint, true);
  assert.equal(listedTools.get('browser_click').annotations.readOnlyHint, false);

  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'browser_tabs', arguments: {} } })}\n`);
  const tabs = await readMessage();
  assert.deepEqual(JSON.parse(tabs.result.content[0].text), []);

  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'browser_status', arguments: {} } })}\n`);
  const status = await readMessage();
  assert.deepEqual(JSON.parse(status.result.content[0].text), { connected: true, attachedTabs: [] });
});
