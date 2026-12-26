#!/usr/bin/env node
// Sync/verify the installed Hermes Browser plugin against the repo build.
//
// The plugin is a git checkout; a manual update can leave the runtime bundle
// and package metadata at different versions. This script mirrors the repo's
// plugin package into the installed directory (with a backup), restarts the
// bridge, and verifies hashes, the MCP tool set, and /healthz.
//
// Prefer the official `hermes plugins install` once the Plugin Guard allows it.
// This is a local, reversible fallback for an already-installed plugin.

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cp, lstat, mkdir, readdir, readFile, rm, stat, access } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expectedTools } from './expected-tools.mjs';
import { isPathWithin, assertNoSymbolicLinkComponents } from './path-identity.mjs';
import { toolSpawnSync } from './tool-executable.mjs';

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
// Administrative override only. Default verification uses the client's normal
// review path; no environment variable can silently enable this bypass.
const allowYolo = hasFlag('allow-yolo');

const repoPkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const expectedVersion = repoPkg.version;
const excluded = new Set(['.git', 'node_modules', 'dist', 'fixtures', 'tmp']);

const within = (parent, candidate) => isPathWithin(parent, candidate);

export function validateSyncRootPaths({ repoRoot = root, pluginRoot: plugin, backupDir: backup, homeDir = homedir() }) {
  const resolved = {
    repoRoot: path.resolve(repoRoot),
    pluginRoot: path.resolve(plugin),
    backupDir: path.resolve(backup),
    homeDir: path.resolve(homeDir),
  };
  const { repoRoot: repo, pluginRoot, backupDir, homeDir: home } = resolved;
  if (path.basename(pluginRoot) !== 'hermes-browser') throw new Error('plugin root deletion root must be the intended hermes-browser directory');
  for (const [label, value] of [['plugin root', pluginRoot], ['backup root', backupDir]]) {
    if (value === path.parse(value).root || value === home || value === repo) throw new Error(`${label} deletion root mismatch`);
  }
  if (within(repo, pluginRoot) || within(pluginRoot, repo)) throw new Error('plugin root and repository root must be disjoint');
  if (within(repo, backupDir) || within(backupDir, repo)) throw new Error('backup root and repository root must be disjoint');
  if (within(pluginRoot, backupDir) || within(backupDir, pluginRoot)) throw new Error('plugin and backup deletion roots must be disjoint');
  return resolved;
}

async function realDirectory(value, label) {
  const info = await lstat(value).catch(() => null);
  if (!info) return false;
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`${label} deletion root must be a real directory, not a symlink`);
  await assertNoSymbolicLinkComponents(value);
  return true;
}

export async function assertSyncInstallerRoots(options) {
  const resolved = validateSyncRootPaths(options);
  if (!await realDirectory(resolved.pluginRoot, 'plugin root')) throw new Error('installed plugin root is missing');
  const pkg = JSON.parse(await readFile(path.join(resolved.pluginRoot, 'package.json'), 'utf8'));
  if (pkg.name !== 'hermes-browser') throw new Error('plugin root package identity mismatch');
  await realDirectory(resolved.backupDir, 'backup root');
  return resolved;
}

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
export const walkFiles = async (dir, base = dir) => {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await walkFiles(full, base));
    else if (entry.isFile()) files.push(path.relative(base, full));
    else throw new Error(`unsupported non-regular entry in sync tree (symbolic link or special file): ${full}`);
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

export function assertSyncProcessDiscoverySupported(platform = process.platform) {
  if (platform === 'win32') {
    const error = new Error('SYNC_PROCESS_DISCOVERY_UNSUPPORTED: Windows bridge process discovery/restart is not implemented; use the official installer or a reviewed pidfile broker.');
    error.code = 'SYNC_PROCESS_DISCOVERY_UNSUPPORTED';
    throw error;
  }
}

const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const pluginServerPids = () => {
  assertSyncProcessDiscoverySupported();
  try {
    const serverPath = path.join(pluginRoot, 'server', 'standalone.cjs');
    // pgrep uses an extended regex. Match one complete argument boundary and
    // escape the synthetic/installed path instead of treating it as regex.
    const pattern = `(^|[[:space:]])${escapeRegExp(serverPath)}([[:space:]]|$)`;
    const output = execFileSync('pgrep', ['-f', pattern], { encoding: 'utf8' });
    return output.split('\n').map((line) => Number(line.trim())).filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    return [];
  }
};

const POSIX_MONTHS = new Map(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].map((month, index) => [month, index]));

export function parsePosixStartMs(value) {
  const match = String(value ?? '').trim().match(/^(?:[A-Za-z]{3}\s+)?([A-Za-z]{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/);
  if (!match || !POSIX_MONTHS.has(match[1])) return 0;
  const [, monthName, dayText, hourText, minuteText, secondText, yearText] = match;
  const year = Number(yearText);
  const month = POSIX_MONTHS.get(monthName);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const date = new Date(year, month, day, hour, minute, second);
  if (date.getFullYear() !== year || date.getMonth() !== month || date.getDate() !== day
    || date.getHours() !== hour || date.getMinutes() !== minute || date.getSeconds() !== second) return 0;
  return date.getTime();
}

const processStartMs = (pid) => {
  assertSyncProcessDiscoverySupported();
  try {
    const lstart = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
    }).trim();
    return parsePosixStartMs(lstart);
  } catch {
    return 0;
  }
};

