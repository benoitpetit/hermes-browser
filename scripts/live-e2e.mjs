import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import { PNG } from 'pngjs';
import { assertCdpBrokerProof, callBrowserCdp, resolveBrowserRemoteConfig } from '../src/browser-remote.mjs';
import { cdpAuthHeaders } from '../src/cdp-broker.mjs';
import { CDP_BROKER_PROTOCOL } from '../src/cdp-broker-protocol.mjs';
import { DEFAULT_LAUNCH_EXIT_TIMEOUT_MS, DEFAULT_LAUNCH_TERM_GRACE_MS } from '../src/launcher.mjs';
import { assertLiveCallConfirmed } from './live-e2e-policy.mjs';
import { createCoverageRecorder } from './live-coverage.mjs';
import { proveChromeSandboxWithRetry } from './chrome-sandbox.mjs';
import { readLaunchedChromeSandboxPage } from './ci-chrome.mjs';
import {
  BoundedEvents,
  BoundedLineBuffer,
  BoundedLog,
  CDP_EVENT_BYTE_LIMIT,
  CDP_EVENT_LIMIT,
  ECHO_BODY_LIMIT_BYTES,
  LOG_LIMIT_BYTES,
  STDOUT_BUFFER_LIMIT_BYTES,
  WATCHDOG_EXIT_CODE,
  bridgeHasControl,
  cleanupOwnedTempDir,
  cleanupServerOwnedLaunch,
  closeWebSocketServer,
  createChildRegistry,
  createLivePairingDomController,
  createReaEnvironment,
  createRequestTracker,
  createTabAttachmentTracker,
  createWatchdog,
  evaluateCdpWithRetry,
  makeOwnedTempDir,
  isTimeoutRetrySafeTool,
  parseMcpToolResult,
  readBoundedBody,
  redactLivePairingText,
  resolveTempDirPolicy,
  resolveWatchdogMs,
  reservePort,
  runLivePairing,
  runRegisteredFile,
  runScrollToWithTimeoutRecovery,
  stageExtensionDirectory,
  stageServerResources,
  startServerOwnedLaunch,
  stopServerOwnedLaunch,
  waitForBridgeEndpoint,
} from './live-e2e-helpers.mjs';
import { buildRestorationSource } from '../extension/ws-interceptor.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extensionId = 'fljmlgmegdhccacggimenpjgpghifmoh';
// These logs and the runtime registry exist before the first awaited setup
// operation. The same cleanup path is used by normal completion, setup errors,
// and the watchdog, so a partially initialized run cannot strand children.
const serverLog = new BoundedLog(LOG_LIMIT_BYTES);
const chromeLog = new BoundedLog(LOG_LIMIT_BYTES);
const runtime = createChildRegistry({ graceMs: 1000 });
let temp = null;
let tempPolicy = null;
let remoteConfig = null;
let watchdog = null;
let cleanupPromise = null;
let pairingTokenForRedaction = null;
const redactLiveOutput = (value) => redactLivePairingText(
  value,
  pairingTokenForRedaction,
  remoteConfig?.credential ?? null,
);
// The launcher's exitTimeoutMs includes its TERM grace. Add one grace-sized
// MCP transport margin so the client does not time out before actual-exit
// cleanup can return; the watchdog backstop remains independently bounded.
const MANAGED_STOP_TIMEOUT_MS = DEFAULT_LAUNCH_EXIT_TIMEOUT_MS + DEFAULT_LAUNCH_TERM_GRACE_MS;
const coverageRunId = process.env.HERMES_LIVE_E2E_RUN_ID || randomUUID();
const coverageReportPath = path.resolve(process.env.HERMES_LIVE_E2E_COVERAGE_REPORT || path.join(
  tmpdir(),
  `hermes-browser-live-coverage-${process.pid}-${coverageRunId}.json`,
));
const coverageRecorder = createCoverageRecorder({ runId: coverageRunId, reportPath: coverageReportPath });
let runOutcome = 'failed';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const callRemoteCdp = (method, params = {}) => {
  if (!remoteConfig) throw new Error('The ephemeral authenticated CDP remoteConfig is not ready.');
  return callBrowserCdp(method, params, { remoteConfig: () => remoteConfig, env: {} });
};
const fetchRemoteCdp = async (pathname, options = {}) => {
  if (!remoteConfig) throw new Error('The ephemeral authenticated CDP remoteConfig is not ready.');
  const { sec13, ...requestOptions } = options;
  const method = String(requestOptions.method ?? 'GET').toUpperCase();
  if (sec13) {
    await assertLiveCallConfirmed(sec13.tool, sec13.args);
  } else if (method !== 'GET') {
    // Direct broker writes fail closed just like public tool writes. The
    // caller must name the public policy and supply its confirmed arguments.
    throw new Error('Direct CDP broker writes require an explicit SEC-13 confirmation policy.');
  }
  // Proof is public and must be verified before any credential header is sent.
  await assertCdpBrokerProof(remoteConfig.endpoint, { timeoutMs: 5000, signal: requestOptions.signal });
  return fetch(`${remoteConfig.endpoint}${pathname}`, {
    ...requestOptions,
    headers: { ...requestOptions.headers, ...cdpAuthHeaders(remoteConfig.credential) },
    signal: requestOptions.signal ?? AbortSignal.timeout(5000),
  });
};
const grantPermission = async (origin, permission, { confirm = false } = {}) => {
  const confirmation = { origin, permission, setting: 'grant', confirm };
  // Keep the direct-CDP proof, but apply the public tool's SEC-13 gate before
  // the write. CDP has no confirm field, so it is deliberately not forwarded.
  await assertLiveCallConfirmed('browser_set_permission', confirmation);
  const result = await callRemoteCdp('Browser.setPermission', { origin, permission: { name: permission }, setting: 'granted' });
  return { ok: true, origin, permission, setting: 'grant', result: result?.result ?? 'granted' };
};
const clearPermission = async (origin, permission, { confirm = false } = {}) => {
  const confirmation = { origin, permission, confirm };
  await assertLiveCallConfirmed('browser_clear_permissions', confirmation);
  await callRemoteCdp('Browser.setPermission', { origin, permission: { name: permission }, setting: 'prompt' });
  return { ok: true, origin, permission, cleared: true };
};

async function cleanup() {
  if (cleanupPromise) return cleanupPromise;
  cleanupPromise = (async () => {
    watchdog?.cancel();
    const { errors } = await runtime.close();
    for (const error of errors) console.error(`Cleanup error: ${redactLiveOutput(error.message)}`);
    // A stopped:false result, a live child, or any other registry failure is
    // not a clean cleanup, even when the test body itself completed.
    if (errors.length > 0 && !watchdog?.fired) process.exitCode = 1;
    if (temp && tempPolicy) {
      try {
        await cleanupOwnedTempDir(temp, tempPolicy);
      } catch (error) {
        console.error(`Cleanup warning: could not remove owned temp directory ${temp}: ${redactLiveOutput(error.message)}`);
        if (!watchdog?.fired) process.exitCode = 1;
      }
    }
    if (runOutcome === 'completed' && Number.isInteger(process.exitCode) && process.exitCode !== 0) {
      runOutcome = 'failed';
    }
    // The report is written only after browser/server/temp cleanup, so cleanup
    // calls are included and a completed report never hides a cleanup failure.
    try {
      coverageRecorder.write(runOutcome);
      console.log(`COVERAGE_REPORT=${coverageReportPath}`);
    } catch (error) {
      console.error(`Cleanup error: could not write runtime coverage report: ${redactLiveOutput(error.message)}`);
      if (!watchdog?.fired) process.exitCode = 1;
    }
  })();
  return cleanupPromise;
}

const watchdogMs = resolveWatchdogMs(process.env.HERMES_LIVE_E2E_WATCHDOG_MS);
watchdog = createWatchdog({
  timeoutMs: watchdogMs,
  onTimeout: () => {
    runOutcome = 'watchdog';
    console.error(`FAIL live E2E watchdog: run exceeded ${watchdogMs}ms without completing.`);
    console.error(`Server log tail (truncated=${serverLog.truncated}, droppedBytes=${serverLog.bytesDropped}):\n${redactLiveOutput(serverLog.tail(4000))}`);
    console.error(`Chrome log tail (truncated=${chromeLog.truncated}, droppedBytes=${chromeLog.bytesDropped}):\n${redactLiveOutput(chromeLog.tail(4000))}`);
    // cleanup() first asks the server to stop its managed launch and requires
    // an actually stopped result, then kills and awaits the server process
    // group. BrowserLauncher's detached:false keeps server-owned Chrome in
    // that group; any in-process onSpawn registration is non-detached too.
    const backstop = setTimeout(() => process.exit(WATCHDOG_EXIT_CODE), 10000);
    return cleanup().finally(() => {
      clearTimeout(backstop);
      process.exitCode = WATCHDOG_EXIT_CODE;
      process.exit(WATCHDOG_EXIT_CODE);
    });
  },
});

try {
  tempPolicy = resolveTempDirPolicy(process.env);
  temp = await makeOwnedTempDir(tempPolicy);
  const siteDir = path.join(temp, 'site');
  const profileDir = path.join(temp, '.config/google-chrome');

  mkdirSync(siteDir, { recursive: true });
  mkdirSync(profileDir, { recursive: true });

  // Stage an exact synthetic resource root, but deliberately do not stage the
  // extension yet. The server artifact and all cwd/TMPDIR/REA defaults therefore
  // stay inside the owned temp root without modifying shipped files.
  const { resourceRoot, serverPath } = stageServerResources({ sourceRoot: root, destinationRoot: temp });
  let bridgePort = null;
  let bridgeEndpoint = null;

  // These in-process consumers bind their actual servers directly to port 0;
  // no numeric probe is released before a consumer binds.
  const siteServer = createServer(createSiteHandler(siteDir));
  const siteReservation = await reservePort(null, { server: siteServer });
  const sitePort = siteReservation.port;
  runtime.trackCleanup(() => siteReservation.close());
  const crossServer = createServer(createSiteHandler(siteDir));
  const crossReservation = await reservePort(null, { server: crossServer });
  const crossPort = crossReservation.port;
  runtime.trackCleanup(() => crossReservation.close());
  const wsHttpServer = createServer();
  const wsServer = new WebSocketServer({ server: wsHttpServer, maxPayload: 9 * 1024 * 1024 });
  const wsReservation = await reservePort(null, { server: wsHttpServer });
  const wsPort = wsReservation.port;
  runtime.trackCleanup(() => closeWebSocketServer(wsServer, wsReservation));
  const headless = process.argv.includes('--headless');

writeFileSync(path.join(siteDir, 'live.html'), `<!doctype html>
<html lang="fr">
<head><meta charset="utf-8"><title>Hermes live test</title></head>
<body>
  <h1>Hermes live test</h1>
  <label>Name <input id="name" name="name" autocomplete="off"></label>
  <label>Email <input id="email" name="email" type="email" autocomplete="off"></label>
  <button id="submit" type="button">Send</button>
  <div id="result">idle</div>
  <script>
    document.getElementById('submit').addEventListener('click', () => {
      document.getElementById('result').textContent = 'ok:' +
        document.getElementById('name').value + ':' +
        document.getElementById('email').value;
    });
  </script>
</body>
</html>
`);

const SW_SOURCE = `const VERSION = '1';
self.addEventListener('install', () => {});
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('message', (event) => { if (event.data?.type === 'SKIP_WAITING') self.skipWaiting(); });
self.addEventListener('fetch', (event) => {
  if (new URL(event.request.url).pathname === '/sw-cache') {
    event.respondWith(new Response('sw-ok', { headers: { 'content-type': 'text/plain' } }));
  }
});
`;
const SW_V2_SOURCE = `const VERSION = '2';
self.addEventListener('install', () => {});
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('message', (event) => { if (event.data?.type === 'SKIP_WAITING') self.skipWaiting(); });
self.addEventListener('fetch', (event) => {
  if (new URL(event.request.url).pathname === '/sw-cache') {
    event.respondWith(new Response('sw-ok-v2', { headers: { 'content-type': 'text/plain' } }));
  }
});
`;
writeFileSync(path.join(siteDir, 'sw.js'), SW_SOURCE);

writeFileSync(path.join(siteDir, 'second.html'), `<!doctype html>
<html lang="fr">
<head><meta charset="utf-8"><title>Hermes second page</title></head>
<body><h1>Second page</h1><div id="second-result">second</div></body>
</html>
`);

writeFileSync(path.join(siteDir, 'upload.html'), `<!doctype html>
<html lang="fr">
<head><meta charset="utf-8"><title>Hermes upload test</title></head>
<body>
<h1>Upload test</h1>
<label>Upload <input id="upload" type="file" multiple></label>
<div id="upload-result">no file</div>
<script>
  document.getElementById('upload').addEventListener('change', (event) => {
    const files = Array.from(event.target.files ?? []);
    document.getElementById('upload-result').textContent = files.map((file) => \`\${file.name}:\${file.size}\`).join(',') || 'no file';
  });
</script>
</body>
</html>
`);

const uploadFile = path.join(temp, 'fixture-upload.txt');
writeFileSync(uploadFile, 'fixture upload content\n');
const uploadFile2 = path.join(temp, 'fixture-upload-2.txt');
writeFileSync(uploadFile2, 'second fixture upload\n');

writeFileSync(path.join(siteDir, 'page2.html'), `<!doctype html>
<html lang="fr">
<head><meta charset="utf-8"><title>Hermes page 2</title></head>
<body><h1>Page 2</h1><div id="page-result">page2</div></body>
</html>
`);

writeFileSync(path.join(siteDir, 'page3.html'), `<!doctype html>
<html lang="fr">
<head><meta charset="utf-8"><title>Hermes page 3</title></head>
<body><h1>Page 3</h1><div id="page-result">page3</div></body>
</html>
`);

writeFileSync(path.join(siteDir, 'frame.html'), `<!doctype html>
<html lang="fr">
<head><meta charset="utf-8"><title>Hermes frame</title></head>
<body>
<h1>Frame</h1>
<label>Frame name <input id="frame-name"></label>
<label>Fruit <select id="frame-select"><option value="apple">Apple</option><option value="banana">Banana</option></select></label>
<label><input id="frame-check" type="checkbox"> Agree</label>
<button id="frame-btn">Submit frame</button>
<div id="frame-result">idle</div>
<script>
  document.getElementById('frame-btn').addEventListener('click', () => {
    document.getElementById('frame-result').textContent = \`\${document.getElementById('frame-name').value}|\${document.getElementById('frame-select').value}|\${document.getElementById('frame-check').checked}\`;
  });
</script>
</body>
</html>
`);

writeFileSync(path.join(siteDir, 'frame-cross.html'), `<!doctype html>
<html lang="fr">
<head><meta charset="utf-8"><title>Hermes cross frame</title></head>
<body>
<h1>Cross frame</h1>
<label>Cross name <input id="frame-name"></label>
<label>Fruit <select id="frame-select"><option value="apple">Apple</option><option value="banana">Banana</option></select></label>
<label><input id="frame-check" type="checkbox"> Agree</label>
<button id="frame-btn">Submit cross frame</button>
<div id="frame-result">idle</div>
<script>
  document.getElementById('frame-btn').addEventListener('click', () => {
    document.getElementById('frame-result').textContent = \`\${document.getElementById('frame-name').value}|\${document.getElementById('frame-select').value}|\${document.getElementById('frame-check').checked}\`;
  });
</script>
</body>
</html>
`);

writeFileSync(path.join(siteDir, 'app.js'), "window.appMarker = 'external-bundle';\n//# sourceMappingURL=/app.js.map\n");
writeFileSync(path.join(siteDir, 'app.js.map'), '{"version":3,"sources":["app.js"],"sourcesContent":["window.appMarker = \'external-bundle\';\\n"],"names":[]}\n');

writeFileSync(path.join(siteDir, 'perf-resource.txt'), 'ok\n');
const lateImage = new PNG({ width: 400, height: 200 });
lateImage.data.fill(0xff);
writeFileSync(path.join(siteDir, 'late.png'), PNG.sync.write(lateImage));
writeFileSync(path.join(siteDir, 'performance.html'), `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Hermes performance</title></head>
<body>
  <h1 id="lcp-text" style="font-size:56px;max-width:900px">Hermes real browser Core Web Vitals fixture</h1>
  <img id="late-image" src="/late.png" alt="" style="display:block">
  <div id="shift-target" style="height:80px;width:320px;background:#cde">Layout shift target</div>
  <div id="shift-status">waiting-for-shift</div>
  <button id="inp-button" type="button">Generate a long interaction</button>
  <div id="inp-status">waiting-for-input</div>
  <div id="resource-status">waiting-for-resources</div>
  <script>
    performance.setResourceTimingBufferSize(1000);
    const pad = 'x'.repeat(600);
    const requests = [];
    for (let index = 0; index < 200; index += 1) {
      requests.push(fetch('/perf-resource.txt?index=' + index + '&pad=' + pad).then((response) => response.text()));
    }
    Promise.all(requests).then(() => {
      document.getElementById('resource-status').textContent = 'resources:' + requests.length;
    }).catch((error) => {
      document.getElementById('resource-status').textContent = 'resource-error:' + String(error);
    });
    document.getElementById('late-image').addEventListener('load', () => {
      requestAnimationFrame(() => requestAnimationFrame(() => {
        document.getElementById('shift-status').textContent = 'shifted';
      }));
    });
    document.getElementById('inp-button').addEventListener('click', () => {
      const started = performance.now();
      while (performance.now() - started < 120) {}
      document.getElementById('inp-status').textContent = 'inp:done';
    });
  </script>
</body>
</html>
`);

writeFileSync(path.join(siteDir, 'visual.html'), readFileSync(path.join(root, 'scripts/fixtures/visual.html'), 'utf8'));

writeFileSync(path.join(siteDir, 'comprehensive.html'), `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<title>Hermes comprehensive</title>
<style>
  body { font-family: sans-serif; margin: 20px; }
  #tall { height: 3000px; background: #eee; }
  #hover-menu { display: none; position: absolute; background: white; border: 1px solid #333; padding: 8px; }
  #drag-box { width: 120px; height: 60px; background: #4af; color: white; display: flex; align-items: center; justify-content: center; }
  #drop-zone { width: 220px; height: 100px; border: 2px dashed #333; margin-top: 20px; }
  #temp { display: none; }
  #wait-text { opacity: 0; }
  #lazy { display: none; }
  #click-result, #drag-result, #form-result, #dialog-result, #network-result, #console-result { margin: 8px; padding: 8px; border: 1px solid #999; }
  iframe { width: 340px; height: 220px; border: 1px solid #999; }
</style>
</head>
<body>
<h1>Comprehensive</h1>
<div id="click-result">idle</div>
<button id="click-btn">Click me</button>
<button id="double-btn">Double</button>
<button id="right-btn">Right</button>
<button id="mod-btn">Modifier</button>
<div id="hover-target" tabindex="0">Hover me</div>
<div id="hover-menu"><button id="hover-item">Menu item</button></div>
<div id="drag-stage" style="height: 100px; margin-top: 100px; position: relative;"><div id="drag-box" tabindex="0">Drag me</div></div>
<div id="drop-zone" tabindex="0">Drop zone</div>
<div id="drag-result">idle</div>
<div id="tall">tall</div>
<div id="scroll-target" tabindex="0">Scroll target</div>
<div id="lazy">lazy ready</div>
<div id="wait-text">waiting</div>
<div id="temp" tabindex="0">temporary</div>
<button id="show-temp">Show temp</button>
<button id="alert-btn">Alert</button>
<button id="confirm-btn">Confirm</button>
<button id="prompt-btn">Prompt</button>
<div id="dialog-result">idle</div>
<a id="download-link" href="/download.txt" download>Download</a>
<a id="slow-download-link" href="/download-slow.txt" download>Slow download</a>
<button id="fetch-btn">Fetch</button>
<button id="post-btn">Post</button>
<button id="console-btn">Console</button>
<div id="network-result">idle</div>
<div id="console-result">idle</div>
<a id="nav-page2" href="/page2.html">Page 2</a>
<a id="nav-page3" href="/page3.html">Page 3</a>
<button id="slow-btn">Go slow</button>
<form id="form">
  <label>Name <input id="form-name"></label>
  <label>Email <input id="form-email" type="email"></label>
  <label>Fruit <select id="form-select"><option value="apple">Apple</option><option value="banana">Banana</option></select></label>
  <label><input id="form-check" type="checkbox"> Agree</label>
  <button id="form-submit" type="submit">Submit form</button>
</form>
<div id="form-result">idle</div>
<iframe id="frame-same" src="/frame.html" title="same"></iframe>
<iframe id="frame-cross" src="http://127.0.0.1:${crossPort}/frame-cross.html" title="cross"></iframe>
<script src="/app.js"></script>
<script>
  const \$ = (id) => document.getElementById(id);
  const set = (id, value) => { \$(id).textContent = value; };
  \$('click-btn').addEventListener('click', () => set('click-result', 'click'));
  \$('double-btn').addEventListener('dblclick', () => set('click-result', 'double'));
  \$('right-btn').addEventListener('contextmenu', (event) => { event.preventDefault(); set('click-result', 'right'); });
  \$('mod-btn').addEventListener('keydown', (event) => { if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === 'm') set('click-result', 'modifier'); });
  \$('hover-target').addEventListener('mouseenter', () => { \$('hover-menu').style.display = 'block'; });
  \$('hover-item').addEventListener('click', () => { $('hover-menu').style.display = 'none'; set('click-result', 'hover-item'); });
  let dragOffset = null;
  \$('drag-box').addEventListener('mousedown', (event) => {
    const boxRect = \$('drag-box').getBoundingClientRect();
    dragOffset = { x: event.clientX - boxRect.left, y: event.clientY - boxRect.top };
    document.body.addEventListener('mousemove', onMove);
    document.body.addEventListener('mouseup', onUp);
  });
  function onMove(event) {
    if (!dragOffset) return;
    const box = \$('drag-box');
    box.style.position = 'fixed';
    box.style.left = \`\${event.clientX - dragOffset.x}px\`;
    box.style.top = \`\${event.clientY - dragOffset.y}px\`;
  }
  function onUp(event) {
    dragOffset = null;
    document.body.removeEventListener('mousemove', onMove);
    document.body.removeEventListener('mouseup', onUp);
    const box = \$('drag-box').getBoundingClientRect();
    const zone = \$('drop-zone').getBoundingClientRect();
    if (event.clientX >= zone.left && event.clientX <= zone.right && event.clientY >= zone.top && event.clientY <= zone.bottom) set('drag-result', 'dropped');
    else set('drag-result', 'miss');
  }
  \$('show-temp').addEventListener('click', () => { \$('temp').style.display = 'block'; });
  \$('alert-btn').addEventListener('click', () => { setTimeout(() => { alert('alert message'); set('dialog-result', 'alert'); }, 50); });
  \$('confirm-btn').addEventListener('click', () => { setTimeout(() => { set('dialog-result', confirm('confirm message') ? 'confirmed' : 'cancelled'); }, 50); });
  \$('prompt-btn').addEventListener('click', () => { setTimeout(() => { const value = prompt('prompt message', 'default'); set('dialog-result', value === null ? 'cancelled' : 'prompt:' + value); }, 50); });
  \$('fetch-btn').addEventListener('click', async () => {
    try {
      const response = await fetch('/api/json');
      set('network-result', \`json:\${JSON.stringify(await response.json())}\`);
    } catch (error) { set('network-result', \`error:\${error.message}\`); }
  });
  \$('post-btn').addEventListener('click', async () => {
    try {
      const response = await fetch('/api/echo', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hello: 'hermes' }) });
      set('network-result', \`echo:\${JSON.stringify(await response.json())}\`);
    } catch (error) { set('network-result', \`error:\${error.message}\`); }
  });
  \$('console-btn').addEventListener('click', () => {
    console.log('console log hermes');
    console.warn('console warn hermes');
    console.error('console error hermes');
    set('console-result', 'logged');
  });
  \$('slow-btn').addEventListener('click', () => { location.href = '/slow?ms=3000'; });
  \$('form').addEventListener('submit', (event) => {
    event.preventDefault();
    set('form-result', \`\${ \$('form-name').value }|\${ \$('form-email').value }|\${ \$('form-select').value }|\${ \$('form-check').checked }\`);
  });
  setTimeout(() => { \$('lazy').style.display = 'block'; \$('wait-text').style.opacity = '1'; }, 500);
</script>
</body>
</html>
`);

function createSiteHandler(rootDir) {
  return async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    try {
      if (url.pathname === '/slow') {
        const ms = Number(url.searchParams.get('ms') ?? 3000);
        await sleep(ms);
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end('<h1>slow done</h1>');
        return;
      }
      if (url.pathname === '/download.txt') {
        response.writeHead(200, {
          'content-type': 'text/plain; charset=utf-8',
          'content-disposition': 'attachment; filename="download.txt"',
        });
        response.end('download body\n');
        return;
      }
      if (url.pathname === '/download-slow.txt') {
        const chunk = Buffer.alloc(64 * 1024, 0x61);
        const count = 40;
        response.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-disposition': 'attachment; filename="download-slow.txt"',
          'content-length': String(chunk.length * count),
        });
        void (async () => {
          for (let index = 0; index < count; index += 1) {
            if (response.destroyed) break;
            response.write(chunk);
            await sleep(120);
          }
          response.end();
        })();
        return;
      }
      if (url.pathname === '/late.png') {
        await sleep(1000);
        response.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
        response.end(await readFile(path.join(rootDir, 'late.png')));
        return;
      }
      if (url.pathname === '/api/json') {
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ ok: true, message: 'json ok' }));
        return;
      }
      if (url.pathname === '/api/echo') {
        let body;
        try {
          body = await readBoundedBody(request, { limitBytes: ECHO_BODY_LIMIT_BYTES });
        } catch (error) {
          if (error?.code !== 'ERR_BODY_TOO_LARGE') throw error;
          response.writeHead(413, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
          response.end('request body too large');
          return;
        }
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ received: body.toString('utf8') }));
        return;
      }
      const relative = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'live.html';
      const file = path.join(rootDir, relative);
      if (!file.startsWith(rootDir + path.sep) && file !== path.join(rootDir, 'live.html')) {
        response.writeHead(403);
        response.end('forbidden');
        return;
      }
      const data = await readFile(file);
      const type = file.endsWith('.html')
        ? 'text/html; charset=utf-8'
        : file.endsWith('.js')
          ? 'text/javascript'
          : file.endsWith('.css')
            ? 'text/css'
            : file.endsWith('.json')
              ? 'application/json'
              : 'text/plain';
      response.writeHead(200, { 'content-type': type });
      response.end(data);
    } catch {
      if (!response.headersSent) {
        response.writeHead(404);
        response.end('not found');
      } else {
        response.end();
      }
    }
  };
}

// Server-side evidence log: proves real sockets really traversed the network
// stack (used by the REL-11 restoration proofs; the extension cannot fake it).
// REL-13: bounded to 1 MiB (oldest entries dropped) with truncation metadata.
const wsServerLog = new BoundedEvents({
  byteLimit: LOG_LIMIT_BYTES,
  oversizePolicy: 'drop',
  serializationPolicy: 'drop',
});
wsServer.on('connection', (socket) => {
  wsServerLog.push({ event: 'connection', at: new Date().toISOString() });
  socket.on('message', (data) => {
    wsServerLog.push({ event: 'message', data: String(data), at: new Date().toISOString() });
    socket.send(`echo:${data}`);
  });
});
writeFileSync(path.join(siteDir, 'ws.html'), `<!doctype html>
<meta charset="utf-8">
<title>WS interception</title>
<div id="status">idle</div>
<script>
  const status = document.getElementById('status');
  try {
    const socket = new WebSocket('ws://127.0.0.1:${wsPort}/ws');
    socket.onopen = () => { status.textContent = 'open'; socket.send('hello-from-page'); };
    socket.onmessage = (event) => { status.textContent += \` message:\${event.data}\`; };
    socket.onclose = (event) => { status.textContent += \` closed:\${event.code}\`; };
    socket.onerror = () => { status.textContent += ' error'; };
  } catch (error) {
    status.textContent = \`blocked:\${error.message}\`;
  }
</script>`);
// No-auto-socket fixture for the REL-11 no-navigation restoration proofs.
// It saves the PRE-INSTALL native constructor and a load token at parse time;
// sockets are only opened on explicit request via window.__openEcho.
writeFileSync(path.join(siteDir, 'ws-manual.html'), `<!doctype html>
<meta charset="utf-8">
<title>WS manual fixture</title>
<div id="status">idle</div>
<script>
  window.__nativeWS = window.WebSocket;
  window.__loadToken = Math.random().toString(36).slice(2) + ':' + Date.now().toString(36);
  window.__openEcho = (message) => new Promise((resolve) => {
    const out = { opened: false, echo: null, error: null };
    let socket;
    try {
      socket = new WebSocket('ws://127.0.0.1:${wsPort}/ws');
    } catch (error) {
      resolve({ opened: false, echo: null, error: String(error && error.message ? error.message : error) });
      return;
    }
    const timer = setTimeout(() => resolve(out), 5000);
    socket.onopen = () => { out.opened = true; socket.send(message); };
    socket.onmessage = (event) => {
      out.echo = String(event.data);
      clearTimeout(timer);
      try { socket.close(); } catch {}
      resolve(out);
    };
    socket.onerror = () => { out.error = 'socket-error'; clearTimeout(timer); resolve(out); };
  });
</script>`);

