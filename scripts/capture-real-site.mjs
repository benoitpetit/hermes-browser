import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extensionDir = path.join(root, 'extension');
const serverPath = path.join(root, 'server/standalone.cjs');
const extensionId = 'fljmlgmegdhccacggimenpjgpghifmoh';
const bridgePort = 8766;
const debugPort = 9223;
const chromePath = process.env.CHROME_PATH ?? 'chromium';
const usage = 'Usage: node scripts/capture-real-site.mjs --url <url> [--out <directory>] [--headless]';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--url') {
      args.url = argv[index + 1];
      index += 1;
    } else if (arg === '--out') {
      args.out = argv[index + 1];
      index += 1;
    } else if (arg === '--headless') {
      args.headless = true;
    } else if (arg === '--help' || arg === '-h') {
      args.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(usage);
  process.exit(0);
}
if (!args.url) {
  console.error(usage);
  process.exit(2);
}

const baseDir = args.out ? path.resolve(args.out) : tmpdir();
await mkdir(baseDir, { recursive: true });
const runDir = await mkdtemp(path.join(baseDir, 'hermes-devbyben-real-'));
const token = randomBytes(32).toString('hex');
const captureDir = path.join(runDir, 'capture');
const reaDir = path.join(runDir, 'rea');
const reportPath = path.join(reaDir, 'report.json');
const profileDir = path.join(runDir, '.config/google-chrome');

let server;
let chrome;
let serverStderr = '';
let chromeLog = '';
const pending = new Map();
let nextRequestId = 1;
let stdoutBuffer = '';

function request(method, params, timeoutMs = 20000) {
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
  throw new Error(`Bridge did not become ready (${lastError}).\n${serverStderr.slice(-4000)}`);
}

