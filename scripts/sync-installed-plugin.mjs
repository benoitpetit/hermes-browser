#!/usr/bin/env node
// Sync/verify the installed Hermes Browser plugin against the repo build.
//
// The plugin is a git checkout; a manual update can leave the runtime bundle at
// 0.2.11 while metadata/dev files stay at 0.2.10. This script mirrors the repo's
// plugin package into the installed directory (with a backup), restarts the
// bridge, and verifies hashes, the MCP tool set, and /healthz.
//
// Prefer the official `hermes plugins install` once the Plugin Guard allows it.
// This is a local, reversible fallback for an already-installed plugin.

import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { cp, mkdir, readdir, readFile, rm, stat, access } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expectedTools } from './expected-tools.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const getArg = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};
const hasFlag = (name) => args.includes(`--${name}`);

const pluginRoot = path.resolve(getArg('plugin-root') ?? path.join(homedir(), '.hermes/plugins/hermes-browser'));
const backupDir = path.resolve(getArg('backup-dir') ?? path.join(homedir(), '.hermes/cache/scratch'));
const verifyOnly = hasFlag('verify-only');

const repoPkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const expectedVersion = repoPkg.version;
const excluded = new Set(['.git', 'node_modules', 'dist', '.finalizzze', 'FINALIZZZE-REPORT.md', 'fixtures', 'tmp']);

const sha256 = async (file) => {
  const data = await readFile(file);
  return createHash('sha256').update(data).digest('hex');
};
const pathExists = async (file) => {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
};
const walkFiles = async (dir, base = dir) => {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await walkFiles(full, base));
    else if (entry.isFile()) files.push(path.relative(base, full));
  }
  return files;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const repoItems = (await readdir(root, { withFileTypes: true }))
  .filter((entry) => !excluded.has(entry.name))
  .map((entry) => entry.name);

const compareTree = async (repoDir, instDir, differences, label) => {
  const repoStat = await stat(repoDir).catch(() => null);
  if (!repoStat) {
    differences.push(`${label}: missing in repo`);
    return;
  }
  if (repoStat.isFile()) {
    if (!(await pathExists(instDir))) differences.push(`${label}: missing`);
    else if ((await sha256(repoDir)) !== (await sha256(instDir))) differences.push(`${label}: changed`);
    return;
  }
  if (!(await pathExists(instDir))) {
    differences.push(`${label}: missing`);
    return;
  }
  const repoFiles = await walkFiles(repoDir);
  const instFiles = await walkFiles(instDir);
  const repoSet = new Set(repoFiles);
  for (const relative of repoFiles) {
    const repoFile = path.join(repoDir, relative);
    const instFile = path.join(instDir, relative);
    if (!(await pathExists(instFile))) {
      differences.push(`${label}: missing ${relative}`);
      continue;
    }
    if ((await sha256(repoFile)) !== (await sha256(instFile))) {
      differences.push(`${label}: changed ${relative}`);
    }
  }
  for (const relative of instFiles) {
    if (!repoSet.has(relative)) differences.push(`${label}: extra ${relative}`);
  }
};

const collectDifferences = async () => {
  const differences = [];
  for (const item of repoItems) {
    await compareTree(path.join(root, item), path.join(pluginRoot, item), differences, item);
  }
  const pluginEntries = (await readdir(pluginRoot, { withFileTypes: true }))
    .filter((entry) => entry.name !== '.git')
    .map((entry) => entry.name);
  for (const entry of pluginEntries) {
    if (!repoItems.includes(entry)) differences.push(`. : extra ${entry}`);
  }
  return differences;
};

const maxSourceMtime = async () => {
  let max = 0;
  for (const item of repoItems) {
    const entryStat = await stat(path.join(root, item)).catch(() => null);
    if (entryStat?.isFile()) max = Math.max(max, entryStat.mtimeMs);
    else if (entryStat?.isDirectory()) {
      for (const file of await walkFiles(path.join(root, item))) {
        const value = await stat(path.join(root, item, file)).catch(() => null);
        if (value) max = Math.max(max, value.mtimeMs);
      }
    }
  }
  return max;
};

const pluginServerPids = () => {
  try {
    const output = execFileSync('pgrep', ['-f', `${pluginRoot}/server/standalone.cjs`], { encoding: 'utf8' });
    return output.split('\n').map((line) => Number(line.trim())).filter((pid) => Number.isFinite(pid) && pid > 0);
  } catch {
    return [];
  }
};

const processStartMs = (pid) => {
  try {
    const lstart = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    const epoch = execFileSync('date', ['-d', lstart, '+%s'], { encoding: 'utf8' }).trim();
    return Number(epoch) * 1000;
  } catch {
    return 0;
  }
};

const readHealth = async () => {
  try {
    const response = await fetch('http://127.0.0.1:8766/healthz', { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
};

const waitForHealth = async (timeoutMs) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = await readHealth();
    if (health?.ok) return health;
    await sleep(500);
  }
  return null;
};

const bridgeState = async () => {
  const health = await readHealth();
  const pids = pluginServerPids();
  const starts = pids.map(processStartMs).filter((value) => value > 0);
  const newestStart = starts.length ? Math.max(...starts) : 0;
  const current = health?.ok === true
    && newestStart > 0
    && newestStart >= (await maxSourceMtime()) - 1000;
  return {
    health,
    pids,
    newestStart,
    current,
    extensionVersion: health?.extension?.version ?? null,
    connected: health?.connected === true,
  };
};

const stopBridge = () => {
  for (const pid of pluginServerPids()) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
  }
  return sleep(1200);
};

