#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  ISOLATED_BRIDGE_PORT,
  buildDefaultAgentPrompt,
} from './full-checkup-lib.mjs';
import { expectedTools } from './expected-tools.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const expectedVersion = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const allowTempChrome = process.argv.includes('--allow-temp-chrome')
  || process.env.HERMES_FULL_CHECKUP_ALLOW_TEMP_CHROME === '1';
const hermesHome = path.join(process.env.HOME ?? process.cwd(), '.hermes');
const tokenFile = process.env.HERMES_BROWSER_TOKEN_FILE
  ?? path.join(hermesHome, 'hermes-browser', 'bridge-token');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function runStep(name, command, args, env = process.env) {
  console.log(`\n=== ${name} ===`);
  const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', env, maxBuffer: 20 * 1024 * 1024 });
  if (result.stdout?.trim()) console.log(result.stdout.trim());
  if (result.stderr?.trim()) console.error(result.stderr.trim());
  if (result.error) console.error(result.error.message);
  if (result.status !== 0) {
    console.error(`\nFULL CHECKUP: FAIL at ${name}`);
    process.exit(1);
  }
  return result;
}

async function removeTemp(directory) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      await rm(directory, { recursive: true, force: true });
      return;
    } catch (error) {
      if (error.code !== 'ENOTEMPTY' && error.code !== 'EPERM' && error.code !== 'EBUSY') throw error;
      await sleep(100);
    }
  }
}

