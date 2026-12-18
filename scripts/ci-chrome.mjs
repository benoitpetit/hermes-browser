#!/usr/bin/env node
// Select a Chrome/Chromium build that can actually drive this extension in CI.
// A binary that answers on the DevTools port is not enough: some builds do not
// load unpacked extensions (branded Chrome) or never expose the port, so the
// extension's options page must open and expose the pairing form. The first
// usable build wins and its path is printed on stdout; every probe is logged on
// stderr on failure.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants as fsConstants, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { buildChromeArgs, DEFAULT_EXTENSION_ID } from './chrome-launch.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultExtension = path.resolve(here, '../extension');
const defaultTimeoutMs = 20000;
const defaultExtensionCheckMs = 5000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function extensionIdFromManifest(manifest) {
  if (typeof manifest?.key !== 'string' || manifest.key.length === 0) return null;
  const der = Buffer.from(manifest.key, 'base64');
  const digest = createHash('sha256').update(der).digest();
  return Array.from(digest.subarray(0, 16))
    .map((byte) => `${String.fromCharCode(97 + (byte >> 4))}${String.fromCharCode(97 + (byte & 0x0f))}`)
    .join('');
}

export function parseCandidates(raw = process.env.CHROME_CANDIDATES ?? '', extra = process.env.CHROME_PATH ?? '') {
  const configured = `${extra}\n${raw}`.split(/[:\s]+/).map((entry) => entry.trim()).filter(Boolean);
  if (configured.length > 0) return [...new Set(configured)];
  const defaults = ['google-chrome', 'chromium', 'google-chrome-stable', 'chromium-browser', 'chrome'];
  return [...new Set(defaults)];
}

export function resolveCandidate(candidate) {
  const looksLikePath = path.isAbsolute(candidate) || candidate.includes('/') || candidate.includes('\\');
  const directories = looksLikePath ? [path.dirname(candidate)] : (process.env.PATH ?? '').split(path.delimiter);
  const name = looksLikePath ? path.basename(candidate) : candidate;
  for (const directory of directories) {
    const entry = path.join(directory, name);
    try {
      accessSync(entry, fsConstants.X_OK);
      return entry;
    } catch {
      // try the next directory
    }
  }
  return null;
}

async function freePort() {
  const server = createServer();
  const port = await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
  return port;
}

async function openExtensionTarget(debugPort, url) {
  const endpoint = `http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(url)}`;
  for (const method of ['PUT', 'GET']) {
    try {
      const response = await fetch(endpoint, { method });
      if (!response.ok) continue;
      const target = await response.json();
      if (target?.webSocketDebuggerUrl) return target;
    } catch {
      // try the next method
    }
  }
  return null;
}

function readExtensionId(extensionDir) {
  try {
    const manifest = JSON.parse(readFileSync(path.join(extensionDir, 'manifest.json'), 'utf8'));
    return extensionIdFromManifest(manifest) ?? DEFAULT_EXTENSION_ID;
  } catch {
    return DEFAULT_EXTENSION_ID;
  }
}