const restartBridge = async () => {
  await stopBridge();
  let lastError = 'bridge did not return';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    // A plain chat does not spawn the plugin server; a browser-tool call does.
    const result = spawnSync(
      'hermes',
      ['chat', '-q', 'Check browser status and report whether the Chrome extension is connected', '--yolo', '--format', 'text', '--max-turns', '3'],
      { cwd: root, encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    if (result.status !== 0) lastError = `browser-tool preflight exited ${result.status}: ${result.stderr?.slice(-500) ?? ''}`;
    const health = await waitForHealth(20000);
    if (health?.ok) return health;
    await sleep(1000);
  }
  throw new Error(lastError);
};

const freePort = async () => {
  const net = await import('node:net');
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
};

const verifyToolSet = async () => {
  const serverPath = path.join(pluginRoot, 'server/standalone.cjs');
  if (!(await pathExists(serverPath))) throw new Error(`installed plugin server not found: ${serverPath}`);
  const port = await freePort();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: { ...process.env, HERMES_BROWSER_PORT: String(port) },
  });
  const client = new Client({ name: 'hermes-browser-sync', version: expectedVersion }, { capabilities: {} });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    const missing = expectedTools.filter((name) => !names.includes(name));
    const extra = names.filter((name) => !expectedTools.includes(name));
    if (tools.length !== expectedTools.length || missing.length || extra.length) {
      throw new Error(
        `tool set mismatch: expected ${expectedTools.length}, found ${tools.length}`
        + (missing.length ? `; missing ${missing.join(', ')}` : '')
        + (extra.length ? `; extra ${extra.join(', ')}` : ''),
      );
    }
    return tools.length;
  } finally {
    await client.close().catch(() => {});
  }
};

const verifyInstalled = async () => {
  const differences = await collectDifferences();
  if (differences.length > 0) throw new Error(`installed plugin differs from repo:\n  ${differences.join('\n  ')}`);
  const state = await bridgeState();
  if (state.health?.ok !== true) throw new Error('bridge 8766 is not healthy');
  if (state.connected && state.extensionVersion !== expectedVersion) {
    throw new Error(`active extension ${state.extensionVersion} != ${expectedVersion}`);
  }
  const tools = await verifyToolSet();
  return { differences, state, tools };
};

const backupPlugin = async () => {
  await mkdir(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(backupDir, `hermes-browser-plugin-${expectedVersion}-backup-${stamp}`);
  await cp(pluginRoot, backupPath, { recursive: true });
  return backupPath;
};

const restorePlugin = async (backupPath) => {
  await rm(pluginRoot, { recursive: true, force: true });
  await cp(backupPath, pluginRoot, { recursive: true });
};

const mirrorRepoToPlugin = async () => {
  const entries = await readdir(pluginRoot, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === '.git') continue;
    await rm(path.join(pluginRoot, entry.name), { recursive: true, force: true });
  }
  for (const item of repoItems) {
    await cp(path.join(root, item), path.join(pluginRoot, item), { recursive: true, force: true });
  }
};

const main = async () => {
  const differences = await collectDifferences();
  const state = await bridgeState();

  if (verifyOnly) {
    if (differences.length > 0) {
      console.error(`installed plugin is out of sync:\n  ${differences.join('\n  ')}`);
      process.exit(1);
    }
    if (state.health?.ok !== true) {
      console.error('bridge 8766 is not healthy');
      process.exit(1);
    }
    if (state.connected && state.extensionVersion !== expectedVersion) {
      console.error(`active extension ${state.extensionVersion} != ${expectedVersion}`);
      process.exit(1);
    }
    const tools = await verifyToolSet();
    console.log(`installed plugin verified: ${expectedVersion}, ${tools} tools, bridge ok${state.connected ? ` (extension ${state.extensionVersion})` : ' (no active extension connected)'}`);
    return;
  }

  if (differences.length === 0 && state.current && state.health?.ok === true) {
    const tools = await verifyToolSet();
    console.log(`installed plugin already in sync (${expectedVersion}, ${tools} tools); bridge current; no changes.`);
    return;
  }

  console.log(`syncing installed plugin ${pluginRoot} to repo build ${expectedVersion}`);
  if (differences.length > 0) console.log(`differences:\n  ${differences.join('\n  ')}`);

  await stopBridge();
  const backupPath = await backupPlugin();
  console.log(`backup: ${backupPath}`);

  try {
    await mirrorRepoToPlugin();
    await restartBridge();
    const verified = await verifyInstalled();
    console.log(
      `installed plugin synced: ${expectedVersion}, ${verified.tools} tools, bridge ok`
      + `${verified.state.connected ? ` (extension ${verified.state.extensionVersion})` : ' (no active extension connected)'}; backup ${backupPath}`,
    );
  } catch (error) {
    console.error(`sync failed: ${error.message}`);
    console.error('restoring backup...');
    await restorePlugin(backupPath).catch((restoreError) => console.error(`restore failed: ${restoreError.message}`));
    await restartBridge().catch((restartError) => console.error(`bridge restart after restore failed: ${restartError.message}`));
    process.exit(1);
  }
};

main().catch((error) => {
  console.error(`sync plugin failed: ${error.message}`);
  process.exit(1);
});
