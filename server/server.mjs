import { createServer } from 'node:http';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { WebSocketServer } from 'ws';
import { BridgeBroker } from '../src/bridge-broker.mjs';
import {
  BridgeHandshakeGuard,
  isAuthorizedBridgeRequest,
  loadOrCreatePairingToken,
  selectBridgeProtocol,
} from '../src/bridge-auth.mjs';
import {
  createBrowserTools,
  createChildProcessRegistry,
  evaluateShutdownStop,
  readLauncherShutdownState,
  reportShutdownStop,
} from '../src/browser-tools.mjs';
import { toolErrorResult } from '../src/errors.mjs';
import { BrowserLauncher } from '../src/launcher.mjs';
import { cleanupOldTempDirs } from '../src/cleanup.mjs';
import { resolveResourceRoots } from '../src/resource-roots.mjs';

const extensionId = process.env.HERMES_BROWSER_EXTENSION_ID ?? 'fljmlgmegdhccacggimenpjgpghifmoh';
const portEnv = process.env.HERMES_BROWSER_PORT;
// Keep the '?? 8766' default expression intact: package-layout.test.mjs
// asserts this exact source pattern as a layout contract.
const requestedPort = Number(process.env.HERMES_BROWSER_PORT ?? 8766);
const MAX_BRIDGE_MESSAGE_BYTES = 9 * 1024 * 1024;
const MAX_SCREENSHOT_DATA_CHARS = 8_000_000;
const SCREENSHOT_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
if (!/^[a-p]{32}$/.test(extensionId)) throw new Error('HERMES_BROWSER_EXTENSION_ID must be a valid Chrome extension ID.');
// Port 0 asks the OS for an ephemeral loopback port; the actually bound port
// is reported on stderr and passed to createBrowserTools after listen().
// Anything invalid is rejected here, before start(), so a bad value has zero
// side effects (no token, state directory, or listener is created).
if ((typeof portEnv === 'string' && portEnv.trim() === '') || !Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
  throw new Error('HERMES_BROWSER_PORT must be an integer between 0 and 65535 (0 binds an ephemeral loopback port).');
}

async function start() {
const broker = new BridgeBroker();
let pairingToken = null;
let readinessComplete = false;
let handshakeGuard = null;
let bridge = null;
// Credential creation is deliberately deferred until after state/audit
// readiness. The launcher and handshake share this cached identity until
// restart; browser_pair uses a fresh read below so rotation is visible without
// silently rekeying the live guard. Neither construction nor an unpaired launch
// may create a token as a side effect.
const loadPairingToken = () => {
  if (pairingToken === null) pairingToken = loadOrCreatePairingToken();
  return pairingToken;
};
const readCurrentPairingToken = () => loadOrCreatePairingToken();
// Resources ship beside the running module/artifact, never under the caller's
// cwd, so the server behaves identically from any working directory.
const resourceRoots = resolveResourceRoots();
// SEC-08 turn4: immediate server-side child-PID registry/spy, filled from the
// launcher's onSpawn hook. The launcher registers its own current-child state
// BEFORE invoking onSpawn, so every spawned browser PID is visible here even
// while broker/readiness work is pending. The registry is a shutdown backstop
// only: it records nothing but the PID/spawn time, never logs, and never
// stores credentials, token files, or profile paths. The process-group
// backstop is preserved — the launcher keeps the child in the server's
// process group (detached:false); this hook must not change that.
const childRegistry = createChildProcessRegistry();
const launcher = new BrowserLauncher({
  extensionDir: resourceRoots.extensionDir,
  extensionId,
  tokenProvider: loadPairingToken,
  // Bound the standalone readiness request even if a launch implementation
  // stops honoring cancellation; stops still report stopped:false honestly.
  startTimeoutMs: 90000,
  onSpawn: (child, context) => {
    childRegistry.track(child, context);
  },
});
// The loopback bind precedes tools construction so an occupied port creates no
// state. Until readiness completes, however, this transient socket serves no
// health, WebSocket, MCP, or tool capability and announces no listening endpoint.
const httpServer = createServer((request, response) => {
  if (!readinessComplete) {
    response.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    response.end('Starting');
    return;
  }
  if (request.url?.split('?')[0] === '/healthz') {
    response.writeHead(200, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'access-control-allow-origin': `chrome-extension://${extensionId}`,
    });
    const status = broker.status();
    // SEC-13: /healthz serves ONLY the fields sync-installed-plugin
    // selectSyncHealth consumes — ok, connected, and extension.version.
    // Service name, lastSeenAt, disconnectReason, counters, and extension
    // id/name/manifestVersion are deliberately NOT served here; the full
    // status remains available to the local MCP client via browser_status.
    response.end(JSON.stringify({
      ok: true,
      connected: status.connected,
      extension: status.extension ? { version: status.extension.version } : null,
    }));
    return;
  }
  response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  response.end('Not found');
});
// The WebSocket server and handshake guard are constructed only after
// tools.ready. Before that point the transient HTTP socket returns 503 and has
// no upgrade handler, so no pairing or broker capability is reachable.