// Atomic server/sync health contract: these are the only payload fields sync
// consumes. Projecting here also keeps unrelated future health metadata out of
// logs, comparisons, and retained state.
export function selectSyncHealth(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  return {
    ok: payload.ok === true,
    connected: payload.connected === true,
    extension: {
      version: typeof payload.extension?.version === 'string' ? payload.extension.version : null,
    },
  };
}

const readHealth = async () => {
  try {
    const response = await fetch('http://127.0.0.1:8766/healthz', { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return null;
    return selectSyncHealth(await response.json());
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

const VERIFICATION_PROMPT = 'Check browser status and report whether the Chrome extension is connected';

export function verificationChatArgs({ allowYolo: allow = false, maxTurns = 3 } = {}) {
  if (!Number.isInteger(maxTurns) || maxTurns < 1) throw new Error('maxTurns must be a positive integer');
  return [
    'chat', '-q', VERIFICATION_PROMPT,
    ...(allow === true ? ['--yolo'] : []),
    '--format', 'text', '--max-turns', String(maxTurns),
  ];
}

const restartBridge = async () => {
  await stopBridge();
  if (allowYolo) {
    console.error('WARNING: --allow-yolo explicitly bypasses normal review; current Hermes approval semantics are unverified.');
  }
  let lastError = 'bridge did not return';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    // A plain chat does not spawn the plugin server; a browser-tool call does.
    // Default args contain no --yolo, so local verification cannot bypass review.
    const result = toolSpawnSync(
      'hermes',
      verificationChatArgs({ allowYolo }),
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
  await assertSyncInstallerRoots({ repoRoot: root, pluginRoot, backupDir });
  await mkdir(backupDir, { recursive: true });
  await assertSyncInstallerRoots({ repoRoot: root, pluginRoot, backupDir });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(backupDir, `hermes-browser-plugin-${expectedVersion}-backup-${stamp}-${process.pid}`);
  await cp(pluginRoot, backupPath, { recursive: true, force: false, errorOnExist: true });
  return backupPath;
};

const restorePlugin = async (backupPath) => {
  validateSyncRootPaths({ repoRoot: root, pluginRoot, backupDir });
  const prefix = `hermes-browser-plugin-${expectedVersion}-backup-`;
  if (path.dirname(backupPath) !== backupDir || !path.basename(backupPath).startsWith(prefix)) {
    throw new Error('backup deletion root mismatch');
  }
  await realDirectory(backupDir, 'backup root');
  if (!await realDirectory(backupPath, 'backup')) throw new Error('backup root is missing');
  const backupPkg = JSON.parse(await readFile(path.join(backupPath, 'package.json'), 'utf8'));
  if (backupPkg.name !== 'hermes-browser') throw new Error('backup package identity mismatch');
  await realDirectory(path.dirname(pluginRoot), 'plugin parent');
  if (await realDirectory(pluginRoot, 'plugin root')) {
    const currentPkg = JSON.parse(await readFile(path.join(pluginRoot, 'package.json'), 'utf8'));
    if (currentPkg.name !== 'hermes-browser') throw new Error('plugin root package identity changed; restore refused');
  }
  await rm(pluginRoot, { recursive: true, force: true });
  await cp(backupPath, pluginRoot, { recursive: true, force: false, errorOnExist: true });
};

const mirrorRepoToPlugin = async () => {
  await assertSyncInstallerRoots({ repoRoot: root, pluginRoot, backupDir });
  const entries = await readdir(pluginRoot, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === '.git') continue;
    const destination = path.join(pluginRoot, entry.name);
    if (path.dirname(destination) !== pluginRoot) throw new Error('plugin deletion root mismatch');
    await rm(destination, { recursive: true, force: true });
  }
  for (const item of repoItems) {
    const source = path.join(root, item);
    const destination = path.join(pluginRoot, item);
    if (path.dirname(source) !== root || path.dirname(destination) !== pluginRoot) throw new Error('plugin mirror path mismatch');
    await cp(source, destination, { recursive: true, force: true });
  }
};

export async function main() {
  // Verification and process discovery also fail closed on an ambiguous root;
  // this guard runs before collectDifferences(), pgrep, health, or any write.
  await assertSyncInstallerRoots({ repoRoot: root, pluginRoot, backupDir });
  const differences = await collectDifferences();
  const state = await bridgeState();

  if (verifyOnly) {
    if (differences.length > 0) {
      console.error(`installed plugin is out of sync:\n  ${differences.join('\n  ')}`);
      return 1;
    }
    if (state.health?.ok !== true) {
      console.error('bridge 8766 is not healthy');
      return 1;
    }
    if (state.connected && state.extensionVersion !== expectedVersion) {
      console.error(`active extension ${state.extensionVersion} != ${expectedVersion}`);
      return 1;
    }
    const tools = await verifyToolSet();
    console.log(`installed plugin verified: ${expectedVersion}, ${tools} tools, bridge ok${state.connected ? ` (extension ${state.extensionVersion})` : ' (no active extension connected)'}`);
    return 0;
  }

  if (differences.length === 0 && state.current && state.health?.ok === true) {
    const tools = await verifyToolSet();
    console.log(`installed plugin already in sync (${expectedVersion}, ${tools} tools); bridge current; no changes.`);
    return 0;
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
    return 0;
  } catch (error) {
    console.error(`sync failed: ${error.message}`);
    console.error('restoring backup...');
    await restorePlugin(backupPath).catch((restoreError) => console.error(`restore failed: ${restoreError.message}`));
    await restartBridge().catch((restartError) => console.error(`bridge restart after restore failed: ${restartError.message}`));
    return 1;
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    console.error(`sync plugin failed: ${error.message}`);
    process.exitCode = 1;
  });
}