async function readHealth(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/healthz`, {
      signal: AbortSignal.timeout(1000),
    });
    if (response.ok) return await response.json();
  } catch {
  }
  return null;
}

async function waitForHealth(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = await readHealth(port);
    if (health?.ok) return health;
    await sleep(250);
  }
  return null;
}

async function waitForConnected(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = await readHealth(port);
    if (health?.connected === true) return health;
    await sleep(500);
  }
  return null;
}

async function isolatedMcpDiscovery() {
  console.log('\n=== MCP discovery (isolated port 8786) ===');
  const pluginRoot = process.env.HERMES_BROWSER_PLUGIN_ROOT
    ?? path.join(hermesHome, 'plugins/hermes-browser');
  const serverPath = path.join(pluginRoot, 'server/standalone.cjs');
  if (!existsSync(serverPath)) {
    console.error(`\nFULL CHECKUP: FAIL at MCP discovery — installed plugin server not found: ${serverPath}`);
    process.exit(1);
  }

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: { ...process.env, HERMES_BROWSER_PORT: String(ISOLATED_BRIDGE_PORT) },
  });
  const client = new Client(
    { name: 'hermes-browser-checkup', version: expectedVersion },
    { capabilities: {} },
  );

  let failure = null;
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    const missing = expectedTools.filter((name) => !names.includes(name));
    const extra = names.filter((name) => !expectedTools.includes(name));
    console.log(`Tools discovered: ${tools.length}`);
    if (tools.length !== expectedTools.length || missing.length > 0 || extra.length > 0) {
      failure = new Error(
        `expected ${expectedTools.length} tools, found ${tools.length}`
        + (missing.length > 0 ? `; missing: ${missing.join(', ')}` : '')
        + (extra.length > 0 ? `; extra: ${extra.join(', ')}` : ''),
      );
    }
  } catch (error) {
    failure = error;
  } finally {
    await client.close().catch(() => {});
  }

  if (failure) {
    console.error(`\nFULL CHECKUP: FAIL at MCP discovery — ${failure.message}`);
    process.exit(1);
  }
  console.log('MCP discovery: installed plugin exposes the expected tool set.');
}

async function ensureHostBridge() {
  if (await waitForHealth(8766, 1500)) return true;
  console.log('\n=== HOST GATEWAY PREFLIGHT (start Hermes bridge 8766) ===');
  // A plain chat does not spawn the plugin server; a browser-tool call does.
  const result = spawnSync('hermes', [
    'chat', '-q', 'Check browser status and report whether the Chrome extension is connected',
    '--yolo', '--format', 'text', '--max-turns', '3',
  ], { cwd: root, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
  if (result.stdout?.trim()) console.log(result.stdout.trim());
  if (result.stderr?.trim()) console.error(result.stderr.trim());
  return (await waitForHealth(8766, 30000))?.ok ? true : null;
}

async function startFixtureServer(title) {
  const server = createServer((request, response) => {
    if (request.url?.split('?')[0] === '/full-checkup') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      response.end(`<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1></body></html>`);
      return;
    }
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('Not found');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/full-checkup`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

// Known Hermes plugin-guard false positives for this self-hosted repo, reviewed
// one by one: axe-core.min.js is a single minified line, so the read_secrets_file
// regex matches "catch" with a later ".env" token on that line without reading
// anything; test.yml:56 sets the setuid bit on Chrome's sandbox helper in CI,
// which is the documented sandbox setup. The allowlist is exact: any new,
// moved, or additional critical finding fails the checkup.
const KNOWN_PLUGIN_SCAN_CAUTIONS = [
  /^dangerous: read_secrets_file \((?:vendor\/)?axe-core\.min\.js:12\), setuid_setgid \(test\.yml:56\)$/,
];

function runPluginValidation() {
  console.log('\n=== plugin validation ===');
  const result = spawnSync('hermes', ['plugins', 'validate', '.', '--json'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim();
  let report = null;
  try {
    report = JSON.parse(output);
  } catch {
    report = null;
  }

  if (report?.ok === true) {
    console.log(output);
    return;
  }

  const security = report?.checks?.find((check) => check.name === 'security scan');
  const detail = String(security?.detail ?? '');
  const otherFailures = (report?.checks ?? []).filter(
    (check) => check.name !== 'security scan' && !check.ok,
  );
  const known = KNOWN_PLUGIN_SCAN_CAUTIONS.some((pattern) => pattern.test(detail));

  if (report?.ok === false && otherFailures.length === 0 && known) {
    console.log('KNOWN SCANNER CAUTIONS (reviewed, not failures):');
    console.log(`  ${detail}`);
    console.log('  axe-core.min.js:12 — minified single line; no file is read.');
    console.log('  test.yml:56 — CI sets the setuid bit on Chrome\'s sandbox helper.');
    console.log('  Any new or different critical finding fails the checkup.');
    return;
  }

  console.error(output);
  console.error('\nFULL CHECKUP: FAIL at plugin validation');
  process.exit(1);
}

const steps = [
  ['installed plugin sync', 'node', ['scripts/sync-installed-plugin.mjs']],
  ['official install preflight', 'node', ['scripts/install-official.mjs']],
  ['npm test', 'npm', ['test']],
  ['npm run check', 'npm', ['run', 'check']],
  ['manifest validation', 'npm', ['run', 'validate:manifest']],
  ['plugin validation', 'hermes', ['plugins', 'validate', '.', '--json']],
  ['live E2E', 'npm', ['run', 'test:live:headless']],
];
for (const [name, command, args] of steps) {
  if (name === 'plugin validation') runPluginValidation();
  else runStep(name, command, args);
}

await isolatedMcpDiscovery();

let hostHealth = await ensureHostBridge();
if (!hostHealth) {
  console.error('\nFULL CHECKUP: FAIL — the host Hermes bridge on 8766 is not healthy.');
  process.exit(1);
}

if (hostHealth.connected !== true) {
  console.log('\n=== WAITING FOR ACTIVE EXTENSION RECONNECT (up to 60s) ===');
  const reconnected = await waitForConnected(8766, 60000);
  if (reconnected) hostHealth = reconnected;
}

if (hostHealth.connected === true && hostHealth.extension?.version !== expectedVersion) {
  console.error(`\nFULL CHECKUP: FAIL — active extension ${hostHealth.extension?.version ?? 'unknown'} != ${expectedVersion}; reload/refresh the Chrome extension or restart Chrome.`);
  process.exit(1);
}

let tempChrome = null;
let activeMode = 'active';
if (hostHealth.connected === true) {
  console.log('\n=== ACTIVE EXTENSION (bridge 8766 connected; skipping temporary Chrome) ===');
} else if (allowTempChrome) {
  console.log('\n=== WARNING: --allow-temp-chrome: temporary headless Chrome, not the active extension ===');
  const launcherAttempt = await launchTempChrome();
  if (launcherAttempt.paired) {
    tempChrome = launcherAttempt;
    activeMode = 'temp';
    console.log('\n=== LAUNCHER (temporary headless Chrome paired to bridge 8766) ===');
  } else {
    console.error(`\nFULL CHECKUP: FAIL — active extension not connected and temporary Chrome pairing failed: ${launcherAttempt.error}`);
    process.exit(1);
  }
} else {
  console.error('\nFULL CHECKUP: FAIL — active extension not connected on 8766 after 60s. Start/connect the Chrome extension, or re-run with --allow-temp-chrome for an explicit headless fallback.');
  process.exit(1);
}

async function launchTempChrome() {
  const temp = await mkdtemp(path.join(tmpdir(), 'hermes-full-checkup-'));
  const launcher = spawn(process.execPath, [
    path.join('scripts', 'launch-chrome.mjs'),
    '--headless',
    '--profile', temp,
    '--pair-token-file', tokenFile,
    '--json',
  ], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });

  return new Promise((resolve) => {
    let output = '';
    let stderr = '';
    let done = false;
    let timer;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(result);
    };
    timer = setTimeout(() => {
      launcher.kill('SIGTERM');
      finish({ paired: false, temp, launcher, error: 'launcher pairing timed out' });
    }, 60000);
    launcher.stdout.setEncoding('utf8');
    launcher.stdout.on('data', (chunk) => {
      output += chunk;
      process.stdout.write(chunk);
      if (output.includes('"status":"ready"') && output.includes('"paired":true')) {
        finish({ paired: true, temp, launcher });
      }
    });
    launcher.stderr.setEncoding('utf8');
    launcher.stderr.on('data', (chunk) => {
      stderr += chunk;
      process.stderr.write(chunk);
    });
    launcher.once('error', (error) => finish({ paired: false, temp, launcher, error: error.message }));
    launcher.once('exit', (code) => {
      if (code !== 0) finish({ paired: false, temp, launcher, error: `launcher exited ${code}: ${stderr.slice(-500)}` });
    });
  });
}

async function stopTempChrome(launched) {
  if (!launched) return;
  if (launched.launcher.exitCode === null) {
    const exited = new Promise((resolve) => launched.launcher.once('exit', resolve));
    launched.launcher.kill('SIGTERM');
    await Promise.race([exited, sleep(5000)]);
    if (launched.launcher.exitCode === null) launched.launcher.kill('SIGKILL');
  }
  await removeTemp(launched.temp);
}

function runDefaultAgent(prompt) {
  return new Promise((resolve) => {
    const child = spawn('hermes', [
      'chat', '-q', prompt,
      '--yolo', '--format', 'text', '--max-turns', '10',
    ], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish({ status: null, stdout, stderr, timedOut: true });
    }, 180000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      process.stdout.write(chunk);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      process.stderr.write(chunk);
    });
    child.once('error', (error) => finish({ status: null, stdout, stderr: `${stderr}\n${error.message}` }));
    child.once('exit', (code) => finish({ status: code, stdout, stderr }));
  });
}

const nonce = randomBytes(6).toString('hex');
const title = `Hermes Browser Full Checkup ${nonce}`;
const fixture = await startFixtureServer(title);
console.log('\n=== DEFAULT AGENT (host gateway, active paired extension) ===');
let chatResult;
try {
  const prompt = buildDefaultAgentPrompt({ url: fixture.url });
  chatResult = await runDefaultAgent(prompt);
  if (chatResult.timedOut) console.error('\nFULL CHECKUP: default agent timed out.');
} finally {
  await fixture.close();
  await stopTempChrome(tempChrome);
}

const passed = chatResult?.status === 0 && new RegExp(title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).test(chatResult.stdout ?? '');
console.log(`\nFULL CHECKUP: ${passed ? 'PASS' : 'FAIL'} (default agent exit ${chatResult?.status ?? 'timeout/error'}, exact title ${passed ? 'yes' : 'no'}, fixture ${fixture.url}, active extension ${activeMode === 'active' ? 'yes' : 'temporary headless fallback (--allow-temp-chrome)'})`);
process.exit(passed ? 0 : 1);