try {
  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(requestedPort, '127.0.0.1', resolve);
  });
} catch (error) {
  // Controlled startup failure (e.g. occupied port): no tools, state store,
  // token, WebSocket, or handshake guard has been created at this point.
  // Release the transient HTTP socket and launcher, then exit nonzero through
  // the concise named-error path without an uncaught stack or secrets.
  await launcher.stop().catch(() => {});
  await new Promise((resolve) => {
    httpServer.close(() => resolve());
    httpServer.closeAllConnections?.();
  });
  throw error;
}
// With HERMES_BROWSER_PORT=0 the OS selected the port. Propagate the ACTUAL
// bound endpoint, never the requested 0. Its secret-free announcement is
// deferred until readiness and WebSocket construction have both succeeded.
const boundAddress = httpServer.address();
const port = typeof boundAddress === 'object' && boundAddress !== null ? boundAddress.port : requestedPort;

const mcp = new McpServer({ name: 'hermes-browser', version: '0.2.15' });
const tools = createBrowserTools(broker, {
  extensionId,
  port,
  extensionDir: resourceRoots.extensionDir,
  axeCorePath: resourceRoots.axeCorePath,
  launcher,
  loadToken: readCurrentPairingToken,
  // Lazy provider contract with the browser-tools owner: resolved per CDP call,
  // because getRemoteConfig() is null until browser_launch starts and must not
  // be cached once a browser stops. The credential never appears in status(),
  // /healthz, or logs.
  remoteConfig: () => launcher.getRemoteConfig(),
});
try {
  await tools.ready;
  // Required state/audit initialization has succeeded. Only now may startup
  // create a pairing credential, attach the authenticated WebSocket upgrade
  // path, serve health, or announce the stable live-harness listening line.
  const readyPairingToken = loadPairingToken();
  // SEC-13: the pairing token never appears in the WebSocket handshake. The
  // upgrade gate checks only the exact extension origin and non-secret
  // hermes-browser-v1 subprotocol; token proof happens post-upgrade through
  // the single-use nonce+HMAC challenge enforced by the guard below.
  handshakeGuard = new BridgeHandshakeGuard({ pairingToken: readyPairingToken });
  bridge = new WebSocketServer({
    server: httpServer,
    maxPayload: MAX_BRIDGE_MESSAGE_BYTES,
    perMessageDeflate: false,
    handleProtocols: selectBridgeProtocol,
    verifyClient: (info, done) => {
      const authenticated = isAuthorizedBridgeRequest({
        origin: info.origin,
        extensionId,
        protocolHeader: info.req.headers['sec-websocket-protocol'],
      });
      if (!authenticated) {
        done(false, 403, 'Pairing rejected');
        return;
      }
      done(true);
    },
  });
  // A freshly upgraded socket stays UNAUTHORIZED until this exact nonce+HMAC
  // proof succeeds. Wrong/missing/malformed proofs and the 15 s timeout never
  // reach broker.connect or any broker event/command.
  bridge.on('connection', (socket) => {
    handshakeGuard.begin(socket, (authorized) => broker.connect(authorized));
  });
  readinessComplete = true;
  process.stderr.write(`hermes-browser: bridge listening on 127.0.0.1:${port}\n`);
} catch (error) {
  // Readiness or deferred credential/WebSocket initialization failed: perform
  // zero temp deletions, create no listening announcement, and release every
  // half-started handle so the process exits instead of hanging.
  readinessComplete = false;
  handshakeGuard?.close();
  await tools.dispose?.().catch(() => {});
  await Promise.all([
    bridge ? new Promise((resolve) => bridge.close(() => resolve())) : Promise.resolve(),
    launcher.stop().catch(() => {}),
  ]);
  await new Promise((resolve) => {
    httpServer.close(() => resolve());
    httpServer.closeAllConnections?.();
  });
  throw error;
}

