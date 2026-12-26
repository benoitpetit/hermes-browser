#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  ISOLATED_BRIDGE_PORT,
  buildDefaultAgentPrompt,
} from './full-checkup-lib.mjs';
import { expectedTools } from './expected-tools.mjs';
import { evaluateScannerReport, REVIEWED_SCANNER_FINDINGS } from './install-official.mjs';
import { toolSpawn, toolSpawnSync } from './tool-executable.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const expectedVersion = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const allowTempChrome = process.argv.includes('--allow-temp-chrome')
  || process.env.HERMES_FULL_CHECKUP_ALLOW_TEMP_CHROME === '1';
// Explicit administrative override only; default verification cannot bypass review.
const allowYolo = process.argv.includes('--allow-yolo');
const hermesHome = path.join(process.env.HOME ?? process.cwd(), '.hermes');
const tokenFile = process.env.HERMES_BROWSER_TOKEN_FILE
  ?? path.join(hermesHome, 'hermes-browser', 'bridge-token');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function buildHermesChatArgs(prompt, { maxTurns = 3, allowYolo: allow = false } = {}) {
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('prompt is required');
  if (!Number.isInteger(maxTurns) || maxTurns < 1) throw new Error('maxTurns must be a positive integer');
  return [
    'chat', '-q', prompt,
    ...(allow === true ? ['--yolo'] : []),
    '--format', 'text', '--max-turns', String(maxTurns),
  ];
}

export function spawnHermesSync(args, {
  platform = process.platform,
  env = process.env,
  spawnSyncImpl = spawnSync,
  ...options
} = {}) {
  return toolSpawnSync('hermes', args, { ...options, platform, env, spawnImpl: spawnSyncImpl });
}

export function spawnHermes(args, {
  platform = process.platform,
  env = process.env,
  spawnImpl = spawn,
  ...options
} = {}) {
  return toolSpawn('hermes', args, { ...options, platform, env, spawnImpl });
}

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
  console.log('\n=== MCP discovery (isolated OS-assigned ephemeral port) ===');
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
  const result = spawnHermesSync(buildHermesChatArgs(
    'Check browser status and report whether the Chrome extension is connected',
    { maxTurns: 3, allowYolo },
  ), { cwd: root, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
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

// Reuse the installer’s stable severity/rule/path identities. Line numbers are
// evidence only, never allowlist identity. Reviewed cautions do not activate
// force here; full-checkup never installs anything.
export function evaluatePluginValidationReport(report, { sourceRoot = root } = {}) {
  const evaluation = evaluateScannerReport(report, { sourceRoot });
  return {
    allowCheckup: evaluation.allowInstall,
    reviewedCautions: evaluation.allowInstall && evaluation.useForce,
    findings: evaluation.findings,
    unreviewed: evaluation.unreviewed,
    reason: evaluation.reason,
  };
}

function runPluginValidation() {
  console.log('\n=== plugin validation ===');
  const result = spawnHermesSync(['plugins', 'validate', '.', '--json'], {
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

  const decision = evaluatePluginValidationReport(report, { sourceRoot: root });
  if (decision.allowCheckup) {
    if (!decision.reviewedCautions) {
      console.log(output);
      return;
    }
    console.log('KNOWN SCANNER CAUTIONS (reviewed stable identities, not failures):');
    for (const item of REVIEWED_SCANNER_FINDINGS) {
      if (!decision.findings.includes(item.identity)) continue;
      console.log(`  - ${item.finding}`);
      console.log(`    ${item.reason}`);
    }
    console.log('  Line movement does not change identity; every different or additional identity fails.');
    return;
  }

  console.error(output);
  console.error(`\nFULL CHECKUP: FAIL at plugin validation: ${decision.reason}`);
  process.exit(1);
}

export function selectFullCheckupChromeMode(hostHealth, allowTempChrome) {
  if (hostHealth?.connected === true) return 'active';
  return allowTempChrome === true ? 'temp' : 'blocked';
}

export async function main() {
  if (allowYolo) {
    console.error('WARNING: --allow-yolo explicitly bypasses normal review; current Hermes approval semantics are unverified.');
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
  const chromeMode = selectFullCheckupChromeMode(hostHealth, allowTempChrome);
  if (chromeMode === 'active') {
    console.log('\n=== ACTIVE EXTENSION (bridge 8766 connected; skipping temporary Chrome) ===');
  } else if (chromeMode === 'temp') {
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
      const child = spawnHermes(buildHermesChatArgs(prompt, { maxTurns: 10, allowYolo }), {
        cwd: root,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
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
  return passed ? 0 : 1;
  }

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    console.error(`FULL CHECKUP: FAIL — ${error.message}`);
    process.exitCode = 1;
  });
}
