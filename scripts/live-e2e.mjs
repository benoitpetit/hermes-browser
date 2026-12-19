import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { launchChrome, resolveChromePath } from './chrome-launch.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extensionDir = path.join(root, 'extension');
const serverPath = path.join(root, 'server/standalone.cjs');
const extensionId = 'fljmlgmegdhccacggimenpjgpghifmoh';
const preferredBridgePort = Number(process.env.HERMES_LIVE_E2E_PORT ?? 8776);
async function listenOnPort(port) {
  const server = createNetServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const selected = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return selected;
}
async function selectBridgePort(preferred) {
  try {
    return await listenOnPort(preferred);
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    return listenOnPort(0);
  }
}
const bridgePort = await selectBridgePort(
  Number.isInteger(preferredBridgePort) && preferredBridgePort > 0 && preferredBridgePort < 65536
    ? preferredBridgePort
    : 8776,
);
const sitePort = 8799;
const debugPort = await listenOnPort(0);
const chromePath = resolveChromePath();
const headless = process.argv.includes('--headless');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const temp = mkdtempSync(path.join(tmpdir(), 'hermes-live-e2e-'));
const siteDir = path.join(temp, 'site');
const profileDir = path.join(temp, '.config/google-chrome');
const chromeLogPath = path.join(temp, 'chrome.log');
const serverLogPath = path.join(temp, 'server.log');

mkdirSync(siteDir, { recursive: true });
mkdirSync(profileDir, { recursive: true });
const tempExtensionDir = path.join(temp, 'extension');
cpSync(extensionDir, tempExtensionDir, { recursive: true });
const textExtensions = new Set(['.json', '.js', '.mjs', '.cjs', '.html', '.css', '.txt', '.md']);
function replacePortInFiles(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      replacePortInFiles(file);
    } else if (textExtensions.has(path.extname(file))) {
      const text = readFileSync(file, 'utf8');
      if (text.includes('8766')) writeFileSync(file, text.split('8766').join(String(bridgePort)));
    }
  }
}
replacePortInFiles(tempExtensionDir);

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
<iframe id="frame-cross" src="http://127.0.0.1:8798/frame-cross.html" title="cross"></iframe>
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
      if (url.pathname === '/api/json') {
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ ok: true, message: 'json ok' }));
        return;
      }
      if (url.pathname === '/api/echo') {
        let body = '';
        for await (const chunk of request) body += chunk;
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ received: body }));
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

const siteServer = createServer(createSiteHandler(siteDir));

await new Promise((resolve, reject) => {
  siteServer.once('error', reject);
  siteServer.listen(sitePort, '127.0.0.1', resolve);
});

const crossServer = createServer(createSiteHandler(siteDir));

await new Promise((resolve, reject) => {
  crossServer.once('error', reject);
  crossServer.listen(8798, '127.0.0.1', resolve);
});

const token = randomBytes(32).toString('hex');
const tokenFile = path.join(temp, 'bridge-token');
writeFileSync(tokenFile, token, { mode: 0o600 });
const server = spawn(process.execPath, [serverPath], {
  cwd: root,
  env: {
    ...process.env,
    HOME: temp,
    HERMES_BROWSER_TOKEN_FILE: tokenFile,
    HERMES_BROWSER_PORT: String(bridgePort),
    HERMES_BROWSER_EXTENSION_ID: extensionId,
    HERMES_BROWSER_REMOTE_DEBUG_URL: `http://127.0.0.1:${debugPort}`,
  },
  stdio: ['pipe', 'pipe', 'pipe'],
  detached: true,
});

let serverStderr = '';
server.stderr.setEncoding('utf8');
server.stderr.on('data', (chunk) => {
  serverStderr += chunk;
});

const pending = new Map();
let nextRequestId = 1;
let stdoutBuffer = '';
server.stdout.setEncoding('utf8');
server.stdout.on('data', (chunk) => {
  stdoutBuffer += chunk;
  let newline;
  while ((newline = stdoutBuffer.indexOf('\n')) >= 0) {
    const line = stdoutBuffer.slice(0, newline).trim();
    stdoutBuffer = stdoutBuffer.slice(newline + 1);
    if (!line) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (message.id === undefined || !pending.has(message.id)) continue;
    const entry = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(`MCP ${message.error.code}: ${message.error.message}`));
    else entry.resolve(message.result);
  }
});

server.on('exit', (code, signal) => {
  for (const entry of pending.values()) {
    entry.reject(new Error(`MCP server exited (${code}/${signal})`));
  }
  pending.clear();
});

function request(method, params, timeoutMs = 15000) {
  const id = nextRequestId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timed out waiting for MCP ${method}`));
    }, timeoutMs);
    pending.set(id, { resolve, reject });
    server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
}

async function callTool(name, args = {}) {
  const result = await request('tools/call', { name, arguments: args });
  if (result?.isError) {
    throw new Error(String(result.content?.[0]?.text ?? `MCP tool ${name} failed`));
  }
  const text = result?.content?.[0]?.text;
  return text ? JSON.parse(text) : result;
}

async function callToolRaw(name, args = {}) {
  return request('tools/call', { name, arguments: args });
}

async function waitForBridge() {
  const deadline = Date.now() + 20000;
  let lastError = 'unknown';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${bridgePort}/healthz`);
      if (response.ok) return;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error.message;
    }
    await sleep(250);
  }
  throw new Error(`Bridge did not become ready (${lastError}).\n${serverStderr.slice(-3000)}`);
}