// Startup temp cleanup runs only AFTER readiness succeeded, so a second
// instance that fails STATE_LOCKED never deletes anything. Active launch
// profiles are protected by the persistence owner's liveness markers in
// src/cleanup.mjs (BrowserLauncher registration wiring is tracked in the
// SEC-08 integration notes until that API lands).
void cleanupOldTempDirs()
  .then(({ removed }) => {
    if (removed.length) process.stderr.write(`hermes-browser: cleaned ${removed.length} stale temp director${removed.length === 1 ? 'y' : 'ies'}\n`);
  })
  .catch(() => {});
// REL-13 retention runs only AFTER readiness succeeded (same ordering
// guarantee as the temp cleanup above): a second instance that fails
// STATE_LOCKED never reaches this call, and tools.runRetention itself
// re-awaits tools.ready before deleting anything. Two exact-file passes are
// wired, each disabled by its own health/recovery latch: the watcher manager
// pass (output dirs are explicit approved roots persisted in the encrypted
// state store) and the capture artifact-registry pass (candidates come only
// from validated, committed records in the encrypted 'artifacts' collection).
// Traces have no file artifacts; caller-selected exports and recordings remain
// explicit-deletion-only and stay unwired rather than deleting broadly.
// Deletion is an ordinary unlink, not secure erasure. The summary line is
// secret-free (aggregate counts only, no paths).
void tools.runRetention?.()
  .then((report) => {
    const removed = report?.removed?.length ?? 0;
    if (removed > 0) process.stderr.write(`hermes-browser: retention removed ${removed} expired artifact${removed === 1 ? '' : 's'}\n`);
  })
  .catch(() => {});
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

let closingPromise = null;
function close() {
  closingPromise ??= (async () => {
    // Stop watchers while the bridge is still available for events_stop.
    await tools.dispose?.().catch(() => {});
    // SEC-08: AWAIT the actual-exit-aware launcher stop and evaluate it
    // honestly. A stopped:false result after a launch — or a registered
    // child PID still alive — must never be logged or reported as clean
    // termination. A server that never launched a browser receives the
    // launcher's honest { running:false, stopped:false } "nothing to stop"
    // answer, which evaluateShutdownStop correctly treats as clean (no false
    // alarm). The process-group backstop remains the launcher's detached:
    // false; this path only observes and reports.
    const statusBefore = readLauncherShutdownState(launcher);
    const stopResult = await launcher.stop().then(
      (result) => result,
      (error) => ({ running: true, stopped: false, error }),
    );
    const statusAfter = readLauncherShutdownState(launcher);
    const evaluation = evaluateShutdownStop({
      stopResult,
      statusBefore,
      statusAfter,
      livePids: childRegistry.livePids(),
    });
    // Release any still-unauthorized handshakes (timers + listeners) before
    // the listener itself closes; none of them may reach the broker.
    handshakeGuard.close();
    await Promise.all([
      mcp.close().catch(() => {}),
      new Promise((resolve) => bridge.close(() => resolve())),
    ]);
    await new Promise((resolve) => {
      httpServer.close(() => resolve());
      httpServer.closeAllConnections?.();
    });
    return reportShutdownStop(evaluation);
  })();
  return closingPromise;
}
process.once('SIGINT', () => { void close().then((code) => process.exit(code), () => process.exit(1)); });
process.once('SIGTERM', () => { void close().then((code) => process.exit(code), () => process.exit(1)); });
}

start().catch((error) => {
  process.stderr.write(`hermes-browser: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