async function waitForOptionsReady(webSocketUrl, timeoutMs) {
  const expression = "!!document.getElementById('token') && !!document.getElementById('pairing-form')";
  const socket = new WebSocket(webSocketUrl);
  let nextId = 0;
  try {
    await new Promise((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    socket.on('error', () => {});
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ready = await new Promise((resolve) => {
        const id = ++nextId;
        const timer = setTimeout(() => resolve(false), 2000);
        socket.once('message', (raw) => {
          const message = JSON.parse(raw.toString());
          if (message.id !== id) return;
          clearTimeout(timer);
          resolve(message.result?.result?.value === true);
        });
        socket.send(JSON.stringify({
          id,
          method: 'Runtime.evaluate',
          params: { expression, awaitPromise: true, returnByValue: true },
        }));
      });
      if (ready) return true;
      await sleep(200);
    }
    return false;
  } catch {
    return false;
  } finally {
    socket.close();
  }
}

async function checkExtension(debugPort, extensionId, timeoutMs) {
  const extensionUrl = `chrome-extension://${extensionId}/options.html`;
  const deadline = Date.now() + timeoutMs;
  let reason = 'extension options page not ready';
  while (Date.now() < deadline) {
    const target = await openExtensionTarget(debugPort, extensionUrl);
    if (!target) {
      reason = 'could not open the extension options page';
    } else if (!(target.url ?? '').startsWith(`chrome-extension://${extensionId}/`)) {
      reason = `the extension is not loaded (options page is ${target.url})`;
      await fetch(`http://127.0.0.1:${debugPort}/json/close/${target.id}`).catch(() => {});
    } else if (!(await waitForOptionsReady(target.webSocketDebuggerUrl, 3000))) {
      reason = 'the extension options page did not expose the pairing form';
      await fetch(`http://127.0.0.1:${debugPort}/json/close/${target.id}`).catch(() => {});
    } else {
      await fetch(`http://127.0.0.1:${debugPort}/json/close/${target.id}`).catch(() => {});
      return { ok: true };
    }
    await sleep(250);
  }
  return { ok: false, reason };
}

export async function probeChrome(options = {}) {
  const {
    chromePath,
    extension = defaultExtension,
    extensionId = readExtensionId(defaultExtension),
    debugPort = null,
    timeoutMs = defaultTimeoutMs,
    extensionCheckMs = defaultExtensionCheckMs,
  } = options;
  const port = debugPort ?? await freePort();
  const profile = await mkdtemp(path.join(tmpdir(), 'hermes-ci-chrome-'));
  const extraArgs = (process.env.CHROME_EXTRA_ARGS ?? '').split(/\s+/).filter(Boolean);
  const child = spawn(
    chromePath,
    [...buildChromeArgs({ profile, extension, debugPort: port, headless: true, url: 'about:blank' }), ...extraArgs],
    { detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let output = '';
  const append = (chunk) => {
    output = `${output}${chunk}`.slice(-20000);
  };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', append);
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', append);

  const stop = async () => {
    if (child.exitCode === null) {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        try { child.kill('SIGTERM'); } catch { /* already gone */ }
      }
      await Promise.race([new Promise((resolve) => child.once('exit', resolve)), sleep(3000)]);
      if (child.exitCode === null) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          try { child.kill('SIGKILL'); } catch { /* already gone */ }
        }
      }
    }
    await rm(profile, { recursive: true, force: true });
  };

  const failure = async (reason) => {
    await stop();
    return { ok: false, reason, output: output.slice(-2000) };
  };

  let lastError = 'unknown';
  let cdpReady = false;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !cdpReady) {
    if (child.exitCode !== null) break;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) cdpReady = true;
      else lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error.message;
    }
    if (!cdpReady) await sleep(200);
  }
  if (!cdpReady) {
    const reason = child.exitCode !== null
      ? `Chrome exited before DevTools was ready (code ${child.exitCode})`
      : `DevTools did not start (${lastError})`;
    return failure(reason);
  }

  const extensionCheck = await checkExtension(port, extensionId, extensionCheckMs);
  if (!extensionCheck.ok) return failure(extensionCheck.reason);
  await stop();
  return { ok: true, debugPort: port };
}

async function main() {
  const failures = [];
  for (const candidate of parseCandidates()) {
    const resolved = resolveCandidate(candidate);
    if (!resolved) {
      failures.push({ candidate, reason: 'not found or not executable', ms: 0 });
      continue;
    }
    const started = Date.now();
    const result = await probeChrome({ chromePath: resolved });
    if (result.ok) {
      process.stdout.write(`${resolved}\n`);
      return;
    }
    failures.push({ candidate: resolved, reason: result.reason, ms: Date.now() - started, output: result.output });
  }

  process.stderr.write('ci-chrome: no Chrome/Chromium build could start DevTools and load the extension.\n');
  for (const failure of failures) {
    process.stderr.write(`- ${failure.candidate}: ${failure.reason} (${failure.ms}ms)\n`);
    if (failure.output) process.stderr.write(`${failure.output}\n`);
  }
  process.exitCode = 1;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    process.stderr.write(`ci-chrome: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}