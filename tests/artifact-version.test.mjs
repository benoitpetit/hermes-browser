// P7 review finding (worker/artifact version skew) regression tests.
//
// A standalone bundle and its adjacent CJS workers are separate artifacts
// that can drift apart: a stale worker left behind after an upgrade, a
// partial release-directory copy, or mixed manual assets. P7 requires a
// runtime artifact family+version handshake:
//   - the parent bundle stamps every worker start with its compiled-in
//     ARTIFACT_FAMILY/ARTIFACT_VERSION (state: workerData + ready handshake,
//     visual: workerData handshake);
//   - each worker refuses to operate before any state mutation or image
//     comparison when the stamped family+version does not match the one
//     compiled into the worker itself;
//   - refusals use safe structured codes (STATE_WORKER_FAILED with additive
//     causeCode STATE_WORKER_VERSION_MISMATCH for state;
//     VISUAL_WORKER_VERSION_MISMATCH for visual) and never echo paths or key
//     material.
//
// These tests are behavioral A/B proofs: matching artifacts still complete
// state encrypt/decrypt restart and real PNG diffs (A side), while mixed
// artifact versions are rejected (B side), using actual generated CJS
// artifacts (esbuild output) where feasible. Legacy state envelope v1/v2
// behavior is exercised as a version domain distinct from the artifact
// package version.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createCipheriv } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile, copyFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { build } from 'esbuild';
import { PNG } from 'pngjs';

import {
  ARTIFACT_FAMILY,
  ARTIFACT_VERSION,
  artifactHandshake,
  artifactHandshakeMatches,
} from '../src/artifact-version.mjs';
import { createStateStore } from '../src/state-store.mjs';
import { comparePngFiles } from '../src/visual-diff.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));

// The previous release version: simulates a stale artifact left behind after
// an upgrade (the realistic P7 skew scenario).
const STALE_VERSION = '0.2.14';
const FOREIGN_FAMILY = 'hermes-browser-fork';
const TEST_KEY = Buffer.alloc(32, 0x42);
const STATE_KEY_BASE64 = TEST_KEY.toString('base64');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

// The skewed artifact identity module is the REAL src/artifact-version.mjs
// with only the family/version literals changed, so the handshake helper
// logic under test never drifts from production.
async function skewedArtifactSource({ family, version } = {}) {
  const real = await readFile(path.join(root, 'src/artifact-version.mjs'), 'utf8');
  let out = real;
  // Anchor at line start so the documented literal formats in the module
  // header comment are never mistaken for the real export lines.
  if (family !== undefined) {
    out = out.replace(/^export const ARTIFACT_FAMILY = '[^']*'/m, `export const ARTIFACT_FAMILY = '${family}'`);
  }
  if (version !== undefined) {
    out = out.replace(/^export const ARTIFACT_VERSION = '[^']*'/m, `export const ARTIFACT_VERSION = '${version}'`);
  }
  assert.notEqual(out, real, 'skew fixture must actually change the artifact identity source');
  if (version !== undefined) {
    assert.ok(
      out.includes(`export const ARTIFACT_VERSION = '${version}'`),
      'skew fixture must rewrite the real ARTIFACT_VERSION export line',
    );
  }
  return out;
}

function skewPlugin(dir, skew, tag) {
  return {
    name: `p7-skew-artifact-version-${tag}`,
    setup(b) {
      b.onResolve({ filter: /artifact-version\.mjs$/ }, async () => {
        const skewedModule = path.join(dir, `artifact-version-skewed-${tag}.mjs`);
        await writeFile(skewedModule, await skewedArtifactSource(skew));
        return { path: skewedModule };
      });
    },
  };
}

// Bundle one real source entry point to CJS with esbuild — the same transform
// as `npm run build` — optionally with a skewed artifact identity compiled in.
async function buildArtifact(t, entryPoint, name, skew = null) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hermes-p7-build-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outfile = path.join(dir, name);
  await build({
    absWorkingDir: root,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    logLevel: 'silent',
    entryPoints: [entryPoint],
    outfile,
    plugins: skew ? [skewPlugin(dir, skew, name)] : [],
  });
  return outfile;
}

// Build the full generated artifact set (bundle + both workers) into one
// isolated directory, optionally with one worker compiled from a stale
// artifact identity — the exact mixed-release-directory P7 scenario.
async function buildBundleSet(t, { stateSkew = null, visualSkew = null } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hermes-p7-bundle-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const common = {
    absWorkingDir: root,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    logLevel: 'silent',
  };
  await build({ ...common, entryPoints: ['server/server.mjs'], outfile: path.join(dir, 'standalone.cjs') });
  await build({
    ...common,
    entryPoints: ['src/visual-diff-worker.mjs'],
    outfile: path.join(dir, 'visual-diff-worker.cjs'),
    plugins: visualSkew ? [skewPlugin(dir, visualSkew, 'visual')] : [],
  });
  await build({
    ...common,
    entryPoints: ['src/state-store-worker.mjs'],
    outfile: path.join(dir, 'state-store-worker.cjs'),
    plugins: stateSkew ? [skewPlugin(dir, stateSkew, 'state')] : [],
  });
  return dir;
}

function solidPng(width, height, rgb) {
  const image = new PNG({ width, height });
  for (let index = 0; index < width * height; index += 1) {
    image.data[index * 4] = rgb[0];
    image.data[index * 4 + 1] = rgb[1];
    image.data[index * 4 + 2] = rgb[2];
    image.data[index * 4 + 3] = 255;
  }
  return PNG.sync.write(image);
}

