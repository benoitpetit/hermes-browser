#!/usr/bin/env node
// Capture a real site through the MCP server and run the REA analysis pipeline.
//
// SEC-08 flow: Chrome is launched through BrowserLauncher (remote-debugging-pipe
// plus the ephemeral authenticated broker), the public broker proof is verified
// before pairing, and the MCP server receives the broker endpoint plus the 0600
// per-launch credential file — never the credential itself and never a native
// fixed DevTools port. All state, audit, input, and output roots are synthetic
// and explicit. The REA run requires --confirm and the synthetic roots.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserLauncher } from '../src/launcher.mjs';
import { resolveResourceRoots } from '../src/resource-roots.mjs';
import { verifyBrokerProof } from './ci-chrome.mjs';
import { pairExtension, resolveChromePath } from './chrome-launch.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const resourceRoots = resolveResourceRoots();
const extensionDir = resourceRoots.extensionDir;
const serverPath = path.join(root, 'server', 'server.mjs');
const extensionId = 'fljmlgmegdhccacggimenpjgpghifmoh';
// The extension options page defaults to this bridge port and the parent
// pairExtension flow does not set #bridge-port, so the capture keeps the
// default bridge port. (Ephemeral bridge ports need a parent change; the CDP
// broker port itself is ephemeral and authenticated.)
const bridgePort = 8766;
const usage = 'Usage: node scripts/capture-real-site.mjs --url <url> [--out <directory>] [--headless]';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function parseArgs(argv) {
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

/**
 * Synthetic base environment for the capture: every inherited HERMES_BROWSER_*
 * setting is stripped, then explicit synthetic HOME/state/audit and
 * input/output roots rooted at the run directory are set.
 */
export function buildBaseEnv(runDir, env = process.env) {
  const base = { ...env };
  for (const key of Object.keys(base)) {
    if (key.startsWith('HERMES_BROWSER_')) delete base[key];
  }
  delete base.CHROME_EXTRA_ARGS;
  delete base.REA_CLI;
  return {
    ...base,
    HOME: runDir,
    HERMES_BROWSER_STATE_DIR: path.join(runDir, 'state'),
    HERMES_BROWSER_STATE_KEY: randomBytes(32).toString('base64'),
    HERMES_BROWSER_AUDIT_DIR: path.join(runDir, 'audit'),
    HERMES_BROWSER_INPUT_ROOT: runDir,
    HERMES_BROWSER_OUTPUT_ROOT: runDir,
  };
}

/**
 * Server environment: pairing token, bridge port, and the ephemeral broker
 * endpoint plus the 0600 per-launch credential FILE. The credential value
 * itself never enters the environment.
 */
export function buildServerEnv(baseEnv, { token, port, extensionId: id, remote }) {
  return {
    ...baseEnv,
    HERMES_BROWSER_TOKEN: token,
    HERMES_BROWSER_PORT: String(port),
    HERMES_BROWSER_EXTENSION_ID: id,
    HERMES_BROWSER_REMOTE_DEBUG_URL: remote.endpoint,
    HERMES_BROWSER_CDP_TOKEN_FILE: remote.tokenFile,
  };
}

/**
 * Run the REA analysis pipeline. --run always carries --confirm, and both
 * subprocesses receive the synthetic explicit input/output roots via env.
 * execFileImpl/readFileImpl are injectable for behavioral tests.
 */
export async function runReaPipeline({
  root: projectRoot,
  captureDir,
  reaDir,
  reportPath,
  env,
  execFileImpl = execFileSync,
  readFileImpl = readFile,
}) {
  let runnerOk = true;
  try {
    execFileImpl(process.execPath, [
      path.join(projectRoot, 'scripts', 'capture-rea-run.mjs'),
      captureDir,
      '--out-dir', reaDir,
      '--run',
      '--confirm',
      '--force',
      '--json',
    ], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 600000,
      env,
      cwd: projectRoot,
    });
  } catch (error) {
    runnerOk = false;
    console.error('REA runner failed:');
    console.error(error?.stderr?.toString() ?? error?.message ?? String(error));
  }

  let report;
  try {
    execFileImpl(process.execPath, [
      path.join(projectRoot, 'scripts', 'capture-rea-report.mjs'),
      reaDir,
      '--out', reportPath,
    ], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 600000,
      env,
      cwd: projectRoot,
    });
    report = JSON.parse(await readFileImpl(reportPath, 'utf8'));
  } catch (error) {
    try {
      report = JSON.parse(await readFileImpl(reportPath, 'utf8'));
    } catch {
      // no report artifact
    }
    console.error('REA report failed:');
    console.error(error?.stderr?.toString() ?? error?.message ?? String(error));
  }
  return { runnerOk, report };
}