async function waitForDevTools() {
  const deadline = Date.now() + 20000;
  let lastError = 'unknown';
  while (Date.now() < deadline) {
    if (chrome.exitCode !== null) {
      throw new Error(`Chromium exited before DevTools was ready (${chrome.exitCode}).\n${chromeLog.slice(-4000)}`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
      if (response.ok) return;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error.message;
    }
    await sleep(250);
  }
  throw new Error(`Chromium DevTools did not start (${lastError}).\n${chromeLog.slice(-4000)}`);
}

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

async function callTool(name, args = {}) {
  const result = await request('tools/call', { name, arguments: args });
  if (result?.isError) {
    throw new Error(String(result.content?.[0]?.text ?? `MCP tool ${name} failed`));
  }
  const text = result?.content?.[0]?.text;
  return text ? JSON.parse(text) : result;
}

async function evalPage(tabId, script) {
  const result = await callTool('browser_evaluate', { tab_id: tabId, script });
  return result?.result ?? result;
}

async function waitForPage(tabId) {
  const deadline = Date.now() + 30000;
  let last;
  while (Date.now() < deadline) {
    last = await evalPage(
      tabId,
      `JSON.stringify({ url: location.href, readyState: document.readyState, title: document.title })`,
    );
    const parsed = typeof last === 'string' ? JSON.parse(last) : last;
    if (parsed?.readyState === 'complete') return parsed;
    await sleep(500);
  }
  throw new Error(`Page did not reach complete (${JSON.stringify(last)})`);
}

async function main() {
  await waitForBridge();
  await request('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'hermes-real-site-capture', version: '1.0.0' },
  });
  server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

  await waitForDevTools();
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

  await evaluateWithRetry(
    cdp,
    `(() => {
      const input = document.getElementById('token');
      const form = document.getElementById('pairing-form');
      input.value = ${JSON.stringify(token)};
      form.requestSubmit();
      return 'submitted';
    })()`,
  );
  await clickReconnect(cdp, 10000);
  await waitForConnected(cdp);

  const opened = await callTool('browser_tabs_open', { url: args.url });
  const tabId = opened?.id ?? opened?.tab_id ?? opened?.tabs?.[0]?.id;
  assert.ok(tabId, `browser_tabs_open did not return a tab: ${JSON.stringify(opened).slice(0, 2000)}`);
  const page = await waitForPage(tabId);
  console.log(`Capturing ${page.url} (${page.title})`);

  const capture = await callTool('browser_capture_case', {
    tab_id: tabId,
    output_dir: captureDir,
    include_bodies: true,
    include_source_maps: true,
    max_source_maps: 100,
    max_source_map_chars: 200000,
    max_body_chars: 20000,
    max_bodies: 100,
    max_dom_chars: 100000,
    network_limit: 200,
    console_limit: 200,
  });
  assert.equal(capture.status, 'complete', `browser_capture_case did not complete: ${JSON.stringify(capture).slice(0, 4000)}`);

  const manifest = JSON.parse(await readFile(path.join(captureDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.status, 'complete', 'Capture manifest is not complete.');
  const scriptsManifest = JSON.parse(await readFile(path.join(captureDir, 'scripts/manifest.json'), 'utf8'));
  console.log(`Capture: ${captureDir}`);
  console.log(`Capture manifest: ${manifest.status}, ${manifest.files?.length ?? 0} files, ${scriptsManifest.count ?? 0} scripts.`);

  let runnerOk = true;
  try {
    execFileSync(process.execPath, [path.join(root, 'scripts/capture-rea-run.mjs'), captureDir, '--out-dir', reaDir, '--run', '--force', '--json'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 600000,
    });
  } catch (error) {
    runnerOk = false;
    console.error('REA runner failed:');
    console.error(error?.stderr?.toString() ?? error?.message ?? String(error));
  }

  let report;
  try {
    execFileSync(process.execPath, [path.join(root, 'scripts/capture-rea-report.mjs'), reaDir, '--out', reportPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 600000,
    });
    report = JSON.parse(await readFile(reportPath, 'utf8'));
  } catch (error) {
    try {
      report = JSON.parse(await readFile(reportPath, 'utf8'));
    } catch {
      // The report may not have been written; report the command failure below.
    }
    console.error('REA report failed:');
    console.error(error?.stderr?.toString() ?? error?.message ?? String(error));
  }

  if (report) {
    console.log(`REA runner/report: ${report.status} (runner ${report.runnerStatus})`);
    console.log(`Report: ${reportPath}`);
    for (const warning of report.warnings ?? []) console.log(`Warning: ${warning}`);
    if (!runnerOk || report.status !== 'complete') process.exitCode = 1;
  } else if (!runnerOk) {
    process.exitCode = 1;
  }
}

try {
  server = spawn(process.execPath, [serverPath], {
    cwd: root,
    env: {
      ...process.env,
      HOME: runDir,
      HERMES_BROWSER_TOKEN: token,
      HERMES_BROWSER_PORT: String(bridgePort),
      HERMES_BROWSER_EXTENSION_ID: extensionId,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true,
  });
  server.stderr.setEncoding('utf8');
  server.stderr.on('data', (chunk) => {
    serverStderr += chunk;
  });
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
    for (const entry of pending.values()) entry.reject(new Error(`MCP server exited (${code}/${signal})`));
    pending.clear();
  });

  chrome = spawn(chromePath, [
    `--user-data-dir=${profileDir}`,
    `--load-extension=${extensionDir}`,
    `--remote-debugging-port=${debugPort}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-dev-shm-usage',
    ...(args.headless ? ['--headless=new'] : []),
    'about:blank',
  ], {
    cwd: runDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  chrome.stdout.setEncoding('utf8');
  chrome.stdout.on('data', (chunk) => {
    chromeLog += chunk;
  });
  chrome.stderr.setEncoding('utf8');
  chrome.stderr.on('data', (chunk) => {
    chromeLog += chunk;
  });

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
    chrome?.kill('SIGTERM');
  }
  try {
    process.kill(-server.pid, 'SIGTERM');
  } catch {
    server?.kill('SIGTERM');
  }
  await rm(profileDir, { recursive: true, force: true }).catch(() => {});
}