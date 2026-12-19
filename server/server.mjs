import path from 'node:path';
import { createServer } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { WebSocketServer } from 'ws';
import { BridgeBroker } from '../src/bridge-broker.mjs';
import {
  isAuthorizedBridgeRequest,
  loadOrCreatePairingToken,
  selectBridgeProtocol,
} from '../src/bridge-auth.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { BrowserLauncher } from '../src/launcher.mjs';
import { cleanupOldTempDirs } from '../src/cleanup.mjs';

const extensionId = process.env.HERMES_BROWSER_EXTENSION_ID ?? 'fljmlgmegdhccacggimenpjgpghifmoh';
const port = Number(process.env.HERMES_BROWSER_PORT ?? 8766);
const MAX_BRIDGE_MESSAGE_BYTES = 9 * 1024 * 1024;
const MAX_SCREENSHOT_DATA_CHARS = 8_000_000;
const SCREENSHOT_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
if (!/^[a-p]{32}$/.test(extensionId)) throw new Error('HERMES_BROWSER_EXTENSION_ID must be a valid Chrome extension ID.');
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('HERMES_BROWSER_PORT must be between 1 and 65535.');

async function start() {
const broker = new BridgeBroker();
const pairingToken = loadOrCreatePairingToken();
const launcher = new BrowserLauncher({
  extensionDir: path.resolve(process.cwd(), 'extension'),
  extensionId,
  token: pairingToken,
});
const httpServer = createServer((request, response) => {
  if (request.url?.split('?')[0] === '/healthz') {
    response.writeHead(200, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
    });
    const status = broker.status();
    response.end(JSON.stringify({
      ok: true,
      service: 'hermes-browser',
      connected: status.connected,
      lastSeenAt: status.lastSeenAt,
      extension: status.extension,
      disconnectReason: status.disconnectReason,
      counters: status.counters,
    }));
    return;
  }
  response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  response.end('Not found');
});
const bridge = new WebSocketServer({
  server: httpServer,
  maxPayload: MAX_BRIDGE_MESSAGE_BYTES,
  perMessageDeflate: false,
  handleProtocols: selectBridgeProtocol,
  verifyClient: (info, done) => {
    const authenticated = isAuthorizedBridgeRequest({
      origin: info.origin,
      extensionId,
      protocolHeader: info.req.headers['sec-websocket-protocol'],
      pairingToken,
    });
    if (!authenticated) {
      done(false, 403, 'Pairing rejected');
      return;
    }
    if (broker.status().connected) {
      done(false, 409, 'A browser extension is already connected.');
      return;
    }
    done(true);
  },
});
bridge.on('connection', (socket) => broker.connect(socket));
await new Promise((resolve, reject) => {
  httpServer.once('error', reject);
  httpServer.listen(port, '127.0.0.1', resolve);
});
process.stderr.write(`hermes-browser: bridge listening on 127.0.0.1:${port}\n`);
void cleanupOldTempDirs()
  .then(({ removed }) => {
    if (removed.length) process.stderr.write(`hermes-browser: cleaned ${removed.length} stale temp director${removed.length === 1 ? 'y' : 'ies'}\n`);
  })
  .catch(() => {});

const mcp = new McpServer({ name: 'hermes-browser', version: '0.2.10' });
for (const [name, tool] of createBrowserTools(broker, {
  extensionId,
  port,
  extensionDir: path.resolve(process.cwd(), 'extension'),
  launcher,
})) {
  mcp.registerTool(name, { description: tool.description, inputSchema: tool.inputSchema, annotations: tool.annotations }, async (args) => {
    try {
      const result = await tool.handler(args);
      if (name === 'browser_screenshot') {
        if (
          typeof result?.data !== 'string'
          || result.data.length > MAX_SCREENSHOT_DATA_CHARS
          || !SCREENSHOT_MIME_TYPES.has(result.mimeType)
        ) {
          throw new Error('Screenshot response is invalid or exceeds the 8 MB transfer limit.');
        }
        return { content: [{ type: 'image', mimeType: result.mimeType, data: result.data }] };
      }
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error) {
      return {
        isError: true,
        content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
      };
    }
  });
}

const transport = new StdioServerTransport();
await mcp.connect(transport);

let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  await Promise.all([
    mcp.close().catch(() => {}),
    new Promise((resolve) => bridge.close(() => resolve())),
    launcher.stop().catch(() => {}),
  ]);
  await new Promise((resolve) => {
    httpServer.close(() => resolve());
    httpServer.closeAllConnections?.();
  });
}
process.once('SIGINT', () => { void close().finally(() => process.exit(0)); });
process.once('SIGTERM', () => { void close().finally(() => process.exit(0)); });
}

start().catch((error) => {
  process.stderr.write(`hermes-browser: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