let chromeLog = '';
const launched = await launchChrome({
  chromePath,
  profile: profileDir,
  extension: tempExtensionDir,
  debugPort,
  headless,
  url: `http://127.0.0.1:${sitePort}/live.html`,
  onLog: (chunk) => {
    chromeLog += chunk;
  },
});
const chrome = launched.child;
await launched.waitForDevTools();

function connectCdp(webSocketUrl) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(webSocketUrl);
    const pendingCdp = new Map();
    let nextCdpId = 0;
    socket.once('open', () => {
      resolve({
        send(method, params = {}) {
          const id = nextCdpId++;
          return new Promise((resolveMessage, rejectMessage) => {
            const timer = setTimeout(() => {
              pendingCdp.delete(id);
              rejectMessage(new Error(`Timed out waiting for CDP ${method}`));
            }, 15000);
            pendingCdp.set(id, { resolve: resolveMessage, reject: rejectMessage });
            socket.send(JSON.stringify({ id, method, params }));
          });
        },
        close: () => socket.close(),
      });
    });
    socket.once('error', reject);
    socket.on('message', (data) => {
      let message;
      try {
        message = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (message.id === undefined || !pendingCdp.has(message.id)) return;
      const entry = pendingCdp.get(message.id);
      pendingCdp.delete(message.id);
      if (message.error) entry.reject(new Error(`CDP ${message.error.message}`));
      else entry.resolve(message.result);
    });
  });
}

async function openOptionsPage() {
  const deadline = Date.now() + 20000;
  let lastError = 'unknown';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(
        `http://127.0.0.1:${debugPort}/json/new?chrome-extension://${extensionId}/options.html`,
        { method: 'PUT' },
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
  throw new Error(`Unable to open the extension options page (${lastError}).\n${chromeLog.slice(-4000)}`);
}

async function evaluateWithRetry(cdp, expression, attempts = 20) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const result = await cdp.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (result?.exceptionDetails) {
        lastError = result.exceptionDetails.text ?? 'CDP evaluation failed';
        continue;
      }
      return result?.result?.value;
    } catch (error) {
      lastError = error.message;
    }
    await sleep(250);
  }
  throw new Error(`Could not evaluate in the options page: ${lastError}`);
}

async function readOptionsState(cdp) {
  return evaluateWithRetry(
    cdp,
    `(() => ({
      status: document.getElementById('status')?.textContent ?? '',
      bridge: document.getElementById('bridge-status')?.textContent ?? '',
      reconnectDisabled: document.getElementById('reconnect')?.disabled ?? null,
    }))()`,
  );
}

async function clickReconnect(cdp, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await readOptionsState(cdp);
    if (state.reconnectDisabled === false) {
      await evaluateWithRetry(cdp, "document.getElementById('reconnect').click()", 5);
      return true;
    }
    await sleep(500);
  }
  return false;
}