const token = randomBytes(32).toString('hex');
pairingTokenForRedaction = token;
const tokenFile = path.join(temp, 'bridge-token');
writeFileSync(tokenFile, token, { mode: 0o600 });
const serverEnv = { ...process.env };
for (const key of Object.keys(serverEnv)) {
  if (key.startsWith('HERMES_BROWSER_')) delete serverEnv[key];
}
delete serverEnv.CHROME_EXTRA_ARGS;
delete serverEnv.REA_CLI;
Object.assign(serverEnv, {
  HOME: temp,
  // Keep parent-owned launch/REA temporary artifacts inside the same explicit
  // synthetic root instead of falling back to the real OS temp directory.
  TMPDIR: temp,
  HERMES_BROWSER_TOKEN_FILE: tokenFile,
  HERMES_BROWSER_PORT: '0',
  HERMES_BROWSER_EXTENSION_ID: extensionId,
  HERMES_BROWSER_INPUT_ROOT: temp,
  HERMES_BROWSER_OUTPUT_ROOT: temp,
  HERMES_BROWSER_STATE_DIR: path.join(temp, 'state'),
  HERMES_BROWSER_STATE_KEY: randomBytes(32).toString('base64'),
  HERMES_BROWSER_AUDIT_DIR: path.join(temp, 'audit'),
});

// Spawn the exact staged artifact with port 0. There is no external Chrome
// launch, numeric bridge probe, released reservation, or ambient remote
// credential fallback. The server remains the sole owner of its actual port.
const server = spawn(process.execPath, [serverPath], {
  cwd: resourceRoot,
  env: serverEnv,
  stdio: ['pipe', 'pipe', 'pipe'],
  detached: true,
});
runtime.trackChild(server, { detached: true, awaitGroup: true });
// BrowserLauncher and its onSpawn hook live inside this server process. The
// server-local createLaunchSupervision(registry).onSpawn adapter registers
// Chrome as { detached:false, awaitGroup:false }; the parent must not
// manufacture a ChildProcess from status.pid. With the
// launcher's detached:false contract, this awaited server group is the outer
// launch-in-progress backstop for both processes.

// REL-13: bounded to 1 MiB via serverLog (declared above with the watchdog).
server.stderr.setEncoding('utf8');
server.stderr.on('data', (chunk) => {
  serverLog.append(chunk);
});
const actualBridge = await waitForBridgeEndpoint(server, { timeoutMs: 20000 });
bridgePort = actualBridge.port;
bridgeEndpoint = actualBridge.endpoint;
// Loading the extension happens only now, after its synthetic copy contains
// the actual simultaneously bound bridge port.
stageExtensionDirectory({ sourceRoot: root, destinationRoot: resourceRoot, port: bridgePort });

const requests = createRequestTracker({
  label: 'MCP',
  onCancel: (id) => {
    if (!server.stdin?.writable) return;
    // Standard MCP cancellation reaches the server handler's context.signal,
    // which the cancellation owner forwards to BrowserLauncher.start().
    const notification = {
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: id },
    };
    server.stdin.write(`${JSON.stringify(notification)}\n`, () => {});
  },
});
let managedLaunchCleanupRequired = false;
let managedLaunchController = null;
runtime.trackCleanup(async () => {
  // Cancel readiness/launch first only when a start still needs cleanup, then
  // join an explicit actual-exit-aware stop. The server group remains the outer
  // backstop if either step fails. A confirmed idle checkpoint is a no-op.
  const result = await cleanupServerOwnedLaunch({
    required: managedLaunchCleanupRequired,
    controller: managedLaunchController,
    reason: new Error('Live E2E cleanup cancelled browser launch.'),
    callTool: async (name, args) => {
      if (!server.stdin?.writable) {
        throw new Error('Managed browser cleanup could not request launcher.stop().');
      }
      // Graceful stop precedes request rejection and process-group escalation.
      // stopped:false and transport failures remain visible as cleanup errors;
      // no status or credential material is logged by this path.
      const response = await request('tools/call', { name, arguments: args }, MANAGED_STOP_TIMEOUT_MS);
      if (response?.isError) throw new Error('browser_launch stop returned an MCP error.');
      return parseMcpToolResult(response);
    },
  });
  managedLaunchCleanupRequired = false;
  return result;
});
runtime.trackCleanup(() => requests.rejectAll(new Error('MCP cleanup settled pending requests')));
// stdoutBuffer is protocol framing, not a diagnostic history. Its bound is
// byte-based and deliberately above the legitimate 8 MiB bridge frame size;
// complete lines are consumed before the incomplete suffix is checked.
const stdoutBuffer = new BoundedLineBuffer({
  maxBytes: STDOUT_BUFFER_LIMIT_BYTES,
  onLine: (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (message.id === undefined) return;
    if (message.error) requests.reject(message.id, new Error(`MCP ${message.error.code}: ${message.error.message}`));
    else requests.resolve(message.id, message.result);
  },
  onOverflow: (error) => {
    serverLog.append(`${error.message}\n`);
    requests.rejectAll(error);
  },
});
server.stdout.on('data', (chunk) => stdoutBuffer.push(chunk));

server.on('exit', (code, signal) => {
  requests.rejectAll(new Error(`MCP server exited (${code}/${signal})`));
});

function request(method, params = {}, timeoutMs = 15000, signal = null) {
  const { id, promise } = requests.add(method, timeoutMs, signal);
  // An already-aborted signal settles locally during add(); never put that
  // unsent request on the wire or emit a cancellation for an unknown ID.
  if (!requests.pending.has(id)) return promise;
  const coverageCall = method === 'tools/call'
    ? coverageRecorder.start(params?.name, params?.arguments ?? {})
    : null;
  const tracked = promise.then(
    (result) => {
      if (coverageCall) coverageRecorder.finish(coverageCall, { result });
      return result;
    },
    (error) => {
      if (coverageCall) coverageRecorder.finish(coverageCall, { error });
      throw error;
    },
  );
  try {
    if (!server?.stdin?.writable) throw new Error(`MCP server is not writable for ${method}`);
    server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, (error) => {
      if (error) requests.reject(id, error);
    });
  } catch (error) {
    requests.reject(id, error);
  }
  return tracked;
}

async function callTool(name, args = {}, { signal = null, timeoutMs = 15000 } = {}) {
  await assertLiveCallConfirmed(name, args);
  if (name === 'browser_select_tab' && args.confirm !== true) {
    throw new Error('browser_select_tab requires confirm: true; refusing an unconfirmed attach.');
  }
  let result;
  try {
    result = await request('tools/call', { name, arguments: args }, timeoutMs, signal);
  } catch (error) {
    if (/Timed out waiting for MCP/.test(String(error?.message))) {
      if (!isTimeoutRetrySafeTool(name)) {
        throw new Error(`${error.message} (tool: ${name}; not retried because its outcome may be stateful)`);
      }
      // Follow the skill's recovery ladder: wait, verify the bridge/control plane, retry once.
      await sleep(2000);
      if (!(await bridgeHealthy(signal))) {
        throw new Error(`${error.message} (tool: ${name})`);
      }
      await sleep(4000);
      if (!(await bridgeHealthy(signal))) {
        await sleep(8000);
        if (!(await bridgeHealthy(signal))) {
          throw new Error(`${error.message} (tool: ${name})`);
        }
      }
      try {
        result = await request('tools/call', { name, arguments: args }, 15000, signal);
      } catch (retryError) {
        if (/Timed out waiting for MCP/.test(String(retryError?.message))) {
          throw new Error(`${retryError.message} (tool: ${name})`);
        }
        throw retryError;
      }
    } else {
      throw error;
    }
  }
  if (result?.isError) {
    throw new Error(String(result.content?.[0]?.text ?? `MCP tool ${name} failed`));
  }
  const parsed = parseMcpToolResult(result);
  if (name === 'browser_select_tab') attachmentTracker.select(args.tab_id, { confirm: args.confirm });
  if (name === 'browser_tabs_detach' && args.dry_run !== true) attachmentTracker.detach(args.tab_id);
  return parsed;
}

async function callToolRaw(name, args = {}, { signal = null, timeoutMs = 15000 } = {}) {
  await assertLiveCallConfirmed(name, args);
  return request('tools/call', { name, arguments: args }, timeoutMs, signal);
}

const attachmentTracker = createTabAttachmentTracker();
async function selectTab(tabId) {
  return callTool('browser_select_tab', { tab_id: tabId, confirm: true });
}

// Initialize MCP before the managed launch so browser_launch and its lazy
// remoteConfig provider belong to this same server process.
await waitForBridge();
await request('initialize', {
  protocolVersion: '2025-03-26',
  capabilities: {},
  clientInfo: { name: 'hermes-live-e2e', version: '1.0.0' },
});
server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
managedLaunchCleanupRequired = true;
managedLaunchController = new AbortController();
const managedLaunch = await startServerOwnedLaunch({
  callTool,
  profileDir,
  headless,
  url: `http://127.0.0.1:${sitePort}/live.html`,
  timeoutMs: 20000,
  resolveConfig: resolveBrowserRemoteConfig,
  signal: managedLaunchController.signal,
});
remoteConfig = managedLaunch.remoteConfig;
const sandboxProof = process.env.HERMES_LIVE_CI_NO_SANDBOX === '1'
  ? { method: 'ci-no-sandbox', passed: true }
  : await proveChromeSandboxWithRetry({
      platform: process.platform,
      rootPid: managedLaunch.status.pid,
      timeoutMs: 20000,
      sandboxPageImpl: () => readLaunchedChromeSandboxPage(remoteConfig, {
        fetchImpl: fetch,
        WebSocketImpl: WebSocket,
      }),
    });

async function bridgeHealthy(signal = null) {
  try {
    const status = await request('tools/call', { name: 'browser_status', arguments: {} }, 5000, signal);
    const tabs = await request('tools/call', { name: 'browser_tabs', arguments: {} }, 5000, signal);
    return bridgeHasControl(status, tabs);
  } catch {
    return false;
  }
}

async function waitForBridge() {
  const deadline = Date.now() + 20000;
  let lastError = 'unknown';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${bridgeEndpoint}/healthz`);
      if (response.ok) return;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error.message;
    }
    await sleep(250);
  }
  throw new Error(`Bridge did not become ready (${lastError}).\n${serverLog.tail(3000)}`);
}

async function connectCdp(webSocketUrl) {
  if (!remoteConfig) throw new Error('CDP remoteConfig is not ready.');
  let socketUrl;
  try {
    const expected = new URL(remoteConfig.endpoint);
    const actual = new URL(webSocketUrl);
    const expectedProtocol = expected.protocol === 'https:' ? 'wss:' : 'ws:';
    if (actual.protocol !== expectedProtocol || actual.host !== expected.host
      || actual.username || actual.password || actual.search || actual.hash) {
      throw new Error('CDP socket must use the same authenticated loopback broker origin');
    }
    socketUrl = actual.toString();
  } catch (error) {
    throw error;
  }
  await assertCdpBrokerProof(remoteConfig.endpoint, { timeoutMs: 5000 });
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(socketUrl, [CDP_BROKER_PROTOCOL], { headers: cdpAuthHeaders(remoteConfig.credential) });
    const cdpRequests = createRequestTracker({ label: 'CDP', firstId: 1 });
    const events = new BoundedEvents({
      limit: CDP_EVENT_LIMIT,
      byteLimit: CDP_EVENT_BYTE_LIMIT,
      oversizePolicy: 'drop',
      serializationPolicy: 'drop',
    });
    let opened = false;
    let closed = false;
    let settled = false;
    let untrack = () => {};
    const rejectConnect = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const connectTimer = setTimeout(() => {
      if (opened || closed) return;
      closed = true;
      untrack();
      try { socket.terminate(); } catch {}
      rejectConnect(new Error('Timed out connecting to the authenticated CDP broker'));
    }, 15000);
    const close = () => {
      if (closed) return;
      closed = true;
      clearTimeout(connectTimer);
      cdpRequests.rejectAll(new Error('CDP session closed'));
      untrack();
      if (!opened) rejectConnect(new Error('CDP session closed before opening'));
      try { socket.close(); } catch { try { socket.terminate(); } catch {} }
    };
    untrack = runtime.trackCleanup(() => {
      if (!closed) {
        closed = true;
        clearTimeout(connectTimer);
        cdpRequests.rejectAll(new Error('CDP cleanup settled pending requests'));
        if (!opened) rejectConnect(new Error('CDP cleanup cancelled the connection'));
      }
      try { socket.terminate(); } catch {}
    });
    socket.once('open', () => {
      if (closed) return;
      if (socket.protocol !== CDP_BROKER_PROTOCOL) {
        closed = true;
        clearTimeout(connectTimer);
        untrack();
        rejectConnect(new Error(`CDP broker subprotocol mismatch (expected ${CDP_BROKER_PROTOCOL})`));
        try { socket.terminate(); } catch {}
        return;
      }
      opened = true;
      settled = true;
      clearTimeout(connectTimer);
      resolve({
        events,
        send(method, params = {}) {
          if (closed) return Promise.reject(new Error(`CDP session is closed for ${method}`));
          const { id, promise } = cdpRequests.add(method, 15000);
          try {
            socket.send(JSON.stringify({ id, method, params }), (error) => {
              if (error) cdpRequests.reject(id, error);
            });
          } catch (error) {
            cdpRequests.reject(id, error);
          }
          return promise;
        },
        close,
      });
    });
    socket.on('error', (error) => {
      cdpRequests.rejectAll(error);
      if (!opened && !closed) {
        closed = true;
        clearTimeout(connectTimer);
        untrack();
        rejectConnect(error);
        try { socket.terminate(); } catch {}
      }
    });
    socket.once('close', () => {
      if (!closed) {
        closed = true;
        clearTimeout(connectTimer);
        cdpRequests.rejectAll(new Error('CDP socket closed'));
        untrack();
        if (!opened) rejectConnect(new Error('CDP socket closed before opening'));
      }
    });
    socket.on('message', (data) => {
      let message;
      try {
        message = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (message.method) events.push(message);
      if (message.id === undefined) return;
      if (message.error) cdpRequests.reject(message.id, new Error(`CDP ${message.error.message} (code ${message.error.code ?? 'unknown'})`));
      else cdpRequests.resolve(message.id, message.result);
    });
  });
}

// --- REL-11 live-proof helpers ---------------------------------------------
// These drive an INDEPENDENT CDP client against the same synthetic Chrome the
// extension controls, so the live assertions can cross-check the extension's
// claims (trusted flags, cdp_request_id values, worker targets) against real
// browser-generated evidence instead of trusting the extension's say-so.

async function findPageTarget(urlIncludes, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let lastList = [];
  while (Date.now() < deadline) {
    try {
      const response = await fetchRemoteCdp('/json/list');
      if (response.ok) {
        lastList = await response.json();
        const match = lastList.find((target) => target.type === 'page' && String(target.url ?? '').includes(urlIncludes) && target.webSocketDebuggerUrl);
        if (match) return match;
      }
    } catch {
      // DevTools endpoint not ready yet; retry.
    }
    await sleep(200);
  }
  throw new Error(`No page target matching ${urlIncludes}. Targets: ${JSON.stringify(lastList.map((target) => ({ type: target.type, url: target.url }))).slice(0, 2000)}`);
}

async function connectBrowserCdp() {
  const response = await fetchRemoteCdp('/json/version');
  if (!response.ok) throw new Error(`browser /json/version returned HTTP ${response.status}`);
  const version = await response.json();
  if (typeof version.webSocketDebuggerUrl !== 'string') throw new Error('browser /json/version missed webSocketDebuggerUrl');
  return connectCdp(version.webSocketDebuggerUrl);
}

// Evaluates in the page target's DEFAULT (main-world) context, unlike
// browser_evaluate which runs in the extension's isolated world. This is
// required to observe the page's own window.WebSocket identity, which the
// interceptor wraps only in the main world.
async function evaluateDirect(cdpSession, expression) {
  const response = await cdpSession.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (response?.exceptionDetails) {
    throw new Error(`direct evaluate failed: ${response.exceptionDetails.exception?.description ?? response.exceptionDetails.text ?? 'unknown'}`.slice(0, 600));
  }
  return response?.result?.value;
}

async function waitForTrue(fn, timeoutMs, label, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? ` (last error: ${String(lastError.message ?? lastError).slice(0, 300)})` : ''}`);
}

async function openOptionsPage() {
  const deadline = Date.now() + 20000;
  const optionsUrl = `chrome-extension://${extensionId}/options.html`;
  let lastError = 'unknown';
  while (Date.now() < deadline) {
    try {
      const response = await fetchRemoteCdp(
        `/json/new?${encodeURIComponent(optionsUrl)}`,
        {
          method: 'PUT',
          sec13: { tool: 'browser_tabs_open', args: { url: optionsUrl, confirm: true } },
        },
      );
      if (response.ok) {
        const target = await response.json();
        if (target?.webSocketDebuggerUrl) return target;
        lastError = 'target without webSocketDebuggerUrl';
      } else {
        lastError = `HTTP ${response.status}`;
      }
    } catch (error) {
      lastError = error.message;
    }
    await sleep(250);
  }
  throw new Error(`Unable to open the extension options page (${lastError}).\n${chromeLog.tail(4000)}`);
}

async function evaluateWithRetry(cdp, expression, attempts = 20, predicate = () => true) {
  return evaluateCdpWithRetry(cdp, expression, {
    attempts,
    predicate,
    redact: redactLiveOutput,
  });
}

function pairingController(cdp, pairingToken = token) {
  return createLivePairingDomController({
    cdp,
    token: pairingToken,
    bridgePort,
    extensionId,
    credential: remoteConfig?.credential ?? null,
    evaluate: (expression, attempts = 20) => evaluateWithRetry(cdp, expression, attempts),
    send: (method, params) => cdp.send(method, params),
  });
}

async function readOptionsState(cdp) {
  return pairingController(cdp).readOptionsState();
}

async function submitPairing(cdp, pairingToken) {
  const state = await runLivePairing({
    controller: pairingController(cdp, pairingToken),
    timeoutMs: 30000,
    retryDelayMs: 500,
    now: Date.now,
    sleep,
  });
  return state !== null;
}

async function waitForConnected(cdp) {
  const deadline = Date.now() + 30000;
  let lastSetup;
  while (Date.now() < deadline) {
    lastSetup = await callTool('browser_setup', {});
    if (lastSetup.ready && lastSetup.extension?.detected && lastSetup.bridge?.connected) return lastSetup;
    await sleep(500);
  }
  const optionsState = await readOptionsState(cdp).catch(() => null);
  throw new Error(redactLiveOutput(
    `The extension did not connect or was not detected.\nLast setup: ${JSON.stringify(lastSetup)}\n` +
      `Options page: ${JSON.stringify(optionsState)}\n` +
      `Server log:\n${serverLog.tail(4000)}\nChrome log:\n${chromeLog.tail(4000)}`,
  ));
}

function tabList(result) {
  if (Array.isArray(result)) return result;
  if (Array.isArray(result?.tabs)) return result.tabs;
  if (Array.isArray(result?.edges)) return result.edges;
  return [];
}

function findTab(result, predicate) {
  const tabs = tabList(result);
  const match = tabs.find(predicate);
  assert.ok(match, `Tab not found. Result: ${JSON.stringify(result).slice(0, 3000)}`);
  return match;
}