// A 2x2 pair differing in exactly 4 pixels (same dimensions, so the worker
// path — not the parent header fast path — is always exercised).
async function writePngPair(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hermes-p7-png-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const baseline = new PNG({ width: 2, height: 2 });
  const current = new PNG({ width: 2, height: 2 });
  baseline.data.fill(255);
  current.data.fill(0);
  current.data[3] = 255;
  current.data[7] = 255;
  current.data[11] = 255;
  current.data[15] = 255;
  const baselinePath = path.join(dir, 'baseline.png');
  const currentPath = path.join(dir, 'current.png');
  await writeFile(baselinePath, PNG.sync.write(baseline));
  await writeFile(currentPath, PNG.sync.write(current));
  return { baselinePath, currentPath };
}

// Legacy state envelope v1: pre-collection-binding (no AAD). Envelope
// versions are a distinct domain from the artifact package version.
function legacyV1Envelope(name, plaintext, key = TEST_KEY) {
  const iv = Buffer.alloc(12, 0x19);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return JSON.stringify({
    version: 1,
    collection: name,
    updatedAt: '2024-01-01T00:00:00.000Z',
    algorithm: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  });
}

// Protocol driver for the state worker ready handshake + request/response.
function driveStateWorker(t, workerPath, workerData) {
  const worker = new Worker(workerPath, {
    name: 'p7-state-probe',
    execArgv: [],
    ...(workerData !== undefined ? { workerData } : {}),
  });
  t.after(() => worker.terminate());
  const transcript = [];
  const waiters = new Set();
  worker.on('message', (message) => {
    transcript.push(message);
    for (const waiter of [...waiters]) {
      if (waiter.predicate(message)) {
        waiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      }
    }
  });
  worker.on('error', (error) => {
    for (const waiter of [...waiters]) {
      waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  });
  const nextMessage = (predicate, label, timeoutMs = 15000) => new Promise((resolve, reject) => {
    const waiter = { predicate, resolve, reject, timer: null };
    waiter.timer = setTimeout(() => {
      waiters.delete(waiter);
      reject(new Error(`timed out waiting for ${label}`));
    }, timeoutMs);
    waiters.add(waiter);
  });
  let sequence = 0;
  const request = (payload) => {
    sequence += 1;
    const id = sequence;
    const response = nextMessage((message) => message?.id === id, `response ${id}`);
    worker.postMessage({ id, ...payload });
    return response;
  };
  return { worker, transcript, nextMessage, request };
}

function runVisualWorker(t, workerPath, workerData) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerPath, { name: 'p7-visual-probe', execArgv: [], workerData });
    t.after(() => worker.terminate());
    const timer = setTimeout(() => reject(new Error('timed out waiting for visual worker message')), 15000);
    worker.once('message', (message) => {
      clearTimeout(timer);
      resolve(message);
    });
    worker.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

// Bundle an inline fixture worker source to CJS. nodePaths lets the fixture
// (which lives in a temp dir outside the repo) resolve pngjs/pixelmatch from
// the repo's node_modules.
async function buildSourceArtifact(t, source, name) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hermes-p7-fixture-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const entry = path.join(dir, `${name}.mjs`);
  await writeFile(entry, source);
  const outfile = path.join(dir, name);
  await build({
    absWorkingDir: root,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    logLevel: 'silent',
    entryPoints: [entry],
    outfile,
    nodePaths: [path.join(root, 'node_modules')],
  });
  return outfile;
}

// Pre-P7 visual worker contract fixture: performs a real PNG comparison and
// posts normal success/error messages with NO artifact identity stamp —
// exactly what a legacy worker artifact left behind after a standalone-only
// replacement (the replace-only-standalone skew case) would do.
const LEGACY_VISUAL_WORKER_SOURCE = `
import { readFileSync } from 'node:fs';
import { parentPort, threadId, workerData } from 'node:worker_threads';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';

const { baselinePath, currentPath } = workerData ?? {};
try {
  const baseline = PNG.sync.read(readFileSync(baselinePath));
  const current = PNG.sync.read(readFileSync(currentPath));
  const changed = pixelmatch(baseline.data, current.data, null, baseline.width, baseline.height, { threshold: 0.1 });
  parentPort.postMessage({
    ok: true,
    result: {
      dimensionsChanged: false,
      width: baseline.width,
      height: baseline.height,
      changed,
      ratio: baseline.width * baseline.height ? changed / (baseline.width * baseline.height) : 0,
      annotation: null,
      threadId,
    },
  });
} catch {
  parentPort.postMessage({ ok: false, error: { code: 'VISUAL_IMAGE_INVALID', message: 'PNG comparison failed.' } });
}
`;

// Fixture worker that ignores the incoming handshake and stamps a MISMATCHED
// artifact identity on a normal ok:true success message — simulates any
// worker whose compiled-in response identity differs from the parent bundle.
const FOREIGN_IDENTITY_WORKER_SOURCE = `
import { readFileSync } from 'node:fs';
import { parentPort, threadId, workerData } from 'node:worker_threads';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';

const { baselinePath, currentPath } = workerData ?? {};
const baseline = PNG.sync.read(readFileSync(baselinePath));
const current = PNG.sync.read(readFileSync(currentPath));
const changed = pixelmatch(baseline.data, current.data, null, baseline.width, baseline.height, { threshold: 0.1 });
parentPort.postMessage({
  ok: true,
  result: {
    dimensionsChanged: false,
    width: baseline.width,
    height: baseline.height,
    changed,
    ratio: baseline.width * baseline.height ? changed / (baseline.width * baseline.height) : 0,
    annotation: null,
    threadId,
  },
  artifactFamily: 'hermes-browser-fork',
  artifactVersion: '0.2.14',
});
`;

