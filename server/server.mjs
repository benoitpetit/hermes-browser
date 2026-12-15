import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { WebSocketServer } from 'ws';
import { BridgeBroker } from '../src/bridge-broker.mjs';
import { isExtensionOrigin } from '../src/bridge-core.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';

const extensionId = process.env.HERMES_BROWSER_EXTENSION_ID ?? 'fljmlgmegdhccacggimenpjgpghifmoh';
const port = Number(process.env.HERMES_BROWSER_PORT ?? 8765);
if (!/^[a-p]{32}$/.test(extensionId)) throw new Error('HERMES_BROWSER_EXTENSION_ID doit être un identifiant Chrome valide.');
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('HERMES_BROWSER_PORT doit être compris entre 1 et 65535.');

async function start() {
const broker = new BridgeBroker();
const bridge = new WebSocketServer({
  host: '127.0.0.1',
  port,
  maxPayload: 1_048_576,
  perMessageDeflate: false,
  verifyClient: (info, done) => {
    const allowed = isExtensionOrigin(info.origin, extensionId);
    done(allowed, allowed ? undefined : 403, allowed ? undefined : 'Origine refusée');
  },
});
bridge.on('connection', (socket) => broker.connect(socket));
await new Promise((resolve, reject) => {
  bridge.once('listening', resolve);
  bridge.once('error', reject);
});
process.stderr.write(`hermes-browser: bridge actif sur 127.0.0.1:${port}\n`);

const mcp = new McpServer({ name: 'hermes-browser', version: '0.1.0' });
for (const [name, tool] of createBrowserTools(broker)) {
  mcp.registerTool(name, { description: tool.description, inputSchema: tool.inputSchema, annotations: tool.annotations }, async (args) => {
    try {
      const result = await tool.handler(args);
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
  ]);
}
process.once('SIGINT', () => { void close().finally(() => process.exit(0)); });
process.once('SIGTERM', () => { void close().finally(() => process.exit(0)); });
}

start().catch((error) => {
  process.stderr.write(`hermes-browser: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
