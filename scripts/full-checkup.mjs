#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ISOLATED_BRIDGE_PORT,
  buildDefaultAgentPrompt,
  renderIsolatedHermesConfig,
} from './full-checkup-lib.mjs';
import { expectedTools } from './expected-tools.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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

async function createIsolatedHermesHome() {
  const directory = await mkdtemp(path.join(tmpdir(), 'hermes-full-checkup-home-'));
  const config = await readFile(path.join(hermesHome, 'config.yaml'), 'utf8');
  await writeFile(
    path.join(directory, 'config.yaml'),
    renderIsolatedHermesConfig(config, ISOLATED_BRIDGE_PORT),
    { mode: 0o600 },
  );
  for (const item of ['.env', 'auth.json', 'credentials', 'plugins', 'skills', 'profiles']) {
    try {
      await symlink(path.join(hermesHome, item), path.join(directory, item));
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'EEXIST') throw error;
    }
  }
  return directory;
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
  const directory = await createIsolatedHermesHome();
  try {
    const result = runStep('MCP discovery', 'hermes', ['mcp', 'test', 'hermes-browser'], {
      ...process.env,
      HERMES_HOME: directory,
    });
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    if (!new RegExp(`Tools discovered:\\s*${expectedTools.length}\\b`).test(output)) {
      console.error(`\nFULL CHECKUP: FAIL at MCP discovery — expected ${expectedTools.length} tools.`);
      process.exit(1);
    }
  } finally {
    await removeTemp(directory);
  }
}

async function ensureHostBridge() {
  if (await waitForHealth(8766, 1500)) return true;
  console.log('\n=== HOST GATEWAY PREFLIGHT (start Hermes bridge 8766) ===');
  const result = spawnSync('hermes', [
    'chat', '-q', 'Reply OK.',
    '--yolo', '--format', 'text', '--max-turns', '2',
  ], { cwd: root, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
  if (result.stdout?.trim()) console.log(result.stdout.trim());
  if (result.stderr?.trim()) console.error(result.stderr.trim());
  if (result.status !== 0) return null;
  return waitForHealth(8766, 30000);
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

const steps = [
  ['npm test', 'npm', ['test']],
  ['npm run check', 'npm', ['run', 'check']],
  ['manifest validation', 'npm', ['run', 'validate:manifest']],
  ['plugin validation', 'hermes', ['plugins', 'validate', '.', '--json']],
  ['live E2E', 'npm', ['run', 'test:live:headless']],
];
for (const [name, command, args] of steps) runStep(name, command, args);

await isolatedMcpDiscovery();

let hostHealth = await ensureHostBridge();
if (!hostHealth) {
  console.error('\nFULL CHECKUP: FAIL — the host Hermes bridge on 8766 is not healthy.');
  process.exit(1);
}

if (
  hostHealth.connected !== true
  && Number.isFinite(hostHealth.lastSeenAt)
  && Date.now() - hostHealth.lastSeenAt < 120000
) {
  console.log('\n=== WAITING FOR ACTIVE EXTENSION RECONNECT (up to 30s) ===');
  const reconnected = await waitForConnected(8766, 30000);
  if (reconnected) hostHealth = reconnected;
}

let tempChrome = null;
if (hostHealth.connected === true) {
  console.log('\n=== ACTIVE EXTENSION (bridge 8766 already connected; skipping temporary Chrome) ===');
} else {
  const launcherAttempt = await launchTempChrome();
  if (launcherAttempt.paired) {
    tempChrome = launcherAttempt;
    console.log('\n=== LAUNCHER (temporary headless Chrome paired to bridge 8766) ===');
  } else {
    console.log('\n=== LAUNCHER (temporary Chrome unavailable; using the active paired extension) ===');
    console.log(launcherAttempt.error);
    await stopTempChrome(launcherAttempt);
  }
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
console.log(`\nFULL CHECKUP: ${passed ? 'PASS' : 'FAIL'} (default agent exit ${chatResult?.status ?? 'timeout/error'}, exact title ${passed ? 'yes' : 'no'}, fixture ${fixture.url})`);
process.exit(passed ? 0 : 1);