// Write a PNG pair where the current image has a valid header but a
// truncated body: the parent's header fast path passes (so the worker is
// spawned) while full decode fails inside the worker.
async function writeTruncatedCurrentPng(t) {
  const pair = await writePngPair(t);
  const valid = await readFile(pair.currentPath);
  await writeFile(pair.currentPath, valid.subarray(0, 45));
  return pair;
}

// --- Bundle spawn helpers (mirror the standalone-bundle test harness) ---

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  return port;
}

function waitForText(stream, find, child, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => finish(new Error(`Timed out waiting for: ${find}\n${buffer}`)), timeoutMs);
    const onData = (chunk) => {
      buffer += chunk.toString();
      if (buffer.includes(find)) finish();
    };
    const onExit = (code) => finish(new Error(`Server exited before ready (${code}): ${buffer}`));
    function finish(error) {
      clearTimeout(timer);
      stream.off('data', onData);
      child.off('exit', onExit);
      if (error) reject(error); else resolve(buffer);
    }
    stream.on('data', onData);
    child.on('exit', onExit);
  });
}

function createLineReader(stream, timeoutMs = 20000) {
  const queue = [];
  const waiters = [];
  let buffer = '';
  stream.on('data', (chunk) => {
    buffer += chunk.toString();
    while (buffer.includes('\n')) {
      const index = buffer.indexOf('\n');
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      const value = JSON.parse(line);
      const waiter = waiters.shift();
      if (waiter) waiter(value);
      else queue.push(value);
    }
  });
  return () => (queue.length
    ? Promise.resolve(queue.shift())
    : new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for MCP response.')), timeoutMs);
      waiters.push((message) => {
        clearTimeout(timer);
        resolve(message);
      });
    }));
}