async function main() {
  const optionsTarget = await openOptionsPage();
  const cdp = await connectCdp(optionsTarget.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');

  const ready = await evaluateWithRetry(
    cdp,
    "!!document.getElementById('token') && !!document.getElementById('pairing-form') ? 'ready' : 'not-ready'",
    20,
    (value) => value === 'ready',
  );
  assert.equal(ready, 'ready', 'The extension options page did not expose the pairing form.');

  await sleep(1500);

  assert.ok(await submitPairing(cdp, token), 'Pairing did not complete. Options page: ' + JSON.stringify(await readOptionsState(cdp).catch(() => null)));
  const setup = await waitForConnected(cdp);
  assert.equal(setup.pairing?.tokenConfigured, true, 'The bridge did not report a configured token.');

  const status = await callTool('browser_status', {});
  assert.equal(status.connected, true, 'The bridge is not connected.');

  const initialTabs = await callTool('browser_tabs', {});
  let liveTab = findTab(
    initialTabs,
    (tab) => typeof tab.url === 'string' && tab.url.includes(`${sitePort}/live.html`),
  );
  await callTool('browser_select_tab', { confirm: true, tab_id: liveTab.id });
  const selectedStatus = await callTool('browser_status', {});
  const liveAttachment = selectedStatus.attachedTabs?.find((tab) => tab.id === liveTab.id);
  assert.ok(liveAttachment, `The live tab is not attached after selection: ${JSON.stringify(selectedStatus)}`);
  assert.equal(liveAttachment.selected, true, 'The live tab is not the selected tab after selection.');

  const auditSecret = 'audit-live-secret-9f3c';
  const auditBeforeDry = await callTool('browser_audit_log', { action: 'status' });
  await callTool('browser_workflow', {
    tab_id: liveTab.id,
    dry_run: true,
    steps: [{ action: 'browser_press', params: { key: 'Enter', password: auditSecret } }],
  });
  const auditAfterDry = await callTool('browser_audit_log', { action: 'status' });
  assert.equal(auditAfterDry.records, auditBeforeDry.records, 'dry-run must not append an audit event.');
  const dryAuditList = await callTool('browser_audit_log', { action: 'list', limit: 100 });
  assert.equal((dryAuditList.entries ?? []).some((entry) => entry.tool === 'browser_workflow'), false, 'dry-run is not an operational audit event.');
  assert.ok(!JSON.stringify(dryAuditList.entries ?? []).includes(auditSecret), 'dry-run must not leak secrets into the audit log.');

  // This is a real workflow execution on the synthetic page. That page has no
  // form and its button is type=button, so Enter has no submission side effect.
  // Workflow and press remain their ratified automation/transient exceptions.
  const realAuditWorkflow = await callTool('browser_workflow', {
    tab_id: liveTab.id,
    steps: [{ action: 'browser_press', params: { key: 'Enter', password: auditSecret } }],
  });
  assert.equal(realAuditWorkflow.ok, true, `real audit workflow failed: ${JSON.stringify(realAuditWorkflow)}`);
  const auditList = await callTool('browser_audit_log', { action: 'list', limit: 100 });
  const auditEntries = auditList.entries ?? [];
  const auditEntry = auditEntries.find((entry) => entry.tool === 'browser_workflow');
  assert.ok(auditEntry, `Audit log should record the real workflow: ${JSON.stringify(auditList)}`);
  assert.equal(auditEntry.params.steps[0].params.password, '[REDACTED]');
  assert.ok(!JSON.stringify(auditEntries).includes(auditSecret), 'Audit log must redact live params.');
  const auditVerify = await callTool('browser_audit_log', { action: 'verify' });
  assert.equal(auditVerify.integrity_ok, true, 'Audit chain should verify.');
  const auditStatus = await callTool('browser_audit_log', { action: 'status' });
  assert.equal(auditStatus.enabled, true, 'Audit log should be enabled.');
  assert.ok(auditStatus.records >= 1, 'Audit log should have records.');
  console.log('PASS browser_audit_log skips dry-run and records redacted real workflow params with a valid hash chain');

  const batchDry = await callTool('browser_batch', {
    tab_id: liveTab.id,
    dry_run: true,
    steps: [
      { action: 'navigate', url: `http://127.0.0.1:${sitePort}/live.html` },
      { action: 'press', key: 'Escape' },
    ],
  });
  assert.equal(batchDry.dry_run, true);
  assert.equal(batchDry.planned.length, 2);
  assert.equal(batchDry.planned[0].action, 'navigate');
  const dryClose = await callTool('browser_tabs_close', { tab_id: liveTab.id, dry_run: true });
  assert.equal(dryClose.dry_run, true);
  assert.ok(dryClose.effects);
  const tabsAfterDryClose = await callTool('browser_tabs', {});
  assert.ok(tabsAfterDryClose.some((tab) => tab.id === liveTab.id), 'dry-run close must not close the tab');
  console.log('PASS browser_batch/browser_tabs_close dry-run plans without executing');

  const freshLive = await callTool('browser_tabs_open', {
    confirm: true,
    url: `http://127.0.0.1:${sitePort}/live.html`,
    focus: true,
  });
  const freshTabId = freshLive.id ?? freshLive.tab_id;
  assert.ok(freshTabId, 'browser_tabs_open did not return a fresh live tab id.');
  liveTab = { ...freshLive, id: freshTabId };
  await callTool('browser_select_tab', { confirm: true, tab_id: liveTab.id });
  const freshStatus = await callTool('browser_status', {});
  const freshAttachment = freshStatus.attachedTabs?.find((tab) => tab.id === liveTab.id);
  assert.ok(freshAttachment, `The fresh live tab is not attached: ${JSON.stringify(freshStatus)}`);
  assert.equal(freshAttachment.selected, true, 'The fresh live tab is not selected.');
  console.log('PASS browser_fill starts on a fresh tab after dry-run planning');

  const snapshot = await callTool('browser_snapshot', { tab_id: liveTab.id });
  const elements = snapshot.elements ?? [];
  const LABELS = { name: 'Name', email: 'Email', submit: 'Send', upload: 'Upload' };
  const refFor = (id) => {
    const element = elements.find(
      (candidate) =>
        candidate.attributes?.id === id ||
        candidate.id === id ||
        candidate.name === id ||
        candidate.attributes?.name === id ||
        candidate.label === LABELS[id],
    );
    assert.ok(element, `No control ref for #${id}. Snapshot: ${JSON.stringify(snapshot).slice(0, 4000)}`);
    return element.ref;
  };

  const nameRef = refFor('name');
  const emailRef = refFor('email');
  const submitRef = refFor('submit');

  await callTool('browser_fill', { tab_id: liveTab.id, ref: nameRef, text: 'alice' });
  await callTool('browser_fill', { tab_id: liveTab.id, ref: emailRef, text: 'alice@example.com' });

  const valuesEvaluation = await callTool('browser_evaluate', {
    tab_id: liveTab.id,
    script: "JSON.stringify({ name: document.getElementById('name').value, email: document.getElementById('email').value })",
  });
  const values = valuesEvaluation?.result ?? valuesEvaluation;
  const parsedValues = typeof values === 'string' ? JSON.parse(values) : values;
  assert.equal(parsedValues.name, 'alice', 'The name value did not persist in the DOM.');
  assert.equal(parsedValues.email, 'alice@example.com', 'The email value did not persist in the DOM.');

  await callTool('browser_click', { tab_id: liveTab.id, ref: submitRef });
  const resultEvaluation = await callTool('browser_evaluate', {
    tab_id: liveTab.id,
    script: "document.getElementById('result').textContent",
  });
  const resultText = resultEvaluation?.result ?? resultEvaluation;
  assert.equal(
    String(resultText),
    'ok:alice:alice@example.com',
    `The page did not report the expected submission: ${resultText}`,
  );

  const secondPage = await callTool('browser_tabs_open', { confirm: true, url: `http://127.0.0.1:${sitePort}/second.html` });
  const secondPageId = secondPage.id ?? secondPage.tab_id;
  assert.ok(secondPageId, 'browser_tabs_open did not return the second page id.');
  await selectTab(secondPageId);
  const tabsAfter = await callTool('browser_tabs', {});
  findTab(tabsAfter, (tab) => typeof tab.url === 'string' && tab.url.includes(`${sitePort}/second.html`));

  const optionsStatus = redactLiveOutput(await evaluateWithRetry(
    cdp,
    "document.getElementById('bridge-status')?.textContent ?? ''",
  ));
  assert.match(
    String(optionsStatus),
    /connected/i,
    `The extension options page did not show a connected bridge: ${optionsStatus}`,
  );

  console.log(`PASS Chromium active sandbox proof=${sandboxProof.method}`);
  console.log(`PASS browser_setup detected the profile and connected (${selectedStatus.attachedTabs?.length ?? 0} attached tab(s))`);
  console.log('PASS browser_fill persisted both values in the DOM');
  console.log('PASS browser_click produced the expected page result');
  console.log('PASS browser_tabs_open opened the second page');
  console.log('PASS options page reports: ' + String(optionsStatus).trim());

    await callTool('browser_navigate', { url: `http://127.0.0.1:${sitePort}/upload.html` });
    const uploadSnapshot = await callTool('browser_snapshot', {});
    const uploadElements = uploadSnapshot.elements ?? [];
    const uploadRef = uploadElements.find(
      (candidate) => candidate.label === 'Upload' || candidate.attributes?.id === 'upload' || candidate.id === 'upload',
    )?.ref;
    assert.ok(uploadRef, 'No file input ref found on the upload page.');
    const uploadResult = await callTool('browser_upload', { ref: uploadRef, files: [uploadFile, uploadFile2], confirm: true });
      assert.equal(uploadResult.uploaded, 2, 'The upload tool did not report two uploaded files.');
      assert.deepEqual(
        uploadResult.files?.map((file) => ({ name: file.name, size: file.size })),
        [
          { name: 'fixture-upload.txt', size: Buffer.byteLength('fixture upload content\n') },
          { name: 'fixture-upload-2.txt', size: Buffer.byteLength('second fixture upload\n') },
        ],
        'The upload tool did not report both fixture files.',
      );
      const uploadFilesEvaluation = await callTool('browser_evaluate', {
        script: "Array.from(document.getElementById('upload').files).map((file) => ({ name: file.name, size: file.size }))",
      });
      const uploadedFiles = uploadFilesEvaluation?.result ?? uploadFilesEvaluation;
      assert.deepEqual(
        uploadedFiles,
        [
          { name: 'fixture-upload.txt', size: Buffer.byteLength('fixture upload content\n') },
          { name: 'fixture-upload-2.txt', size: Buffer.byteLength('second fixture upload\n') },
        ],
        'The file input did not retain both uploaded fixture files.',
      );
      console.log('PASS browser_upload set two local files on the input');

  await callTool('browser_navigate', { url: `http://127.0.0.1:${sitePort}/comprehensive.html` });
  let comprehensiveTab = tabList(await callTool('browser_tabs', {})).find((tab) => String(tab.url ?? '').includes('/comprehensive.html'));
  if (!comprehensiveTab) {
    await callTool('browser_navigate', { url: `http://127.0.0.1:${sitePort}/comprehensive.html` });
    await sleep(500);
    comprehensiveTab = findTab(await callTool('browser_tabs', {}), (tab) => String(tab.url ?? '').includes('/comprehensive.html'));
  }
  await callTool('browser_select_tab', { confirm: true, tab_id: comprehensiveTab.id });
  const comprehensiveSnapshot = await callTool('browser_snapshot', {});
  let comprehensiveElements = comprehensiveSnapshot.elements ?? [];
  const comprehensiveLabels = {
    'form-name': 'Name',
    'form-email': 'Email',
    'form-select': 'Fruit Apple Banana',
    'form-check': 'Agree',
    'form-submit': 'Submit form',
    'click-btn': 'Click me',
    'double-btn': 'Double',
    'right-btn': 'Right',
    'mod-btn': 'Modifier',
    'hover-target': 'Hover me',
    'hover-item': 'Menu item',
    'drag-box': 'Drag me',
    'drop-zone': 'Drop zone',
    'scroll-target': 'Scroll target',
    'temp': 'temporary',
    'show-temp': 'Show temp',
    'alert-btn': 'Alert',
    'confirm-btn': 'Confirm',
    'prompt-btn': 'Prompt',
    'download-link': 'Download',
    'slow-download-link': 'Slow download',
    'fetch-btn': 'Fetch',
    'post-btn': 'Post',
    'console-btn': 'Console',
    'nav-page2': 'Page 2',
    'nav-page3': 'Page 3',
    'slow-btn': 'Go slow',
  };
  const refForIn = (elements, id) => {
    const element = elements.find(
      (candidate) =>
        candidate.attributes?.id === id ||
        candidate.id === id ||
        candidate.name === id ||
        candidate.attributes?.name === id ||
        candidate.label === comprehensiveLabels[id],
    );
    assert.ok(element, `No control ref for #${id}. Snapshot: ${JSON.stringify({ elements }).slice(0, 4000)}`);
    return element.ref;
  };
  const refForComprehensive = (id) => refForIn(comprehensiveElements, id);
  const refreshRefs = async () => {
    const snapshot = await callTool('browser_snapshot', {});
    const elements = snapshot.elements ?? [];
    return { snapshot, elements, ref: (id) => refForIn(elements, id) };
  };
  const refreshComprehensive = async () => {
    const tabs = await callTool('browser_tabs', {});
    let tab = tabs.find((entry) => entry.id === comprehensiveTab.id && String(entry.url ?? '').includes('/comprehensive.html'));
    if (!tab) {
      const opened = await callTool('browser_tabs_open', {
        confirm: true,
        url: `http://127.0.0.1:${sitePort}/comprehensive.html`,
        focus: true,
      });
      tab = { ...opened, id: opened.id ?? opened.tab_id };
      assert.ok(tab.id, 'browser_tabs_open did not return a fresh comprehensive tab id.');
    }
    comprehensiveTab = tab;
    comprehensiveTabId = comprehensiveTab.id;
    await callTool('browser_select_tab', { confirm: true, tab_id: comprehensiveTab.id });
    const snapshot = await callTool('browser_snapshot', { tab_id: comprehensiveTab.id });
    comprehensiveElements = snapshot.elements ?? [];
    return { snapshot, elements: comprehensiveElements, ref: (id) => refForIn(comprehensiveElements, id) };
  };
  let comprehensiveTabId = comprehensiveTab.id;
  const watcherDir = path.join(temp, 'watcher');
  const watcher = await callTool('browser_watch_start', {
    confirm: true,
    persist: true,
    tab_id: comprehensiveTabId,
    interval_ms: 250,
    duration_ms: 15000,
    include_dom: true,
    include_network: true,
    include_console: true,
    output_dir: watcherDir,
    max_events: 200,
  });
  assert.equal(watcher.status, 'running', `Watcher did not start: ${JSON.stringify(watcher)}`);
  await callTool('browser_scroll_to', { ref: refForComprehensive('console-btn') });
  await callTool('browser_click', { ref: refForComprehensive('console-btn') });
  await callTool('browser_click', { ref: refForComprehensive('fetch-btn') });
  await callTool('browser_click', { ref: refForComprehensive('click-btn') });
  const watcherDeadline = Date.now() + 8000;
  let watcherEvents = { events: [] };
  while (Date.now() < watcherDeadline) {
    watcherEvents = await callTool('browser_watch_events', { watcher_id: watcher.watcher_id, limit: 200 });
    if (watcherEvents.events.some((event) => event.kind === 'dom')
      && watcherEvents.events.some((event) => event.kind === 'network')
      && watcherEvents.events.some((event) => event.kind === 'console')) break;
    await sleep(100);
  }
  assert.ok(watcherEvents.events.some((event) => event.kind === 'dom'), 'Watcher did not observe a DOM change.');
  assert.ok(watcherEvents.events.some((event) => event.kind === 'network'), 'Watcher did not observe network metadata.');
  assert.ok(watcherEvents.events.some((event) => event.kind === 'console'), 'Watcher did not observe a console entry.');
  const watcherStopped = await callTool('browser_watch_stop', { confirm: true, watcher_id: watcher.watcher_id });
  assert.equal(watcherStopped.status, 'stopped');
  const watcherStatusAfterStop = await callTool('browser_watch_status', { watcher_id: watcher.watcher_id });
  assert.equal(watcherStatusAfterStop.status, 'stopped');
  assert.ok(watcherStatusAfterStop.event_count >= watcherEvents.events.length, 'Watcher status should include all observed events.');
  console.log('PASS polling watcher status reports stopped');
  const watcherLog = await readFile(path.join(watcherDir, 'watch.jsonl'), 'utf8');
  assert.match(watcherLog, /"kind":"dom"/);
  assert.match(watcherLog, /"kind":"network"/);
  assert.match(watcherLog, /"kind":"console"/);
  console.log('PASS polling watcher observed DOM/network/console events and persisted watch.jsonl');

  const eventDir = path.join(temp, 'event-watcher');
  const eventWatcher = await callTool('browser_watch_start', {
    confirm: true,
    persist: true,
    tab_id: comprehensiveTabId,
    mode: 'events',
    duration_ms: 15000,
    include_dom: true,
    include_network: true,
    include_console: true,
    output_dir: eventDir,
    max_events: 200,
  });
  assert.equal(eventWatcher.status, 'running');
  assert.equal(eventWatcher.mode, 'events');
  await callTool('browser_scroll_to', { ref: refForComprehensive('console-btn') });
  await callTool('browser_click', { ref: refForComprehensive('console-btn') });
  await callTool('browser_click', { ref: refForComprehensive('fetch-btn') });
  const eventDeadline = Date.now() + 5000;
  let eventRows = { events: [] };
  while (Date.now() < eventDeadline) {
    eventRows = await callTool('browser_watch_events', { watcher_id: eventWatcher.watcher_id, limit: 200 });
    if (eventRows.events.some((event) => event.method === 'Runtime.consoleAPICalled')
      && eventRows.events.some((event) => event.method === 'Network.requestWillBeSent')) break;
    await sleep(100);
  }
  assert.ok(eventRows.events.some((event) => event.method === 'Runtime.consoleAPICalled'), 'CDP event stream missed console events.');
  assert.ok(eventRows.events.some((event) => event.method === 'Network.requestWillBeSent'), 'CDP event stream missed network events.');
  const eventStopped = await callTool('browser_watch_stop', { confirm: true, watcher_id: eventWatcher.watcher_id });
  assert.equal(eventStopped.status, 'stopped');
  const eventLog = await readFile(path.join(eventDir, 'watch.jsonl'), 'utf8');
  assert.match(eventLog, /"source":"cdp"/);
  console.log('PASS CDP event-stream watcher observed console/network events and persisted JSONL');

  const evalValue = async (script, tab_id) => {
    const result = await callTool('browser_evaluate', tab_id ? { script, tab_id } : { script });
    return result?.result ?? result;
  };
  const evalJson = async (script) => {
    const value = await evalValue(script);
    return typeof value === 'string' ? JSON.parse(value) : value;
  };
  const waitForText = async (text, timeoutMs = 5000) => {
    const result = await callTool('browser_wait', { condition: 'text', text, timeout_ms: timeoutMs });
    assert.equal(result.met, true, `Timed out waiting for text: ${text}`);
  };
  const fillAndRead = async (ref, id, text) => {
    try {
      await callTool('browser_scroll_to', { ref });
      await callTool('browser_fill', { ref, text });
    } catch (error) {
      console.log(`FILL_FAIL ${id}: ${error.message}`);
      throw error;
    }
    const value = await evalValue(`document.getElementById('${id}').value`);
    assert.equal(value, text, `The ${id} field did not retain its value.`);
  };

  const formNameRef = refForComprehensive('form-name');
  const formEmailRef = refForComprehensive('form-email');
  const formSelectRef = refForComprehensive('form-select');
  const formCheckRef = refForComprehensive('form-check');
  const formSubmitRef = refForComprehensive('form-submit');
  await callTool('browser_scroll_to', { ref: formNameRef });
  await fillAndRead(formNameRef, 'form-name', 'comp');
  await fillAndRead(formEmailRef, 'form-email', 'comp@example.com');
  await callTool('browser_fill_form', {
    fields: [
      { ref: formSelectRef, type: 'select', values: ['banana'] },
      { ref: formCheckRef, type: 'check', checked: true },
    ],
  });
  await callTool('browser_click', { ref: formSubmitRef });
  await callTool('browser_wait', {
    condition: 'text',
    text: 'comp|comp@example.com|banana|true',
    timeout_ms: 2000,
  });
  assert.equal(
    await evalValue("document.getElementById('form-result').textContent"),
    'comp|comp@example.com|banana|true',
    'The filled form did not submit the expected values.',
  );
  console.log('PASS browser_fill_form filled text/select/check and submit persisted');

  const formCoverageTab = await callTool('browser_tabs_open', { confirm: true, url: `http://127.0.0.1:${sitePort}/comprehensive.html`, focus: false });
  const formCoverageTabId = formCoverageTab.id ?? formCoverageTab.tab_id;
  assert.ok(formCoverageTabId, 'browser_tabs_open did not return a form coverage tab id.');
  await callTool('browser_select_tab', { confirm: true, tab_id: formCoverageTabId });
  const findResult = await callTool('browser_find', { query: 'Comprehensive', limit: 10 });
  assert.ok((findResult?.matches?.length ?? 0) > 0, 'browser_find did not expose a match.');
  const accessibility = await callTool('browser_accessibility_snapshot', { max_nodes: 200 });
  const accessibilityNodes = Array.isArray(accessibility)
    ? accessibility
    : accessibility?.nodes ?? accessibility?.accessibilityNodes ?? accessibility?.tree ?? [];
  assert.ok(Array.isArray(accessibilityNodes) && accessibilityNodes.length > 0, 'browser_accessibility_snapshot did not expose nodes.');
  let formRefs = await refreshRefs();
  try {
    await callTool('browser_select', { ref: formRefs.ref('form-select'), values: ['apple'] });
  } catch (error) {
    if (!/Timed out waiting for MCP/.test(String(error?.message))) throw error;
    let selectedAfterTimeout;
    try {
      selectedAfterTimeout = await evalValue("document.getElementById('form-select').value");
    } catch {
      throw error;
    }
    if (selectedAfterTimeout !== 'apple') throw error;
  }
  assert.equal(await evalValue("document.getElementById('form-select').value"), 'apple', 'browser_select did not retain the selected option.');
  await callTool('browser_check', { ref: formRefs.ref('form-check'), checked: false });
  assert.equal(await evalValue("document.getElementById('form-check').checked"), false, 'browser_check did not uncheck the checkbox.');
  await callTool('browser_check', { ref: formRefs.ref('form-check'), checked: true });
  assert.equal(await evalValue("document.getElementById('form-check').checked"), true, 'browser_check did not check the checkbox.');
  await callTool('browser_type', { ref: formRefs.ref('form-name'), text: 'typed' });
  assert.equal(await evalValue("document.getElementById('form-name').value"), 'typed', 'browser_type did not retain the typed text.');
  console.log('PASS browser_find/accessibility_snapshot/select/check/type work live');
  await callTool('browser_tabs_close', { confirm: true, tab_id: formCoverageTabId });
  await callTool('browser_select_tab', { confirm: true, tab_id: comprehensiveTab.id });
  const scrollTabState = await callTool('browser_scroll_to', {
    tab_id: comprehensiveTab.id,
    ref: refForComprehensive('click-btn'),
  });
  const tabsAfterScrollTo = await callTool('browser_tabs', {});
  assert.equal(scrollTabState.tab_id, comprehensiveTab.id);
  assert.equal(tabsAfterScrollTo.find((tab) => tab.id === comprehensiveTab.id)?.active, true, 'browser_scroll_to did not activate its background target.');
  await callTool('browser_click', { ref: refForComprehensive('click-btn') });
  assert.equal(await evalValue("document.getElementById('click-result').textContent"), 'click');
  await callTool('browser_click', { ref: refForComprehensive('double-btn'), count: 2 });
  assert.equal(await evalValue("document.getElementById('click-result').textContent"), 'double');
  await callTool('browser_click', { ref: refForComprehensive('right-btn'), button: 'right' });
  assert.equal(await evalValue("document.getElementById('click-result').textContent"), 'right');
  await callTool('browser_click', { ref: refForComprehensive('mod-btn') });
  await callTool('browser_press', { key: 'm', modifiers: ['Control', 'Shift'] });
  assert.equal(await evalValue("document.getElementById('click-result').textContent"), 'modifier');
  console.log('PASS browser_click variants and browser_press modifier chord');

  await callTool('browser_scroll_to', { ref: refForComprehensive('hover-target') });
  await callTool('browser_hover', { ref: refForComprehensive('hover-target') });
  assert.equal(await evalValue("getComputedStyle(document.getElementById('hover-menu')).display"), 'block');
  const hoverRefs = await refreshRefs();
  await callTool('browser_scroll_to', { ref: hoverRefs.ref('hover-item') });
  await callTool('browser_click', { ref: hoverRefs.ref('hover-item') });
  assert.equal(await evalValue("document.getElementById('click-result').textContent"), 'hover-item');
  console.log('PASS browser_hover revealed the menu and the item click worked');

  const dragRefs = await refreshRefs();
  const dragBoxRef = dragRefs.ref('drag-box');
  const dropZoneRef = dragRefs.ref('drop-zone');
  await callTool('browser_scroll_to', { ref: dragBoxRef });
  await callTool('browser_drag', {
    from_ref: dragBoxRef,
    to_ref: dropZoneRef,
  });
  assert.equal(await evalValue("document.getElementById('drag-result').textContent"), 'dropped');
  console.log('PASS browser_drag dropped onto the target');
  await evalValue(`(() => { const box = document.getElementById('drag-box'); box.style.position = ''; box.style.left = ''; box.style.top = ''; return true; })()`, comprehensiveTab.id);

  await evalValue("document.documentElement.style.scrollBehavior = 'smooth'");
  await callTool('browser_scroll_to', { ref: refForComprehensive('scroll-target') });
  const scrollTarget = await evalJson(`(() => {
    const rect = document.getElementById('scroll-target').getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, viewport: innerHeight };
  })()`);
  assert.ok(
    scrollTarget.top < scrollTarget.viewport && scrollTarget.bottom > 0,
    'browser_scroll_to did not bring the target into view.',
  );
  await runScrollToWithTimeoutRecovery({
    scrollTo: () => callTool('browser_scroll_to', { ref: refForComprehensive('click-btn') }),
    verifyPostcondition: async () => {
      await refreshComprehensive();
      const rect = await evalJson(`(() => {
        const target = document.getElementById('click-btn').getBoundingClientRect();
        return { top: target.top, bottom: target.bottom, viewport: innerHeight };
      })()`);
      return rect.top < rect.viewport && rect.bottom > 0;
    },
  });
  const topY = await evalValue('window.scrollY');
  assert.ok(topY < 5, 'browser_scroll_to did not return to the top.');
  console.log('PASS browser_scroll_to brought the target into view');

  await callTool('browser_scroll_to', { ref: refForComprehensive('click-btn') });
  const scrollYBefore = await evalValue('window.scrollY');
  assert.ok(scrollYBefore < 5, 'The scroll test did not start from the top.');
  await callTool('browser_scroll', { direction: 'down', amount: 500 });
  const scrollYDown = await evalValue('window.scrollY');
  assert.ok(scrollYDown > scrollYBefore, 'browser_scroll down did not move the page.');
  await callTool('browser_scroll', { direction: 'up', amount: 500 });
  const scrollYUp = await evalValue('window.scrollY');
  assert.ok(scrollYUp < scrollYDown, 'browser_scroll up did not move the page back.');
  console.log('PASS browser_scroll moved down/up from a known top position');

  await waitForText('lazy ready');
  const lazyWait = await callTool('browser_wait', { condition: 'element', selector: '#lazy', timeout_ms: 1000 });
  assert.equal(lazyWait.met, true, 'browser_wait did not detect #lazy.');
  await callTool('browser_scroll_to', { ref: refForComprehensive('show-temp') });
  await callTool('browser_click', { ref: refForComprehensive('show-temp') });
  const shownRefs = await refreshRefs();
  const tempRef = shownRefs.ref('temp');
  const tempShown = await callTool('browser_wait', { condition: 'element', ref: tempRef, timeout_ms: 1000 });
  assert.equal(tempShown.met, true, 'browser_wait did not detect #temp by ref after it was shown.');
  const delayWait = await callTool('browser_wait', { condition: 'delay', delay_ms: 50, timeout_ms: 1000 });
  assert.equal(delayWait.met, true, 'browser_wait delay did not complete.');
  const missingWait = await callTool('browser_wait', {
    condition: 'text',
    text: 'this text never appears',
    timeout_ms: 300,
  });
  assert.equal(missingWait.met, false, 'browser_wait incorrectly reported the missing text as met.');
  assert.equal(missingWait.timed_out, true, 'browser_wait timeout did not set timed_out.');
  console.log('PASS browser_wait handled text/element/elementGone/delay/timeout and a ref');

  const dialogRefs = await refreshRefs();
  await callTool('browser_activate_tab', { tab_id: comprehensiveTab.id });
  await callTool('browser_scroll_to', { ref: dialogRefs.ref('alert-btn'), tab_id: comprehensiveTab.id });
  await callTool('browser_click', { ref: dialogRefs.ref('alert-btn'), tab_id: comprehensiveTab.id, foreground: true });
  await callTool('browser_wait', { condition: 'delay', delay_ms: 150 });
  const alertDialog = await callTool('browser_dialog', { action: 'get', tab_id: comprehensiveTab.id });
  assert.equal(alertDialog.open, true, 'The alert dialog was not reported as open.');
  assert.equal(alertDialog.type, 'alert');
  await callTool('browser_dialog', { action: 'accept', tab_id: comprehensiveTab.id });
  assert.equal(await evalValue("document.getElementById('dialog-result').textContent", comprehensiveTab.id), 'alert');
  await callTool('browser_scroll_to', { ref: dialogRefs.ref('confirm-btn'), tab_id: comprehensiveTab.id });
  await callTool('browser_click', { ref: dialogRefs.ref('confirm-btn'), tab_id: comprehensiveTab.id, foreground: true });
  await callTool('browser_wait', { condition: 'delay', delay_ms: 150 });
  const confirmDialog = await callTool('browser_dialog', { action: 'get', tab_id: comprehensiveTab.id });
  assert.equal(confirmDialog.open, true, 'The confirm dialog was not reported as open.');
  assert.equal(confirmDialog.type, 'confirm');
  await callTool('browser_dialog', { action: 'dismiss', tab_id: comprehensiveTab.id });
  assert.equal(await evalValue("document.getElementById('dialog-result').textContent", comprehensiveTab.id), 'cancelled');
  await callTool('browser_scroll_to', { ref: dialogRefs.ref('prompt-btn'), tab_id: comprehensiveTab.id });
  await callTool('browser_click', { ref: dialogRefs.ref('prompt-btn'), tab_id: comprehensiveTab.id, foreground: true });
  await callTool('browser_wait', { condition: 'delay', delay_ms: 150 });
  const promptDialog = await callTool('browser_dialog', { action: 'get', tab_id: comprehensiveTab.id });
  assert.equal(promptDialog.open, true, 'The prompt dialog was not reported as open.');
  assert.equal(promptDialog.type, 'prompt');
  await callTool('browser_dialog', { action: 'accept', prompt_text: 'hermes prompt', tab_id: comprehensiveTab.id });
  assert.equal(await evalValue("document.getElementById('dialog-result').textContent", comprehensiveTab.id), 'prompt:hermes prompt');
  console.log('PASS browser_dialog handled alert/confirm/prompt with get/accept/dismiss/prompt_text');

  await callTool('browser_navigate', { url: `http://127.0.0.1:${sitePort}/comprehensive.html` });
  await callTool('browser_wait', { condition: 'delay', delay_ms: 100 });
  const runtimeRefs = await refreshRefs();
  await callTool('browser_scroll_to', { ref: runtimeRefs.ref('download-link') });
  const dlRef = runtimeRefs.ref('download-link');
  await callToolRaw('browser_click', { ref: dlRef });
  await sleep(1200);
  await callTool('browser_wait', { condition: 'delay', delay_ms: 800 });
  const downloads = await callTool('browser_downloads', { limit: 20 });
  const downloadEntry = downloads?.find((entry) => String(entry.filename ?? '').endsWith('download.txt') || String(entry.url ?? '').endsWith('/download.txt'));
  assert.ok(downloadEntry, `browser_downloads did not expose the test download: ${JSON.stringify(downloads).slice(0, 2000)}`);
  assert.ok(downloadEntry.state === 'complete' || downloadEntry.state === 'in_progress', `Unexpected download state: ${downloadEntry.state}`);
  const downloadBytes = downloadEntry.total_bytes ?? downloadEntry.received_bytes ?? downloadEntry.bytesReceived;
  assert.ok(typeof downloadBytes === 'number', 'The download entry does not expose byte counts.');
  console.log('PASS browser_downloads listed the /download.txt download');
  const waitedDownload = await callTool('browser_downloads_wait', { download_id: String(downloadEntry.id), timeout_ms: 5000, interval_ms: 100, expect_state: 'completed' });
  assert.equal(waitedDownload.state, 'completed');
  assert.equal(waitedDownload.outcome, 'completed');
  assert.ok(typeof waitedDownload.received_bytes === 'number' && waitedDownload.received_bytes > 0, 'browser_downloads_wait did not report the completed size.');
  const verifiedDownload = await callTool('browser_downloads_wait', { download_id: String(downloadEntry.id), timeout_ms: 5000, interval_ms: 100, expect_bytes: waitedDownload.received_bytes, expect_state: 'completed' });
  assert.equal(verifiedDownload.state, 'completed');
  assert.equal(verifiedDownload.verified, true);
  assert.equal(verifiedDownload.outcome, 'completed');
  const expectedSha256 = createHash('sha256').update('download body\n').digest('hex');
  const hashedDownload = await callTool('browser_downloads_wait', { download_id: String(downloadEntry.id), timeout_ms: 5000, interval_ms: 100, expect_state: 'completed', expect_sha256: expectedSha256 });
  assert.equal(hashedDownload.hash_ok, true, `browser_downloads_wait did not verify the SHA-256: ${JSON.stringify(hashedDownload)}`);
  assert.equal(hashedDownload.sha256, expectedSha256);
  assert.equal(hashedDownload.verified, true);
  console.log('PASS browser_downloads_wait verified completion and SHA-256 metadata');

  const cancelled = await callTool('browser_downloads_cancel', { confirm: true, download_id: String(downloadEntry.id) });
  assert.equal(cancelled.download_id, String(downloadEntry.id), 'browser_downloads_cancel did not echo the download id.');
  const cleared = await callTool('browser_downloads_clear', { confirm: true, all: true });
  assert.ok(cleared.removed >= 1, 'browser_downloads_clear did not remove the test download.');
  const downloadsAfter = await callTool('browser_downloads', { limit: 20 });
  assert.equal(downloadsAfter.length, 0, 'browser_downloads_clear left download history.');
  console.log('PASS browser_downloads_cancel/clear manage download history');

  const slowRefs = await refreshRefs();
  await callTool('browser_scroll_to', { ref: slowRefs.ref('slow-download-link') });
  await callTool('browser_click', { ref: slowRefs.ref('slow-download-link') });
  let slowEntry = null;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const rows = await callTool('browser_downloads', { limit: 20 });
    const candidate = rows.find((entry) => String(entry.url ?? '').includes('/download-slow.txt'));
    if (candidate) { slowEntry = candidate; if (candidate.state === 'in_progress') break; }
    await sleep(100);
  }
  assert.ok(slowEntry && slowEntry.state === 'in_progress', `The slow download did not start in progress: ${JSON.stringify(slowEntry)}`);
  const pausedDownload = await callTool('browser_downloads_pause', { confirm: true, download_id: String(slowEntry.id) });
  assert.equal(pausedDownload.paused, true, `browser_downloads_pause did not pause the download: ${JSON.stringify(pausedDownload)}`);
  const resumedDownload = await callTool('browser_downloads_resume', { confirm: true, download_id: String(slowEntry.id) });
  assert.equal(resumedDownload.paused, false, `browser_downloads_resume did not resume the download: ${JSON.stringify(resumedDownload)}`);
  await callTool('browser_downloads_cancel', { confirm: true, download_id: String(slowEntry.id) });
  await callTool('browser_downloads_clear', { confirm: true, all: true });
  console.log('PASS browser_downloads_pause/resume control an in-progress download');

  await callTool('browser_scroll_to', { ref: runtimeRefs.ref('post-btn') });
  await callTool('browser_click', { ref: runtimeRefs.ref('post-btn') });
  await callTool('browser_wait', { condition: 'text', text: 'echo:', timeout_ms: 3000 });
  const networkList = await callTool('browser_network_list', { url_contains: '/api/echo', limit: 20 });
  const echoRequest = networkList?.find((request) => String(request.url ?? '').includes('/api/echo'));
  assert.ok(echoRequest, `browser_network_list did not expose the POST /api/echo request: ${JSON.stringify(networkList).slice(0, 2000)}`);
  const networkGet = await callTool('browser_network_get', { request_id: echoRequest.requestId ?? echoRequest.id, include_body: true, include_request_body: true, max_body_chars: 2000 });
  assert.ok(networkGet?.response_body ?? networkGet?.responseBody, 'browser_network_get did not return the response body.');
  assert.match(String(networkGet?.request_body ?? ''), /hello.*hermes/, 'browser_network_get did not return the request body.');
  await callTool('browser_scroll_to', { ref: runtimeRefs.ref('console-btn') });
  await callTool('browser_click', { ref: runtimeRefs.ref('console-btn') });
  await callTool('browser_wait', { condition: 'text', text: 'logged', timeout_ms: 3000 });
  const consoleMessages = await callTool('browser_console', { level: 'debug', limit: 100 });
  assert.ok(Array.isArray(consoleMessages), 'browser_console did not return an array.');
  const logLine = consoleMessages.find((message) => /console log hermes/.test(String(message.text ?? message.args?.[0]?.value ?? message.message ?? '')));
  assert.ok(logLine, `browser_console did not expose the console log: ${JSON.stringify(consoleMessages).slice(0, 2000)}`);
  console.log('PASS browser_network_list/browser_network_get and browser_console read live request and console data');

  const coverageTab = await callTool('browser_tabs_open', { confirm: true, url: `http://127.0.0.1:${sitePort}/second.html`, focus: false });
  const coverageTabId = coverageTab.id ?? coverageTab.tab_id;
  assert.ok(coverageTabId, 'browser_tabs_open did not return a coverage tab id.');
  await selectTab(coverageTabId);
  await callTool('browser_activate_tab', { tab_id: coverageTabId });
  await callTool('browser_tabs_focus', { tab_id: coverageTabId });
  const detached = await callTool('browser_tabs_detach', { confirm: true, tab_id: coverageTabId });
  assert.equal(detached.attached, false, 'browser_tabs_detach did not detach the coverage tab.');
  // Detach is intentional coverage; close still requires a fresh confirmed
  // attach under the explicit-attach policy.
  await selectTab(coverageTabId);
  await callTool('browser_tabs_close', { confirm: true, tab_id: coverageTabId });
  const tabsAfterCoverage = await callTool('browser_tabs', {});
  assert.ok(!tabsAfterCoverage.some((tab) => tab.id === coverageTabId), 'browser_tabs_close left the coverage tab open.');
  await callTool('browser_select_tab', { confirm: true, tab_id: comprehensiveTab.id });

  const historyTab = await callTool('browser_tabs_open', { confirm: true, url: `http://127.0.0.1:${sitePort}/comprehensive.html`, focus: false });
  const historyTabId = historyTab.id ?? historyTab.tab_id;
  assert.ok(historyTabId, 'browser_tabs_open did not return a history tab id.');
  await callTool('browser_select_tab', { confirm: true, tab_id: historyTabId });
  await callTool('browser_navigate', { tab_id: historyTabId, url: `http://127.0.0.1:${sitePort}/second.html` });
  const back = await callTool('browser_back', { tab_id: historyTabId });
  assert.equal(back.navigated, true, 'browser_back did not navigate.');
  const forward = await callTool('browser_forward', { tab_id: historyTabId });
  assert.equal(forward.navigated, true, 'browser_forward did not navigate.');
  const reload = await callTool('browser_reload', { tab_id: historyTabId });
  assert.equal(reload.reloaded, true, 'browser_reload did not reload.');
  await callTool('browser_navigate', { tab_id: historyTabId, url: `http://127.0.0.1:${sitePort}/slow?ms=3000` });
  await callTool('browser_wait', { condition: 'delay', delay_ms: 250, tab_id: historyTabId });
  const stop = await callTool('browser_stop', { tab_id: historyTabId });
  assert.equal(stop.stopped, true, 'browser_stop did not stop the page.');
  await callTool('browser_navigate', { tab_id: historyTabId, url: `http://127.0.0.1:${sitePort}/comprehensive.html` });
  await callTool('browser_tabs_close', { confirm: true, tab_id: historyTabId });
  await callTool('browser_select_tab', { confirm: true, tab_id: comprehensiveTab.id });
  console.log('PASS browser_activate_tab/browser_tabs_focus/browser_tabs_close/browser_back/forward/reload/stop work live');

  const workflowStatus = await callTool('browser_status', {});
  const workflowTabId = workflowStatus.attachedTabs?.find((tab) => tab.selected)?.id ?? workflowStatus.selectedTabId;
  assert.ok(workflowTabId, `No selected tab for the workflow: ${JSON.stringify(workflowStatus)}`);
  const workflow = await callTool('browser_workflow', {
    tab_id: workflowTabId,
    steps: [
      { action: 'browser_click', params: { ref: runtimeRefs.ref('console-btn') } },
      { action: 'browser_wait', params: { condition: 'text', text: 'logged', timeout_ms: 3000 } },
      { action: 'browser_screenshot', params: { full_page: false } },
    ],
  });
  assert.equal(workflow.ok, true, `browser_workflow stopped early: ${JSON.stringify(workflow).slice(0, 3000)}`);
  assert.equal(workflow.completed, 3);
  assert.equal(workflow.results.length, 3);
  assert.ok(workflow.results[2].result, 'browser_workflow screenshot step returned no result.');
  console.log('PASS browser_workflow executed click/wait/screenshot');
  const multiTab = await callTool('browser_tabs_open', { confirm: true, url: `http://127.0.0.1:${sitePort}/second.html`, focus: false });
  const multiTabId = multiTab.id ?? multiTab.tab_id;
  assert.ok(multiTabId, 'browser_tabs_open did not return a second tab for the multi-tab workflow.');
  await selectTab(multiTabId);
  const multiTabWorkflow = await callTool('browser_workflow', {
    tab_id: workflowTabId,
    steps: [
      { action: 'browser_wait', params: { condition: 'load', timeout_ms: 2000 }, tab_id: workflowTabId },
      { action: 'browser_wait', params: { condition: 'load', timeout_ms: 2000 }, tab_id: multiTabId },
    ],
  });
  assert.equal(multiTabWorkflow.ok, true, `multi-tab workflow failed: ${JSON.stringify(multiTabWorkflow)}`);
  assert.equal(multiTabWorkflow.completed, 2);
  await callTool('browser_tabs_close', { confirm: true, tab_id: multiTabId });
  console.log('PASS browser_workflow executed steps across multiple tabs');

  const item16Window = (await callTool('browser_windows_list')).windows[0];
  assert.ok(item16Window?.window_id, 'No Chrome window available for bounds test.');
  const setBounds = await callTool('browser_windows_set_bounds', {
    window_id: item16Window.window_id, width: 1000, height: 800, left: 20, top: 20, state: 'normal',
  });
  assert.equal(setBounds.window_id, item16Window.window_id, 'browser_windows_set_bounds did not target the window.');
  const windowsAfterBounds = await callTool('browser_windows_list');
  const item16WindowAfter = windowsAfterBounds.windows.find((window) => window.window_id === item16Window.window_id);
  assert.equal(item16WindowAfter.width, 1000, 'browser_windows_set_bounds did not apply width.');
  assert.equal(item16WindowAfter.height, 800, 'browser_windows_set_bounds did not apply height.');

  const item16TabA = await callTool('browser_tabs_open', { confirm: true, url: `http://127.0.0.1:${sitePort}/second.html?item16=a`, focus: false });
  const item16TabB = await callTool('browser_tabs_open', { confirm: true, url: `http://127.0.0.1:${sitePort}/second.html?item16=b`, focus: false });
  const item16TabAId = item16TabA.id ?? item16TabA.tab_id;
  const item16TabBId = item16TabB.id ?? item16TabB.tab_id;
  assert.ok(item16TabAId && item16TabBId, 'browser_tabs_open did not return item 16 tabs.');
  await selectTab(item16TabAId);
  await selectTab(item16TabBId);
  const discarded = await callTool('browser_tabs_discard', { confirm: true, tab_ids: [item16TabAId, item16TabBId] });
  assert.equal(discarded.discarded, 2, 'browser_tabs_discard did not discard both tabs.');
  assert.equal(discarded.tab_ids.length, 2, 'browser_tabs_discard did not return surviving tab ids.');
  const discardedIds = discarded.tab_ids;
  const searched = await callTool('browser_tabs_search', { query: 'item16', limit: 20 });
  assert.ok(searched.tabs.length >= 2, 'browser_tabs_search did not find the discarded tabs.');
  const restored = await callTool('browser_tabs_restore', { confirm: true, tab_ids: discardedIds });
  assert.equal(restored.restored, 2, 'browser_tabs_restore did not restore both tabs.');
  const restoredIds = restored.tab_ids ?? discardedIds;
  // Restore deliberately leaves tabs unattached. Confirm each restored tab
  // before grouping or performing any other tab-scoped operation.
  for (const tabId of restoredIds) await selectTab(tabId);

  const item16LiveGroup = await callTool('browser_tabs_group', { confirm: true, tab_ids: restoredIds, title: 'Item16 live', color: 'blue' });
  assert.ok(item16LiveGroup.group_id, 'browser_tabs_group did not create a group for the item 16 tabs.');
  const item16SavedGroup = await callTool('browser_tab_groups', { action: 'save', confirm: true, group_id: item16LiveGroup.group_id });
  assert.ok(item16SavedGroup.saved_id, 'browser_tab_groups save did not return a saved_id.');
  const item16UpdatedGroup = await callTool('browser_tab_groups', { confirm: true, action: 'update', saved_id: item16SavedGroup.saved_id, name: 'Item16 group', color: 'green' });
  assert.equal(item16UpdatedGroup.name, 'Item16 group', 'browser_tab_groups update did not rename the saved group.');
  const item16ReorderedGroup = await callTool('browser_tab_groups', {
    confirm: true,
    action: 'reorder', saved_id: item16SavedGroup.saved_id,
    tab_order: [new URL(item16TabB.url).href, new URL(item16TabA.url).href],
  });
  assert.equal(item16ReorderedGroup.tab_urls[0], new URL(item16TabB.url).href, 'browser_tab_groups reorder did not apply the new order.');
  const item16RestoredGroup = await callTool('browser_tab_groups', { confirm: true, action: 'restore', saved_id: item16SavedGroup.saved_id });
  assert.ok(item16RestoredGroup.opened >= 1, 'browser_tab_groups restore did not open the saved tabs.');
  console.log('PASS browser_windows_set_bounds/browser_tabs_discard/restore/search and browser_tab_groups update/reorder/restore work live');

  const sessionStamp = Date.now();
  const sessionTab = await callTool('browser_tabs_open', { confirm: true, url: `http://127.0.0.1:${sitePort}/second.html?restore=${sessionStamp}`, focus: false });
  const sessionTabId = sessionTab.id ?? sessionTab.tab_id;
  assert.ok(sessionTabId, 'browser_tabs_open did not return a tab id for the session restore test.');
  await selectTab(sessionTabId);
  await callTool('browser_tabs_close', { confirm: true, tab_id: sessionTabId });
  const sessionsList = await callTool('browser_sessions', { action: 'list', max_results: 10 });
  const sessionEntry = sessionsList.sessions.find((entry) => entry.kind === 'tab' && String(entry.url ?? '').includes(`restore=${sessionStamp}`));
  assert.ok(sessionEntry, `browser_sessions did not list the closed tab: ${JSON.stringify(sessionsList).slice(0, 1000)}`);
  const sessionRestored = await callTool('browser_sessions', { confirm: true, action: 'restore', session_id: sessionEntry.session_id });
  assert.equal(sessionRestored.restored, true);
  assert.ok(sessionRestored.tab_id, 'browser_sessions restore did not return a tab_id.');
  const tabsAfterSessionRestore = await callTool('browser_tabs', {});
  const restoredSessionTab = tabsAfterSessionRestore.find((tab) => String(tab.url ?? '').includes(`restore=${sessionStamp}`));
  assert.ok(restoredSessionTab, 'browser_sessions restore did not reopen the tab.');
  await selectTab(restoredSessionTab.id);
  await callTool('browser_tabs_close', { confirm: true, tab_id: restoredSessionTab.id });
  await selectTab(workflowTabId);
  console.log('PASS browser_sessions lists and restores a recently closed tab');

  async function waitForCounter(tabId, expected, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      last = (await callTool('browser_evaluate', { tab_id: tabId, script: "Number(document.getElementById('counter')?.textContent ?? '0')" })).result;
      if (last === expected) return last;
      await sleep(100);
    }
    return last;
  }

  const siteOrigin = `http://127.0.0.1:${sitePort}`;
  writeFileSync(path.join(siteDir, 'emulation.html'), `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Emulation</title><div id="counter">0</div><script>window.addEventListener('load', () => { window.__hermesCounter = 1; document.getElementById('counter').textContent = '1'; });</script>`);
  const geolocationPermission = await grantPermission(siteOrigin, 'geolocation', { confirm: true });
  assert.equal(geolocationPermission.setting, 'grant');
  const wakeLockPermission = await grantPermission(siteOrigin, 'screen-wake-lock', { confirm: true });
  assert.equal(wakeLockPermission.setting, 'grant');
  await sleep(300);
  await callTool('browser_select_tab', { confirm: true, tab_id: workflowTabId });
  await callTool('browser_emulate', { tab_id: workflowTabId, script_execution: true });
  await callTool('browser_navigate', { tab_id: workflowTabId, url: `http://127.0.0.1:${sitePort}/emulation.html` });
  const initialCounter = await waitForCounter(workflowTabId, 1, 3000);
  assert.equal(initialCounter, 1, `script execution should be enabled initially, counter was ${initialCounter}`);
  const emulation = await callTool('browser_emulate', {
    tab_id: workflowTabId, width: 420, height: 900, device_scale_factor: 2, mobile: true, touch: true,
    user_agent: 'HermesEmulation/1.0', accept_language: 'fr-FR,fr;q=0.9', platform: 'Linux armv8l',
    locale: 'fr-FR', timezone: 'Europe/Paris',
    geolocation: { latitude: 48.8584, longitude: 2.2945, accuracy: 10 },
    idle: { active: false, screen_unlocked: false },
    features: { webrtc: true, webgpu: true, webxr: true },
  });
  assert.equal(emulation.emulated.touch, true);
  assert.equal(emulation.emulated.user_agent, 'HermesEmulation/1.0');
  const emulationWarningText = Array.isArray(emulation.warnings) ? emulation.warnings.join(' ') : '';
  const timezoneRestricted = /Timezone override is not available/.test(emulationWarningText);
  const geolocationRestricted = /Geolocation override is not available/.test(emulationWarningText);
  assert.equal(emulation.emulated.locale, 'fr-FR');
  if (timezoneRestricted) assert.equal(emulation.emulated.timezone, undefined, 'restricted timezone override must not be reported as applied');
  else assert.equal(emulation.emulated.timezone, 'Europe/Paris');
  assert.deepEqual(emulation.emulated.idle, { active: false, screen_unlocked: false });
  assert.equal(emulation.emulated.width, 420);
  assert.equal(emulation.emulated.height, 900);
  if (geolocationRestricted) assert.equal(emulation.emulated.geolocation, undefined, 'restricted geolocation override must not be reported as applied');
  else assert.deepEqual(emulation.emulated.geolocation, { latitude: 48.8584, longitude: 2.2945, accuracy: 10 });
  assert.ok(Array.isArray(emulation.warnings) && emulation.warnings.some((warning) => /WebRTC\/WebGPU\/WebXR/.test(warning)), `features should be reported unsupported: ${JSON.stringify(emulation.warnings)}`);
  const emulatedScript = `(async () => {
    return { width: innerWidth, height: innerHeight, ua: navigator.userAgent, language: navigator.language, platform: navigator.platform, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, wakeLock: 'wakeLock' in navigator };
  })()`;
  let emulatedView;
  try {
    emulatedView = (await callTool('browser_evaluate', { tab_id: workflowTabId, script: emulatedScript })).result;
  } catch (error) {
    throw new Error(`emulation evaluate failed: name=${error?.name ?? error?.constructor?.name} code=${error?.code ?? ''} message=${error?.message ?? ''}`);
  }
  if (emulatedView.geolocation?.error) throw new Error(`geolocation denied/unavailable: ${JSON.stringify(emulatedView.geolocation.error)}`);
  assert.match(emulatedView.ua, /HermesEmulation\/1\.0/);
  assert.equal(emulatedView.language, 'fr-FR');
  assert.equal(emulatedView.platform, 'Linux armv8l');
  if (!timezoneRestricted) assert.equal(emulatedView.timezone, 'Europe/Paris');
  assert.equal(emulatedView.wakeLock, true);
  assert.equal(emulatedView.width, 420, `emulated viewport width: ${emulatedView.width}`);
  assert.equal(emulatedView.height, 900, `emulated viewport height: ${emulatedView.height}`);

  const presetEmulation = await callTool('browser_emulate', { tab_id: workflowTabId, preset: 'pixel_7' });
  assert.equal(presetEmulation.emulated.width, 412);
  assert.equal(presetEmulation.emulated.height, 915);
  assert.equal(presetEmulation.emulated.touch, true);
  assert.match(String(presetEmulation.emulated.user_agent ?? ''), /Pixel 7/);
  await callTool('browser_emulate', { tab_id: workflowTabId, script_execution: false });
  await callTool('browser_navigate', { tab_id: workflowTabId, url: `http://127.0.0.1:${sitePort}/emulation.html?disabled=${Date.now()}` });
  await sleep(500);
  const disabledCounter = (await callTool('browser_evaluate', { tab_id: workflowTabId, script: "Number(document.getElementById('counter')?.textContent ?? '0')" })).result;
  assert.equal(disabledCounter, 0, `script execution should stay disabled, counter was ${disabledCounter}`);

  const clearEmulation = await callTool('browser_clear_emulation', { tab_id: workflowTabId });
  assert.equal(clearEmulation.cleared, true);
  assert.ok(clearEmulation.cleared_items.includes('user_agent') && clearEmulation.cleared_items.includes('script_execution'), `clear items missing: ${JSON.stringify(clearEmulation.cleared_items)}`);
  if (!geolocationRestricted) assert.ok(clearEmulation.cleared_items.includes('geolocation'), `geolocation clear item missing: ${JSON.stringify(clearEmulation.cleared_items)}`);

  const resetScript = `(async () => {
    return { width: innerWidth, height: innerHeight, ua: navigator.userAgent, language: navigator.language, platform: navigator.platform, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone };
  })()`;
  const restoreTab = await callTool('browser_tabs_open', { confirm: true, url: `http://127.0.0.1:${sitePort}/emulation.html?restore-start=${Date.now()}`, focus: false });
  const restoreTabId = restoreTab.id ?? restoreTab.tab_id;
  assert.ok(restoreTabId, 'browser_tabs_open did not return a restore tab id.');
  await selectTab(restoreTabId);
  const restoreOriginal = (await callTool('browser_evaluate', { tab_id: restoreTabId, script: resetScript })).result;
  await callTool('browser_emulate', { tab_id: restoreTabId, script_execution: false });
  await callTool('browser_navigate', { tab_id: restoreTabId, url: `http://127.0.0.1:${sitePort}/emulation.html?disabled-restore=${Date.now()}` });
  await sleep(200);
  const disabledRestore = (await callTool('browser_evaluate', { tab_id: restoreTabId, script: "Number(document.getElementById('counter')?.textContent ?? '0')" })).result;
  assert.equal(disabledRestore, 0, `script execution should stay disabled on the restore tab, counter was ${disabledRestore}`);
  const restoreClear = await callTool('browser_clear_emulation', { tab_id: restoreTabId });
  assert.equal(restoreClear.cleared, true);
  assert.ok(restoreClear.cleared_items.includes('script_execution'), 'restore tab clear did not clear script execution');
  await callTool('browser_tabs_close', { confirm: true, tab_id: restoreTabId });
  const enabledTab = await callTool('browser_tabs_open', { confirm: true, url: 'about:blank', focus: false });
  const enabledTabId = enabledTab.id ?? enabledTab.tab_id;
  assert.ok(enabledTabId, 'browser_tabs_open did not return an enabled tab id.');
  await selectTab(enabledTabId);
  const enabledOriginal = (await callTool('browser_evaluate', { tab_id: enabledTabId, script: resetScript })).result;
  const enabledEnable = await callTool('browser_emulate', { tab_id: enabledTabId, script_execution: true });
  assert.equal(enabledEnable.emulated.script_execution, true);
  await callTool('browser_navigate', { tab_id: enabledTabId, url: `http://127.0.0.1:${sitePort}/emulation.html?restored-fresh=${Date.now()}` });
  const enabledCounter = await waitForCounter(enabledTabId, 1, 3000);
  assert.equal(enabledCounter, 1, `script execution should be enabled on a fresh tab, counter was ${enabledCounter}`);
  const resetView = (await callTool('browser_evaluate', { tab_id: enabledTabId, script: resetScript })).result;
  assert.equal(resetView.width, enabledOriginal.width);
  assert.equal(resetView.height, enabledOriginal.height);
  assert.equal(resetView.ua, enabledOriginal.ua);
  assert.equal(resetView.language, enabledOriginal.language);
  assert.equal(resetView.platform, enabledOriginal.platform);
  assert.equal(resetView.timezone, enabledOriginal.timezone);
  await callTool('browser_tabs_close', { confirm: true, tab_id: enabledTabId });
  await selectTab(workflowTabId);
  if (!geolocationRestricted) assert.ok(clearEmulation.cleared_items.includes('geolocation'), 'geolocation override was not cleared');
  await clearPermission(siteOrigin, 'geolocation', { confirm: true });
  await clearPermission(siteOrigin, 'screen-wake-lock', { confirm: true });
  console.log('PASS extended emulation (viewport, UA/locale/timezone/geolocation, script execution, idle, wake lock, features/reset) works live');

  const conditions = await callTool('browser_network_conditions', { tab_id: workflowTabId, offline: true, latency_ms: 100, download_throughput_bps: 100000, upload_throughput_bps: 100000 });
  assert.equal(conditions.offline, true);
  const clearConditions = await callTool('browser_clear_network_conditions', { tab_id: workflowTabId });
  assert.equal(clearConditions.cleared, true);

  await callTool('browser_set_permission', { confirm: true, origin: siteOrigin, permission: 'geolocation', setting: 'grant' });
  await callTool('browser_set_permission', { confirm: true, origin: siteOrigin, permission: 'screen-wake-lock', setting: 'grant' });

  const performance = await callTool('browser_performance', { tab_id: workflowTabId, action: 'metrics', duration_ms: 200, include: ['resources', 'vitals'], format: 'summary' });
  assert.equal(performance.action, 'metrics');
  assert.equal(performance.duration_ms, 200);
  assert.equal(typeof performance.resources, 'number');
  assert.ok(performance.vitals && typeof performance.vitals.cls === 'number');
  assert.ok(performance.core_web_vitals && typeof performance.core_web_vitals.cls === 'number');
  assert.equal(typeof performance.core_web_vitals.lcp_final, 'boolean');
  assert.ok(Array.isArray(performance.long_tasks) === false || performance.long_tasks === undefined);

  const performanceTab = await callTool('browser_tabs_open', {
    confirm: true,
    url: `http://127.0.0.1:${sitePort}/performance.html`,
    focus: true,
  });
  const performanceTabId = performanceTab.id ?? performanceTab.tab_id;
  assert.ok(performanceTabId, 'browser_tabs_open did not return a performance fixture tab id.');
  await selectTab(performanceTabId);
  await callTool('browser_wait', { tab_id: performanceTabId, condition: 'text', text: 'resources:200', timeout_ms: 15000 });
  await callTool('browser_wait', { tab_id: performanceTabId, condition: 'text', text: 'shifted', timeout_ms: 5000 });
  const layoutShiftExpression = `(async () => {
    const entries = [];
    const observer = new PerformanceObserver((list) => entries.push(...list.getEntries()));
    try {
      observer.observe({ type: 'layout-shift', buffered: true });
      await new Promise((resolve) => setTimeout(resolve, 100));
    } finally {
      observer.disconnect();
    }
    return {
      supported: PerformanceObserver.supportedEntryTypes,
      entries: entries.map((entry) => ({
        startTime: entry.startTime,
        value: entry.value,
        hadRecentInput: entry.hadRecentInput,
      })),
    };
  })()`;
  const eligibleShift = (evidence) => Array.isArray(evidence?.entries) && evidence.entries.some((entry) =>
    Number.isFinite(entry.value) && entry.value > 0 && entry.hadRecentInput === false);
  let isolatedLayoutShiftEvidence = null;
  const layoutShiftDeadline = Date.now() + 5000;
  while (Date.now() < layoutShiftDeadline && !eligibleShift(isolatedLayoutShiftEvidence)) {
    const result = await callTool('browser_evaluate', { tab_id: performanceTabId, script: layoutShiftExpression });
    isolatedLayoutShiftEvidence = result?.result ?? result;
    if (!eligibleShift(isolatedLayoutShiftEvidence)) await sleep(200);
  }
  const performanceTabMetadata = tabList(await callTool('browser_tabs', {})).find((tab) => tab.id === performanceTabId);
  const performanceTargetId = performanceTabMetadata?.target_id;
  assert.equal(typeof performanceTargetId, 'string', 'The performance tab has no stable target_id.');
  const performanceTargetResponse = await fetchRemoteCdp('/json/list');
  assert.equal(performanceTargetResponse.ok, true, 'Could not list targets for independent performance evidence.');
  const performanceTarget = (await performanceTargetResponse.json()).find((target) => target.id === performanceTargetId);
  assert.ok(performanceTarget?.webSocketDebuggerUrl, 'The exact performance target has no CDP socket.');
  const performanceDirect = await connectCdp(performanceTarget.webSocketDebuggerUrl);
  const mainLayoutShiftEvidence = await evaluateDirect(performanceDirect, layoutShiftExpression);
  assert.ok(eligibleShift(mainLayoutShiftEvidence) && eligibleShift(isolatedLayoutShiftEvidence),
    `Main/isolated worlds lack the same eligible layout shift: ${JSON.stringify({ mainLayoutShiftEvidence, isolatedLayoutShiftEvidence })}`);
  const performanceSnapshot = await callTool('browser_snapshot', { tab_id: performanceTabId });
  const performanceButton = (performanceSnapshot.elements ?? []).find((element) =>
    element.attributes?.id === 'inp-button' || element.id === 'inp-button' || element.label === 'Generate a long interaction');
  assert.ok(performanceButton?.ref, `No real input button ref: ${JSON.stringify(performanceSnapshot).slice(0, 4000)}`);
  await callTool('browser_click', { tab_id: performanceTabId, ref: performanceButton.ref });
  await callTool('browser_wait', { tab_id: performanceTabId, condition: 'text', text: 'inp:done', timeout_ms: 5000 });

  const performanceSummary = await callTool('browser_performance', {
    tab_id: performanceTabId,
    action: 'metrics',
    duration_ms: 200,
    include: ['resources', 'vitals'],
    format: 'summary',
    limit: 200,
  });
  const liveVitals = performanceSummary.core_web_vitals;
  assert.ok(liveVitals, `Missing real core_web_vitals: ${JSON.stringify(performanceSummary).slice(0, 4000)}`);
  assert.ok(Number.isFinite(liveVitals.lcp) && Number.isFinite(liveVitals.lcp_start_time), `No real buffered LCP entry: ${JSON.stringify(liveVitals)}`);
  assert.ok(liveVitals.lcp_start_time >= 0, `Negative LCP startTime: ${liveVitals.lcp_start_time}`);
  assert.equal(liveVitals.lcp_final, false, 'A visible page must not report first-hide LCP finalization.');
  assert.ok(liveVitals.cls > 0, `The real automatic layout shift was not visible to the isolated world: ${JSON.stringify(liveVitals)}`);
  assert.ok(Number.isFinite(liveVitals.inp) && liveVitals.inp >= 40, `The real 120 ms interaction did not produce standard INP: ${JSON.stringify(liveVitals)}`);
  assert.ok(liveVitals.inp_interaction_count >= 1, `No real interactionId was grouped: ${JSON.stringify(liveVitals)}`);
  assert.equal(performanceSummary.resources, 200, 'Summary must report the collected resource count.');
  assert.match(String(performanceSummary.vitals_deprecation ?? ''), /Deprecated/);
  const clockExpression = '({ now: performance.now(), timeOrigin: performance.timeOrigin })';
  const isolatedClockResult = await callTool('browser_evaluate', { tab_id: performanceTabId, script: clockExpression });
  const isolatedClock = isolatedClockResult?.result ?? isolatedClockResult;
  const mainClock = await evaluateDirect(performanceDirect, clockExpression);
  performanceDirect.close();
  const clockEvidence = { isolatedClock, mainClock, lcpStartTime: liveVitals.lcp_start_time };
  assert.ok(Number.isFinite(isolatedClock?.now) && Number.isFinite(isolatedClock?.timeOrigin)
    && Number.isFinite(mainClock?.now) && Number.isFinite(mainClock?.timeOrigin),
  `Missing cross-world clock evidence: ${JSON.stringify(clockEvidence)}`);
  assert.equal(isolatedClock.timeOrigin, mainClock.timeOrigin,
    `Main/isolated performance.timeOrigin differs: ${JSON.stringify(clockEvidence)}`);
  assert.ok(liveVitals.lcp_start_time <= isolatedClock.now && liveVitals.lcp_start_time <= mainClock.now,
    `LCP startTime is not comparable in both worlds: ${JSON.stringify(clockEvidence)}`);

  const performanceJson = await callTool('browser_performance', {
    tab_id: performanceTabId,
    action: 'metrics',
    duration_ms: 100,
    include: ['resources', 'vitals'],
    format: 'json',
    limit: 200,
  });
  assert.ok(Array.isArray(performanceJson.resources), 'JSON metrics must return a resource array.');
  assert.ok(performanceJson.resources.length < 200,
    `The 100000-character page cap did not trim 200 large real resource entries: ${performanceJson.resources.length}`);
  assert.equal(performanceJson.result_truncated?.resources, 200 - performanceJson.resources.length,
    'JSON omission count must equal collected minus returned resources.');
  assert.ok(performanceJson.result_truncated.resources > 0, 'JSON truncation must be explicit.');

  const hiddenPerformancePending = callTool('browser_performance', {
    tab_id: performanceTabId,
    action: 'metrics',
    duration_ms: 2000,
    include: ['vitals'],
    format: 'summary',
  });
  await sleep(250);
  const hiddenBlankTab = await callTool('browser_tabs_open', { confirm: true, url: 'about:blank', focus: true });
  const hiddenBlankTabId = hiddenBlankTab.id ?? hiddenBlankTab.tab_id;
  assert.ok(hiddenBlankTabId, 'Could not open the tab that hides the performance fixture.');
  const hiddenPerformance = await hiddenPerformancePending;
  assert.equal(hiddenPerformance.core_web_vitals?.lcp_final, true,
    `Hiding the page during measurement did not finalize LCP: ${JSON.stringify(hiddenPerformance.core_web_vitals)}`);
  assert.ok(Number.isFinite(hiddenPerformance.core_web_vitals?.lcp_start_time),
    'Buffered LCP history disappeared when the page became hidden.');
  await callTool('browser_tabs_close', { confirm: true, tab_id: hiddenBlankTabId });
  await callTool('browser_tabs_close', { confirm: true, tab_id: performanceTabId });
  await selectTab(workflowTabId);
  console.log('PASS browser_performance proves real isolated-world CWV/INP, visibility finalization, clock comparability, and JSON truncation');

  await callTool('browser_clear_permissions', { confirm: true, origin: siteOrigin, permission: 'geolocation' });
  await callTool('browser_clear_permissions', { confirm: true, origin: siteOrigin, permission: 'screen-wake-lock' });

  writeFileSync(path.join(siteDir, 'axe.html'), `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>axe violations</title></head><body><main><h1>Axe violations</h1><p id="axe-secret">SECRET-AXE-CONTENT</p><img src="data:image/svg+xml;base64,PHN2Zy8+"><button></button><a href="#"></a></main></body></html>`);
  writeFileSync(path.join(siteDir, 'axe-clean.html'), `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>axe clean</title></head><body><main><h1>Axe clean</h1><p>All good.</p><img src="data:image/svg+xml;base64,PHN2Zy8+" alt="decorative"><button>Save</button><a href="#">Link</a></main></body></html>`);
  await callTool('browser_navigate', { url: `http://127.0.0.1:${sitePort}/axe.html` });
  const axeAudit = await callTool('browser_accessibility_audit', { tab_id: workflowTabId, format: 'json' });
  assert.ok(axeAudit.summary.violations >= 2);
  const axeIds = axeAudit.violations.map((rule) => rule.id);
  assert.ok(axeIds.includes('image-alt'));
  assert.ok(axeIds.includes('button-name'));
  const axeJson = JSON.stringify(axeAudit);
  assert.ok(!axeJson.includes('SECRET-AXE-CONTENT'));
  assert.ok(!axeJson.includes('<img'));
  const axeOptIn = await callTool('browser_accessibility_audit', { tab_id: workflowTabId, rules: ['image-alt'], format: 'json' });
  assert.deepEqual(axeOptIn.summary.rules.map((rule) => rule.id), ['image-alt']);
  await callTool('browser_navigate', { url: `http://127.0.0.1:${sitePort}/axe-clean.html` });
  const axeClean = await callTool('browser_accessibility_audit', { tab_id: workflowTabId, format: 'summary' });
  assert.equal(axeClean.summary.violations, 0);
  await callTool('browser_navigate', { url: `http://127.0.0.1:${sitePort}/comprehensive.html` });
  await callTool('browser_evaluate', { tab_id: workflowTabId, script: 'window.__hermesVisualOverlay?.cleanup() ?? false' });
  const visualBaseline = path.join(siteDir, 'visual-baseline.png');
  const visualAnnotation = path.join(siteDir, 'visual-annotation.png');
  const visualNew = await callTool('browser_visual_diff', { tab_id: workflowTabId, baseline_path: visualBaseline, full_page: false, confirm: true });
  assert.equal(visualNew.status, 'new-baseline');
  assert.ok(visualNew.dimensions.width > 0 && visualNew.dimensions.height > 0);
  assert.equal((await stat(visualBaseline)).mode & 0o777, 0o600);
  const visualSame = await callTool('browser_visual_diff', { tab_id: workflowTabId, baseline_path: visualBaseline, full_page: false, tolerance: 0.5 });
  assert.equal(visualSame.status, 'identical', `visual diff status: ${JSON.stringify(visualSame)}`);
  assert.equal(visualSame.severity, 'none');
  assert.equal(visualSame.changed_pixels, 0);
  await callTool('browser_evaluate', { tab_id: workflowTabId, script: "document.querySelector('h1') && (document.querySelector('h1').style.color = 'rgb(255,0,0)')" });
  const visualMinor = await callTool('browser_visual_diff', { tab_id: workflowTabId, baseline_path: visualBaseline, full_page: false, tolerance: 0.5, annotations: true, annotation_path: visualAnnotation, confirm: true });
  assert.equal(visualMinor.severity, 'minor');
  assert.ok(visualMinor.changed_pixels > 0);
  assert.equal((await stat(visualAnnotation)).mode & 0o777, 0o600);
  await callTool('browser_evaluate', { tab_id: workflowTabId, script: "document.querySelector('h1') && (document.querySelector('h1').style.color = '')" });
  await callTool('browser_evaluate', { tab_id: workflowTabId, script: "document.body.style.backgroundColor = 'rgb(12, 24, 96)'" });
  const visualMajor = await callTool('browser_visual_diff', { tab_id: workflowTabId, baseline_path: visualBaseline, full_page: false, tolerance: 0.01 });
  assert.equal(visualMajor.status, 'different');
  assert.equal(visualMajor.severity, 'major');
  await callTool('browser_navigate', { url: `http://127.0.0.1:${sitePort}/comprehensive.html` });
  const visualReset = await callTool('browser_visual_diff', { tab_id: workflowTabId, baseline_path: visualBaseline, full_page: false, update_baseline: true, confirm: true });
  assert.equal(visualReset.status, 'new-baseline');
  console.log('PASS browser_visual_diff new baseline/identical/minor/major/annotations live');

  const cookie = await callTool('browser_cookies_set', { confirm: true, tab_id: workflowTabId, cookie: { name: 'hermes_e2e', value: 'value-1', domain: '127.0.0.1', path: '/', sameSite: 'Lax' } });
  assert.equal(cookie.set, true);
  const cookies = await callTool('browser_cookies_list', { tab_id: workflowTabId, name: 'hermes_e2e' });
  assert.equal(cookies.cookies.length, 1);
  assert.equal(cookies.cookies[0].value, '[REDACTED]');
  const rawCookies = await callTool('browser_cookies_list', { tab_id: workflowTabId, name: 'hermes_e2e', redact: false });
  assert.equal(rawCookies.cookies[0].value, 'value-1');
  const clearCookies = await callTool('browser_cookies_clear', { confirm: true, tab_id: workflowTabId, all: true });
  assert.equal(clearCookies.cleared, true);
  const cookiesAfterClear = await callTool('browser_cookies_list', { tab_id: workflowTabId, name: 'hermes_e2e' });
  assert.equal(cookiesAfterClear.cookies.length, 0);
  await callTool('browser_cookies_set', { confirm: true, tab_id: workflowTabId, cookie: { name: 'hermes_origin_cookie', value: 'origin-only', domain: '127.0.0.1', path: '/', sameSite: 'Lax' } });
  const originClear = await callTool('browser_cookies_clear', { confirm: true, tab_id: workflowTabId, origin: `http://127.0.0.1:${sitePort}` });
  assert.equal(originClear.cleared, true);
  assert.equal(originClear.origin, `http://127.0.0.1:${sitePort}`);
  const originCookiesAfter = await callTool('browser_cookies_list', { tab_id: workflowTabId, name: 'hermes_origin_cookie' });
  assert.equal(originCookiesAfter.cookies.length, 0);
  console.log('PASS permissions/device emulation/network conditions/cookies tools work live');
  console.log('PASS browser_cookies_clear cleared cookies for a specific origin');

  const interceptSet = await callTool('browser_network_intercept', {
    confirm: true,
    tab_id: workflowTabId,
    action: 'set',
    rules: [
      { id: 'mock-json', url_contains: '/__hermes_mock__', action: 'mock', status: 201, content_type: 'application/json', body: '{"mocked":true}' },
      { id: 'block-json', url_contains: '/__hermes_blocked__', action: 'block' },
    ],
  });
  assert.equal(interceptSet.enabled, true);
  const mocked = await callTool('browser_evaluate', { tab_id: workflowTabId, script: "fetch('/__hermes_mock__').then((response) => response.json())" });
  assert.equal(mocked.result.mocked, true);
  const blocked = await callTool('browser_evaluate', { tab_id: workflowTabId, script: "fetch('/__hermes_blocked__').then(() => 'loaded').catch(() => 'blocked')" });
  assert.equal(blocked.result, 'blocked');
  const interceptList = await callTool('browser_network_intercept', { tab_id: workflowTabId, action: 'list' });
  assert.equal(interceptList.rules.length, 2);
  const interceptClear = await callTool('browser_network_intercept', { confirm: true, tab_id: workflowTabId, action: 'clear' });
  assert.equal(interceptClear.enabled, false);
  console.log('PASS network interception mocked, blocked, listed, and cleared Fetch rules');

  const wsTab = await callTool('browser_tabs_open', { confirm: true, url: `http://127.0.0.1:${sitePort}/ws.html`, focus: false });
  const wsTabId = wsTab.id ?? wsTab.tab_id;
  assert.ok(wsTabId, 'browser_tabs_open did not return a WebSocket test tab.');
  await selectTab(wsTabId);
  const waitForWsText = async (text, timeoutMs = 5000) => {
    const result = await callTool('browser_wait', { tab_id: wsTabId, condition: 'text', text, timeout_ms: timeoutMs });
    assert.equal(result.met, true, `Timed out waiting for WebSocket page text: ${text}`);
  };
  const setWsRules = async (rule) => callTool('browser_network_intercept', { confirm: true, tab_id: wsTabId, action: 'set', rules: [rule] });

  // REL-11 (1): attach an INDEPENDENT direct CDP client to the same tab so the
  // trusted/cdp_request_id claims can be cross-checked against real
  // browser-generated Network.webSocket* evidence (same target, same requestId
  // space as the extension's chrome.debugger session).
  const wsPageTarget = await findPageTarget('/ws.html');
  const wsDirect = await connectCdp(wsPageTarget.webSocketDebuggerUrl);
  await wsDirect.send('Network.enable');
  await wsDirect.send('Runtime.enable');
  const waitForWsEvent = async (predicate, timeoutMs, label) => {
    const deadline = Date.now() + timeoutMs;
    let events = [];
    while (Date.now() < deadline) {
      const result = await callTool('browser_network_intercept', { tab_id: wsTabId, action: 'events', limit: 100, redact: false });
      events = result.events ?? [];
      const match = events.find(predicate);
      if (match) return match;
      await sleep(200);
    }
    throw new Error(`Timed out waiting for WS ${label}. Events: ${JSON.stringify(events).slice(0, 2500)}`);
  };

  await setWsRules({ id: 'ws-continue', protocol: 'websocket', url_contains: '/ws', action: 'continue' });
  await callTool('browser_navigate', { tab_id: wsTabId, url: `http://127.0.0.1:${sitePort}/ws.html` });
  await waitForWsText('echo:hello-from-page');
  const continueEvents = await callTool('browser_network_intercept', { tab_id: wsTabId, action: 'events', limit: 100 });
  assert.ok(continueEvents.events.some((event) => event.kind === 'open' && event.url.includes('/ws')));
  assert.ok(continueEvents.events.some((event) => event.kind === 'message' && event.data === 'echo:hello-from-page'));

  // REL-11 (1a): the genuine continued open/send/message events must be
  // corroborated as trusted:true with a cdp_request_id that our INDEPENDENT
  // CDP session also observed as real browser Network.webSocket* evidence.
  const trustedOpen = await waitForWsEvent((event) => event.kind === 'open' && event.trusted === true, 8000, 'trusted open event');
  const trustedSend = await waitForWsEvent((event) => event.kind === 'send' && event.data === 'hello-from-page' && event.trusted === true, 8000, 'trusted send event');
  const trustedMessage = await waitForWsEvent((event) => event.kind === 'message' && event.data === 'echo:hello-from-page' && event.trusted === true, 8000, 'trusted message event');
  for (const event of [trustedOpen, trustedSend, trustedMessage]) {
    assert.equal(typeof event.cdp_request_id, 'string', `trusted ${event.kind} event missed cdp_request_id: ${JSON.stringify(event)}`);
    assert.ok(event.cdp_request_id.length > 0, `trusted ${event.kind} event had an empty cdp_request_id`);
  }
  const observedCreated = await waitForTrue(() => {
    const created = wsDirect.events.filter((message) => message.method === 'Network.webSocketCreated');
    return created.length > 0 ? created : null;
  }, 5000, 'independent CDP webSocketCreated evidence');
  const observedCreatedIds = new Set(observedCreated.map((message) => message.params?.requestId));
  for (const event of [trustedOpen, trustedSend, trustedMessage]) {
    assert.ok(
      observedCreatedIds.has(event.cdp_request_id),
      `cdp_request_id ${event.cdp_request_id} for trusted ${event.kind} was not observed by the independent CDP session (saw: ${[...observedCreatedIds].join(', ')})`,
    );
  }
  const openEvidence = observedCreated.find((message) => message.params?.requestId === trustedOpen.cdp_request_id);
  assert.ok(String(openEvidence.params?.url ?? '').includes('/ws'), `independent webSocketCreated evidence had unexpected url: ${JSON.stringify(openEvidence.params)}`);
  const frameEvidence = await waitForTrue(() => {
    const frames = wsDirect.events.filter((message) => message.method === 'Network.webSocketFrameReceived' && message.params?.requestId === trustedMessage.cdp_request_id);
    return frames.some((message) => message.params?.response?.payloadData === 'echo:hello-from-page') ? frames : null;
  }, 5000, 'independent CDP frame evidence for the echo');
  assert.ok(frameEvidence.length > 0);

  // REL-11 (1b): well-formed FORGED binding payloads (correct session id, no
  // matching browser evidence) must remain trusted:false with no cdp_request_id.
  const forgeResult = await evaluateDirect(wsDirect, `(() => {
    // The mutable legacy registry is intentionally gone. The page can still
    // discover the binding and its session id (bindingName) to attempt forgery;
    // corroboration must reject these calls without matching CDP evidence.
    const binding = Object.getOwnPropertyNames(window).find((key) => key.startsWith('hermes_ws_'));
    if (!binding) return 'no-binding';
    window[binding](JSON.stringify({ kind: 'open', session: binding, seq: 990001, url: 'ws://127.0.0.1:${wsPort}/forged-never-opened' }));
    window[binding](JSON.stringify({ kind: 'message', session: binding, seq: 990002, direction: 'in', url: 'ws://127.0.0.1:${wsPort}/ws', data: 'forged-uncorrelated-payload' }));
    return 'forged';
  })()`);
  assert.equal(forgeResult, 'forged', 'could not forge binding payloads from the page main world');
  const forgedOpen = await waitForWsEvent((event) => event.kind === 'open' && String(event.url ?? '').includes('/forged-never-opened'), 5000, 'forged open event');
  assert.equal(forgedOpen.trusted, false, `forged open event must stay untrusted: ${JSON.stringify(forgedOpen)}`);
  assert.equal(forgedOpen.cdp_request_id, undefined, `forged open event must not carry cdp_request_id: ${JSON.stringify(forgedOpen)}`);
  const forgedMessage = await waitForWsEvent((event) => event.kind === 'message' && event.data === 'forged-uncorrelated-payload', 5000, 'forged message event');
  assert.equal(forgedMessage.trusted, false, `forged message event must stay untrusted: ${JSON.stringify(forgedMessage)}`);
  assert.equal(forgedMessage.cdp_request_id, undefined, `forged message event must not carry cdp_request_id: ${JSON.stringify(forgedMessage)}`);
  console.log('PASS REL-11 genuine continued WS open/send/message events are trusted with real CDP request ids; forged uncorrelated events stay untrusted');

  await setWsRules({ id: 'ws-mock', protocol: 'websocket', url_contains: '/ws', action: 'mock', messages: [{ data: 'mocked', delay_ms: 0 }] });
  await callTool('browser_navigate', { tab_id: wsTabId, url: `http://127.0.0.1:${sitePort}/ws.html` });
  try {
    await waitForWsText('mocked');
  } catch (error) {
    const status = await callTool('browser_evaluate', { tab_id: wsTabId, script: "document.getElementById('status').textContent" });
    const interceptor = await callTool('browser_network_intercept', { tab_id: wsTabId, action: 'status' });
    console.log('WS mock debug status:', status.result);
    console.log('WS mock debug interceptor:', JSON.stringify(interceptor.interceptor));
    throw error;
  }
  const mockEvents = await callTool('browser_network_intercept', { tab_id: wsTabId, action: 'events', limit: 100 });
  assert.ok(mockEvents.events.some((event) => event.kind === 'open' && event.mocked));
  assert.ok(mockEvents.events.some((event) => event.kind === 'message' && event.data === 'mocked'));
  // REL-11 (1c): mocked events never have real browser evidence and must stay untrusted.
  const mockEventsRaw = await callTool('browser_network_intercept', { tab_id: wsTabId, action: 'events', limit: 100, redact: false });
  assert.ok(mockEventsRaw.events.length > 0, 'mock phase recorded no events');
  for (const event of mockEventsRaw.events) {
    assert.equal(event.trusted, false, `mocked event must stay untrusted: ${JSON.stringify(event)}`);
    assert.equal(event.cdp_request_id, undefined, `mocked event must not carry cdp_request_id: ${JSON.stringify(event)}`);
  }

  await setWsRules({ id: 'ws-block', protocol: 'websocket', url_contains: '/ws', action: 'block' });
  await callTool('browser_navigate', { tab_id: wsTabId, url: `http://127.0.0.1:${sitePort}/ws.html` });
  await waitForWsText('blocked');
  const blockEvents = await callTool('browser_network_intercept', { tab_id: wsTabId, action: 'events', limit: 100 });
  assert.ok(blockEvents.events.some((event) => event.kind === 'blocked'));
  // REL-11 (1d): blocked events are not corroboratable and must stay untrusted.
  const blockEventsRaw = await callTool('browser_network_intercept', { tab_id: wsTabId, action: 'events', limit: 100, redact: false });
  const blockedRaw = blockEventsRaw.events.find((event) => event.kind === 'blocked');
  assert.ok(blockedRaw, 'block phase recorded no blocked event');
  assert.equal(blockedRaw.trusted, false, `blocked event must stay untrusted: ${JSON.stringify(blockedRaw)}`);
  assert.equal(blockedRaw.cdp_request_id, undefined, `blocked event must not carry cdp_request_id: ${JSON.stringify(blockedRaw)}`);

  await callTool('browser_network_intercept', { confirm: true, action: 'clear', tab_id: wsTabId });
  wsDirect.close();
  await callTool('browser_tabs_close', { confirm: true, tab_id: wsTabId });
  console.log('PASS WebSocket interception continued, mocked, blocked, and exposed redacted events');
  console.log('PASS REL-11 mocked and blocked WS events remain trusted:false without cdp_request_id');

  // REL-11 (2): installing and clearing a rule in the SAME document must
  // restore the native WebSocket constructor by identity, without navigation,
  // and a real new socket must send/receive an echo afterwards.
  const manualTab = await callTool('browser_tabs_open', { confirm: true, url: `http://127.0.0.1:${sitePort}/ws-manual.html?case=manual`, focus: false });
  const manualTabId = manualTab.id ?? manualTab.tab_id;
  assert.ok(manualTabId, 'browser_tabs_open did not return a WS manual fixture tab.');
  await selectTab(manualTabId);
  const manualTarget = await findPageTarget('ws-manual.html?case=manual');
  const manualDirect = await connectCdp(manualTarget.webSocketDebuggerUrl);
  await manualDirect.send('Runtime.enable');
  const readManualState = () => evaluateDirect(manualDirect, `(() => ({
    token: window.__loadToken ?? null,
    nativeSaved: typeof window.__nativeWS === 'function',
    identityIntact: window.WebSocket === window.__nativeWS,
    restoreHandlePresent: Object.getOwnPropertyNames(window).some((key) => key.startsWith('__hermesWsRestore_') && typeof window[key] === 'function'),
  }))()`);
  const baselineManual = await readManualState();
  assert.equal(baselineManual.nativeSaved, true, 'fixture did not save the pre-install native constructor');
  assert.equal(baselineManual.identityIntact, true, 'fixture must start with the native WebSocket constructor');
  assert.ok(baselineManual.token, 'fixture did not set a load token');

  await callTool('browser_network_intercept', { confirm: true, tab_id: manualTabId, action: 'set', rules: [{ id: 'ws-manual-continue', protocol: 'websocket', url_contains: '/ws', action: 'continue' }] });
  const wrappedManual = await readManualState();
  assert.equal(wrappedManual.identityIntact, false, 'rule install must wrap WebSocket in the same document');
  assert.equal(wrappedManual.restoreHandlePresent, true, 'rule install must register the interceptor in the same document');
  assert.equal(wrappedManual.token, baselineManual.token, 'rule install must not navigate the document');

  await callTool('browser_network_intercept', { confirm: true, tab_id: manualTabId, action: 'clear' });
  const restoredManual = await waitForTrue(async () => {
    const state = await readManualState();
    return state.identityIntact ? state : null;
  }, 8000, 'same-document native WebSocket identity restoration');
  assert.equal(restoredManual.token, baselineManual.token, 'rule clear must restore without navigating the document');
  const manualStatus = await callTool('browser_network_intercept', { tab_id: manualTabId, action: 'status' });
  assert.equal(manualStatus.interceptor.installed, false, 'interceptor must be uninstalled after clear');

  const manualEcho = await evaluateDirect(manualDirect, `window.__openEcho('after-restore-echo')`);
  assert.equal(manualEcho?.opened, true, `post-restore socket did not open: ${JSON.stringify(manualEcho)}`);
  assert.equal(manualEcho?.echo, 'echo:after-restore-echo', `post-restore echo mismatch: ${JSON.stringify(manualEcho)}`);
  assert.ok(
    wsServerLog.some((entry) => entry.event === 'message' && entry.data === 'after-restore-echo'),
    'the real WS server never received the post-restore message',
  );

  // The cleared interceptor must also stay gone for FUTURE documents: the
  // new-document script is removed through the CDP identifier field, so a
  // fresh navigation must start clean (no restoration handle, native constructor).
  await callTool('browser_navigate', { tab_id: manualTabId, url: `http://127.0.0.1:${sitePort}/ws-manual.html?case=manual-next` });
  const nextDocument = await waitForTrue(async () => {
    const state = await readManualState();
    return state.token && state.token !== baselineManual.token ? state : null;
  }, 8000, 'post-clear navigation to a fresh document');
  assert.equal(nextDocument.restoreHandlePresent, false, 'a future document must not re-install the cleared interceptor');
  assert.equal(nextDocument.identityIntact, true, 'a future document must start with the native WebSocket constructor');
  console.log('PASS REL-11 same-document rule install/clear restores native WebSocket identity without navigation; real echo succeeds; future documents start clean');
  manualDirect.close();
  await callTool('browser_tabs_close', { confirm: true, tab_id: manualTabId });

  // REL-11 (3): prove ACTUAL MV3 worker-restart recovery with browser-level CDP
  // Target commands: stop the extension worker, prove the target changed,
  // wait for bridge recovery, and assert the already-loaded page is restored
  // without navigation and rules are NOT resumed.
  const restartTab = await callTool('browser_tabs_open', { confirm: true, url: `http://127.0.0.1:${sitePort}/ws-manual.html?case=restart`, focus: false });
  const restartTabId = restartTab.id ?? restartTab.tab_id;
  assert.ok(restartTabId, 'browser_tabs_open did not return a WS restart fixture tab.');
  await selectTab(restartTabId);
  const restartTarget = await findPageTarget('ws-manual.html?case=restart');
  let restartDirect = await connectCdp(restartTarget.webSocketDebuggerUrl);
  await restartDirect.send('Runtime.enable');
  const readRestartState = async () => {
    const expression = `(() => ({
      token: window.__loadToken ?? null,
      identityIntact: window.WebSocket === window.__nativeWS,
      restoreHandlePresent: Object.getOwnPropertyNames(window).some((key) => key.startsWith('__hermesWsRestore_') && typeof window[key] === 'function'),
    }))()`;
    try {
      return await evaluateDirect(restartDirect, expression);
    } catch {
      // The independent session is browser-mediated and should survive a worker
      // restart; reconnect once if the target ever drops it.
      try { restartDirect.close(); } catch {}
      restartDirect = await connectCdp(restartTarget.webSocketDebuggerUrl);
      await restartDirect.send('Runtime.enable');
      return evaluateDirect(restartDirect, expression);
    }
  };
  const baselineRestart = await readRestartState();
  assert.equal(baselineRestart.identityIntact, true, 'restart fixture must start with the native WebSocket constructor');
  assert.ok(baselineRestart.token, 'restart fixture did not set a load token');

  // Install a BLOCK rule in the same document (no navigation): the page wraps
  // and the recovery metadata is persisted to chrome.storage.session.
  await callTool('browser_network_intercept', { confirm: true, tab_id: restartTabId, action: 'set', rules: [{ id: 'ws-restart-block', protocol: 'websocket', url_contains: '/ws', action: 'block' }] });
  const wrappedRestart = await readRestartState();
  assert.equal(wrappedRestart.identityIntact, false, 'block-rule install must wrap WebSocket in the same document');
  assert.equal(wrappedRestart.restoreHandlePresent, true, 'block-rule install must register the interceptor');
  assert.equal(wrappedRestart.token, baselineRestart.token, 'block-rule install must not navigate the document');
  const blockedEcho = await evaluateDirect(restartDirect, `window.__openEcho('pre-restart-blocked')`);
  assert.equal(blockedEcho?.opened, false, `block rule must prevent the socket before restart: ${JSON.stringify(blockedEcho)}`);
  assert.match(String(blockedEcho?.error ?? ''), /Blocked by Hermes Browser interception rule ws-restart-block/);

  // The persisted recovery entry (read through the still-open options page,
  // which shares the extension's chrome.storage.session) must contain only
  // non-secret restoration metadata.
  const readSessionStorage = () => evaluateWithRetry(cdp, 'chrome.storage.session.get(null)', 5);
  const storedBefore = await readSessionStorage();
  const recoveryKey = Object.keys(storedBefore ?? {}).find((key) => key.startsWith('hermesWsRecovery:') && storedBefore[key]?.tabId === restartTabId);
  assert.ok(recoveryKey, `no persisted WS recovery entry for tab ${restartTabId}. Keys: ${Object.keys(storedBefore ?? {}).join(', ')}`);
  const recoveryEntry = storedBefore[recoveryKey];
  assert.deepEqual(
    Object.keys(recoveryEntry).sort(),
    ['bindingName', 'scriptId', 'sessionId', 'tabId', 'version'],
    `recovery entry must persist only non-secret metadata: ${JSON.stringify(recoveryEntry)}`,
  );
  assert.equal(recoveryEntry.version, 1);

  // Browser-level CDP: locate the extension MV3 worker target.
  const browserCdp = await connectBrowserCdp();
  await browserCdp.send('Target.setDiscoverTargets', { discover: true }).catch(() => {});
  const findWorkerTarget = async () => {
    const { targetInfos = [] } = await browserCdp.send('Target.getTargets');
    return targetInfos.find((target) => target.type === 'service_worker' && target.url === `chrome-extension://${extensionId}/background.js`) ?? null;
  };

  // External-blocker boundary: discovering and stopping the worker depend on
  // browser-level CDP command support. If the browser refuses those commands,
  // report the exact blocker and keep subitem (3) open instead of failing the
  // suite or faking the proof. Once the stop succeeds, every remaining
  // assertion below is a hard REL-11 requirement.
  let workerBefore = null;
  try {
    workerBefore = await waitForTrue(() => findWorkerTarget(), 10000, 'extension worker target');
    console.log(`REL-11 worker target before restart: ${workerBefore.targetId}`);

    // The ServiceWorker CDP domain is not exposed on the browser target in
    // this Chromium; record the exact blocker, then use Target.closeTarget
    // for the stop itself.
    try {
      await browserCdp.send('ServiceWorker.enable');
      console.log('REL-11 ServiceWorker.enable unexpectedly available on the browser target');
    } catch (error) {
      console.log(`REL-11 ServiceWorker domain unavailable at browser level (${String(error.message).slice(0, 200)}); stopping the MV3 worker via Target.closeTarget`);
    }
    // Direct restoration proof: authorize the destructive target operation in
    // the harness, but never add an unsupported confirm property to CDP itself.
    await assertLiveCallConfirmed('browser_tabs_close', { confirm: true });
    await browserCdp.send('Target.closeTarget', { targetId: workerBefore.targetId });
    await waitForTrue(async () => {
      const { targetInfos = [] } = await browserCdp.send('Target.getTargets');
      return targetInfos.some((target) => target.targetId === workerBefore.targetId) ? null : true;
    }, 10000, 'old worker target to disappear');
    console.log(`REL-11 worker target ${workerBefore.targetId} stopped via Target.closeTarget`);
  } catch (error) {
    console.log(`REL-11 (3) OPEN — external blocker while discovering/stopping the MV3 worker via browser-level CDP: ${String(error?.message ?? error).slice(0, 400)}`);
    workerBefore = null;
    // Best-effort wake so later suite sections are not affected by a half-done stop.
    void evaluateWithRetry(cdp, `chrome.runtime.sendMessage({ type: 'hermes-browser-status' }).then(() => true).catch(() => false)`, 2).catch(() => {});
  }

  if (workerBefore) {
    // Wake the worker through genuine browser mechanisms: a runtime message
    // from the still-open options page, and a throwaway tab open/close
    // (chrome.tabs.onRemoved). The extension's 30s bridge alarm is a backstop.
    void evaluateWithRetry(cdp, `chrome.runtime.sendMessage({ type: 'hermes-browser-status' }).then(() => true).catch(() => false)`, 2).catch(() => {});
    await assertLiveCallConfirmed('browser_tabs_open', { url: 'about:blank', confirm: true });
    const throwaway = await browserCdp.send('Target.createTarget', { url: 'about:blank', background: true });
    await sleep(300);
    await assertLiveCallConfirmed('browser_tabs_close', { confirm: true });
    await browserCdp.send('Target.closeTarget', { targetId: throwaway.targetId }).catch(() => {});

    const workerAfter = await waitForTrue(async () => {
      const worker = await findWorkerTarget();
      return worker && worker.targetId !== workerBefore.targetId ? worker : null;
    }, 45000, 'restarted extension worker target with a new targetId');
    assert.notEqual(workerAfter.targetId, workerBefore.targetId, 'worker targetId must change across the restart');
    console.log(`REL-11 worker restarted: ${workerBefore.targetId} -> ${workerAfter.targetId}`);

    // Wait for the bridge to recover (the restarted worker reconnects after
    // recoverAttachedTabs/recoverWsInterceptors have run).
    await waitForTrue(async () => {
      const raw = await callToolRaw('browser_status', {});
      if (raw?.isError) return null;
      const status = parseMcpToolResult(raw);
      return status?.connected === true ? status : null;
    }, 45000, 'bridge recovery after worker restart');
    console.log('REL-11 bridge recovered after worker restart');

    // The already-loaded page must be restored in the SAME document (identity
    // back to the pre-install native constructor and the same load token).
    // An opaque per-session handle may remain present but inert after restore.
    let restoredRestart;
    try {
      restoredRestart = await waitForTrue(async () => {
        const state = await readRestartState();
        return state.identityIntact ? state : null;
      }, 15000, 'page restoration after worker restart');
    } catch (error) {
      // Failure diagnostics: distinguish "recovery entry gone", "tab not
      // re-attached", and "restoration evaluate failed/returned false".
      const diag = {};
      try { diag.pageState = await readRestartState(); } catch (diagError) { diag.pageStateError = String(diagError?.message ?? diagError).slice(0, 300); }
      try {
        diag.pageRegistrySessionId = await evaluateDirect(restartDirect, `(() => {
          const key = Object.getOwnPropertyNames(window).find((candidate) => candidate.startsWith('__hermesWsRestore_'));
          return key ? window[key]?.sessionId ?? null : null;
        })()`);
      } catch (diagError) { diag.pageRegistryError = String(diagError?.message ?? diagError).slice(0, 300); }
      try {
        const stored = await readSessionStorage();
        diag.sessionKeys = Object.keys(stored ?? {});
        diag.recoveryEntry = Object.entries(stored ?? {}).find(([key]) => key.startsWith('hermesWsRecovery:') && stored[key]?.tabId === restartTabId)?.[1] ?? null;
        if (diag.recoveryEntry) {
          try {
            diag.manualRestoreResult = await evaluateDirect(restartDirect, buildRestorationSource({ sessionId: diag.recoveryEntry.sessionId }));
          } catch (diagError) { diag.manualRestoreError = String(diagError?.message ?? diagError).slice(0, 300); }
        }
      } catch (diagError) { diag.sessionStorageError = String(diagError?.message ?? diagError).slice(0, 300); }
      try {
        diag.debuggerTargets = await evaluateWithRetry(cdp, 'chrome.debugger.getTargets()', 3);
      } catch (diagError) { diag.debuggerTargetsError = String(diagError?.message ?? diagError).slice(0, 300); }
      console.log(`REL-11 restoration diagnostics: ${JSON.stringify(diag).slice(0, 4000)}`);
      throw error;
    }
    assert.equal(restoredRestart.token, baselineRestart.token, 'worker-restart restoration must not navigate the document');

    // The recovery pass must have consumed the persisted entry.
    await waitForTrue(async () => {
      const stored = await readSessionStorage();
      const remaining = Object.keys(stored ?? {}).filter((key) => key.startsWith('hermesWsRecovery:') && stored[key]?.tabId === restartTabId);
      return remaining.length === 0 ? true : null;
    }, 10000, 'recovery entry cleanup after worker restart');

    // Rules must NOT be resumed by the restarted worker.
    const restartStatus = await callTool('browser_network_intercept', { tab_id: restartTabId, action: 'status' });
    assert.equal(restartStatus.enabled, false, `rules must not be resumed after worker restart: ${JSON.stringify(restartStatus)}`);
    assert.deepEqual(restartStatus.rules, [], 'intercept rules must be empty after worker restart');
    assert.equal(restartStatus.interceptor.installed, false, 'interceptor must not be reinstalled after worker restart');

    // The previously blocked URL must now open a real native socket and echo.
    const postRestartEcho = await evaluateDirect(restartDirect, `window.__openEcho('after-restart-echo')`);
    assert.equal(postRestartEcho?.opened, true, `post-restart socket did not open: ${JSON.stringify(postRestartEcho)}`);
    assert.equal(postRestartEcho?.echo, 'echo:after-restart-echo', `post-restart echo mismatch: ${JSON.stringify(postRestartEcho)}`);
    assert.ok(
      wsServerLog.some((entry) => entry.event === 'message' && entry.data === 'after-restart-echo'),
      'the real WS server never received the post-restart message',
    );
    console.log('PASS REL-11 MV3 worker restart restored the loaded page without navigation and did not resume rules');
  }
  restartDirect.close();
  await callTool('browser_network_intercept', { confirm: true, action: 'clear', tab_id: restartTabId }).catch(() => {});
  await callTool('browser_tabs_close', { confirm: true, tab_id: restartTabId }).catch(() => {});
  // Closing the selected restart tab intentionally reconciles selection to null.
  // Later fixtures exercise selected-tab operations on the still-attached
  // workflow tab, so re-establish that selection explicitly after recovery.
  await selectTab(workflowTabId);
  browserCdp.close();

  const cpuStart = await callTool('browser_trace', { tab_id: workflowTabId, action: 'start', mode: 'cpu' });
  assert.equal(cpuStart.active, true);
  await callTool('browser_evaluate', { tab_id: workflowTabId, script: '(() => { let total = 0; for (let i = 0; i < 200000; i += 1) total += i; return total; })()' });
  const cpuStop = await callTool('browser_trace', { tab_id: workflowTabId, action: 'stop' });
  assert.equal(cpuStop.mode, 'cpu');
  assert.equal(cpuStop.active, false);
  assert.ok(Array.isArray(cpuStop.top_functions));
  const cpuStatus = await callTool('browser_trace', { tab_id: workflowTabId, action: 'status' });
  assert.equal(cpuStatus.active, false);
  const traceStart = await callTool('browser_trace', { tab_id: workflowTabId, action: 'start', mode: 'trace', categories: 'toplevel,v8.execute,devtools.timeline' });
  assert.equal(traceStart.active, true);
  await callTool('browser_evaluate', { tab_id: workflowTabId, script: '(() => { let total = 0; for (let i = 0; i < 50000; i += 1) total += i * 2; return total; })()' });
  const traceStop = await callTool('browser_trace', { tab_id: workflowTabId, action: 'stop' });
  assert.equal(traceStop.mode, 'trace');
  assert.equal(traceStop.active, false);
  assert.ok(Array.isArray(traceStop.top_events));
  const traceStatus = await callTool('browser_trace', { tab_id: workflowTabId, action: 'status' });
  assert.equal(traceStatus.active, false);
  console.log('PASS runtime CPU profiler and CDP tracing started, summarized, and stopped');

  const storageOrigin = `http://127.0.0.1:${sitePort}`;
  await callTool('browser_evaluate', { tab_id: workflowTabId, script: "caches.open('hermes-cache-check').then((cache) => cache.put('/__cache__', new Response('ok')))" });
  await callTool('browser_evaluate', { tab_id: workflowTabId, script: "caches.open('hermes-evict-check').then((cache) => cache.put('/__cache2__', new Response('ok')))" });
  const swRegistration = await callTool('browser_evaluate', { tab_id: workflowTabId, script: "(async () => { const registration = await navigator.serviceWorker.register('/sw.js'); const started = Date.now(); while (!registration.active && Date.now() - started < 10000) await new Promise((resolve) => setTimeout(resolve, 100)); return { scope: registration.scope, active: registration.active ? registration.active.scriptURL : null, state: registration.active ? registration.active.state : null }; })()" });
  assert.ok(swRegistration.result?.active, `service worker should activate: ${JSON.stringify(swRegistration)}`);
  const quota = await callTool('browser_storage', { tab_id: workflowTabId, action: 'quota', origin: storageOrigin });
  assert.equal(quota.origin, storageOrigin);
  assert.ok(quota.usage_bytes === null || typeof quota.usage_bytes === 'number');
  const serviceWorkers = await callTool('browser_storage', { tab_id: workflowTabId, action: 'service_workers', origin: storageOrigin });
  assert.ok(Array.isArray(serviceWorkers.service_workers));
  const sw = serviceWorkers.service_workers.find((item) => String(item.script_url ?? item.url).endsWith('/sw.js'));
  assert.ok(sw, `service worker not listed: ${JSON.stringify(serviceWorkers.service_workers)}`);
  assert.ok(sw.scope, 'service worker scope missing');
  const swUpdated = await callTool('browser_storage', { confirm: true, tab_id: workflowTabId, action: 'service_workers', origin: storageOrigin, sw_action: 'update', scope_url: sw.scope });
  assert.equal(swUpdated.ok, true);
  writeFileSync(path.join(siteDir, 'sw.js'), SW_V2_SOURCE);
  const swUpdated2 = await callTool('browser_storage', { confirm: true, tab_id: workflowTabId, action: 'service_workers', origin: storageOrigin, sw_action: 'update', scope_url: sw.scope });
  assert.equal(swUpdated2.ok, true);
  const swSkipped = await callTool('browser_storage', { tab_id: workflowTabId, action: 'service_workers', origin: storageOrigin, sw_action: 'skip_waiting', scope_url: sw.scope, confirm: true });
  assert.equal(swSkipped.ok, true);
  assert.equal(swSkipped.skipped, true, `skip_waiting did not report a waiting worker: ${JSON.stringify(swSkipped)}`);
  const evictedCache = await callTool('browser_storage', { tab_id: workflowTabId, action: 'caches', origin: storageOrigin, evict: true, cache_name: 'hermes-evict-check', confirm: true });
  assert.ok(evictedCache.evicted.includes('hermes-evict-check'), `Cache eviction did not report the cache: ${JSON.stringify(evictedCache)}`);
  const cachesAfterEvict = await callTool('browser_storage', { tab_id: workflowTabId, action: 'caches', origin: storageOrigin });
  assert.ok(!cachesAfterEvict.caches.includes('hermes-evict-check'), `Evicted cache still listed: ${JSON.stringify(cachesAfterEvict)}`);
  const swUnregistered = await callTool('browser_storage', { tab_id: workflowTabId, action: 'service_workers', origin: storageOrigin, sw_action: 'unregister', scope_url: sw.scope, confirm: true });
  assert.equal(swUnregistered.ok, true);
  const swAfterUnregister = await callTool('browser_storage', { tab_id: workflowTabId, action: 'service_workers', origin: storageOrigin });
  assert.ok(!swAfterUnregister.service_workers.some((item) => item.scope === sw.scope || String(item.script_url ?? item.url).endsWith('/sw.js')), `unregistered service worker still listed: ${JSON.stringify(swAfterUnregister.service_workers)}`);
  let swUnknownError = '';
  try {
    await callTool('browser_storage', { confirm: true, tab_id: workflowTabId, action: 'service_workers', origin: storageOrigin, sw_action: 'update', scope_url: 'https://example.com/not-registered' });
  } catch (error) {
    swUnknownError = String(error);
  }
  assert.match(swUnknownError, /No service worker registration matched/, `unknown SW scope did not fail cleanly: ${swUnknownError}`);
  let cacheUnknownError = '';
  try {
    await callTool('browser_storage', { tab_id: workflowTabId, action: 'caches', origin: storageOrigin, evict: true, cache_name: 'hermes-missing-cache', confirm: true });
  } catch (error) {
    cacheUnknownError = String(error);
  }
  assert.match(cacheUnknownError, /Cache not found/, `unknown cache did not fail cleanly: ${cacheUnknownError}`);
  const caches = await callTool('browser_storage', { tab_id: workflowTabId, action: 'caches', origin: storageOrigin });
  assert.ok(caches.caches.includes('hermes-cache-check'), `Cache Storage did not list hermes-cache-check: ${JSON.stringify(caches)}`);
  const clearStorage = await callTool('browser_storage', { tab_id: workflowTabId, action: 'clear', origin: storageOrigin, storage_types: 'cache_storage', confirm: true });
  assert.equal(clearStorage.cleared, true);
  const cachesAfter = await callTool('browser_storage', { tab_id: workflowTabId, action: 'caches', origin: storageOrigin });
  assert.ok(!cachesAfter.caches.includes('hermes-cache-check'));
  console.log('PASS storage quota, service workers update/skip_waiting/unregister, Cache Storage eviction, and confirmed clearing work live');

  await callTool('browser_evaluate', { tab_id: workflowTabId, script: `
    localStorage.setItem('hermes_kv_plain', 'value-1');
    localStorage.setItem('hermes_kv_secret', 'super-secret');
    sessionStorage.setItem('hermes_state', 'state-value');
    new Promise((resolve, reject) => {
      const request = indexedDB.open('hermes_kv_e2e', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('items');
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction('items', 'readwrite');
        tx.objectStore('items').put({ hello: 'world' }, 'key-1');
        tx.objectStore('items').put('supersecret', 'api_key');
        tx.oncomplete = () => { db.close(); resolve('indexeddb-ready'); };
        tx.onerror = () => reject(tx.error);
      };
      request.onerror = () => reject(request.error);
    });
  ` });
  const kvKeys = await callTool('browser_storage', { tab_id: workflowTabId, action: 'keys', storage: 'local_storage' });
  assert.ok(kvKeys.keys.some((entry) => entry.key === 'hermes_kv_plain'));
  assert.ok(kvKeys.keys.some((entry) => entry.key === '[REDACTED]'));
  assert.doesNotMatch(JSON.stringify(kvKeys), /super-secret/);
  const kvRawKeys = await callTool('browser_storage', { tab_id: workflowTabId, action: 'keys', storage: 'local_storage', redact: false });
  assert.ok(kvRawKeys.keys.some((entry) => entry.key === 'hermes_kv_secret'));

  const kvPlain = await callTool('browser_storage', { tab_id: workflowTabId, action: 'get', storage: 'local_storage', key: 'hermes_kv_plain' });
  assert.equal(kvPlain.value, 'value-1');
  const kvSecret = await callTool('browser_storage', { tab_id: workflowTabId, action: 'get', storage: 'local_storage', key: 'hermes_kv_secret' });
  assert.equal(kvSecret.value, '[REDACTED]');
  assert.equal(kvSecret.redacted, true);
  const kvSecretRaw = await callTool('browser_storage', { tab_id: workflowTabId, action: 'get', storage: 'local_storage', key: 'hermes_kv_secret', redact: false });
  assert.equal(kvSecretRaw.value, 'super-secret');
  const kvSession = await callTool('browser_storage', { tab_id: workflowTabId, action: 'get', storage: 'session_storage', key: 'hermes_state' });
  assert.equal(kvSession.value, 'state-value');

  const kvSet = await callTool('browser_storage', { tab_id: workflowTabId, action: 'set', storage: 'local_storage', key: 'hermes_kv_new', value: 'new-value', confirm: true });
  assert.equal(kvSet.written, true);
  assert.equal((await callTool('browser_storage', { tab_id: workflowTabId, action: 'get', storage: 'local_storage', key: 'hermes_kv_new' })).value, 'new-value');
  const kvDelete = await callTool('browser_storage', { tab_id: workflowTabId, action: 'delete', storage: 'local_storage', key: 'hermes_kv_new', confirm: true });
  assert.equal(kvDelete.deleted, true);
  assert.equal((await callTool('browser_storage', { tab_id: workflowTabId, action: 'get', storage: 'local_storage', key: 'hermes_kv_new' })).found, false);

  const kvIdbKeys = await callTool('browser_storage', { tab_id: workflowTabId, action: 'keys', storage: 'indexeddb', store: 'items' });
  assert.ok(kvIdbKeys.keys.some((entry) => entry.key === 'key-1'));
  assert.ok(kvIdbKeys.keys.some((entry) => entry.key === '[REDACTED]'));
  const kvIdbGet = await callTool('browser_storage', { tab_id: workflowTabId, action: 'get', storage: 'indexeddb', store: 'items', key: 'key-1' });
  assert.deepEqual(kvIdbGet.value, { hello: 'world' });
  const kvIdbSecret = await callTool('browser_storage', { tab_id: workflowTabId, action: 'get', storage: 'indexeddb', store: 'items', key: 'api_key' });
  assert.equal(kvIdbSecret.value, '[REDACTED]');
  const kvIdbSet = await callTool('browser_storage', { tab_id: workflowTabId, action: 'set', storage: 'indexeddb', store: 'items', key: 'key-2', value: '{"hello":"json"}', confirm: true });
  assert.equal(kvIdbSet.written, true);
  assert.deepEqual((await callTool('browser_storage', { tab_id: workflowTabId, action: 'get', storage: 'indexeddb', store: 'items', key: 'key-2' })).value, { hello: 'json' });
  const kvIdbDelete = await callTool('browser_storage', { tab_id: workflowTabId, action: 'delete', storage: 'indexeddb', store: 'items', key: 'key-2', confirm: true });
  assert.equal(kvIdbDelete.deleted, true);
  for (const key of ['hermes_kv_plain', 'hermes_kv_secret', 'hermes_state']) {
    await callTool('browser_storage', { tab_id: workflowTabId, action: 'delete', storage: key === 'hermes_state' ? 'session_storage' : 'local_storage', key, confirm: true });
  }
  console.log('PASS browser_storage KV lists/gets/sets/deletes local, session, and IndexedDB with redaction and confirmation');

  const recordStart = await callTool('browser_record', { confirm: true, tab_id: workflowTabId, action: 'start', name: 'e2e-recording' });
  assert.equal(recordStart.status, 'recording');
  await callTool('browser_wait', { tab_id: workflowTabId, condition: 'load', timeout_ms: 5000 });
  await callTool('browser_scroll', { tab_id: workflowTabId, direction: 'down', amount: 200 });
  const recordStop = await callTool('browser_record', { confirm: true, tab_id: workflowTabId, action: 'stop' });
  assert.equal(recordStop.steps_count, 2);
  assert.deepEqual(recordStop.steps.map((step) => step.action), ['browser_wait', 'browser_scroll']);
  const recordReplay = await callTool('browser_record', { confirm: true, action: 'replay', recording_id: recordStop.recording_id });
  assert.equal(recordReplay.ok, true);
  assert.equal(recordReplay.completed, 2);
  const recordList = await callTool('browser_record', { action: 'list' });
  assert.ok(recordList.recordings.some((item) => item.recording_id === recordStop.recording_id));
  const recordDelete = await callTool('browser_record', { confirm: true, action: 'delete', recording_id: recordStop.recording_id });
  assert.equal(recordDelete.deleted, true);
  console.log('PASS action recorder captured and replayed bounded steps');

  const scheduled = await callTool('browser_schedule', {
    action: 'create',
    tab_id: workflowTabId,
    confirm: true,
    name: 'e2e-one-shot',
    delay_ms: 50,
    steps: [{ action: 'browser_wait', params: { condition: 'load', timeout_ms: 2000 } }],
  });
  assert.equal(scheduled.status, 'scheduled');
  const scheduleDeadline = Date.now() + 5000;
  let scheduleStatus = scheduled;
  while (Date.now() < scheduleDeadline) {
    scheduleStatus = await callTool('browser_schedule', { action: 'status', job_id: scheduled.job_id });
    if (scheduleStatus.status === 'completed' || scheduleStatus.status === 'failed') break;
    await sleep(100);
  }
  assert.equal(scheduleStatus.status, 'completed', `Scheduled job did not complete: ${JSON.stringify(scheduleStatus)}`);
  assert.equal(scheduleStatus.runs, 1);
  assert.equal(scheduleStatus.last_result.ok, true);
  const recurring = await callTool('browser_schedule', {
    action: 'create',
    tab_id: workflowTabId,
    confirm: true,
    name: 'e2e-recurring',
    delay_ms: 5000,
    interval_ms: 5000,
    max_runs: 5,
    steps: [{ action: 'browser_wait', params: { condition: 'load', timeout_ms: 1000 } }],
  });
  const scheduleCancelled = await callTool('browser_schedule', { confirm: true, action: 'cancel', job_id: recurring.job_id });
  assert.equal(scheduleCancelled.status, 'cancelled');
  const scheduleList = await callTool('browser_schedule', { action: 'list' });
  assert.ok(scheduleList.jobs.some((job) => job.job_id === scheduled.job_id && job.status === 'completed'));
  const scheduleDeleted = await callTool('browser_schedule', { confirm: true, action: 'delete', job_id: scheduled.job_id });
  assert.equal(scheduleDeleted.deleted, true);
  const recurringDeleted = await callTool('browser_schedule', { confirm: true, action: 'delete', job_id: recurring.job_id });
  assert.equal(recurringDeleted.deleted, true);
  console.log('PASS workflow scheduler ran a one-shot job and cancelled/deleted jobs');

  const savedGroupCreated = await callTool('browser_tabs_group', { confirm: true, tab_ids: [workflowTabId], title: 'e2e-saved-group', color: 'blue', agent_only: false });
  const savedGroup = await callTool('browser_tab_groups', { action: 'save', confirm: true, group_id: savedGroupCreated.group_id, tab_id: workflowTabId });
  assert.ok(savedGroup.saved_id, 'browser_tab_groups save returned no saved_id.');
  assert.equal(savedGroup.tabs_count, 1);
  const savedGroupsList = await callTool('browser_tab_groups', { action: 'list' });
  assert.ok(savedGroupsList.groups.some((item) => item.saved_id === savedGroup.saved_id));
  const restoredGroup = await callTool('browser_tab_groups', { confirm: true, action: 'restore', saved_id: savedGroup.saved_id });
  assert.ok(restoredGroup.opened >= 1);
  assert.ok(Number.isInteger(restoredGroup.group_id));
  assert.equal(restoredGroup.name, 'e2e-saved-group');
  for (const tabId of restoredGroup.tab_ids ?? []) await selectTab(tabId);
  await callTool('browser_tabs_close_many', { confirm: true, tab_ids: restoredGroup.tab_ids });
  // The restored tabs were selected to approve their closure; closing them
  // clears that selection. Restore the workflow selection used by the following
  // frame/snapshot/capture fixtures instead of relying on an ambiguous tab.
  await selectTab(workflowTabId);
  await callTool('browser_tabs_ungroup', { confirm: true, tab_ids: [workflowTabId] });
  const savedGroupDeleted = await callTool('browser_tab_groups', { confirm: true, action: 'delete', saved_id: savedGroup.saved_id });
  assert.equal(savedGroupDeleted.deleted, true);
  console.log('PASS saved tab groups saved, listed, restored, and deleted');

  const extensionStatus = await callTool('browser_extension', { action: 'status' });
  assert.ok(extensionStatus.id, 'browser_extension status returned no id.');
  assert.ok(extensionStatus.version, 'browser_extension status returned no version.');
  assert.equal(extensionStatus.manual_reload_required, true);
  const extensionPage = await callTool('browser_extension', { confirm: true, action: 'open_page' });
  assert.equal(extensionPage.opened, true);
  assert.ok(extensionPage.url.startsWith('chrome://extensions/'));
  if (Number.isInteger(extensionPage.tab_id)) {
    // Privileged chrome:// pages cannot be attached under the URL policy.
    // Close this browser-created target through the authenticated browser
    // broker rather than pretending it is a controllable attached tab.
    const extensionTarget = await findPageTarget('chrome://extensions');
    const extensionTargetId = extensionTarget.targetId ?? extensionTarget.id;
    assert.ok(extensionTargetId, 'The extensions page target had no stable target id.');
    const closeResponse = await fetchRemoteCdp(
      `/json/close/${encodeURIComponent(extensionTargetId)}`,
      {
        method: 'PUT',
        sec13: { tool: 'browser_tabs_close', args: { tab_id: extensionPage.tab_id, confirm: true } },
      },
    );
    assert.equal(closeResponse.ok, true, 'The authenticated broker did not close the extensions page target.');
  }
  console.log('PASS browser_extension reported status and opened its consent-gated extensions page');

  const bridgeStatus = await callTool('browser_status', {});
  assert.equal(bridgeStatus.extension?.id, extensionId);
  assert.match(String(bridgeStatus.extension?.version ?? ''), /^\d+\.\d+\.\d+/);
  assert.ok(bridgeStatus.lastSeenAt > 0);
  assert.ok(bridgeStatus.counters?.messages > 0 && bridgeStatus.counters?.commands > 0);
  console.log('PASS browser_status exposes extension version, heartbeat, and counters');

  const frames = await callTool('browser_frames', {});
  const frameRows = Array.isArray(frames) ? frames : Array.isArray(frames?.frames) ? frames.frames : [];
  const sameFrame = frameRows.find((frame) => frame.name === 'frame-same' || String(frame.url ?? '').endsWith('/frame.html'));
  const crossFrame = frameRows.find((frame) => frame.name === 'frame-cross' || String(frame.url ?? '').endsWith('/frame-cross.html'));
  assert.ok(sameFrame, `browser_frames did not list the same-origin frame: ${JSON.stringify(frames).slice(0, 2000)}`);
  assert.ok(crossFrame, `browser_frames did not list the cross-origin frame: ${JSON.stringify(frames).slice(0, 2000)}`);
  const frameSnapshot = await callTool('browser_snapshot', { frame_id: crossFrame.id });
  assert.ok((frameSnapshot.elements ?? []).some((element) => element.attributes?.id === 'frame-name' || element.label === 'Cross name'), 'browser_snapshot cannot address the cross-origin frame.');
  console.log('PASS browser_frames listed same-origin and cross-origin frames and browser_snapshot addressed the cross frame');

  const screenshotRefs = await refreshRefs();
  const screenshot = await callTool('browser_screenshot', { ref: screenshotRefs.ref('click-btn'), full_page: false });
  assert.ok(screenshot, 'browser_screenshot returned no content.');
  assert.ok(typeof screenshot.data === 'string' || typeof screenshot.data !== 'undefined' || Array.isArray(screenshot.content), 'browser_screenshot returned an unexpected payload shape.');
  console.log('PASS browser_screenshot returned a viewport screenshot');

  const viewportMaxWidth = await callToolRaw('browser_screenshot', { full_page: false, max_width: 400 });
  const viewportMaxWidthImage = viewportMaxWidth?.content?.find((item) => item?.type === 'image');
  assert.ok(viewportMaxWidthImage?.data, 'browser_screenshot with max_width did not return image content.');
  assert.equal(viewportMaxWidthImage.mimeType, 'image/png');
  const png = Buffer.from(viewportMaxWidthImage.data, 'base64');
  const capturedWidth = png.readUInt32BE(16);
  assert.ok(capturedWidth > 0 && capturedWidth <= 400, `browser_screenshot max_width did not scale the viewport (width ${capturedWidth}).`);
  console.log('PASS browser_screenshot viewport with max_width returned a scaled image');

  const screenshotStats = async (args, outputPath = null) => {
    const raw = await callToolRaw('browser_screenshot', args);
    const image = raw?.content?.find((item) => item?.type === 'image');
    assert.ok(image?.data, `browser_screenshot did not return image content for ${JSON.stringify(args)}.`);
    assert.equal(image.mimeType, 'image/png');
    const png = PNG.sync.read(Buffer.from(image.data, 'base64'));
    if (outputPath) writeFileSync(outputPath, PNG.sync.write(png));
    let colorPixels = 0;
    let yellowPixels = 0;
    let yellowEdgePixels = 0;
    let nonBackgroundPixels = 0;
    const yellowBounds = { left: png.width, top: png.height, right: -1, bottom: -1 };
    for (let index = 0; index < png.data.length; index += 4) {
      const red = png.data[index];
      const green = png.data[index + 1];
      const blue = png.data[index + 2];
      if (Math.abs(red - 233) <= 24 && Math.abs(green - 197) <= 24 && Math.abs(blue - 3) <= 24) colorPixels += 1;
      if (red > 220 && green > 180 && blue < 140) {
        yellowPixels += 1;
        const pixel = index / 4;
        const x = pixel % png.width;
        const y = Math.floor(pixel / png.width);
        if (x < 12 || y < 12 || x >= png.width - 12 || y >= png.height - 12) yellowEdgePixels += 1;
        yellowBounds.left = Math.min(yellowBounds.left, x);
        yellowBounds.top = Math.min(yellowBounds.top, y);
        yellowBounds.right = Math.max(yellowBounds.right, x);
        yellowBounds.bottom = Math.max(yellowBounds.bottom, y);
      }
      if (!(red === 255 && green === 255 && blue === 255)) nonBackgroundPixels += 1;
    }
    return {
      width: png.width,
      height: png.height,
      colorPixels,
      yellowPixels,
      yellowEdgePixels,
      yellowBounds: yellowPixels ? yellowBounds : null,
      nonBackgroundPixels,
    };
  };

  const visualTab = await callTool('browser_tabs_open', { confirm: true, url: `http://127.0.0.1:${sitePort}/visual.html`, focus: false });
  const visualTabId = visualTab.id ?? visualTab.tab_id;
  assert.ok(visualTabId, 'browser_tabs_open did not return a visual fixture tab.');
  await callTool('browser_select_tab', { confirm: true, tab_id: visualTabId });
  let visualElements = (await callTool('browser_snapshot', {})).elements ?? [];
  const visualLabels = {
    'visual-section-a': 'Visual section A', 'visual-section-b': 'Visual section B',
    'visual-btn': 'Click me', 'visual-input': 'Name', 'visual-drag': 'Drag handle',
    'visual-drop': 'Drop zone', 'visual-hover-target': 'Hover me', 'visual-menu-item': 'Menu item',
  };
  const visualRef = (id) => {
    const label = visualLabels[id] ?? id;
    const element = visualElements.find((item) => item.attributes?.id === id || item.id === id || item.label === label || item.label === id);
    assert.ok(element, `No visual fixture control ref for #${id}. Snapshot: ${JSON.stringify(visualElements).slice(0, 4000)}`);
    return element.ref;
  };
  const rectOf = async (id) => evalJson(`(() => {
    const rect = document.getElementById(${JSON.stringify(id)})?.getBoundingClientRect();
    return rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height, right: rect.right } : null;
  })()`);
  const overlayState = async () => evalJson(`(() => {
    const host = document.getElementById('hermes-visual-overlay');
    const shadow = host?.shadowRoot;
    const frame = shadow?.querySelector('.hv-frame');
    const frameRect = frame?.getBoundingClientRect();
    const cursor = shadow?.querySelector('.hv-cursor');
    const particle = shadow?.querySelector('.hv-particle');
    const particleStyle = particle ? getComputedStyle(particle) : null;
    const target = shadow?.querySelector('.hv-target');
    const bracket = shadow?.querySelector('.hv-bracket');
    const caret = shadow?.querySelector('.hv-caret');
    const ring = cursor?.querySelector('.hv-ring');
    return {
      version: host?.getAttribute('data-hv-version') ?? null,
      hostVisibility: host ? getComputedStyle(host).visibility : '',
      pointerEvents: host ? getComputedStyle(host).pointerEvents : '',
      framePresent: Boolean(frame),
      frame: frameRect ? { x: frameRect.x, y: frameRect.y, width: frameRect.width, height: frameRect.height } : null,
      frameTransition: frame ? getComputedStyle(frame).transitionDuration : '',
      borderWidth: frame ? getComputedStyle(frame).borderTopWidth : '',
      bracketPresent: Boolean(bracket),
      particles: shadow?.querySelectorAll('.hv-particle').length ?? 0,
      particleIterations: particleStyle?.animationIterationCount ?? '',
      particlePlayState: particleStyle?.animationPlayState ?? '',
      particleAnimation: particleStyle?.animationName ?? '',
      cursorActive: Boolean(cursor?.classList.contains('hv-active')),
      cursorIdle: Boolean(cursor?.classList.contains('hv-idle')),
      cursorEntering: Boolean(cursor?.classList.contains('hv-entering')),
      cursorPoint: cursor ? { x: cursor.style.getPropertyValue('--hv-cx'), y: cursor.style.getPropertyValue('--hv-cy') } : null,
      cursorTransition: cursor ? getComputedStyle(cursor).transition : '',
      click: Boolean(cursor?.classList.contains('hv-click')),
      ringAnimation: ring ? getComputedStyle(ring).animationName : '',
      targetPresent: Boolean(target),
      target: target ? { x: target.style.left, y: target.style.top, width: target.style.width, height: target.style.height } : null,
      caretActive: Boolean(caret?.classList.contains('hv-active')),
      forbidden: ['.hv-typing', '.hv-scroll', '.hv-state', '.hv-capture', '.hv-selection', '.hv-line']
        .some((selector) => Boolean(shadow?.querySelector(selector))),
    };
  })()`);

  const viewport = await evalValue('({ width: innerWidth, height: innerHeight })');
  const initialOverlay = await overlayState();
  assert.equal(initialOverlay.version, '17', `The controlled page did not load overlay v17: ${JSON.stringify(initialOverlay)}.`);
  assert.equal(initialOverlay.pointerEvents, 'none');
  assert.equal(initialOverlay.framePresent, false, 'The viewport frame should be removed.');
  assert.equal(initialOverlay.targetPresent, false, 'The element frame should be removed.');
  assert.equal(initialOverlay.bracketPresent, false, 'The selection bracket should be removed.');
  assert.ok(initialOverlay.particles >= 48, `The persistent particle layer is missing: ${initialOverlay.particles}.`);
  assert.equal(initialOverlay.particleAnimation, 'hv-particle-drift');
  assert.equal(initialOverlay.particleIterations, 'infinite', 'Ambient particles should animate while the overlay is visible.');
  assert.equal(initialOverlay.particlePlayState, 'running');
  assert.equal(initialOverlay.cursorActive, true, 'The mouse cursor should remain visible while the controlled tab is idle.');
  assert.equal(initialOverlay.cursorIdle, true, 'The idle mouse cursor should rest at the viewport edge.');
  assert.ok(Number.parseFloat(initialOverlay.cursorPoint.x) >= viewport.width - 60, 'The idle mouse cursor did not park at a side.');
  assert.equal(initialOverlay.forbidden, false, 'Only the particle layer and action cursor should remain.');

  const entryProbe = await evalJson(`(() => {
    const overlay = window.__hermesVisualOverlay;
    overlay.cleanup();
    overlay.show();
    const host = document.getElementById('hermes-visual-overlay');
    const shadow = host?.shadowRoot;
    const cursor = shadow?.querySelector('.hv-cursor');
    const svg = cursor?.querySelector('svg');
    return {
      framePresent: Boolean(shadow?.querySelector('.hv-frame')),
      cursorEntering: cursor?.classList.contains('hv-entering') ?? false,
      cursorAnimation: svg ? getComputedStyle(svg).animationName : '',
      cursorIdle: cursor?.classList.contains('hv-idle') ?? false,
      hostActive: host?.classList.contains('hv-active') ?? false,
    };
  })()`);
  assert.equal(entryProbe.framePresent, false, 'The viewport frame should be removed.');
  assert.equal(entryProbe.hostActive, true, 'The overlay host should be active so the particles remain visible.');
  assert.equal(entryProbe.cursorEntering, true, 'The cursor arrival should be a one-shot entrance.');
  assert.equal(entryProbe.cursorAnimation, 'hv-cursor-arrive');
  assert.equal(entryProbe.cursorIdle, true);
  console.log('PASS overlay loads without selection frames; particles loop while present; cursor enters once and parks at the edge');

  const visualTargetCdp = async () => {
    const response = await fetchRemoteCdp('/json/list');
    assert.equal(response.ok, true, 'Chrome target list was unavailable for overlay render verification.');
    const targets = await response.json();
    const target = targets.find((entry) => entry.type === 'page' && entry.url === `http://127.0.0.1:${sitePort}/visual.html`);
    assert.ok(target?.webSocketDebuggerUrl, 'The controlled visual fixture has no CDP endpoint.');
    const cdp = await connectCdp(target.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    return cdp;
  };
  const visualArtifactDir = process.env.HERMES_LIVE_E2E_CAPTURE_DIR
    ? path.resolve(process.env.HERMES_LIVE_E2E_CAPTURE_DIR)
    : temp;
  if (visualArtifactDir !== temp) mkdirSync(visualArtifactDir, { recursive: true });
  await callTool('browser_activate_tab', { tab_id: visualTabId });
  const visualTabAfterActivate = tabList(await callTool('browser_tabs', {})).find((tab) => tab.id === visualTabId);
  assert.equal(visualTabAfterActivate?.active, true, 'The direct CDP screenshot target was not active.');
  let previousVisualViewportSize = '';
  let visualViewportStable = false;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const size = (await callTool('browser_evaluate', {
      tab_id: visualTabId,
      script: '`${innerWidth}x${innerHeight}`',
    })).result;
    if (size && size === previousVisualViewportSize) {
      visualViewportStable = true;
      break;
    }
    previousVisualViewportSize = size;
    await sleep(50);
  }
  assert.ok(visualViewportStable, `The direct CDP screenshot viewport did not stabilize: ${previousVisualViewportSize}`);
  const visualCdp = await visualTargetCdp();
  try {
    const rawOverlay = await visualCdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false });
    const overlayPng = Buffer.from(rawOverlay.data, 'base64');
    writeFileSync(path.join(visualArtifactDir, 'hermes-visual-overlay-visible.png'), overlayPng);
    const overlayImage = PNG.sync.read(overlayPng);
    let overlayYellowPixels = 0;
    for (let index = 0; index < overlayImage.data.length; index += 4) {
      const red = overlayImage.data[index];
      const green = overlayImage.data[index + 1];
      const blue = overlayImage.data[index + 2];
      if (red > 220 && green > 180 && blue < 140) overlayYellowPixels += 1;
    }
    assert.ok(overlayYellowPixels > 100, `The direct CDP render did not show the particles/cursor (${overlayYellowPixels} yellow pixels).`);
    await sleep(500);
    const rawOverlayLater = await visualCdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false });
    const overlayLaterPng = Buffer.from(rawOverlayLater.data, 'base64');
    writeFileSync(path.join(visualArtifactDir, 'hermes-visual-overlay-motion.png'), overlayLaterPng);
    const overlayLaterImage = PNG.sync.read(overlayLaterPng);
    let movingPixels = 0;
    for (let index = 0; index < overlayImage.data.length; index += 4) {
      if ([0, 1, 2].some((channel) => Math.abs(overlayImage.data[index + channel] - overlayLaterImage.data[index + channel]) > 12)) movingPixels += 1;
    }
    assert.ok(movingPixels > 20, `The visible overlay showed no particle motion across two captures (${movingPixels} changed pixels).`);

    await visualCdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await evalValue('window.__hermesVisualOverlay.cleanup(); window.__hermesVisualOverlay.show(); true');
    const reducedMotion = await overlayState();
    assert.equal(reducedMotion.particleAnimation, 'none', 'Reduced motion must stop ambient particle movement.');
    assert.equal(reducedMotion.framePresent, false, 'The reduced-motion overlay should not include the frame.');
    assert.equal(reducedMotion.cursorEntering, false, 'Reduced motion must skip the cursor entrance movement.');
    const rawReducedOverlay = await visualCdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false });
    writeFileSync(path.join(visualArtifactDir, 'hermes-visual-overlay-reduced.png'), Buffer.from(rawReducedOverlay.data, 'base64'));

    await visualCdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    await evalValue('window.__hermesVisualOverlay.show(); true');
    assert.equal((await overlayState()).particlePlayState, 'running', 'Restoring normal motion did not resume the ambient particles.');
  } finally {
    visualCdp.close();
  }
  console.log('PASS direct CDP render shows the overlay; reduced-motion mode calms it and restores cleanly');

  const visualViewport = await screenshotStats(
    { full_page: false },
    path.join(visualArtifactDir, 'hermes-visual-controlled.png'),
  );
  const viewportRestored = await overlayState();
  const visualFullPage = await screenshotStats({ full_page: true });
  const fullPageRestored = await overlayState();
  assert.ok(visualViewport.width > 0 && visualViewport.height > 0, `Controlled viewport screenshot dimensions are empty: ${JSON.stringify(visualViewport)}.`);
  assert.ok(visualViewport.nonBackgroundPixels > 1000, 'Controlled viewport screenshot is blank.');
  assert.ok(visualViewport.yellowPixels < 500,
    `Viewport screenshot has unexpectedly many yellow pixels (${visualViewport.yellowPixels}; bounds ${JSON.stringify(visualViewport.yellowBounds)}).`);
  assert.ok(visualViewport.yellowEdgePixels < 100,
    `Viewport screenshot contains unexpected yellow pixels at its edge (${visualViewport.yellowEdgePixels} edge pixels).`);
  assert.ok(visualFullPage.height > visualViewport.height + 200, 'The full-page fixture screenshot is not taller than the viewport.');
  assert.ok(visualFullPage.nonBackgroundPixels > 1000, 'The full-page screenshot is blank.');
  assert.ok(visualFullPage.yellowEdgePixels < 100,
    `Full-page screenshot contains unexpected yellow pixels at its edge (${visualFullPage.yellowEdgePixels} edge pixels).`);
  for (const [label, restored] of [['viewport', viewportRestored], ['full-page', fullPageRestored]]) {
    assert.equal(restored.hostVisibility, 'visible', `The overlay was not restored after the ${label} screenshot.`);
    assert.equal(restored.framePresent, false, `The viewport frame should be absent after the ${label} screenshot.`);
    assert.equal(restored.targetPresent, false, `The element frame should be absent after the ${label} screenshot.`);
    assert.equal(restored.cursorActive, true, `The idle cursor did not persist after the ${label} screenshot.`);
    assert.equal(restored.particlePlayState, 'running', `The ambient particles did not resume after the ${label} screenshot.`);
  }
  console.log('PASS idle cursor stays visible; viewport/full-page screenshots omit and then restore the overlay');

  const clickStarted = Date.now();
  await callTool('browser_click', { ref: visualRef('visual-btn'), foreground: true });
  const clickElapsed = Date.now() - clickStarted;
  assert.equal(await evalValue("document.getElementById('visual-count').textContent"), '1', 'The click did not reach the page.');
  const clickState = await overlayState();
  const buttonRect = await rectOf('visual-btn');
  assert.ok(clickState.cursorActive, 'The click cursor did not appear.');
  assert.equal(clickState.click, true, 'The cursor did not show a one-shot click response.');
  assert.equal(clickState.ringAnimation, 'hv-ring-click', 'The click ring did not start.');
  assert.match(clickState.cursorTransition, /(?:0\.125s|125ms)/, `The cursor is not eased smoothly: ${clickState.cursorTransition}.`);
  assert.ok(clickState.cursorPoint && buttonRect, 'Click cursor position is missing.');
  const buttonCenter = { x: buttonRect.x + buttonRect.width / 2, y: buttonRect.y + buttonRect.height / 2 };
  assert.ok(Math.abs(Number.parseFloat(clickState.cursorPoint.x) - buttonCenter.x) <= 2
    && Math.abs(Number.parseFloat(clickState.cursorPoint.y) - buttonCenter.y) <= 2,
  'The click cursor is not aligned with the actual button.');
  assert.equal(clickState.framePresent, false, 'The click should not render the viewport frame.');
  assert.equal(clickState.targetPresent, false, 'The click should not render the element frame.');
  assert.ok(clickElapsed < 2500, `The click action took ${clickElapsed}ms; the overlay must not add an animation wait.`);
  await sleep(340);
  const duringClickHold = await overlayState();
  assert.equal(duringClickHold.click, true, 'The click feedback ended before its readable hold.');
  await sleep(1500);
  const afterClick = await overlayState();
  assert.equal(afterClick.click, false, 'Click transient layers did not clean up after the hold.');
  assert.equal(afterClick.cursorActive, true, 'The mouse cursor disappeared after click cleanup.');
  assert.equal(afterClick.cursorIdle, true, 'The cursor did not park naturally after the click.');
  assert.ok(Number.parseFloat(afterClick.cursorPoint.x) <= 60 || Number.parseFloat(afterClick.cursorPoint.x) >= viewport.width - 60,
    'The idle mouse cursor did not move to a viewport edge.');
  assert.match(afterClick.cursorTransition, /(?:0\.38s|380ms)/, `The idle parking motion is not eased: ${afterClick.cursorTransition}.`);
  assert.equal(afterClick.framePresent, false, 'Click cleanup removed the viewport frame.');
  assert.equal(afterClick.targetPresent, false, 'Click cleanup removed the element frame.');
  console.log(`PASS click cursor eases to the button, plays once, cleans up, and adds no deliberate delay (${clickElapsed}ms)`);

  await callTool('browser_fill', { ref: visualRef('visual-input'), text: 'overlay text', foreground: true });
  assert.equal(await evalValue("document.getElementById('visual-input').value"), 'overlay text', 'The fill value did not persist.');
  const focusState = await overlayState();
  const inputRect = await rectOf('visual-input');
  assert.ok(focusState.cursorActive, 'The input focus cursor is missing.');
  assert.equal(focusState.framePresent, false, 'The input focus should not render the viewport frame.');
  assert.equal(focusState.targetPresent, false, 'The input focus should not render the element frame.');
  assert.ok(focusState.caretActive, 'The input caret is missing during fill.');
  assert.ok(Number.parseFloat(focusState.cursorPoint.x) >= inputRect.right - 20, 'The mouse cursor did not move near the input end.');
  assert.equal(focusState.forbidden, false, 'Typing/state indicators should not be rendered.');
  await sleep(470);
  const duringFocusHold = await overlayState();
  assert.equal(duringFocusHold.caretActive, true, 'The input caret ended before its readable hold.');
  await sleep(2200);
  const afterFocus = await overlayState();
  assert.equal(afterFocus.caretActive, false, 'The input caret did not clean up after the hold.');
  assert.equal(afterFocus.cursorActive, true, 'The mouse cursor disappeared after focus cleanup.');
  assert.equal(afterFocus.cursorIdle, true, 'The cursor did not park naturally after focus.');
  assert.equal(afterFocus.framePresent, false, 'Focus cleanup removed the viewport frame.');
  assert.equal(afterFocus.targetPresent, false, 'Focus cleanup removed the element frame.');
  assert.equal(afterFocus.particlePlayState, 'running', 'Ambient particles stopped while the overlay remained visible.');
  console.log('PASS fill focuses the input and moves the cursor near its end without typing/status decorations');

  await callTool('browser_scroll_to', { ref: visualRef('visual-drag') });
  await callTool('browser_drag', { from_ref: visualRef('visual-drag'), to_ref: visualRef('visual-drop') });
  assert.equal(await evalValue("document.getElementById('visual-drag-result').textContent"), 'dropped', 'The drag did not reach the drop target.');
  const dragState = await overlayState();
  assert.equal(dragState.cursorActive || dragState.cursorIdle, true, 'The drag cursor did not remain visible.');
  assert.equal(dragState.framePresent, false, 'The drag should not render the viewport frame.');
  assert.equal(dragState.targetPresent, false, 'The drag should not render the element frame.');
  await callTool('browser_hover', { ref: visualRef('visual-hover-target') });
  assert.equal(await evalValue("getComputedStyle(document.getElementById('visual-hover-menu')).display !== 'none'"), true);
  visualElements = (await callTool('browser_snapshot', {})).elements ?? [];
  await callTool('browser_click', { ref: visualRef('visual-menu-item') });
  assert.equal(await evalValue("document.getElementById('visual-hover-result').textContent"), 'menu-item');
  console.log('PASS drag and hover/menu actions still reach their real page targets');

  visualElements = (await callTool('browser_snapshot', {})).elements ?? [];
  const scrollBefore = await evalValue('window.scrollY');
  await callTool('browser_scroll', { direction: 'down', amount: 450 });
  const scrollDown = await evalValue('window.scrollY');
  const scrollState = await overlayState();
  assert.ok(scrollDown > scrollBefore, `Page did not scroll down (${scrollBefore} -> ${scrollDown}).`);
  assert.equal(scrollState.framePresent, false, 'The viewport frame should be absent after scrolling.');
  assert.equal(scrollState.targetPresent, false, 'The element frame should be absent after scrolling.');
  assert.ok(scrollState.cursorActive || scrollState.cursorIdle, 'The overlay cursor disappeared after scrolling.');
  const scrollCursorX = Number.parseFloat(scrollState.cursorPoint.x);
  const scrollCursorY = Number.parseFloat(scrollState.cursorPoint.y);
  assert.ok(scrollCursorX >= 0 && scrollCursorX <= viewport.width && scrollCursorY >= 0 && scrollCursorY <= viewport.height,
    'The cursor moved with the document instead of staying in the viewport.');
  await callTool('browser_scroll', { direction: 'up', amount: 450 });
  const scrollUp = await evalValue('window.scrollY');
  assert.ok(scrollUp < scrollDown, `Page did not scroll back up (${scrollDown} -> ${scrollUp}).`);
  await sleep(200);
  visualElements = (await callTool('browser_snapshot', {})).elements ?? [];

  await callTool('browser_scroll_to', { ref: visualRef('visual-section-b') });
  const sectionState = await evalValue(`(() => {
    const rect = document.getElementById('visual-section-b').getBoundingClientRect();
    return { scrollY: window.scrollY, top: rect.top, bottom: rect.bottom, height: rect.height };
  })()`);
  const visualScrollTarget = await overlayState();
  assert.ok(sectionState.scrollY > 0 && sectionState.top < viewport.height && sectionState.bottom > 0,
    'scroll_to did not bring the target section into the viewport.');
  assert.ok(visualScrollTarget.cursorActive, 'scroll_to did not move the cursor.');
  assert.ok(visualScrollTarget.cursorPoint, 'scroll_to did not expose the cursor position.');
  const scrollToCursorX = Number.parseFloat(visualScrollTarget.cursorPoint.x);
  const scrollToCursorY = Number.parseFloat(visualScrollTarget.cursorPoint.y);
  assert.ok(scrollToCursorX >= 0 && scrollToCursorX <= viewport.width && scrollToCursorY >= 0 && scrollToCursorY <= viewport.height,
    'scroll_to moved the cursor outside the viewport.');
  assert.equal(visualScrollTarget.framePresent, false, 'The viewport frame was lost while scrolling.');
  assert.equal(visualScrollTarget.targetPresent, false, 'scroll_to should not render the element frame.');
  const sectionShot = await screenshotStats({ ref: visualRef('visual-section-b'), full_page: false });
  const sectionRestored = await overlayState();
  assert.ok(Math.abs(sectionShot.height - sectionState.height) <= 2, 'The section screenshot dimensions do not match the target.');
  assert.ok(sectionShot.nonBackgroundPixels > 1000, 'The section screenshot is blank.');
  assert.ok(sectionShot.yellowEdgePixels < 100,
    `Section screenshot contains unexpected yellow pixels at its edge (${sectionShot.yellowEdgePixels} edge pixels).`);
  assert.equal(sectionRestored.hostVisibility, 'visible', 'The overlay was not restored after the section screenshot.');
  assert.equal(sectionRestored.framePresent, false, 'The viewport frame should be absent after the section screenshot.');
  assert.equal(sectionRestored.targetPresent, false, 'The element frame should be absent after the section screenshot.');
  assert.equal(sectionRestored.cursorActive, true, 'The idle cursor did not persist after the section screenshot.');
  assert.equal(sectionRestored.particlePlayState, 'running', 'Ambient particles did not resume after the section screenshot.');
  console.log('PASS scroll and scroll_to preserve the fixed overlay without selection frames; section screenshot omits and restores overlay');

  await callTool('browser_evaluate', { script: 'window.__hermesVisualOverlay?.cleanup() ?? false' });
  assert.equal(await evalValue("Boolean(document.getElementById('hermes-visual-overlay'))"), false, 'Overlay cleanup left its host in the page.');
  await callTool('browser_tabs_close', { confirm: true, tab_id: visualTabId });
  await callTool('browser_select_tab', { confirm: true, tab_id: comprehensiveTabId });
  console.log('PASS visual cleanup removes the controlled-tab overlay; fixture tab closed');

  const groupSourceTab = await callTool('browser_tabs_open', { confirm: true, url: `http://127.0.0.1:${sitePort}/comprehensive.html` });
  const groupSourceTabId = groupSourceTab.id ?? groupSourceTab.tab_id;
  assert.ok(Number.isInteger(groupSourceTabId), 'browser_tabs_open did not return the group source tab id.');
  const tabsForGroup = await callTool('browser_tabs', {});
  assert.ok(tabsForGroup.length >= 3, 'browser_tabs_open did not add the expected tabs.');

  const groupFrameTab = await callTool('browser_tabs_open', { confirm: true, url: `http://127.0.0.1:${sitePort}/frame.html` });
  const groupFrameTabId = groupFrameTab.id ?? groupFrameTab.tab_id;
  assert.ok(Number.isInteger(groupFrameTabId), 'browser_tabs_open did not return the group frame tab id.');
  assert.notEqual(groupFrameTabId, groupSourceTabId);
  const tabsBeforeGroup = await callTool('browser_tabs', {});
  assert.ok(tabsBeforeGroup.length >= 4, 'The group setup did not have enough tabs.');
  // Select only the exact regular-page ids returned by tabs_open. Positional
  // tabs[0..1] can include privileged chrome:// pages and is not an identity
  // mechanism under SEC-08/SEC-09.
  for (const tabId of [groupSourceTabId, groupFrameTabId]) await selectTab(tabId);
  const grouped = await callTool('browser_tabs_group', {
    confirm: true,
    tab_ids: [groupSourceTabId, groupFrameTabId],
    title: 'Live e2e group',
    agent_only: false,
  });
  assert.ok(grouped?.groupId || grouped?.group_id, 'browser_tabs_group did not return a group id.');
  const groupedId = grouped.groupId ?? grouped.group_id;
  const afterGroup = await callTool('browser_tabs', {});
  const groupedTab = afterGroup.find((tab) => tab.id === groupSourceTabId);
  assert.ok(groupedTab, `browser_tabs did not report the grouped tab: ${JSON.stringify(afterGroup).slice(0, 2000)}`);
  assert.equal(String(groupedTab.group_id), String(groupedId), 'The first tab is not in the created group.');
  const ungrouped = await callTool('browser_tabs_ungroup', { confirm: true, tab_ids: [groupSourceTabId] });
  assert.equal(ungrouped?.ungrouped ?? grouped?.ungrouped ?? true, true, 'browser_tabs_ungroup returned an unexpected result.');
  const afterUngroup = await callTool('browser_tabs', {});
  assert.equal(afterUngroup.find((tab) => tab.id === groupSourceTabId)?.group_id, null, 'The tab is still grouped after ungroup.');
  console.log('PASS browser_tabs_group/browser_tabs_ungroup grouped and ungrouped live tabs');

  const agentGroupTab = await callTool('browser_tabs_open', { confirm: true, url: `http://127.0.0.1:${sitePort}/page2.html`, focus: false });
  const agentGroupTabId = agentGroupTab.id ?? agentGroupTab.tab_id;
  assert.ok(agentGroupTabId, 'browser_tabs_open did not return a tab for the default agent group.');
  await selectTab(agentGroupTabId);
  const agentGroup = await callTool('browser_tabs_group', { confirm: true, tab_ids: [agentGroupTabId], task: 'portfolio-next' });
  assert.match(String(agentGroup.title), /^💻 /, `browser_tabs_group did not auto emoji/color: ${JSON.stringify(agentGroup)}`);
  assert.equal(agentGroup.color, 'blue');
  assert.equal(agentGroup.collapsed, true);
  assert.ok(agentGroup.group_id || agentGroup.groupId, 'browser_tabs_group did not return a group id for the default agent group.');
  assert.deepEqual(agentGroup.skipped_tab_ids, []);
  await callTool('browser_tabs_ungroup', { confirm: true, tab_ids: [agentGroupTabId] });
  await callTool('browser_tabs_close', { confirm: true, tab_id: agentGroupTabId });
  console.log('PASS browser_tabs_group defaults to agent tabs with emoji/color/collapsed');

  const organized = await callTool('browser_tabs_open', { confirm: true, url: `http://127.0.0.1:${sitePort}/page2.html`, focus: false });
  const organizedId = organized.id ?? organized.tab_id;
  assert.ok(organizedId, 'browser_tabs_open did not return an organized tab id.');
  await selectTab(organizedId);
  const pinned = await callTool('browser_tabs_pin', { tab_id: organizedId });
  assert.equal(pinned.pinned, true, 'browser_tabs_pin did not pin the tab.');
  const unpinned = await callTool('browser_tabs_unpin', { tab_id: organizedId });
  assert.equal(unpinned.pinned, false, 'browser_tabs_unpin did not unpin the tab.');
  const duplicated = await callTool('browser_tabs_duplicate', { confirm: true, tab_id: organizedId });
  assert.ok(duplicated.new_tab_id, 'browser_tabs_duplicate did not return the copy id.');
  // Duplicate intentionally starts unattached; confirm the copy, then restore
  // the original as the selected working tab before move/group/close.
  await selectTab(duplicated.new_tab_id);
  await selectTab(organizedId);
  const moved = await callTool('browser_tabs_move', { tab_id: organizedId, index: -1 });
  assert.ok(Number.isInteger(moved.index) && moved.index >= 0, 'browser_tabs_move did not report a valid index.');
  const colorGroup = await callTool('browser_tabs_group', {
    confirm: true,
    tab_ids: [organizedId, duplicated.new_tab_id],
    title: 'Live e2e organize',
    color: 'blue',
  });
  assert.ok(colorGroup.group_id || colorGroup.groupId, 'browser_tabs_group did not return a group id for the colored group.');
  const closed = await callTool('browser_tabs_close_many', { confirm: true, tab_ids: [organizedId, duplicated.new_tab_id] });
  assert.equal(closed.closed, 2, 'browser_tabs_close_many did not close both organized tabs.');
  const afterClose = await callTool('browser_tabs', {});
  assert.equal(afterClose.some((tab) => tab.id === organizedId), false, 'browser_tabs_close_many left one of the organized tabs open.');
  assert.equal(afterClose.some((tab) => tab.id === duplicated.new_tab_id), false, 'browser_tabs_close_many left the duplicated tab open.');
  console.log('PASS browser_tabs_pin/unpin/duplicate/move/close_many and colored groups organized live tabs');

  const newWindow = await callTool('browser_windows_open', { url: `http://127.0.0.1:${sitePort}/page2.html`, width: 900, height: 600 });
  assert.ok(newWindow.window_id, 'browser_windows_open did not return a window id.');
  const windows = await callTool('browser_windows_list');
  assert.ok(windows.windows.some((item) => String(item.window_id) === String(newWindow.window_id)), 'browser_windows_list did not include the new window.');
  const focusedWindow = await callTool('browser_windows_focus', { window_id: newWindow.window_id });
  assert.equal(focusedWindow.focused, true, 'browser_windows_focus did not focus the new window.');
  const bookmark = await callTool('browser_bookmarks_create', { confirm: true, title: 'Hermes e2e bookmark', url: `http://127.0.0.1:${sitePort}/page2.html` });
  assert.ok(bookmark.id, 'browser_bookmarks_create did not return an id.');
  const bookmarks = await callTool('browser_bookmarks_list', { query: 'Hermes e2e bookmark' });
  assert.ok(bookmarks.bookmarks.some((item) => String(item.id) === String(bookmark.id)), 'browser_bookmarks_list did not return the created bookmark.');
  await callTool('browser_bookmarks_remove', { confirm: true, id: bookmark.id });
  const bookmarksAfter = await callTool('browser_bookmarks_list', { query: 'Hermes e2e bookmark' });
  assert.equal(bookmarksAfter.bookmarks.length, 0, 'browser_bookmarks_remove left the bookmark behind.');
  const history = await callTool('browser_history_list', { query: 'page2.html', maxResults: 20 });
  assert.ok(history.history.some((item) => String(item.url ?? '').includes('/page2.html')), 'browser_history_list did not include the page2 visit.');
  await callTool('browser_history_delete', { confirm: true, url: `http://127.0.0.1:${sitePort}/page2.html` });
  const historyAfter = await callTool('browser_history_list', { query: 'page2.html', maxResults: 20 });
  assert.equal(historyAfter.history.some((item) => String(item.url ?? '').includes('/page2.html')), false, 'browser_history_delete left the page2 visit.');
  const importJson = path.join(temp, 'import-export.json');
  writeFileSync(importJson, JSON.stringify({
    bookmarks: [{ title: 'Imported bookmark', url: `http://127.0.0.1:${sitePort}/page2.html?token=secret` }, { title: 'Bad', url: 'javascript:alert(1)' }],
    history: [{ title: 'Imported visit', url: `http://127.0.0.1:${sitePort}/second.html?token=secret` }, { title: 'Bad', url: 'javascript:alert(1)' }],
  }));
  const bookmarksDry = await callTool('browser_bookmarks_import', { input: importJson, dry_run: true });
  assert.equal(bookmarksDry.dry_run, true);
  assert.equal(bookmarksDry.planned.length, 1);
  assert.ok(!JSON.stringify(bookmarksDry.planned).includes('secret'), 'bookmarks dry-run leaked a secret URL.');
  const bookmarksImport = await callTool('browser_bookmarks_import', { confirm: true, input: importJson });
  assert.equal(bookmarksImport.imported, 1);
  const bookmarksExportPath = path.join(temp, 'bookmarks-export.json');
  const bookmarksExport = await callTool('browser_bookmarks_export', { confirm: true, output: bookmarksExportPath, query: 'Imported bookmark' });
  assert.ok(bookmarksExport.bookmarks >= 1);
  const bookmarksExportJson = JSON.parse(await readFile(bookmarksExportPath, 'utf8'));
  assert.ok(bookmarksExportJson.bookmarks.some((item) => item.title === 'Imported bookmark' && !String(item.url).includes('secret')), 'bookmarks export did not redact the URL.');
  const importedBookmarks = await callTool('browser_bookmarks_list', { query: 'Imported bookmark' });
  const importedBookmark = importedBookmarks.bookmarks.find((item) => String(item.title).includes('Imported bookmark'));
  assert.ok(importedBookmark, 'browser_bookmarks_import did not create the bookmark.');
  await callTool('browser_bookmarks_remove', { confirm: true, id: importedBookmark.id });
  const historyDry = await callTool('browser_history_import', { input: importJson, dry_run: true });
  assert.equal(historyDry.dry_run, true);
  assert.equal(historyDry.planned.length, 1);
  assert.ok(!JSON.stringify(historyDry.planned).includes('secret'), 'history dry-run leaked a secret URL.');
  const historyImport = await callTool('browser_history_import', { confirm: true, input: importJson });
  assert.equal(historyImport.imported, 1);
  const historyExportPath = path.join(temp, 'history-export.json');
  const historyExport = await callTool('browser_history_export', { confirm: true, output: historyExportPath, query: 'second.html' });
  assert.ok(historyExport.history >= 1);
  const historyExportJson = JSON.parse(await readFile(historyExportPath, 'utf8'));
  assert.ok(historyExportJson.history.some((item) => String(item.url).includes('/second.html') && !String(item.url).includes('secret')), 'history export did not redact the URL.');
  await callTool('browser_history_delete', { confirm: true, url: `http://127.0.0.1:${sitePort}/second.html?token=secret` });
  console.log('PASS bookmarks/history import/export round-trip with redaction and dry-run');
  await callTool('browser_windows_close', { confirm: true, window_id: newWindow.window_id });
  const windowsAfter = await callTool('browser_windows_list');
  assert.equal(windowsAfter.windows.some((item) => String(item.window_id) === String(newWindow.window_id)), false, 'browser_windows_close left the window open.');
  console.log('PASS windows, bookmarks, and history tools work live');

  const batchPage = await callTool('browser_tabs_open', {
    confirm: true,
    url: `http://127.0.0.1:${sitePort}/comprehensive.html`,
    focus: true,
  });
  const batchTabId = batchPage.id ?? batchPage.tab_id;
  assert.ok(batchTabId, `browser_tabs_open did not return a fresh batch tab: ${JSON.stringify(batchPage)}`);
  await callTool('browser_select_tab', { confirm: true, tab_id: batchTabId });
  const batchRefs = await refreshRefs();
  const batch = await callTool('browser_batch', {
    tab_id: batchTabId,
    steps: [
      { action: 'fill', ref: batchRefs.ref('form-name'), text: 'batch' },
      { action: 'click', ref: batchRefs.ref('click-btn') },
      { action: 'scroll_to', ref: batchRefs.ref('drag-box') },
      { action: 'hover', ref: batchRefs.ref('hover-target') },
      { action: 'press', key: 'Enter' },
    ],
  });
  assert.equal(batch?.failed, undefined, `browser_batch failed a step: ${JSON.stringify(batch?.failed)}`);
  assert.equal(batch?.completed, 5, 'browser_batch did not complete all steps.');
  console.log('PASS browser_batch executed 5 ordered steps against the live tab');
  const comprehensiveBatchTab = { id: batchTabId, url: `http://127.0.0.1:${sitePort}/comprehensive.html` };

  const pdfDir = path.join(temp, 'pdf');
  const pdf = await callTool('browser_pdf', { confirm: true, tab_id: comprehensiveBatchTab.id, output_dir: pdfDir, print_background: true });
  assert.ok(pdf.path && pdf.bytes > 1000, 'browser_pdf did not write a PDF.');
  const pdfBytes = await readFile(pdf.path);
  assert.ok(pdfBytes.subarray(0, 5).toString() === '%PDF-', 'browser_pdf did not write a PDF file.');
  console.log('PASS browser_pdf rendered a local PDF for the comprehensive tab');

  const pdfB = await callTool('browser_pdf', { confirm: true, tab_id: comprehensiveBatchTab.id, output_dir: pdfDir, print_background: true });
  const merged = await callTool('browser_pdf_merge', { files: [pdf.path, pdfB.path], output: path.join(pdfDir, 'merged.pdf'), confirm: true });
  assert.ok(merged.bytes > pdf.bytes, 'browser_pdf_merge did not produce a larger PDF.');
  assert.ok(merged.pages >= 2, 'browser_pdf_merge did not preserve pages.');
  const split = await callTool('browser_pdf_split', { pdf: merged.path, ranges: ['1-2', 'all'], output_dir: path.join(pdfDir, 'split'), confirm: true });
  assert.ok(split.files.length >= 2, 'browser_pdf_split did not produce multiple files.');
  const bookmarkedPdf = await callTool('browser_pdf_bookmarks', {
    pdf: merged.path,
    output: path.join(pdfDir, 'bookmarked.pdf'),
    confirm: true,
    outline: [{ title: 'Cover', page: 1 }, { title: 'Section', page: 2, children: [{ title: 'Sub', page: 1 }] }],
  });
  assert.equal(bookmarkedPdf.outline, 3, 'browser_pdf_bookmarks did not write the nested outline.');
  assert.ok(bookmarkedPdf.bytes > 0, 'browser_pdf_bookmarks returned an empty PDF.');
  const attached = await callTool('browser_pdf_attachments', {
    pdf: merged.path,
    output: path.join(pdfDir, 'attached.pdf'),
    confirm: true,
    attachments: [{ name: 'source.pdf', path: pdf.path }],
  });
  assert.equal(attached.attachments, 1, 'browser_pdf_attachments did not embed the file.');
  console.log('PASS browser_pdf_merge/split/bookmarks/attachments work live');

  await callTool('browser_select_tab', { confirm: true, tab_id: comprehensiveBatchTab.id });
  const captureRefs = await refreshRefs();
  await callTool('browser_scroll_to', { ref: captureRefs.ref('post-btn') });
  await callTool('browser_click', { ref: captureRefs.ref('post-btn') });
  await callTool('browser_wait', { condition: 'text', text: 'echo:', timeout_ms: 3000 });
  await callTool('browser_scroll_to', { ref: captureRefs.ref('console-btn') });
  await callTool('browser_click', { ref: captureRefs.ref('console-btn') });
  await callTool('browser_wait', { condition: 'delay', delay_ms: 150 });

  const captureDir = path.join(temp, 'capture-case');
  const capture = await callTool('browser_capture_case', {
    confirm: true,
    output_dir: captureDir,
    include_bodies: true,
    include_request_body: true,
    include_response_body: true,
    include_source_maps: true,
    allow_refetch: true,
    maxBodies: 20,
  });
  assert.equal(capture.status, 'complete', `browser_capture_case did not complete: ${JSON.stringify(capture).slice(0, 4000)}`);
  const captureManifest = JSON.parse(await readFile(path.join(captureDir, 'manifest.json'), 'utf8'));
  assert.equal(captureManifest.status, 'complete');
  for (const relative of [
    'network.json',
    'network.har',
    'console.json',
    'dom/document.html',
    'scripts/manifest.json',
    'screenshots/full-page.png',
    'screenshots/viewport.png',
  ]) {
    assert.ok(captureManifest.files.some((file) => file.path === relative), `Capture manifest missed ${relative}.`);
  }
  for (const relative of ['screenshots/full-page.png', 'screenshots/viewport.png']) {
    const image = PNG.sync.read(await readFile(path.join(captureDir, relative)));
    assert.ok(image.width > 0 && image.height > 0, `${relative} is not a decodable PNG.`);
    assert.ok(image.data.length === image.width * image.height * 4, `${relative} has invalid decoded byte length.`);
  }

  const captureHar = JSON.parse(await readFile(path.join(captureDir, 'network.har'), 'utf8'));
  const echoHar = captureHar.log.entries.find((entry) => entry.request.method === 'POST' && entry.request.url.includes('/api/echo'));
  assert.ok(echoHar, 'Capture HAR did not contain the POST /api/echo request.');
  assert.match(String(echoHar.response.content.text ?? ''), /received/, 'Capture HAR did not contain the /api/echo response body.');

  const captureNetwork = JSON.parse(await readFile(path.join(captureDir, 'network.json'), 'utf8'));
  const echoCapture = captureNetwork.rows.find((request) => String(request.url ?? '').includes('/api/echo'));
  assert.ok(echoCapture, 'Capture network.json did not contain the POST /api/echo request.');
  assert.match(String(echoCapture.request_body ?? ''), /hello.*hermes/, 'Capture network.json did not contain the POST request body.');

  const captureScripts = JSON.parse(await readFile(path.join(captureDir, 'scripts/manifest.json'), 'utf8'));
  const externalScript = captureScripts.scripts.find((script) => String(script.src ?? '').endsWith('/app.js'));
  assert.ok(externalScript?.file?.startsWith('scripts/external-'), 'Capture scripts/manifest.json did not retain the external script body.');
  const externalContent = await readFile(path.join(captureDir, externalScript.file), 'utf8');
  assert.match(externalContent, /external-bundle/, 'Capture did not retain the external script body.');
  assert.match(String(externalScript.file ?? ''), /^scripts\/external-[a-f0-9]{16}\.js$/, 'Capture used an unexpected external script filename.');
  assert.ok(externalScript.sourceMapFile?.startsWith('scripts/sourcemaps/'), 'Capture did not retain the external source map.');
  const captureSourceMap = JSON.parse(await readFile(path.join(captureDir, externalScript.sourceMapFile), 'utf8'));
  assert.match(String(captureSourceMap.sourcesContent?.[0] ?? ''), /external-bundle/, 'Capture source map did not retain the expected source.');

  const captureConsole = JSON.parse(await readFile(path.join(captureDir, 'console.json'), 'utf8'));
  assert.ok(captureConsole.rows.some((row) => /console log hermes/.test(String(row.text ?? ''))), 'Capture console.json did not retain the console log.');
  console.log('PASS browser_capture_case wrote a redacted evidence bundle with HAR, DOM, scripts, and screenshots');

  const reaIndexPath = path.join(temp, 'rea-index.json');
  const reaEnv = createReaEnvironment(serverEnv, temp);
  // capture-rea.mjs intentionally has no --confirm CLI flag. Apply the public
  // browser_rea index policy in the harness before this direct proof, without
  // inventing protocol/CLI syntax or weakening the registered-file check.
  await assertLiveCallConfirmed('browser_rea', {
    action: 'index', capture_dir: captureDir, out: reaIndexPath, confirm: true,
  });
  await runRegisteredFile(runtime, process.execPath, [path.join(resourceRoot, 'scripts/capture-rea.mjs'), captureDir, '--out', reaIndexPath], {
    // The script is absolute; its working directory and all default REA roots
    // remain inside the synthetic capture root as well.
    cwd: temp,
    env: reaEnv,
    maxBuffer: STDOUT_BUFFER_LIMIT_BYTES,
    detached: true,
  });
  const reaIndex = JSON.parse(await readFile(reaIndexPath, 'utf8'));
  assert.equal(reaIndex.schema, 'hermes-browser-rea-handoff/1');
  assert.equal(reaIndex.capture.status, 'complete');
  assert.ok(reaIndex.application.scripts.some((script) => script.sourceMapFile?.startsWith('scripts/sourcemaps/')), 'REA index missed the captured source map.');
  assert.ok(reaIndex.network && reaIndex.network.entries > 0, 'REA index missed the network HAR.');
  assert.equal(reaIndex.rea.analyzeJavaScriptApplication, 'scripts');
  assert.equal(reaIndex.rea.inspectWebNetworkCapture, 'network.har');
  console.log('PASS capture REA handoff indexes scripts, source maps, and network data');

  const nativeRea = await callTool('browser_rea', { confirm: true, action: 'index', capture_dir: captureDir });
  assert.equal(nativeRea.schema, 'hermes-browser-rea-handoff/1');
  assert.ok(nativeRea.index_file.endsWith(path.join('rea', 'index.json')));
  assert.ok(nativeRea.application.scripts.length > 0);
  const nativeReaPlan = await callTool('browser_rea', { confirm: true, action: 'plan', capture_dir: captureDir });
  assert.equal(nativeReaPlan.schema, 'hermes-browser-rea-run-plan/1');
  assert.ok(Array.isArray(nativeReaPlan.commands) && nativeReaPlan.commands.length > 0);
  const nativeReaRun = await callTool('browser_rea', {
    action: 'run',
    capture_dir: captureDir,
    out_dir: path.join(temp, 'rea-run'),
    confirm: true,
  });
  assert.equal(nativeReaRun.schema, 'hermes-browser-rea-run/1');
  assert.equal(nativeReaRun.status, 'complete', `REA run did not complete: ${JSON.stringify(nativeReaRun).slice(0, 3000)}`);
  console.log('PASS browser_rea built the native index and REA analysis plan');

  const aliasRequests = await callTool('browser_requests', { url_contains: '/api/echo', limit: 20 });
  const aliasList = Array.isArray(aliasRequests) ? aliasRequests : aliasRequests?.requests ?? [];
  assert.ok(aliasList.some((request) => String(request.url ?? '').includes('/api/echo')), 'browser_requests did not expose recent network metadata.');
  const clearedRequests = await callTool('browser_clear_requests', { confirm: true, tab_id: comprehensiveBatchTab.id });
  assert.equal(clearedRequests.cleared, true, 'browser_clear_requests did not clear network history.');
  const requestsAfter = await callTool('browser_network_list', { url_contains: '/api/echo', limit: 20 });
  assert.equal(requestsAfter.length, 0, 'browser_clear_requests left network history.');
  console.log('PASS browser_requests/browser_clear_requests clear network history');

  const pair = await callTool('browser_pair', { confirm: true });
  assert.equal(pair.token, token, 'browser_pair did not return the setup token.');
  assert.equal(typeof pair.tokenPath, 'string', 'browser_pair did not return a token path.');
  const rotated = await callTool('browser_rotate_token', { confirm: true });
  assert.equal(rotated.rotated, true, 'browser_rotate_token did not rotate the token.');
  assert.ok(!('token' in rotated), 'browser_rotate_token returned the token.');
  const rotatedPair = await callTool('browser_pair', { confirm: true });
  assert.notEqual(rotatedPair.token, token, 'browser_pair did not return the rotated token.');
  assert.match(rotatedPair.token, /^[0-9a-f]{64}$/, 'The rotated token has an unexpected format.');
  console.log('PASS browser_pair/browser_rotate_token rotate and return a new token');

  const resourceList = await request('resources/list', {});
  assert.ok(Array.isArray(resourceList.resources) && resourceList.resources.some((resource) => resource.uri === 'hermes-browser://status'), 'MCP resources/list did not expose hermes-browser://status.');
  assert.ok(resourceList.resources.some((resource) => resource.uri === 'hermes-browser://tabs'), 'MCP resources/list did not expose hermes-browser://tabs.');
  assert.ok(resourceList.resources.some((resource) => resource.uri === 'hermes-browser://snapshot'), 'MCP resources/list did not expose hermes-browser://snapshot.');
  const statusResource = await request('resources/read', { uri: 'hermes-browser://status' });
  const statusResourceJson = JSON.parse(statusResource.contents?.[0]?.text ?? 'null');
  assert.equal(typeof statusResourceJson.connected, 'boolean', 'hermes-browser://status did not return the bridge status.');
  const tabsResource = await request('resources/read', { uri: 'hermes-browser://tabs' });
  const tabsResourceJson = JSON.parse(tabsResource.contents?.[0]?.text ?? 'null');
  assert.ok(Array.isArray(tabsResourceJson), 'hermes-browser://tabs did not return an array.');
  const snapshotResource = await request('resources/read', { uri: 'hermes-browser://snapshot' });
  const snapshotResourceJson = JSON.parse(snapshotResource.contents?.[0]?.text ?? 'null');
  assert.ok(snapshotResourceJson && typeof snapshotResourceJson === 'object', 'hermes-browser://snapshot did not return an object.');
  const promptsList = await request('prompts/list', {});
  assert.ok(Array.isArray(promptsList.prompts) && promptsList.prompts.some((prompt) => prompt.name === 'browser_investigate_page'), 'MCP prompts/list did not expose browser_investigate_page.');
  assert.ok(promptsList.prompts.some((prompt) => prompt.name === 'browser_workflow'), 'MCP prompts/list did not expose browser_workflow.');
  const promptGet = await request('prompts/get', {
    name: 'browser_workflow',
    arguments: { goal: 'Check the page title', url: `http://127.0.0.1:${sitePort}/second.html` },
  });
  assert.match(String(promptGet.messages?.[0]?.content?.text ?? ''), /browser_workflow/, 'MCP prompts/get did not return the workflow prompt.');
  console.log('PASS MCP resources (status/tabs/snapshot) and prompts list/read');

  // All direct-CDP proofs are complete. Stop the initial managed launch so the
  // existing idle checkpoint below remains a real assertion, then fail closed
  // against accidental reuse of its direct-proof credential.
  await stopServerOwnedLaunch({ callTool });
  managedLaunchCleanupRequired = false;
  remoteConfig = null;

  const launchIdle = await callTool('browser_launch', { action: 'status' });
  assert.equal(launchIdle.running, false, 'browser_launch should start idle.');
  managedLaunchCleanupRequired = true;
  managedLaunchController = new AbortController();
  const launchedHeadless = await callTool('browser_launch', {
    confirm: true,
    action: 'start',
    headless: true,
    url: 'about:blank',
    pair: false,
    timeout_ms: 60000,
  }, { signal: managedLaunchController.signal, timeoutMs: 60000 });
  assert.equal(launchedHeadless.running, true, 'browser_launch did not start Chrome.');
  assert.equal(launchedHeadless.paired, false, 'browser_launch pair:false should not pair.');
  assert.equal(launchedHeadless.transport, 'remote-debugging-pipe', 'browser_launch must use the ephemeral authenticated pipe broker.');
  assert.match(String(launchedHeadless.endpoint ?? ''), /^http:\/\/127\.0\.0\.1:[0-9]+$/, 'browser_launch did not return its ephemeral broker endpoint.');
  const launchedStatus = await callTool('browser_launch', { action: 'status' });
  assert.equal(launchedStatus.running, true, 'browser_launch status lost the running instance.');
  const stoppedLaunch = await stopServerOwnedLaunch({ callTool });
  managedLaunchCleanupRequired = false;
  assert.equal(stoppedLaunch.running, false, 'browser_launch stop did not stop Chrome.');
  assert.equal(stoppedLaunch.stopped, true, 'browser_launch stop returned stopped:false or an ambiguous result.');
  console.log('PASS browser_launch starts, reports, and stops an isolated headless Chrome');
}

  await main();
  runOutcome = 'completed';
} catch (error) {
  runOutcome = 'failed';
  console.error(`FAIL ${redactLiveOutput(error.message)}`);
  console.error(`Server log:\n${redactLiveOutput(serverLog.tail(4000))}`);
  console.error(`Chrome log:\n${redactLiveOutput(chromeLog.tail(4000))}`);
  if (!watchdog.fired) process.exitCode = 1;
} finally {
  // This finally covers fixture creation, port binding, launch, server spawn,
  // and main(), not just failures inside main().
  await cleanup();
}