async function runCapture(args) {
  const baseDir = args.out ? path.resolve(args.out) : tmpdir();
  await mkdir(baseDir, { recursive: true });
  const runDir = await mkdtemp(path.join(baseDir, 'hermes-devbyben-real-'));
  const token = randomBytes(32).toString('hex');
  const captureDir = path.join(runDir, 'capture');
  const reaDir = path.join(runDir, 'rea');
  const reportPath = path.join(reaDir, 'report.json');
  const profileDir = path.join(runDir, '.config/google-chrome');
  const baseEnv = buildBaseEnv(runDir);

  let server = null;
  let launcher = null;
  let serverStderr = '';
  const pending = new Map();
  let nextRequestId = 1;
  let stdoutBuffer = '';

  const request = (method, params, timeoutMs = 20000) => {
    const id = nextRequestId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out waiting for MCP ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject });
      server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  };

  const callTool = async (name, toolArgs = {}) => {
    const result = await request('tools/call', { name, arguments: toolArgs });
    if (result?.isError) {
      throw new Error(String(result.content?.[0]?.text ?? `MCP tool ${name} failed`));
    }
    const text = result?.content?.[0]?.text;
    return text ? JSON.parse(text) : result;
  };

  const waitForBridge = async () => {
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
  };

  const waitForConnected = async () => {
    const deadline = Date.now() + 30000;
    let lastSetup;
    while (Date.now() < deadline) {
      lastSetup = await callTool('browser_setup', {});
      if (lastSetup.ready && lastSetup.extension?.detected && lastSetup.bridge?.connected) return lastSetup;
      await sleep(500);
    }
    throw new Error(
      `The extension did not connect or was not detected.\nLast setup: ${JSON.stringify(lastSetup)}\n` +
      `Server log:\n${serverStderr.slice(-4000)}`,
    );
  };

  const evalPage = async (tabId, script) => {
    const result = await callTool('browser_evaluate', { tab_id: tabId, script });
    return result?.result ?? result;
  };

  const waitForPage = async (tabId) => {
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
  };

  try {
    // 1. Launch Chrome through the SEC-08 pipe + authenticated broker launcher.
    launcher = new BrowserLauncher({
      extensionDir,
      extensionId,
      token,
      chromePath: resolveChromePath(),
      env: baseEnv,
    });
    await launcher.start({
      profile: profileDir,
      headless: Boolean(args.headless),
      url: 'about:blank',
      pair: false, // paired explicitly below, once the broker proof is verified
      timeoutMs: 20000,
    });
    const remote = launcher.getRemoteConfig();
    if (!remote?.endpoint || !remote?.credential || !remote?.tokenFile) {
      throw new Error('Launcher did not return an ephemeral broker remote config.');
    }

    // 2. Verify the public broker proof before any credentialed pairing.
    await verifyBrokerProof(remote.endpoint);

    // 3. Start the MCP server with the broker endpoint + credential file.
    server = spawn(process.execPath, [serverPath], {
      cwd: root,
      env: buildServerEnv(baseEnv, { token, port: bridgePort, extensionId, remote }),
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

    await waitForBridge();
    await request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'hermes-real-site-capture', version: '1.0.0' },
    });
    server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

    // 4. Pair the extension through the authenticated broker.
    await pairExtension({
      endpoint: remote.endpoint,
      credential: remote.credential,
      extensionId,
      token,
      timeoutMs: 30000,
    });

    await waitForConnected();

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

    const { runnerOk, report } = await runReaPipeline({
      root,
      captureDir,
      reaDir,
      reportPath,
      env: baseEnv,
    });

    if (report) {
      console.log(`REA runner/report: ${report.status} (runner ${report.runnerStatus})`);
      console.log(`Report: ${reportPath}`);
      for (const warning of report.warnings ?? []) console.log(`Warning: ${warning}`);
      if (!runnerOk || report.status !== 'complete') process.exitCode = 1;
    } else if (!runnerOk) {
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(`FAIL ${error.message}`);
    console.error(`Server log:\n${serverStderr.slice(-4000)}`);
    process.exitCode = 1;
  } finally {
    if (launcher) await launcher.stop().catch(() => {});
    if (server) {
      try {
        process.kill(-server.pid, 'SIGTERM');
      } catch {
        try { server.kill('SIGTERM'); } catch { /* already gone */ }
      }
    }
    await rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`FAIL ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
  if (args.help) {
    console.log(usage);
    process.exit(0);
  }
  if (!args.url) {
    console.error(usage);
    process.exit(2);
  }
  await runCapture(args);
}