async function spawnBundle(t, { bundlePath, stateDir, homeDir, port }) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('HERMES_BROWSER_')) delete env[key];
  }
  Object.assign(env, {
    HOME: homeDir,
    HERMES_BROWSER_PORT: String(port),
    HERMES_BROWSER_EXTENSION_ID: 'fljmlgmegdhccacggimenpjgpghifmoh',
    HERMES_BROWSER_TOKEN: 'a'.repeat(64),
    HERMES_BROWSER_STATE_DIR: stateDir,
    HERMES_BROWSER_STATE_KEY: STATE_KEY_BASE64,
    HERMES_BROWSER_AUDIT_DIR: path.join(homeDir, 'audit'),
  });
  const child = spawn(process.execPath, [bundlePath], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    await Promise.race([once(child, 'exit'), new Promise((resolve) => setTimeout(resolve, 5000))]);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  const read = createLineReader(child.stdout);
  let sequence = 0;
  const call = async (method, params) => {
    sequence += 1;
    const id = sequence;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    const message = await read();
    assert.equal(message.id, id, `unexpected MCP message: ${JSON.stringify(message)}`);
    return message;
  };
  const callTool = async (name, args) => {
    const message = await call('tools/call', { name, arguments: args });
    const text = message.result?.content?.[0]?.text;
    assert.equal(typeof text, 'string', `tool ${name} returned no text: ${JSON.stringify(message)}`);
    return JSON.parse(text);
  };
  const initialize = async () => {
    const message = await call('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'p7-artifact-version-test', version: '1' },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    return message;
  };
  return { child, read, call, callTool, initialize, stderr: () => stderr };
}

async function stopBundle(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  await once(child, 'exit');
}

// ---------------------------------------------------------------------------
// P7.1: the shared artifact identity module
// ---------------------------------------------------------------------------

test('P7 artifact identity module carries the shared family+version handshake', () => {
  assert.equal(ARTIFACT_FAMILY, pkg.name, 'artifact family must be the package name');
  assert.equal(ARTIFACT_VERSION, pkg.version, 'artifact version must be the package version');
  assert.match(ARTIFACT_VERSION, /^\d+\.\d+\.\d+$/, 'artifact version must be semver');
  assert.deepEqual(artifactHandshake(), {
    artifactFamily: ARTIFACT_FAMILY,
    artifactVersion: ARTIFACT_VERSION,
  });
  assert.equal(artifactHandshakeMatches(artifactHandshake()), true);
  assert.equal(artifactHandshakeMatches({ artifactFamily: ARTIFACT_FAMILY, artifactVersion: STALE_VERSION }), false);
  assert.equal(artifactHandshakeMatches({ artifactFamily: FOREIGN_FAMILY, artifactVersion: ARTIFACT_VERSION }), false);
  assert.equal(artifactHandshakeMatches({}), false);
  assert.equal(artifactHandshakeMatches(undefined), false);
  assert.equal(artifactHandshakeMatches(null), false);
  assert.equal(artifactHandshakeMatches('0.2.15'), false);
  // The artifact package version is a distinct version domain from the state
  // envelope versions (legacy v1 / collection-bound v2).
  assert.notEqual(ARTIFACT_VERSION, '1');
  assert.notEqual(ARTIFACT_VERSION, '2');
});

// ---------------------------------------------------------------------------
// P7.2/P7.3: state worker ready handshake, generated CJS artifacts
// ---------------------------------------------------------------------------

test('P7 state worker accepts a matching handshake and completes encrypt/decrypt (generated CJS)', async (t) => {
  const workerPath = await buildArtifact(t, 'src/state-store-worker.mjs', 'state-store-worker.cjs');
  const { nextMessage, request } = driveStateWorker(t, workerPath, artifactHandshake());

  const ready = await nextMessage((message) => message?.type === 'ready', 'worker ready');
  assert.equal(ready.ok, true, `matching handshake must be accepted: ${JSON.stringify(ready)}`);

  const items = [{ id: 'sched_1', secret: 'p7-secret-marker', nested: { value: 42 } }];
  const encrypted = await request({
    op: 'encrypt', key: TEST_KEY, name: 'jobs', updatedAt: '2026-01-01T00:00:00.000Z', items,
  });
  assert.equal(encrypted.ok, true, JSON.stringify(encrypted));
  const envelopeText = encrypted.value?.envelope;
  assert.equal(typeof envelopeText, 'string');
  assert.ok(!envelopeText.includes('p7-secret-marker'), 'ciphertext must not leak plaintext');
  const envelope = JSON.parse(envelopeText);
  // Envelope v2 (collection-bound) is a distinct version domain from the
  // artifact package version (0.2.15): both are asserted independently.
  assert.equal(envelope.version, 2);
  assert.notEqual(String(envelope.version), ARTIFACT_VERSION);
  assert.equal(envelope.collection, 'jobs');

  const decrypted = await request({ op: 'decrypt', key: TEST_KEY, name: 'jobs', raw: envelopeText });
  assert.equal(decrypted.ok, true, JSON.stringify(decrypted));
  assert.deepEqual(decrypted.value?.items, items, 'authenticated decrypt must round-trip the exact items');
  assert.equal(decrypted.value?.legacy, false);

  // Legacy envelope v1 (pre-collection-binding) still decrypts under the
  // current artifact handshake: envelope versions are not artifact versions.
  const legacy = await request({
    op: 'decrypt', key: TEST_KEY, name: 'jobs', raw: legacyV1Envelope('jobs', JSON.stringify(items)),
  });
  assert.equal(legacy.ok, true, JSON.stringify(legacy));
  assert.equal(legacy.value?.legacy, true);
  assert.deepEqual(legacy.value?.items, items);
});

test('P7 state worker refuses a version-skewed handshake before any state operation (generated CJS)', async (t) => {
  // B side: the worker artifact was built from the previous release identity
  // (stale worker left behind after an upgrade); the parent stamps the
  // current identity.
  const workerPath = await buildArtifact(t, 'src/state-store-worker.mjs', 'state-store-worker.cjs', {
    version: STALE_VERSION,
  });
  const { worker, transcript, nextMessage } = driveStateWorker(t, workerPath, artifactHandshake());

  const ready = await nextMessage((message) => message?.type === 'ready', 'ready refusal');
  assert.equal(ready.ok, false, `skewed handshake must be refused: ${JSON.stringify(ready)}`);
  assert.equal(ready.error?.code, 'STATE_WORKER_FAILED');
  assert.equal(ready.error?.causeCode, 'STATE_WORKER_VERSION_MISMATCH');
  // Safe structured shape: no paths, no echoed versions, no key material.
  assert.deepEqual(Object.keys(ready).sort(), ['error', 'ok', 'type']);
  assert.deepEqual(Object.keys(ready.error).sort(), ['causeCode', 'code']);

  // Fail closed: an encrypt request after the refusal never completes.
  const before = transcript.length;
  worker.postMessage({
    id: 999,
    op: 'encrypt',
    key: TEST_KEY,
    name: 'jobs',
    updatedAt: '2026-01-01T00:00:00.000Z',
    items: [{ id: 'sched_1', secret: 'p7-secret-marker' }],
  });
  await delay(500);
  const after = transcript.slice(before);
  assert.ok(
    !after.some((message) => message?.ok === true),
    `a refused worker must never complete a state operation: ${JSON.stringify(after)}`,
  );

  const serialized = JSON.stringify(transcript);
  assert.ok(!serialized.includes(STATE_KEY_BASE64), 'refusal must not echo key material (base64)');
  assert.ok(!serialized.includes(TEST_KEY.toString('hex')), 'refusal must not echo key material (hex)');
  assert.ok(!serialized.includes('p7-secret-marker'), 'refusal must not echo plaintext secrets');
  assert.ok(!serialized.includes(workerPath), 'refusal must not echo artifact paths');
  assert.ok(!serialized.includes(STALE_VERSION), 'refusal must not echo version strings');
});

test('P7 state worker refuses stale-parent, foreign-family, and missing handshakes', async (t) => {
  const workerPath = await buildArtifact(t, 'src/state-store-worker.mjs', 'state-store-worker.cjs');
  const cases = [
    ['stale parent version', { artifactFamily: ARTIFACT_FAMILY, artifactVersion: STALE_VERSION }],
    ['foreign artifact family', { artifactFamily: FOREIGN_FAMILY, artifactVersion: ARTIFACT_VERSION }],
    ['missing handshake', undefined],
    ['empty handshake', {}],
  ];
  for (const [label, workerData] of cases) {
    await t.test(label, async (t2) => {
      const { nextMessage } = driveStateWorker(t2, workerPath, workerData);
      const ready = await nextMessage((message) => message?.type === 'ready', 'ready refusal');
      assert.equal(ready.ok, false, `${label} must be refused: ${JSON.stringify(ready)}`);
      assert.equal(ready.error?.code, 'STATE_WORKER_FAILED');
      assert.equal(ready.error?.causeCode, 'STATE_WORKER_VERSION_MISMATCH');
    });
  }
});

// ---------------------------------------------------------------------------
// P7.4: state store end-to-end A/B (matching restart vs skewed fail-closed)
// ---------------------------------------------------------------------------

test('P7 state store completes encrypt/decrypt restart with matching artifacts and fails closed with a skewed worker', async (t) => {
  // A side: the real source modules (matching artifact identity) complete a
  // write/read/restart round-trip with a v2 envelope.
  const dirA = await mkdtemp(path.join(os.tmpdir(), 'hermes-p7-state-match-'));
  t.after(() => rm(dirA, { recursive: true, force: true }));
  const optionsA = { dir: dirA, env: { HERMES_BROWSER_STATE_KEY: STATE_KEY_BASE64 } };
  const store = createStateStore(optionsA);
  t.after(() => store.close());
  await store.ready;
  const items = [{ id: 'sched_1', secret: 'p7-restart-marker' }];
  await store.jobs.write(items);
  assert.deepEqual(await store.jobs.read(), items);
  const raw = await readFile(path.join(dirA, 'jobs.json'), 'utf8');
  assert.ok(!raw.includes('p7-restart-marker'), 'persisted state must be encrypted');
  assert.ok(!raw.includes(STATE_KEY_BASE64), 'persisted state must not contain key material');
  const envelope = JSON.parse(raw);
  assert.equal(envelope.version, 2, 'new writes use the collection-bound v2 envelope');
  assert.notEqual(String(envelope.version), ARTIFACT_VERSION, 'envelope version domain differs from artifact version');
  await store.close();

  const restarted = createStateStore(optionsA);
  t.after(() => restarted.close());
  await restarted.ready;
  assert.deepEqual(await restarted.jobs.read(), items, 'restart must decrypt through the matching worker');
  await restarted.close();

  // B side: an identical parent copy whose adjacent worker is compiled from
  // the stale artifact identity. Only the worker's version differs.
  const skewDir = await mkdtemp(path.join(os.tmpdir(), 'hermes-p7-state-skew-'));
  t.after(() => rm(skewDir, { recursive: true, force: true }));
  await copyFile(path.join(root, 'src/state-store.mjs'), path.join(skewDir, 'state-store.mjs'));
  await copyFile(path.join(root, 'src/artifact-version.mjs'), path.join(skewDir, 'artifact-version.mjs'));
  await copyFile(path.join(root, 'src/windows-acl.mjs'), path.join(skewDir, 'windows-acl.mjs'));
  const workerSource = await readFile(path.join(root, 'src/state-store-worker.mjs'), 'utf8');
  const skewedWorkerSource = workerSource.replace(
    "from './artifact-version.mjs'",
    "from './artifact-version-skewed.mjs'",
  );
  assert.notEqual(skewedWorkerSource, workerSource, 'skew fixture must redirect the worker identity import');
  await writeFile(path.join(skewDir, 'state-store-worker.mjs'), skewedWorkerSource);
  await writeFile(
    path.join(skewDir, 'artifact-version-skewed.mjs'),
    await skewedArtifactSource({ version: STALE_VERSION }),
  );

  const stateDirB = path.join(skewDir, 'state');
  const skewModule = await import(pathToFileURL(path.join(skewDir, 'state-store.mjs')).href);
  const skewedStore = skewModule.createStateStore({
    dir: stateDirB,
    env: { HERMES_BROWSER_STATE_KEY: STATE_KEY_BASE64 },
  });
  t.after(() => skewedStore.close());
  await assert.rejects(skewedStore.ready, (error) => {
    assert.equal(error.code, 'STATE_WORKER_FAILED', 'skewed worker must fail closed with the allowlisted code');
    assert.equal(error.causeCode, 'STATE_WORKER_VERSION_MISMATCH', 'additive causeCode identifies the skew');
    assert.ok(!error.message.includes(stateDirB), 'error must not echo state paths');
    assert.ok(!error.message.includes(STATE_KEY_BASE64), 'error must not echo key material');
    assert.ok(!JSON.stringify(error).includes(stateDirB), 'error metadata must not echo state paths');
    return true;
  });
  // Fail closed before any state mutation: no collection file, no key file,
  // no lock left behind.
  const entries = await readdir(stateDirB);
  assert.ok(!entries.includes('jobs.json'), `no state may be written under skew: ${entries.join(', ')}`);
  assert.ok(!entries.includes('state.key'), `no key may be created under skew: ${entries.join(', ')}`);
  assert.ok(!entries.includes('state.lock'), `no lock may remain under skew: ${entries.join(', ')}`);

  // Control: the same parent copy with a MATCHING worker copy completes the
  // flow, isolating the worker artifact version as the only variable.
  const controlDir = await mkdtemp(path.join(os.tmpdir(), 'hermes-p7-state-control-'));
  t.after(() => rm(controlDir, { recursive: true, force: true }));
  await copyFile(path.join(root, 'src/state-store.mjs'), path.join(controlDir, 'state-store.mjs'));
  await copyFile(path.join(root, 'src/artifact-version.mjs'), path.join(controlDir, 'artifact-version.mjs'));
  await copyFile(path.join(root, 'src/windows-acl.mjs'), path.join(controlDir, 'windows-acl.mjs'));
  await copyFile(path.join(root, 'src/state-store-worker.mjs'), path.join(controlDir, 'state-store-worker.mjs'));
  const controlModule = await import(pathToFileURL(path.join(controlDir, 'state-store.mjs')).href);
  const controlStore = controlModule.createStateStore({
    dir: path.join(controlDir, 'state'),
    env: { HERMES_BROWSER_STATE_KEY: STATE_KEY_BASE64 },
  });
  t.after(() => controlStore.close());
  await controlStore.ready;
  await controlStore.jobs.write([{ id: 'sched_1' }]);
  assert.deepEqual(await controlStore.jobs.read(), [{ id: 'sched_1' }], 'matching control must complete the round-trip');
  await controlStore.close();
});

// ---------------------------------------------------------------------------
// P7.5/P7.6: visual worker workerData handshake, generated CJS artifacts
// ---------------------------------------------------------------------------

test('P7 visual worker accepts a matching handshake and compares real PNG bytes (generated CJS)', async (t) => {
  const workerPath = await buildArtifact(t, 'src/visual-diff-worker.mjs', 'visual-diff-worker.cjs');
  const { baselinePath, currentPath } = await writePngPair(t);
  const message = await runVisualWorker(t, workerPath, {
    baselinePath,
    currentPath,
    annotations: false,
    ...artifactHandshake(),
  });
  assert.equal(message.ok, true, JSON.stringify(message));
  assert.equal(message.result?.dimensionsChanged, false);
  assert.equal(message.result?.changed, 4, 'matching artifacts must complete a real PNG diff');
  assert.ok(message.result?.threadId > 0);
  // P7 follow-up: the worker stamps its own compiled-in artifact identity on
  // success messages so the parent can validate response identity.
  assert.equal(message.artifactFamily, ARTIFACT_FAMILY, 'success message must stamp the artifact family');
  assert.equal(message.artifactVersion, ARTIFACT_VERSION, 'success message must stamp the artifact version');
});

test('P7 visual worker refuses skewed handshakes before image comparison (generated CJS)', async (t) => {
  const { baselinePath, currentPath } = await writePngPair(t);
  const currentWorker = await buildArtifact(t, 'src/visual-diff-worker.mjs', 'visual-diff-worker.cjs');
  const staleWorker = await buildArtifact(t, 'src/visual-diff-worker.mjs', 'visual-diff-worker.cjs', {
    version: STALE_VERSION,
  });

  // B1: stale worker artifact, current parent handshake (old worker / new
  // parent direction).
  const stale = await runVisualWorker(t, staleWorker, {
    baselinePath, currentPath, annotations: false, ...artifactHandshake(),
  });
  assert.equal(stale.ok, false, `stale worker must be refused: ${JSON.stringify(stale)}`);
  assert.equal(stale.error?.code, 'VISUAL_WORKER_VERSION_MISMATCH');
  assert.ok(!('result' in stale), 'no comparison result may be produced under skew');
  // P7 follow-up: refusals stamp the worker's OWN compiled-in identity so the
  // parent can detect response-identity skew.
  assert.equal(stale.artifactFamily, ARTIFACT_FAMILY);
  assert.equal(stale.artifactVersion, STALE_VERSION, 'the stale worker stamps its own stale identity');

  // B2: current worker artifact, stale parent handshake (new worker / old
  // parent direction).
  const staleParent = await runVisualWorker(t, currentWorker, {
    baselinePath,
    currentPath,
    annotations: false,
    artifactFamily: ARTIFACT_FAMILY,
    artifactVersion: STALE_VERSION,
  });
  assert.equal(staleParent.ok, false, `stale parent must be refused: ${JSON.stringify(staleParent)}`);
  assert.equal(staleParent.error?.code, 'VISUAL_WORKER_VERSION_MISMATCH');
  assert.equal(staleParent.artifactVersion, ARTIFACT_VERSION, 'the current worker stamps its own identity');

  // B3: missing handshake fields fail closed (legacy parent direction).
  const missing = await runVisualWorker(t, currentWorker, { baselinePath, currentPath, annotations: false });
  assert.equal(missing.ok, false, `missing handshake must be refused: ${JSON.stringify(missing)}`);
  assert.equal(missing.error?.code, 'VISUAL_WORKER_VERSION_MISMATCH');
  assert.equal(missing.artifactFamily, ARTIFACT_FAMILY);
  assert.equal(missing.artifactVersion, ARTIFACT_VERSION);

  // Refusals never echo paths or key material. (The worker's own compiled-in
  // family/version stamp is intentional response identity, not an echo of
  // caller input.)
  for (const refusal of [stale, staleParent, missing]) {
    const serialized = JSON.stringify(refusal);
    assert.ok(!serialized.includes(baselinePath), 'refusal must not echo the baseline path');
    assert.ok(!serialized.includes(currentPath), 'refusal must not echo the current path');
    assert.ok(!serialized.includes(STATE_KEY_BASE64), 'refusal must not echo key material');
  }
});

test('P7 comparePngFiles rejects a skewed worker artifact and still diffs with a matching one', async (t) => {
  const { baselinePath, currentPath } = await writePngPair(t);
  const matchingWorker = await buildArtifact(t, 'src/visual-diff-worker.mjs', 'visual-diff-worker.cjs');
  const staleWorker = await buildArtifact(t, 'src/visual-diff-worker.mjs', 'visual-diff-worker-stale.cjs', {
    version: STALE_VERSION,
  });

  // A side: the real parent module with a matching generated worker.
  const result = await comparePngFiles({ baselinePath, currentPath, workerPath: matchingWorker });
  assert.equal(result.dimensionsChanged, false);
  assert.equal(result.changed, 4, 'matching artifacts must complete a real PNG diff');

  // B side: the same parent with a stale generated worker artifact.
  await assert.rejects(
    comparePngFiles({ baselinePath, currentPath, workerPath: staleWorker }),
    (error) => {
      assert.equal(error.code, 'VISUAL_WORKER_VERSION_MISMATCH');
      assert.ok(!error.message.includes(baselinePath), 'error must not echo the baseline path');
      assert.ok(!error.message.includes(currentPath), 'error must not echo the current path');
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// P7 follow-up: parent-side response identity validation (legacy workers)
// ---------------------------------------------------------------------------

test('P7 follow-up: legacy worker success with no identity is rejected; matching worker control completes the same diff', async (t) => {
  const legacyWorker = await buildSourceArtifact(t, LEGACY_VISUAL_WORKER_SOURCE, 'legacy-visual-diff-worker.cjs');
  const currentWorker = await buildArtifact(t, 'src/visual-diff-worker.mjs', 'visual-diff-worker.cjs');
  const { baselinePath, currentPath } = await writePngPair(t);

  // Sanity: the legacy fixture really compares and returns a normal ok:true
  // result with NO identity stamp (the pre-P7 message contract).
  const legacyMessage = await runVisualWorker(t, legacyWorker, {
    baselinePath, currentPath, annotations: false, ...artifactHandshake(),
  });
  assert.equal(legacyMessage.ok, true, 'legacy fixture must return a normal success');
  assert.equal(legacyMessage.result?.changed, 4, 'legacy fixture must really compare PNGs');
  assert.equal(legacyMessage.artifactFamily, undefined, 'legacy fixture must not stamp an artifact family');
  assert.equal(legacyMessage.artifactVersion, undefined, 'legacy fixture must not stamp an artifact version');

  // Skew direction 1 (old worker / new parent — replace-only-standalone): the
  // parent rejects the identity-less success BEFORE using any result.
  await assert.rejects(
    comparePngFiles({ baselinePath, currentPath, workerPath: legacyWorker }),
    (error) => {
      assert.equal(error.code, 'VISUAL_WORKER_VERSION_MISMATCH');
      assert.ok(!error.message.includes(baselinePath), 'error must not echo the baseline path');
      assert.ok(!error.message.includes(currentPath), 'error must not echo the current path');
      return true;
    },
  );

  // Matching-version control: the same parent with the current worker
  // completes the identical diff.
  const result = await comparePngFiles({ baselinePath, currentPath, workerPath: currentWorker });
  assert.equal(result.dimensionsChanged, false);
  assert.equal(result.changed, 4, 'matching worker must complete the same real PNG diff');
});

test('P7 follow-up: legacy worker error with no identity is rejected with VISUAL_WORKER_VERSION_MISMATCH', async (t) => {
  const legacyWorker = await buildSourceArtifact(t, LEGACY_VISUAL_WORKER_SOURCE, 'legacy-visual-diff-worker.cjs');
  const { baselinePath, currentPath } = await writeTruncatedCurrentPng(t);

  // The legacy worker fails after the parent's header fast path and posts its
  // own VISUAL_IMAGE_INVALID error with no identity stamp. Missing response
  // identity dominates: the untrusted worker code is not preserved.
  await assert.rejects(
    comparePngFiles({ baselinePath, currentPath, workerPath: legacyWorker }),
    (error) => {
      assert.equal(error.code, 'VISUAL_WORKER_VERSION_MISMATCH');
      return true;
    },
  );
});

test('P7 follow-up: comparePngFiles rejects a mismatched response identity on a normal success', async (t) => {
  const foreignWorker = await buildSourceArtifact(t, FOREIGN_IDENTITY_WORKER_SOURCE, 'foreign-visual-diff-worker.cjs');
  const { baselinePath, currentPath } = await writePngPair(t);

  // Sanity: the fixture returns a normal ok:true result stamped with a
  // foreign identity.
  const foreignMessage = await runVisualWorker(t, foreignWorker, {
    baselinePath, currentPath, annotations: false, ...artifactHandshake(),
  });
  assert.equal(foreignMessage.ok, true);
  assert.equal(foreignMessage.artifactFamily, FOREIGN_FAMILY);

  await assert.rejects(
    comparePngFiles({ baselinePath, currentPath, workerPath: foreignWorker }),
    (error) => {
      assert.equal(error.code, 'VISUAL_WORKER_VERSION_MISMATCH');
      return true;
    },
  );
});

test('P7 follow-up: comparePngFiles preserves a specific worker refusal code when the response identity matches', async (t) => {
  const currentWorker = await buildArtifact(t, 'src/visual-diff-worker.mjs', 'visual-diff-worker.cjs');
  const { baselinePath, currentPath } = await writeTruncatedCurrentPng(t);

  // The current worker fails the truncated PNG and stamps its matching
  // identity; the parent must preserve the worker's specific refusal code
  // rather than flattening it to VISUAL_WORKER_VERSION_MISMATCH.
  await assert.rejects(
    comparePngFiles({ baselinePath, currentPath, workerPath: currentWorker }),
    (error) => {
      assert.equal(error.code, 'VISUAL_IMAGE_INVALID');
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// P7.7/P7.8: full bundle end-to-end with generated CJS artifacts
// ---------------------------------------------------------------------------

test('P7 bundled server fails closed with a version-skewed adjacent state worker (generated CJS end-to-end)', { timeout: 240000 }, async (t) => {
  // A side: matching generated artifacts initialize and persist encrypted
  // state through the adjacent worker.
  const matchingDir = await buildBundleSet(t);
  const homeA = await mkdtemp(path.join(os.tmpdir(), 'hermes-p7-home-match-'));
  t.after(() => rm(homeA, { recursive: true, force: true }));
  const stateDirA = path.join(homeA, 'state');
  const portA = await freePort();
  const a = await spawnBundle(t, {
    bundlePath: path.join(matchingDir, 'standalone.cjs'), stateDir: stateDirA, homeDir: homeA, port: portA,
  });
  await waitForText(a.child.stderr, `127.0.0.1:${portA}`, a.child);
  const initA = await a.initialize();
  assert.equal(typeof initA.result?.protocolVersion, 'string',
    `matching artifacts must initialize: ${JSON.stringify(initA)}`);
  const created = await a.callTool('browser_schedule', {
    action: 'create',
    confirm: true,
    tab_id: 1,
    steps: [{ action: 'browser_snapshot', params: {} }],
    delay_ms: 86400000,
    name: 'p7-matching-marker',
  });
  assert.equal(created.job_id, 'sched_1', JSON.stringify(created));
  const rawA = await readFile(path.join(stateDirA, 'jobs.json'), 'utf8');
  assert.ok(!rawA.includes('p7-matching-marker'), 'matching artifacts must encrypt persisted state');
  assert.equal(JSON.parse(rawA).version, 2, 'matching artifacts must write the v2 envelope');
  await stopBundle(a.child);

  // B side: the identical bundle next to a stale (previous-version) state
  // worker — the mixed release directory P7 scenario.
  const skewedDir = await buildBundleSet(t, { stateSkew: { version: STALE_VERSION } });
  const homeB = await mkdtemp(path.join(os.tmpdir(), 'hermes-p7-home-skew-'));
  t.after(() => rm(homeB, { recursive: true, force: true }));
  const stateDirB = path.join(homeB, 'state');
  const portB = await freePort();
  const b = await spawnBundle(t, {
    bundlePath: path.join(skewedDir, 'standalone.cjs'), stateDir: stateDirB, homeDir: homeB, port: portB,
  });
  // Required state readiness fails before token/WebSocket/MCP startup. The
  // process must exit nonzero without announcing a listener; no initialize
  // request can succeed because the MCP transport is never connected.
  const outcome = await Promise.race([
    once(b.child, 'exit').then(([code, signal]) => ({ exited: true, code, signal })),
    delay(20000).then(() => ({ exited: false, code: null, signal: null })),
  ]);
  assert.equal(outcome.exited, true, `artifact skew must not leave a hanging server: ${b.stderr()}`);
  assert.equal(outcome.signal, null, b.stderr());
  assert.notEqual(outcome.code, 0, b.stderr());
  assert.match(b.stderr(), /STATE_WORKER_FAILED|artifact family\/version does not match/i,
    `expected a state worker handshake failure on stderr, got: ${b.stderr()}`);
  assert.equal(b.stderr().includes('bridge listening'), false,
    'failed required readiness must not announce a listening endpoint');

  // Fail closed before any state mutation. An absent state directory is also
  // a valid clean result; no jobs, key, or lock may remain in either case.
  const entries = await readdir(stateDirB).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  assert.ok(!entries.includes('jobs.json'), `no state may be written under skew: ${entries.join(', ')}`);
  assert.ok(!entries.includes('state.key'), `no key may be created under skew: ${entries.join(', ')}`);
  assert.ok(!entries.includes('state.lock'), `no lock may remain under skew: ${entries.join(', ')}`);
  assert.ok(!b.stderr().includes(STATE_KEY_BASE64), 'failure output must not leak key material');
  await stopBundle(b.child);
});

test('P7 bundled server rejects a version-skewed adjacent visual worker before comparison (generated CJS end-to-end)', { timeout: 240000 }, async (t) => {
  const skewedDir = await buildBundleSet(t, { visualSkew: { version: STALE_VERSION } });
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'hermes-p7-home-visual-'));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const { baselinePath, currentPath } = await writePngPair(t);
  const port = await freePort();
  const bundle = await spawnBundle(t, {
    bundlePath: path.join(skewedDir, 'standalone.cjs'),
    stateDir: path.join(homeDir, 'state'),
    homeDir,
    port,
  });
  await waitForText(bundle.child.stderr, `127.0.0.1:${port}`, bundle.child);

  // The state worker matches, so the server initializes; only the visual
  // worker is skewed.
  const initialized = await bundle.initialize();
  assert.equal(typeof initialized.result?.protocolVersion, 'string',
    `server must initialize when only the visual worker is skewed: ${JSON.stringify(initialized)}`);

  const diff = await bundle.call('tools/call', {
    name: 'browser_visual_diff',
    arguments: { baseline_path: baselinePath, current_path: currentPath, format: 'json' },
  });
  assert.equal(diff.result?.isError, true, `skewed visual worker must fail the comparison: ${JSON.stringify(diff)}`);
  assert.equal(diff.result?.structuredContent?.code, 'VISUAL_WORKER_VERSION_MISMATCH');
  const text = diff.result?.content?.[0]?.text ?? '';
  assert.ok(!text.includes(baselinePath), 'error must not echo the baseline path');
  assert.ok(!text.includes(currentPath), 'error must not echo the current path');
  await stopBundle(bundle.child);
});
