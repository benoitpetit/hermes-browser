import path from 'node:path';
import { createServer } from 'node:http';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { WebSocketServer } from 'ws';
import { BridgeBroker } from '../src/bridge-broker.mjs';
import {
  isAuthorizedBridgeRequest,
  loadOrCreatePairingToken,
  selectBridgeProtocol,
} from '../src/bridge-auth.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { toolErrorResult } from '../src/errors.mjs';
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

const mcp = new McpServer({ name: 'hermes-browser', version: '0.2.12' });
const tools = createBrowserTools(broker, {
  extensionId,
  port,
  extensionDir: path.resolve(process.cwd(), 'extension'),
  launcher,
});
for (const [name, tool] of tools) {
  mcp.registerTool(name, { description: tool.description, inputSchema: tool.inputSchema, annotations: tool.annotations }, async (args, extra) => {
    const progressToken = extra?._meta?.progressToken;
    const reportProgress = async (progress, total, message) => {
      if (!progressToken || typeof extra?.sendNotification !== 'function') return;
      await extra.sendNotification({
        method: 'notifications/progress',
        params: { progressToken, progress, total, message },
      });
    };
    try {
      const result = await tool.handler(args, { reportProgress, signal: extra?.signal ?? null });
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
      return toolErrorResult(error);
    }
  });
}

const resourceJson = async (name, args = {}) => {
  const tool = tools.get(name);
  if (!tool) throw new Error(`Tool ${name} is unavailable.`);
  return JSON.stringify(await tool.handler(args), null, 2);
};
const jsonContents = (uri, text) => ({ contents: [{ uri: uri.href, mimeType: 'application/json', text }] });

mcp.registerResource(
  'status',
  'hermes-browser://status',
  {
    title: 'Hermes Browser bridge status',
    description: 'Bridge connection state, extension identity, attached tab count and counters.',
    mimeType: 'application/json',
  },
  async (uri) => jsonContents(uri, await resourceJson('browser_status')),
);
mcp.registerResource(
  'tabs',
  'hermes-browser://tabs',
  {
    title: 'Open Chrome tabs',
    description: 'Open tabs known to the extension (ids, titles, URLs, selection and attachment state).',
    mimeType: 'application/json',
  },
  async (uri) => jsonContents(uri, await resourceJson('browser_tabs')),
);
mcp.registerResource(
  'snapshot',
  'hermes-browser://snapshot',
  {
    title: 'Selected tab snapshot',
    description: 'Bounded visible text and interactive controls for the selected tab.',
    mimeType: 'application/json',
  },
  async (uri) => jsonContents(uri, await resourceJson('browser_snapshot', {})),
);
mcp.registerResource(
  'tab-snapshot',
  new ResourceTemplate('hermes-browser://tabs/{tab_id}/snapshot', { list: undefined }),
  {
    title: 'Tab snapshot by id',
    description: 'Bounded snapshot for a specific tab id.',
    mimeType: 'application/json',
  },
  async (uri, { tab_id }) => {
    const id = Number(tab_id);
    if (!Number.isInteger(id) || id < 1) throw new Error('tab_id must be a positive integer.');
    return jsonContents(uri, await resourceJson('browser_snapshot', { tab_id: id }));
  },
);

mcp.registerPrompt(
  'browser_investigate_page',
  {
    title: 'Investigate a page',
    description: 'Plan a read-only investigation of a URL with Hermes Browser tools.',
    argsSchema: {
      url: z.string().describe('URL or page to investigate.'),
      goal: z.string().describe('What to find or verify on the page.'),
    },
  },
  async ({ url, goal }) => ({
    messages: [{
      role: 'user',
      content: {
        type: 'text',
        text: `Use the Hermes Browser tools to investigate ${url} for this goal: ${goal}. Start with browser_setup or browser_status, open or select the page with browser_tabs_open/browser_select_tab, then use browser_snapshot, browser_find, browser_network_list and browser_console as needed. Prefer read-only tools; confirm before destructive actions. Summarize findings with the evidence you observed.`,
      },
    }],
  }),
);
mcp.registerPrompt(
  'browser_workflow',
  {
    title: 'Script a browser workflow',
    description: 'Draft a bounded browser_workflow plan for a repeated task.',
    argsSchema: {
      goal: z.string().describe('Task to perform in the browser.'),
      url: z.string().optional().describe('Optional starting URL.'),
    },
  },
  async ({ goal, url }) => ({
    messages: [{
      role: 'user',
      content: {
        type: 'text',
        text: `Draft a bounded browser_workflow (at most 50 steps)${url ? ` starting at ${url}` : ''} to accomplish: ${goal}. Use browser_snapshot first to obtain refs, keep steps small, use browser_workflow dry_run:true to review the plan without executing, then execute and verify with browser_snapshot or browser_find. Stop and ask before destructive steps.`,
      },
    }],
  }),
);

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