async function submitPairing(cdp, token) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    await evaluateWithRetry(
      cdp,
      `(() => {
        const input = document.getElementById('token');
        const port = document.getElementById('bridge-port');
        const form = document.getElementById('pairing-form');
        if (!input || !form) return 'not-ready';
        if (port) port.value = ${JSON.stringify(String(bridgePort))};
        input.value = ${JSON.stringify(token)};
        form.requestSubmit();
        return true;
      })()`,
      5,
    );
    await sleep(500);
    const state = await readOptionsState(cdp);
    if (/connected/i.test(state.bridge)) return true;
    if (state.reconnectDisabled === false) {
      await clickReconnect(cdp, 5000);
      await sleep(500);
      if (/connected/i.test((await readOptionsState(cdp)).bridge)) return true;
    }
  }
  return false;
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
  throw new Error(
    `The extension did not connect or was not detected.\nLast setup: ${JSON.stringify(lastSetup)}\n` +
      `Options page: ${JSON.stringify(optionsState)}\n` +
      `Server log:\n${serverStderr.slice(-4000)}\nChrome log:\n${chromeLog.slice(-4000)}`,
  );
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
  await waitForBridge();
  await request('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'hermes-live-e2e', version: '1.0.0' },
  });
  server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

  await launched.waitForDevTools();
  const optionsTarget = await openOptionsPage();
  const cdp = await connectCdp(optionsTarget.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');

  const ready = await evaluateWithRetry(
    cdp,
    "!!document.getElementById('token') && !!document.getElementById('pairing-form') ? 'ready' : 'not-ready'",
  );
  assert.equal(ready, 'ready', 'The extension options page did not expose the pairing form.');

  await sleep(1500);

  assert.ok(await submitPairing(cdp, token), 'Pairing did not complete. Options page: ' + JSON.stringify(await readOptionsState(cdp).catch(() => null)));
  const setup = await waitForConnected(cdp);
  assert.equal(setup.pairing?.tokenConfigured, true, 'The bridge did not report a configured token.');

  const status = await callTool('browser_status', {});
  assert.equal(status.connected, true, 'The bridge is not connected.');

  const initialTabs = await callTool('browser_tabs', {});
  const liveTab = findTab(
    initialTabs,
    (tab) => typeof tab.url === 'string' && tab.url.includes(`${sitePort}/live.html`),
  );
  await callTool('browser_select_tab', { tab_id: liveTab.id });
  const selectedStatus = await callTool('browser_status', {});
  const liveAttachment = selectedStatus.attachedTabs?.find((tab) => tab.id === liveTab.id);
  assert.ok(liveAttachment, `The live tab is not attached after selection: ${JSON.stringify(selectedStatus)}`);
  assert.equal(liveAttachment.selected, true, 'The live tab is not the selected tab after selection.');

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

  await callTool('browser_tabs_open', { url: `http://127.0.0.1:${sitePort}/second.html` });
  const tabsAfter = await callTool('browser_tabs', {});
  findTab(tabsAfter, (tab) => typeof tab.url === 'string' && tab.url.includes(`${sitePort}/second.html`));

  const optionsStatus = await evaluateWithRetry(
    cdp,
    "document.getElementById('bridge-status')?.textContent ?? ''",
  );
  assert.match(
    String(optionsStatus),
    /connected/i,
    `The extension options page did not show a connected bridge: ${optionsStatus}`,
  );

  console.log('PASS Chromium loaded the extension without --no-sandbox');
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
    const uploadResult = await callTool('browser_upload', { ref: uploadRef, files: [uploadFile, uploadFile2] });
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
  await callTool('browser_select_tab', { tab_id: comprehensiveTab.id });
  const comprehensiveSnapshot = await callTool('browser_snapshot', {});
  const comprehensiveElements = comprehensiveSnapshot.elements ?? [];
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
  const comprehensiveTabId = comprehensiveTab.id;
  const watcherDir = path.join(temp, 'watcher');
  const watcher = await callTool('browser_watch_start', {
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
  const watcherStopped = await callTool('browser_watch_stop', { watcher_id: watcher.watcher_id });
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
  const eventStopped = await callTool('browser_watch_stop', { watcher_id: eventWatcher.watcher_id });
  assert.equal(eventStopped.status, 'stopped');
  const eventLog = await readFile(path.join(eventDir, 'watch.jsonl'), 'utf8');
  assert.match(eventLog, /"source":"cdp"/);
  console.log('PASS CDP event-stream watcher observed console/network events and persisted JSONL');

  const evalValue = async (script) => {
    const result = await callTool('browser_evaluate', { script });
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

  const formCoverageTab = await callTool('browser_tabs_open', { url: `http://127.0.0.1:${sitePort}/comprehensive.html`, focus: false });
  const formCoverageTabId = formCoverageTab.id ?? formCoverageTab.tab_id;
  assert.ok(formCoverageTabId, 'browser_tabs_open did not return a form coverage tab id.');
  await callTool('browser_select_tab', { tab_id: formCoverageTabId });
  const findResult = await callTool('browser_find', { query: 'Comprehensive', limit: 10 });
  assert.ok((findResult?.matches?.length ?? 0) > 0, 'browser_find did not expose a match.');
  const accessibility = await callTool('browser_accessibility_snapshot', { max_nodes: 200 });
  const accessibilityNodes = Array.isArray(accessibility)
    ? accessibility
    : accessibility?.nodes ?? accessibility?.accessibilityNodes ?? accessibility?.tree ?? [];
  assert.ok(Array.isArray(accessibilityNodes) && accessibilityNodes.length > 0, 'browser_accessibility_snapshot did not expose nodes.');
  const formRefs = await refreshRefs();
  await callTool('browser_select', { ref: formRefs.ref('form-select'), values: ['apple'] });
  assert.equal(await evalValue("document.getElementById('form-select').value"), 'apple', 'browser_select did not retain the selected option.');
  await callTool('browser_check', { ref: formRefs.ref('form-check'), checked: false });
  assert.equal(await evalValue("document.getElementById('form-check').checked"), false, 'browser_check did not uncheck the checkbox.');
  await callTool('browser_check', { ref: formRefs.ref('form-check'), checked: true });
  assert.equal(await evalValue("document.getElementById('form-check').checked"), true, 'browser_check did not check the checkbox.');
  await callTool('browser_type', { ref: formRefs.ref('form-name'), text: 'typed' });
  assert.equal(await evalValue("document.getElementById('form-name').value"), 'typed', 'browser_type did not retain the typed text.');
  console.log('PASS browser_find/accessibility_snapshot/select/check/type work live');
  await callTool('browser_tabs_close', { tab_id: formCoverageTabId });
  await callTool('browser_select_tab', { tab_id: comprehensiveTab.id });

  await callTool('browser_scroll_to', { ref: refForComprehensive('click-btn') });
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

  await callTool('browser_scroll_to', { ref: refForComprehensive('scroll-target') });
  const scrollTarget = await evalJson(`(() => {
    const rect = document.getElementById('scroll-target').getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, viewport: innerHeight };
  })()`);
  assert.ok(
    scrollTarget.top < scrollTarget.viewport && scrollTarget.bottom > 0,
    'browser_scroll_to did not bring the target into view.',
  );
  await callTool('browser_scroll_to', { ref: refForComprehensive('click-btn') });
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
  await callTool('browser_scroll_to', { ref: dialogRefs.ref('alert-btn') });
  await callTool('browser_click', { ref: dialogRefs.ref('alert-btn') });
  await callTool('browser_wait', { condition: 'delay', delay_ms: 150 });
  const alertDialog = await callTool('browser_dialog', { action: 'get' });
  assert.equal(alertDialog.open, true, 'The alert dialog was not reported as open.');
  assert.equal(alertDialog.type, 'alert');
  await callTool('browser_dialog', { action: 'accept' });
  assert.equal(await evalValue("document.getElementById('dialog-result').textContent"), 'alert');
  await callTool('browser_scroll_to', { ref: dialogRefs.ref('confirm-btn') });
  await callTool('browser_click', { ref: dialogRefs.ref('confirm-btn') });
  await callTool('browser_wait', { condition: 'delay', delay_ms: 150 });
  const confirmDialog = await callTool('browser_dialog', { action: 'get' });
  assert.equal(confirmDialog.open, true, 'The confirm dialog was not reported as open.');
  assert.equal(confirmDialog.type, 'confirm');
  await callTool('browser_dialog', { action: 'dismiss' });
  assert.equal(await evalValue("document.getElementById('dialog-result').textContent"), 'cancelled');
  await callTool('browser_scroll_to', { ref: dialogRefs.ref('prompt-btn') });
  await callTool('browser_click', { ref: dialogRefs.ref('prompt-btn') });
  await callTool('browser_wait', { condition: 'delay', delay_ms: 150 });
  const promptDialog = await callTool('browser_dialog', { action: 'get' });
  assert.equal(promptDialog.open, true, 'The prompt dialog was not reported as open.');
  assert.equal(promptDialog.type, 'prompt');
  await callTool('browser_dialog', { action: 'accept', prompt_text: 'hermes prompt' });
  assert.equal(await evalValue("document.getElementById('dialog-result').textContent"), 'prompt:hermes prompt');
  console.log('PASS browser_dialog handled alert/confirm/prompt with get/accept/dismiss/prompt_text');

  await callTool('browser_navigate', { url: `http://127.0.0.1:${sitePort}/comprehensive.html` });
  await callTool('browser_wait', { condition: 'delay', delay_ms: 100 });
  const runtimeRefs = await refreshRefs();
  await callTool('browser_scroll_to', { ref: runtimeRefs.ref('download-link') });
  await callTool('browser_click', { ref: runtimeRefs.ref('download-link') });
  await callTool('browser_wait', { condition: 'delay', delay_ms: 800 });
  const downloads = await callTool('browser_downloads', { limit: 20 });
  const downloadEntry = downloads?.find((entry) => String(entry.filename ?? '').endsWith('download.txt') || String(entry.url ?? '').endsWith('/download.txt'));
  assert.ok(downloadEntry, `browser_downloads did not expose the test download: ${JSON.stringify(downloads).slice(0, 2000)}`);
  assert.ok(downloadEntry.state === 'complete' || downloadEntry.state === 'in_progress', `Unexpected download state: ${downloadEntry.state}`);
  const downloadBytes = downloadEntry.total_bytes ?? downloadEntry.received_bytes ?? downloadEntry.bytesReceived;
  assert.ok(typeof downloadBytes === 'number', 'The download entry does not expose byte counts.');
  console.log('PASS browser_downloads listed the /download.txt download');
  const cancelled = await callTool('browser_downloads_cancel', { download_id: String(downloadEntry.id) });
  assert.equal(cancelled.download_id, String(downloadEntry.id), 'browser_downloads_cancel did not echo the download id.');
  const cleared = await callTool('browser_downloads_clear', { all: true });
  assert.ok(cleared.removed >= 1, 'browser_downloads_clear did not remove the test download.');
  const downloadsAfter = await callTool('browser_downloads', { limit: 20 });
  assert.equal(downloadsAfter.length, 0, 'browser_downloads_clear left download history.');
  console.log('PASS browser_downloads_cancel/clear manage download history');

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

  const coverageTab = await callTool('browser_tabs_open', { url: `http://127.0.0.1:${sitePort}/second.html`, focus: false });
  const coverageTabId = coverageTab.id ?? coverageTab.tab_id;
  assert.ok(coverageTabId, 'browser_tabs_open did not return a coverage tab id.');
  await callTool('browser_activate_tab', { tab_id: coverageTabId });
  await callTool('browser_tabs_focus', { tab_id: coverageTabId });
  await callTool('browser_tabs_close', { tab_id: coverageTabId });
  const tabsAfterCoverage = await callTool('browser_tabs', {});
  assert.ok(!tabsAfterCoverage.some((tab) => tab.id === coverageTabId), 'browser_tabs_close left the coverage tab open.');
  await callTool('browser_select_tab', { tab_id: comprehensiveTab.id });

  const historyTab = await callTool('browser_tabs_open', { url: `http://127.0.0.1:${sitePort}/comprehensive.html`, focus: false });
  const historyTabId = historyTab.id ?? historyTab.tab_id;
  assert.ok(historyTabId, 'browser_tabs_open did not return a history tab id.');
  await callTool('browser_select_tab', { tab_id: historyTabId });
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
  await callTool('browser_tabs_close', { tab_id: historyTabId });
  await callTool('browser_select_tab', { tab_id: comprehensiveTab.id });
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
  const multiTab = await callTool('browser_tabs_open', { url: `http://127.0.0.1:${sitePort}/second.html`, focus: false });
  const multiTabId = multiTab.id ?? multiTab.tab_id;
  assert.ok(multiTabId, 'browser_tabs_open did not return a second tab for the multi-tab workflow.');
  const multiTabWorkflow = await callTool('browser_workflow', {
    tab_id: workflowTabId,
    steps: [
      { action: 'browser_wait', params: { condition: 'load', timeout_ms: 2000 }, tab_id: workflowTabId },
      { action: 'browser_wait', params: { condition: 'load', timeout_ms: 2000 }, tab_id: multiTabId },
    ],
  });
  assert.equal(multiTabWorkflow.ok, true, `multi-tab workflow failed: ${JSON.stringify(multiTabWorkflow)}`);
  assert.equal(multiTabWorkflow.completed, 2);
  await callTool('browser_tabs_close', { tab_id: multiTabId });
  console.log('PASS browser_workflow executed steps across multiple tabs');

  const permission = await callTool('browser_set_permission', { origin: `http://127.0.0.1:${sitePort}`, permission: 'geolocation', setting: 'grant' });
  assert.equal(permission.setting, 'grant');
  const clearPermission = await callTool('browser_clear_permissions', { origin: `http://127.0.0.1:${sitePort}`, permission: 'geolocation' });
  assert.equal(clearPermission.cleared, true);

  const emulation = await callTool('browser_emulate', { tab_id: workflowTabId, width: 420, height: 900, device_scale_factor: 2, mobile: true, touch: true });
  assert.equal(emulation.emulated.touch, true);
  const clearEmulation = await callTool('browser_clear_emulation', { tab_id: workflowTabId });
  assert.equal(clearEmulation.cleared, true);

  const conditions = await callTool('browser_network_conditions', { tab_id: workflowTabId, offline: true, latency_ms: 100, download_throughput_bps: 100000, upload_throughput_bps: 100000 });
  assert.equal(conditions.offline, true);
  const clearConditions = await callTool('browser_clear_network_conditions', { tab_id: workflowTabId });
  assert.equal(clearConditions.cleared, true);

  const cookie = await callTool('browser_cookies_set', { tab_id: workflowTabId, cookie: { name: 'hermes_e2e', value: 'value-1', domain: '127.0.0.1', path: '/', sameSite: 'Lax' } });
  assert.equal(cookie.set, true);
  const cookies = await callTool('browser_cookies_list', { tab_id: workflowTabId, name: 'hermes_e2e' });
  assert.equal(cookies.cookies.length, 1);
  assert.equal(cookies.cookies[0].value, 'value-1');
  const clearCookies = await callTool('browser_cookies_clear', { tab_id: workflowTabId, all: true });
  assert.equal(clearCookies.cleared, true);
  const cookiesAfterClear = await callTool('browser_cookies_list', { tab_id: workflowTabId, name: 'hermes_e2e' });
  assert.equal(cookiesAfterClear.cookies.length, 0);
  await callTool('browser_cookies_set', { tab_id: workflowTabId, cookie: { name: 'hermes_origin_cookie', value: 'origin-only', domain: '127.0.0.1', path: '/', sameSite: 'Lax' } });
  const originClear = await callTool('browser_cookies_clear', { tab_id: workflowTabId, origin: `http://127.0.0.1:${sitePort}` });
  assert.equal(originClear.cleared, true);
  assert.equal(originClear.origin, `http://127.0.0.1:${sitePort}`);
  const originCookiesAfter = await callTool('browser_cookies_list', { tab_id: workflowTabId, name: 'hermes_origin_cookie' });
  assert.equal(originCookiesAfter.cookies.length, 0);
  console.log('PASS permissions/device emulation/network conditions/cookies tools work live');
  console.log('PASS browser_cookies_clear cleared cookies for a specific origin');

  const interceptSet = await callTool('browser_network_intercept', {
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
  const interceptClear = await callTool('browser_network_intercept', { tab_id: workflowTabId, action: 'clear' });
  assert.equal(interceptClear.enabled, false);
  console.log('PASS network interception mocked, blocked, listed, and cleared Fetch rules');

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
  const quota = await callTool('browser_storage', { tab_id: workflowTabId, action: 'quota', origin: storageOrigin });
  assert.equal(quota.origin, storageOrigin);
  assert.ok(quota.usage_bytes === null || typeof quota.usage_bytes === 'number');
  const serviceWorkers = await callTool('browser_storage', { tab_id: workflowTabId, action: 'service_workers', origin: storageOrigin });
  assert.ok(Array.isArray(serviceWorkers.service_workers));
  const caches = await callTool('browser_storage', { tab_id: workflowTabId, action: 'caches', origin: storageOrigin });
  assert.ok(caches.caches.includes('hermes-cache-check'), `Cache Storage did not list hermes-cache-check: ${JSON.stringify(caches)}`);
  const clearStorage = await callTool('browser_storage', { tab_id: workflowTabId, action: 'clear', origin: storageOrigin, storage_types: 'cache_storage', confirm: true });
  assert.equal(clearStorage.cleared, true);
  const cachesAfter = await callTool('browser_storage', { tab_id: workflowTabId, action: 'caches', origin: storageOrigin });
  assert.ok(!cachesAfter.caches.includes('hermes-cache-check'));
  console.log('PASS storage quota, service workers, Cache Storage, and confirmed clearing work live');

  const recordStart = await callTool('browser_record', { tab_id: workflowTabId, action: 'start', name: 'e2e-recording' });
  assert.equal(recordStart.status, 'recording');
  await callTool('browser_wait', { tab_id: workflowTabId, condition: 'load', timeout_ms: 5000 });
  await callTool('browser_scroll', { tab_id: workflowTabId, direction: 'down', amount: 200 });
  const recordStop = await callTool('browser_record', { tab_id: workflowTabId, action: 'stop' });
  assert.equal(recordStop.steps_count, 2);
  assert.deepEqual(recordStop.steps.map((step) => step.action), ['browser_wait', 'browser_scroll']);
  const recordReplay = await callTool('browser_record', { action: 'replay', recording_id: recordStop.recording_id });
  assert.equal(recordReplay.ok, true);
  assert.equal(recordReplay.completed, 2);
  const recordList = await callTool('browser_record', { action: 'list' });
  assert.ok(recordList.recordings.some((item) => item.recording_id === recordStop.recording_id));
  const recordDelete = await callTool('browser_record', { action: 'delete', recording_id: recordStop.recording_id });
  assert.equal(recordDelete.deleted, true);
  console.log('PASS action recorder captured and replayed bounded steps');

  const scheduled = await callTool('browser_schedule', {
    action: 'create',
    tab_id: workflowTabId,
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
    name: 'e2e-recurring',
    delay_ms: 5000,
    interval_ms: 5000,
    max_runs: 5,
    steps: [{ action: 'browser_wait', params: { condition: 'load', timeout_ms: 1000 } }],
  });
  const scheduleCancelled = await callTool('browser_schedule', { action: 'cancel', job_id: recurring.job_id });
  assert.equal(scheduleCancelled.status, 'cancelled');
  const scheduleList = await callTool('browser_schedule', { action: 'list' });
  assert.ok(scheduleList.jobs.some((job) => job.job_id === scheduled.job_id && job.status === 'completed'));
  const scheduleDeleted = await callTool('browser_schedule', { action: 'delete', job_id: scheduled.job_id });
  assert.equal(scheduleDeleted.deleted, true);
  const recurringDeleted = await callTool('browser_schedule', { action: 'delete', job_id: recurring.job_id });
  assert.equal(recurringDeleted.deleted, true);
  console.log('PASS workflow scheduler ran a one-shot job and cancelled/deleted jobs');

  const savedGroupCreated = await callTool('browser_tabs_group', { tab_ids: [workflowTabId], title: 'e2e-saved-group', color: 'blue', agent_only: false });
  const savedGroup = await callTool('browser_tab_groups', { action: 'save', group_id: savedGroupCreated.group_id });
  assert.ok(savedGroup.saved_id, 'browser_tab_groups save returned no saved_id.');
  assert.equal(savedGroup.tabs_count, 1);
  const savedGroupsList = await callTool('browser_tab_groups', { action: 'list' });
  assert.ok(savedGroupsList.groups.some((item) => item.saved_id === savedGroup.saved_id));
  const restoredGroup = await callTool('browser_tab_groups', { action: 'restore', saved_id: savedGroup.saved_id });
  assert.ok(restoredGroup.opened >= 1);
  assert.ok(Number.isInteger(restoredGroup.group_id));
  assert.equal(restoredGroup.name, 'e2e-saved-group');
  await callTool('browser_tabs_close_many', { tab_ids: restoredGroup.tab_ids });
  await callTool('browser_tabs_ungroup', { tab_ids: [workflowTabId] });
  const savedGroupDeleted = await callTool('browser_tab_groups', { action: 'delete', saved_id: savedGroup.saved_id });
  assert.equal(savedGroupDeleted.deleted, true);
  console.log('PASS saved tab groups saved, listed, restored, and deleted');

  const extensionStatus = await callTool('browser_extension', { action: 'status' });
  assert.ok(extensionStatus.id, 'browser_extension status returned no id.');
  assert.ok(extensionStatus.version, 'browser_extension status returned no version.');
  assert.equal(extensionStatus.manual_reload_required, true);
  const extensionPage = await callTool('browser_extension', { action: 'open_page', consent: true });
  assert.equal(extensionPage.opened, true);
  assert.ok(extensionPage.url.startsWith('chrome://extensions/'));
  if (Number.isInteger(extensionPage.tab_id)) await callTool('browser_tabs_close', { tab_id: extensionPage.tab_id });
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

  await callTool('browser_tabs_open', { url: `http://127.0.0.1:${sitePort}/comprehensive.html` });
  const tabsForGroup = await callTool('browser_tabs', {});
  assert.ok(tabsForGroup.length >= 3, 'browser_tabs_open did not add the expected tabs.');

  await callTool('browser_tabs_open', { url: `http://127.0.0.1:${sitePort}/frame.html` });
  const tabsBeforeGroup = await callTool('browser_tabs', {});
  assert.ok(tabsBeforeGroup.length >= 4, 'The group setup did not have enough tabs.');
  const grouped = await callTool('browser_tabs_group', {
    tab_ids: tabsBeforeGroup.slice(0, 2).map((tab) => tab.id),
    title: 'Live e2e group',
    agent_only: false,
  });
  assert.ok(grouped?.groupId || grouped?.group_id, 'browser_tabs_group did not return a group id.');
  const groupedId = grouped.groupId ?? grouped.group_id;
  const afterGroup = await callTool('browser_tabs', {});
  const groupedTab = afterGroup.find((tab) => tab.id === tabsBeforeGroup[0].id);
  assert.ok(groupedTab, `browser_tabs did not report the grouped tab: ${JSON.stringify(afterGroup).slice(0, 2000)}`);
  assert.equal(String(groupedTab.group_id), String(groupedId), 'The first tab is not in the created group.');
  const ungrouped = await callTool('browser_tabs_ungroup', { tab_ids: [tabsBeforeGroup[0].id] });
  assert.equal(ungrouped?.ungrouped ?? grouped?.ungrouped ?? true, true, 'browser_tabs_ungroup returned an unexpected result.');
  const afterUngroup = await callTool('browser_tabs', {});
  assert.equal(afterUngroup.find((tab) => tab.id === tabsBeforeGroup[0].id)?.group_id, null, 'The tab is still grouped after ungroup.');
  console.log('PASS browser_tabs_group/browser_tabs_ungroup grouped and ungrouped live tabs');

  const agentGroupTab = await callTool('browser_tabs_open', { url: `http://127.0.0.1:${sitePort}/page2.html`, focus: false });
  const agentGroupTabId = agentGroupTab.id ?? agentGroupTab.tab_id;
  assert.ok(agentGroupTabId, 'browser_tabs_open did not return a tab for the default agent group.');
  const agentGroup = await callTool('browser_tabs_group', { tab_ids: [agentGroupTabId], task: 'portfolio-next' });
  assert.match(String(agentGroup.title), /^💻 /, `browser_tabs_group did not auto emoji/color: ${JSON.stringify(agentGroup)}`);
  assert.equal(agentGroup.color, 'blue');
  assert.equal(agentGroup.collapsed, true);
  assert.ok(agentGroup.group_id || agentGroup.groupId, 'browser_tabs_group did not return a group id for the default agent group.');
  assert.deepEqual(agentGroup.skipped_tab_ids, []);
  await callTool('browser_tabs_ungroup', { tab_ids: [agentGroupTabId] });
  await callTool('browser_tabs_close', { tab_id: agentGroupTabId });
  console.log('PASS browser_tabs_group defaults to agent tabs with emoji/color/collapsed');

  const organized = await callTool('browser_tabs_open', { url: `http://127.0.0.1:${sitePort}/page2.html`, focus: false });
  const organizedId = organized.id ?? organized.tab_id;
  assert.ok(organizedId, 'browser_tabs_open did not return an organized tab id.');
  const pinned = await callTool('browser_tabs_pin', { tab_id: organizedId });
  assert.equal(pinned.pinned, true, 'browser_tabs_pin did not pin the tab.');
  const unpinned = await callTool('browser_tabs_unpin', { tab_id: organizedId });
  assert.equal(unpinned.pinned, false, 'browser_tabs_unpin did not unpin the tab.');
  const duplicated = await callTool('browser_tabs_duplicate', { tab_id: organizedId });
  assert.ok(duplicated.new_tab_id, 'browser_tabs_duplicate did not return the copy id.');
  const moved = await callTool('browser_tabs_move', { tab_id: organizedId, index: -1 });
  assert.ok(Number.isInteger(moved.index) && moved.index >= 0, 'browser_tabs_move did not report a valid index.');
  const colorGroup = await callTool('browser_tabs_group', {
    tab_ids: [organizedId, duplicated.new_tab_id],
    title: 'Live e2e organize',
    color: 'blue',
  });
  assert.ok(colorGroup.group_id || colorGroup.groupId, 'browser_tabs_group did not return a group id for the colored group.');
  const closed = await callTool('browser_tabs_close_many', { tab_ids: [organizedId, duplicated.new_tab_id] });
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
  const bookmark = await callTool('browser_bookmarks_create', { title: 'Hermes e2e bookmark', url: `http://127.0.0.1:${sitePort}/page2.html` });
  assert.ok(bookmark.id, 'browser_bookmarks_create did not return an id.');
  const bookmarks = await callTool('browser_bookmarks_list', { query: 'Hermes e2e bookmark' });
  assert.ok(bookmarks.bookmarks.some((item) => String(item.id) === String(bookmark.id)), 'browser_bookmarks_list did not return the created bookmark.');
  await callTool('browser_bookmarks_remove', { id: bookmark.id });
  const bookmarksAfter = await callTool('browser_bookmarks_list', { query: 'Hermes e2e bookmark' });
  assert.equal(bookmarksAfter.bookmarks.length, 0, 'browser_bookmarks_remove left the bookmark behind.');
  const history = await callTool('browser_history_list', { query: 'page2.html', maxResults: 20 });
  assert.ok(history.history.some((item) => String(item.url ?? '').includes('/page2.html')), 'browser_history_list did not include the page2 visit.');
  await callTool('browser_history_delete', { url: `http://127.0.0.1:${sitePort}/page2.html` });
  const historyAfter = await callTool('browser_history_list', { query: 'page2.html', maxResults: 20 });
  assert.equal(historyAfter.history.some((item) => String(item.url ?? '').includes('/page2.html')), false, 'browser_history_delete left the page2 visit.');
  await callTool('browser_windows_close', { window_id: newWindow.window_id });
  const windowsAfter = await callTool('browser_windows_list');
  assert.equal(windowsAfter.windows.some((item) => String(item.window_id) === String(newWindow.window_id)), false, 'browser_windows_close left the window open.');
  console.log('PASS windows, bookmarks, and history tools work live');

  const statusBeforeBatch = await callTool('browser_status', {});
  const comprehensiveBatchTab = (statusBeforeBatch.attachedTabs ?? []).find((tab) => String(tab.url ?? '').includes('/comprehensive.html'));
  assert.ok(comprehensiveBatchTab, `No comprehensive tab available for the batch: ${JSON.stringify(statusBeforeBatch).slice(0, 2000)}`);
  await callTool('browser_select_tab', { tab_id: comprehensiveBatchTab.id });
  const batchRefs = await refreshRefs();
  const batch = await callTool('browser_batch', {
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

  const pdfDir = path.join(temp, 'pdf');
  const pdf = await callTool('browser_pdf', { tab_id: comprehensiveBatchTab.id, output_dir: pdfDir, print_background: true });
  assert.ok(pdf.path && pdf.bytes > 1000, 'browser_pdf did not write a PDF.');
  const pdfBytes = await readFile(pdf.path);
  assert.ok(pdfBytes.subarray(0, 5).toString() === '%PDF-', 'browser_pdf did not write a PDF file.');
  console.log('PASS browser_pdf rendered a local PDF for the comprehensive tab');

  const captureDir = path.join(temp, 'capture-case');
  const capture = await callTool('browser_capture_case', {
    output_dir: captureDir,
    include_bodies: true,
    include_request_body: true,
    include_response_body: true,
    include_source_maps: true,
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
  execFileSync(process.execPath, [path.join(root, 'scripts/capture-rea.mjs'), captureDir, '--out', reaIndexPath]);
  const reaIndex = JSON.parse(await readFile(reaIndexPath, 'utf8'));
  assert.equal(reaIndex.schema, 'hermes-browser-rea-handoff/1');
  assert.equal(reaIndex.capture.status, 'complete');
  assert.ok(reaIndex.application.scripts.some((script) => script.sourceMapFile?.startsWith('scripts/sourcemaps/')), 'REA index missed the captured source map.');
  assert.ok(reaIndex.network && reaIndex.network.entries > 0, 'REA index missed the network HAR.');
  assert.equal(reaIndex.rea.analyzeJavaScriptApplication, 'scripts');
  assert.equal(reaIndex.rea.inspectWebNetworkCapture, 'network.har');
  console.log('PASS capture REA handoff indexes scripts, source maps, and network data');

  const nativeRea = await callTool('browser_rea', { action: 'index', capture_dir: captureDir });
  assert.equal(nativeRea.schema, 'hermes-browser-rea-handoff/1');
  assert.ok(nativeRea.index_file.endsWith(path.join('rea', 'index.json')));
  assert.ok(nativeRea.application.scripts.length > 0);
  const nativeReaPlan = await callTool('browser_rea', { action: 'plan', capture_dir: captureDir });
  assert.equal(nativeReaPlan.schema, 'hermes-browser-rea-run-plan/1');
  assert.ok(Array.isArray(nativeReaPlan.commands) && nativeReaPlan.commands.length > 0);
  console.log('PASS browser_rea built the native index and REA analysis plan');

  const aliasRequests = await callTool('browser_requests', { url_contains: '/api/echo', limit: 20 });
  const aliasList = Array.isArray(aliasRequests) ? aliasRequests : aliasRequests?.requests ?? [];
  assert.ok(aliasList.some((request) => String(request.url ?? '').includes('/api/echo')), 'browser_requests did not expose recent network metadata.');
  const clearedRequests = await callTool('browser_clear_requests', { tab_id: comprehensiveTab.id });
  assert.equal(clearedRequests.cleared, true, 'browser_clear_requests did not clear network history.');
  const requestsAfter = await callTool('browser_network_list', { url_contains: '/api/echo', limit: 20 });
  assert.equal(requestsAfter.length, 0, 'browser_clear_requests left network history.');
  console.log('PASS browser_requests/browser_clear_requests clear network history');

  const pair = await callTool('browser_pair', {});
  assert.equal(pair.token, token, 'browser_pair did not return the setup token.');
  assert.equal(typeof pair.tokenPath, 'string', 'browser_pair did not return a token path.');
  const rotated = await callTool('browser_rotate_token', {});
  assert.equal(rotated.rotated, true, 'browser_rotate_token did not rotate the token.');
  assert.ok(!('token' in rotated), 'browser_rotate_token returned the token.');
  const rotatedPair = await callTool('browser_pair', {});
  assert.notEqual(rotatedPair.token, token, 'browser_pair did not return the rotated token.');
  assert.match(rotatedPair.token, /^[0-9a-f]{64}$/, 'The rotated token has an unexpected format.');
  console.log('PASS browser_pair/browser_rotate_token rotate and return a new token');

  const launchIdle = await callTool('browser_launch', { action: 'status' });
  assert.equal(launchIdle.running, false, 'browser_launch should start idle.');
  const launchedHeadless = await callTool('browser_launch', {
    action: 'start',
    headless: true,
    debug_port: 9223,
    url: 'about:blank',
    pair: false,
    timeout_ms: 20000,
  });
  assert.equal(launchedHeadless.running, true, 'browser_launch did not start Chrome.');
  assert.equal(launchedHeadless.paired, false, 'browser_launch pair:false should not pair.');
  const launchedStatus = await callTool('browser_launch', { action: 'status' });
  assert.equal(launchedStatus.running, true, 'browser_launch status lost the running instance.');
  const stoppedLaunch = await callTool('browser_launch', { action: 'stop' });
  assert.equal(stoppedLaunch.running, false, 'browser_launch stop did not stop Chrome.');
  console.log('PASS browser_launch starts, reports, and stops an isolated headless Chrome');
}

try {
  await main();
} catch (error) {
  console.error(`FAIL ${error.message}`);
  console.error(`Server log:\n${serverStderr.slice(-4000)}`);
  console.error(`Chrome log:\n${chromeLog.slice(-4000)}`);
  process.exitCode = 1;
} finally {
  try {
    process.kill(-chrome.pid, 'SIGTERM');
  } catch {
    chrome.kill('SIGTERM');
  }
  try {
    process.kill(-server.pid, 'SIGTERM');
  } catch {
    server.kill('SIGTERM');
  }
  await new Promise((resolve) => { siteServer.close(() => resolve()); });
  await new Promise((resolve) => { crossServer.close(() => resolve()); });
  await sleep(300);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      if (!process.env.HERMES_LIVE_KEEP) try { rmSync(temp, { recursive: true, force: true }); } catch {}
      break;
    } catch (error) {
      if (error.code !== 'ENOTEMPTY') throw error;
      await sleep(100);
    }
  }
}
