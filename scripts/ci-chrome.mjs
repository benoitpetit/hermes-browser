#!/usr/bin/env node
// Select a Chrome/Chromium build that can actually drive this extension in CI.
// A binary that answers on a DevTools port is not enough: some builds do not
// load unpacked extensions (branded Chrome) or never expose the pipe, so the
// extension's options page must open through the ephemeral authenticated
// broker and expose the pairing form. The first usable build wins and its
// path is printed on stdout; every probe is logged on stderr on failure.
//
// All probes launch through scripts/chrome-launch.mjs (remote-debugging-pipe
// plus the per-launch credential broker). Fixed DevTools ports and
// unauthenticated CDP endpoints are deliberately unsupported. Before any
// credential is presented, the client verifies the public broker proof from
// src/cdp-broker-protocol.mjs and negotiates the hermes-cdp-v1 subprotocol,
// so a native or foreign DevTools endpoint can never receive the credential.
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { accessSync, constants as fsConstants, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { cdpAuthHeaders, fetchCdpBrokerProof, isLoopbackHostname } from '../src/cdp-broker.mjs';
import { CDP_BROKER_PROTOCOL } from '../src/cdp-broker-protocol.mjs';
import { DEFAULT_EXTENSION_ID, launchChrome } from './chrome-launch.mjs';
import { proveChromeSandboxWithRetry } from './chrome-sandbox.mjs';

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

export function parseCandidates(raw = process.env.CHROME_CANDIDATES ?? '', extra = process.env.CHROME_PATH ?? '', delimiter = path.delimiter) {
  if (typeof delimiter !== 'string' || delimiter.length === 0) throw new TypeError('A candidate path delimiter is required.');
  const configured = [extra, raw]
    .filter((value) => typeof value === 'string' && value.trim().length > 0)
    .join(delimiter)
    .split(delimiter)
    .flatMap((entry) => entry.split(/\r?\n/))
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (configured.length > 0) return [...new Set(configured)];
  const defaults = ['google-chrome', 'chromium', 'google-chrome-stable', 'chromium-browser', 'chrome'];
  return [...new Set(defaults)];
}

export function resolveCandidate(candidate, {
  platform = process.platform,
  env = process.env,
  accessImpl = accessSync,
  pathImpl = platform === 'win32' ? path.win32 : path.posix,
} = {}) {
  if (typeof candidate !== 'string' || !candidate) return null;
  const looksLikePath = pathImpl.isAbsolute(candidate) || candidate.includes('/') || candidate.includes('\\');
  const directories = looksLikePath
    ? [pathImpl.dirname(candidate)]
    : String(env.PATH ?? '').split(pathImpl.delimiter).filter(Boolean);
  const name = looksLikePath ? pathImpl.basename(candidate) : candidate;
  const names = platform === 'win32' && !/\.(?:exe|cmd|bat)$/i.test(name)
    ? [`${name}.exe`, `${name}.cmd`, name]
    : [name];
  for (const directory of directories) {
    for (const candidateName of names) {
      const entry = pathImpl.join(directory, candidateName);
      try {
        accessImpl(entry, platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK);
        return entry;
      } catch {
        // Try the next extension and then the next PATH directory.
      }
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

// Chrome may ignore an unpacked extension's manifest key and derive the ID from
// its install path instead. Both IDs are legitimate; try each when probing.
function pathDerivedExtensionId(extensionDir) {
  const digest = createHash('sha256').update(path.resolve(extensionDir)).digest('hex').slice(0, 16);
  return digest.split('').map((nibble) => String.fromCharCode(97 + parseInt(nibble, 16))).join('');
}

function redact(text, credential) {
  let value = text instanceof Error ? text.message : String(text);
  if (credential) value = value.split(credential).join('[redacted-cdp-credential]');
  return value;
}

/**
 * Verify the public, non-secret broker proof BEFORE any credential is sent.
 * Shared by the SEC-08 composition roots (ci-chrome, launch-chrome,
 * capture-real-site). Delegates to the broker owner's canonical gate
 * (fetchCdpBrokerProof from src/cdp-broker.mjs, implementing the contract in
 * src/cdp-broker-protocol.mjs) so every root shares one implementation. Fails
 * closed on a missing, foreign, or wrong-version proof so a native DevTools
 * endpoint never receives a credential.
 */
export async function verifyBrokerProof(endpoint, options = {}) {
  return fetchCdpBrokerProof(endpoint, options);
}

function validateBrokerSocketUrl(endpoint, value) {
  let expected;
  let parsed;
  try {
    expected = new URL(endpoint);
    parsed = new URL(value);
  } catch {
    throw new Error('broker returned an invalid WebSocket URL');
  }
  const hostname = parsed.hostname.startsWith('[') ? parsed.hostname.slice(1, -1) : parsed.hostname;
  const expectedProtocol = expected.protocol === 'https:' ? 'wss:' : 'ws:';
  if (parsed.protocol !== expectedProtocol || !isLoopbackHostname(hostname)
    || parsed.host !== expected.host || parsed.username || parsed.password
    || parsed.search || parsed.hash) {
    throw new Error('broker returned a non-broker WebSocket URL');
  }
  return parsed.toString();
}

async function openExtensionTarget(endpoint, credential, url, fetchImpl) {
  const response = await fetchImpl(`${endpoint}/json/new?${encodeURIComponent(url)}`, {
    method: 'PUT',
    headers: cdpAuthHeaders(credential),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) return null;
  const target = await response.json();
  if (!target?.webSocketDebuggerUrl) return null;
  return { ...target, webSocketDebuggerUrl: validateBrokerSocketUrl(endpoint, target.webSocketDebuggerUrl) };
}

async function closeTarget(endpoint, credential, targetId, fetchImpl) {
  try {
    await fetchImpl(`${endpoint}/json/close/${encodeURIComponent(targetId)}`, {
      headers: cdpAuthHeaders(credential),
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    // best effort
  }
}

async function waitForTargetValue(webSocketUrl, credential, timeoutMs, WebSocketImpl, expression, accept, description) {
  // Offer the broker subprotocol so a native DevTools socket is identified.
  const socket = new WebSocketImpl(webSocketUrl, [CDP_BROKER_PROTOCOL], { headers: cdpAuthHeaders(credential) });
  socket.on('error', () => {});
  let nextId = 0;
  const pending = new Map();
  socket.on('message', (raw) => {
    let message;
    try { message = JSON.parse(raw.toString()); } catch { return; }
    if (!message.id || !pending.has(message.id)) return;
    const { resolve, timer } = pending.get(message.id);
    clearTimeout(timer);
    pending.delete(message.id);
    resolve(message.result?.result?.value);
  });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${description} socket timeout`)), timeoutMs);
      socket.once('open', () => { clearTimeout(timer); resolve(); });
      socket.once('error', (error) => { clearTimeout(timer); reject(error); });
    });
    if (socket.protocol !== CDP_BROKER_PROTOCOL) {
      throw new Error(`broker WebSocket subprotocol mismatch (got ${socket.protocol || 'none'}); refusing to continue.`);
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await new Promise((resolve) => {
        const id = ++nextId;
        const timer = setTimeout(() => { pending.delete(id); resolve(undefined); }, 2000);
        pending.set(id, { resolve, timer });
        try {
          socket.send(JSON.stringify({
            id,
            method: 'Runtime.evaluate',
            params: { expression, awaitPromise: true, returnByValue: true },
          }));
        } catch {
          clearTimeout(timer);
          pending.delete(id);
          resolve(undefined);
        }
      });
      if (accept(value)) return { ok: true, value };
      await sleep(200);
    }
    return { ok: false, value: undefined };
  } finally {
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
    try { socket.close(); } catch {}
  }
}

async function waitForOptionsReady(webSocketUrl, credential, timeoutMs, WebSocketImpl) {
  const expression = "!!document.getElementById('token') && !!document.getElementById('pairing-form')";
  const result = await waitForTargetValue(
    webSocketUrl,
    credential,
    timeoutMs,
    WebSocketImpl,
    expression,
    (value) => value === true,
    'options page',
  );
  return result.ok;
}

export async function readLaunchedChromeSandboxPage(launched, { fetchImpl, WebSocketImpl }) {
  const { endpoint, credential } = launched;
  await verifyBrokerProof(endpoint, { fetchImpl });
  const target = await openExtensionTarget(endpoint, credential, 'chrome://sandbox', fetchImpl);
  if (!target) throw new Error('could not open chrome://sandbox through the authenticated broker');
  try {
    const targetUrl = String(target.url ?? '');
    if (targetUrl !== 'chrome://sandbox' && !targetUrl.startsWith('chrome://sandbox/')) {
      throw new Error('the browser did not open the trusted chrome://sandbox WebUI');
    }
    const result = await waitForTargetValue(
      target.webSocketDebuggerUrl,
      credential,
      5000,
      WebSocketImpl,
      'document.readyState === "complete" ? (document.body?.innerText ?? "") : ""',
      (value) => typeof value === 'string' && value.length > 0,
      'chrome://sandbox',
    );
    if (!result.ok) throw new Error('chrome://sandbox attestation did not become ready');
    return result.value;
  } finally {
    await closeTarget(endpoint, credential, target.id ?? target.targetId, fetchImpl);
  }
}

async function checkExtension(launched, extensionId, timeoutMs, { fetchImpl, WebSocketImpl }) {
  const { endpoint, credential } = launched;
  // Proof first: no credential is presented until the endpoint proves it is
  // the Hermes authenticating broker.
  await verifyBrokerProof(endpoint, { fetchImpl });
  const extensionUrl = `chrome-extension://${extensionId}/options.html`;
  const deadline = Date.now() + timeoutMs;
  let reason = 'extension options page not ready';
  while (Date.now() < deadline) {
    let target = null;
    try {
      target = await openExtensionTarget(endpoint, credential, extensionUrl, fetchImpl);
      if (!target) reason = 'could not open the extension options page';
    } catch (error) {
      reason = redact(error, credential);
    }
    if (target) {
      if (!(target.url ?? '').startsWith(`chrome-extension://${extensionId}/`)) {
        reason = `the extension is not loaded (options page is ${target.url})`;
        await closeTarget(endpoint, credential, target.id ?? target.targetId, fetchImpl);
      } else {
        try {
          if (await waitForOptionsReady(target.webSocketDebuggerUrl, credential, 3000, WebSocketImpl)) {
            await closeTarget(endpoint, credential, target.id ?? target.targetId, fetchImpl);
            return { ok: true };
          }
          reason = 'the extension options page did not expose the pairing form';
        } catch (error) {
          reason = redact(error, credential);
        }
        await closeTarget(endpoint, credential, target.id ?? target.targetId, fetchImpl);
      }
    }
    await sleep(250);
  }
  return { ok: false, reason };
}

export async function probeChrome(options = {}) {
  const {
    chromePath,
    extension = defaultExtension,
    extensionId = readExtensionId(extension),
    timeoutMs = defaultTimeoutMs,
    extensionCheckMs = defaultExtensionCheckMs,
    env = process.env,
    launchImpl = launchChrome,
    fetchImpl = globalThis.fetch,
    WebSocketImpl = WebSocket,
    credentialFactory,
    platform = process.platform,
    sandboxProofImpl = proveChromeSandboxWithRetry,
    sandboxProofTimeoutMs = defaultTimeoutMs,
    sandboxProofRetryDelayMs = 250,
    procRoot = '/proc',
    readFileImpl,
    maxProcesses,
  } = options;
  if (options.debugPort !== null && options.debugPort !== undefined) {
    throw new Error('Fixed debugPort is disabled; the probe uses the ephemeral authenticated pipe broker.');
  }
  const profile = await mkdtemp(path.join(tmpdir(), 'hermes-ci-chrome-'));
  const probeServer = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<!doctype html><title>ci-chrome</title><h1>ci-chrome</h1>');
  });
  await new Promise((resolve) => probeServer.listen(0, '127.0.0.1', resolve));
  const probePort = probeServer.address().port;
  const probeUrl = `http://127.0.0.1:${probePort}/`;
  let launched = null;
  try {
    launched = await launchImpl({
      chromePath,
      profile,
      extension,
      headless: true,
      url: probeUrl,
      timeoutMs,
      env,
      fetchImpl,
      platform,
      ...(credentialFactory ? { credentialFactory } : {}),
    });
    await launched.waitForDevTools();
    const extensionIds = [...new Set([extensionId, pathDerivedExtensionId(extension)])];
    let check;
    for (const id of extensionIds) {
      check = await checkExtension(launched, id, extensionCheckMs, { fetchImpl, WebSocketImpl });
      if (check.ok) break;
    }
    if (!check.ok) {
      return {
        ok: false,
        reason: `extension IDs ${extensionIds.join(' / ')}: ${redact(check.reason, launched.credential)}`,
        output: launched.getLog?.().slice(-2000),
      };
    }
    const sandboxProof = await sandboxProofImpl({
      platform,
      rootPid: launched.child?.pid,
      timeoutMs: sandboxProofTimeoutMs,
      retryDelayMs: sandboxProofRetryDelayMs,
      procRoot,
      readFileImpl,
      maxProcesses,
      sandboxPageImpl: () => readLaunchedChromeSandboxPage(launched, { fetchImpl, WebSocketImpl }),
    });
    if (sandboxProof?.ok !== true || typeof sandboxProof.method !== 'string') {
      throw new Error('Chrome active sandbox proof returned no valid evidence.');
    }
    return {
      ok: true,
      endpoint: launched.endpoint,
      transport: launched.transport ?? 'remote-debugging-pipe',
      sandboxProof: { ok: true, method: sandboxProof.method },
    };
  } catch (error) {
    return {
      ok: false,
      reason: redact(error, launched?.credential),
      output: launched?.getLog?.().slice(-2000),
    };
  } finally {
    if (launched) await launched.stop().catch(() => {});
    await new Promise((resolve) => probeServer.close(resolve));
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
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
      process.stderr.write(`ci-chrome: active sandbox proof=${result.sandboxProof.method}\n`);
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
