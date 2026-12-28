import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { build } from 'esbuild';
import { PNG } from 'pngjs';

import { artifactHandshake } from '../src/artifact-version.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverDir = path.join(root, 'server');
const CHECK_SCRIPT = path.join(root, 'scripts/check-standalone-bundle.mjs');

// Positional CLI contract of scripts/check-standalone-bundle.mjs: artifact paths in
// this order, each defaulting to the committed file under server/.
const ARTIFACT_ORDER = ['standalone.cjs', 'visual-diff-worker.cjs', 'state-store-worker.cjs'];
const artifactPath = (name) => path.join(serverDir, name);

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function runBundleCheck(paths) {
  return spawnSync(process.execPath, [CHECK_SCRIPT, ...paths], { cwd: root, encoding: 'utf8' });
}

// Derive the esbuild entry->outfile targets from the real npm build script so the
// freshness tests exercise exactly what `npm run build` produces.
function buildTargets() {
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const segments = pkg.scripts.build.split('&&').map((segment) => segment.trim()).filter(Boolean);
  const targets = [];
  for (const segment of segments) {
    const tokens = segment.split(/\s+/);
    if (tokens[0] !== 'esbuild') continue;
    const flag = (name) => tokens.find((token) => token.startsWith(`--${name}=`))?.slice(name.length + 3);
    targets.push({
      entryPoint: tokens[1],
      outfile: flag('outfile'),
      platform: flag('platform') ?? 'node',
      format: flag('format') ?? 'cjs',
      target: flag('target') ?? 'node20',
      bundle: tokens.includes('--bundle'),
    });
  }
  return targets;
}

// Build every npm-build artifact fresh with esbuild into an isolated temp dir.
async function freshArtifactPaths(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hermes-browser-fresh-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const paths = {};
  for (const target of buildTargets()) {
    const result = await build({
      absWorkingDir: root,
      bundle: target.bundle,
      platform: target.platform,
      format: target.format,
      target: target.target,
      write: false,
      logLevel: 'silent',
      entryPoints: [target.entryPoint],
      outfile: target.outfile,
    });
    const contents = result.outputFiles[0]?.contents;
    assert.ok(contents, `fresh build of ${target.entryPoint} produced no output`);
    const name = path.basename(target.outfile);
    const filePath = path.join(dir, name);
    await writeFile(filePath, contents);
    paths[name] = filePath;
  }
  return paths;
}

async function alteredCopy(t, sourcePath, name, marker) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hermes-browser-bundle-check-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = path.join(dir, name);
  const original = await readFile(sourcePath);
  await writeFile(target, Buffer.concat([original, Buffer.from(`\n/* ${marker} */\n`)]));
  return target;
}

test('REL-04 standalone visual worker artifact compares real PNG bytes', async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'hermes-browser-worker-'));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const baselinePath = path.join(tempDir, 'baseline.png');
  const currentPath = path.join(tempDir, 'current.png');
  const baseline = new PNG({ width: 2, height: 2 });
  const current = new PNG({ width: 2, height: 2 });
  baseline.data.fill(255);
  current.data.fill(0);
  current.data[3] = 255;
  current.data[7] = 255;
  current.data[11] = 255;
  current.data[15] = 255;
  await writeFile(baselinePath, PNG.sync.write(baseline));
  await writeFile(currentPath, PNG.sync.write(current));

  const message = await new Promise((resolve, reject) => {
    const worker = new Worker(path.join(root, 'server/visual-diff-worker.cjs'), {
      // P7: the parent bundle stamps the artifact family+version handshake.
      workerData: { baselinePath, currentPath, annotations: false, ...artifactHandshake() },
    });
    worker.once('message', resolve);
    worker.once('error', reject);
  });
  assert.equal(message.ok, true, JSON.stringify(message));
  assert.equal(message.result.changed, 4);
  assert.ok(message.result.threadId > 0);
});

test('P7 committed worker artifacts refuse a missing artifact handshake', async (t) => {
  // The committed generated workers must fail closed when the parent bundle
  // does not stamp the artifact family+version handshake (P7 skew guard).
  const stateWorker = new Worker(path.join(root, 'server/state-store-worker.cjs'), {
    name: 'p7-committed-state-probe',
    execArgv: [],
  });
  t.after(() => stateWorker.terminate());
  const stateReady = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for state worker ready')), 15000);
    stateWorker.once('message', (message) => { clearTimeout(timer); resolve(message); });
    stateWorker.once('error', (error) => { clearTimeout(timer); reject(error); });
  });
  assert.equal(stateReady?.type, 'ready');
  assert.equal(stateReady?.ok, false, `missing handshake must be refused: ${JSON.stringify(stateReady)}`);
  assert.equal(stateReady?.error?.code, 'STATE_WORKER_FAILED');
  assert.equal(stateReady?.error?.causeCode, 'STATE_WORKER_VERSION_MISMATCH');

  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'hermes-browser-worker-p7-'));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const baselinePath = path.join(tempDir, 'baseline.png');
  const currentPath = path.join(tempDir, 'current.png');
  const baseline = new PNG({ width: 2, height: 2 });
  const current = new PNG({ width: 2, height: 2 });
  baseline.data.fill(255);
  current.data.fill(0);
  current.data[3] = 255;
  current.data[7] = 255;
  current.data[11] = 255;
  current.data[15] = 255;
  await writeFile(baselinePath, PNG.sync.write(baseline));
  await writeFile(currentPath, PNG.sync.write(current));
  const visualMessage = await new Promise((resolve, reject) => {
    const worker = new Worker(path.join(root, 'server/visual-diff-worker.cjs'), {
      workerData: { baselinePath, currentPath, annotations: false },
    });
    const timer = setTimeout(() => reject(new Error('timed out waiting for visual worker message')), 15000);
    worker.once('message', (message) => { clearTimeout(timer); resolve(message); });
    worker.once('error', (error) => { clearTimeout(timer); reject(error); });
    t.after(() => worker.terminate());
  });
  assert.equal(visualMessage?.ok, false, `missing handshake must be refused: ${JSON.stringify(visualMessage)}`);
  assert.equal(visualMessage?.error?.code, 'VISUAL_WORKER_VERSION_MISMATCH');
  assert.ok(!('result' in visualMessage), 'no comparison may run without a valid handshake');
});

test('REL-04 standalone bundle check rejects a stale visual worker', async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'hermes-browser-worker-check-'));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const currentWorker = await readFile(path.join(root, 'server/visual-diff-worker.cjs'));
  const alteredPath = path.join(tempDir, 'altered-visual-diff-worker.cjs');
  await writeFile(alteredPath, Buffer.concat([currentWorker, Buffer.from('\n/* deliberate worker drift */\n')]));
  const result = spawnSync(process.execPath, [
    'scripts/check-standalone-bundle.mjs',
    path.join(root, 'server/standalone.cjs'),
    alteredPath,
  ], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
  assert.match(`${result.stdout}\n${result.stderr}`, /visual-diff-worker\.cjs is stale/i);
});

test('standalone bundle check rejects an artifact that differs from a fresh build', async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'hermes-browser-bundle-'));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const currentBundle = await readFile(path.join(root, 'server/standalone.cjs'));
  const alteredPath = path.join(tempDir, 'altered-standalone.cjs');
  await writeFile(alteredPath, Buffer.concat([currentBundle, Buffer.from('\n/* deliberate test drift */\n')]));

  const result = spawnSync(process.execPath, ['scripts/check-standalone-bundle.mjs', alteredPath], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
  assert.match(`${result.stdout}\n${result.stderr}`, /standalone\.cjs is stale/i);
});

test('REL-10 npm run build emits all three CJS artifacts adjacent to each other', async () => {
  const targets = buildTargets();
  const entryByOutfile = new Map(targets.map((target) => [target.outfile, target.entryPoint]));
  assert.equal(entryByOutfile.get('server/standalone.cjs'), 'server/server.mjs');
  assert.equal(entryByOutfile.get('server/visual-diff-worker.cjs'), 'src/visual-diff-worker.mjs');
  assert.equal(
    entryByOutfile.get('server/state-store-worker.cjs'),
    'src/state-store-worker.mjs',
    'npm run build must bundle src/state-store-worker.mjs to server/state-store-worker.cjs',
  );
  for (const name of ARTIFACT_ORDER) {
    const filePath = artifactPath(name);
    assert.ok(existsSync(filePath), `${name} must exist under server/ (run npm run build)`);
    const result = spawnSync(process.execPath, ['--check', filePath], { encoding: 'utf8' });
    assert.equal(result.status, 0, `${name} must be syntactically valid CJS: ${result.stderr}`);
  }
});

test('REL-10 npm run check syntax-checks the generated state-store worker and its source', async () => {
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const checked = [...pkg.scripts.check.matchAll(/node --check (\S+)/g)].map((match) => match[1]);
  for (const required of [
    'server/standalone.cjs',
    'server/visual-diff-worker.cjs',
    'server/state-store-worker.cjs',
    'src/visual-diff-worker.mjs',
    'src/state-store-worker.mjs',
  ]) {
    assert.ok(checked.includes(required), `npm run check must syntax-check ${required}`);
  }
  for (const required of ['server/state-store-worker.cjs', 'src/state-store-worker.mjs']) {
    const result = spawnSync(process.execPath, ['--check', path.join(root, required)], { encoding: 'utf8' });
    assert.equal(result.status, 0, `${required} failed node --check: ${result.stderr}`);
  }
});

test('MAIN-01 npm run check syntax-checks every top-level source module exactly once', async () => {
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const checkedEntries = [...pkg.scripts.check.matchAll(/node --check (\S+)/g)].map((match) => match[1]);
  const checked = new Set(checkedEntries);
  const sourceFiles = new Set();
  const missing = [];
  for (const directory of ['extension', 'scripts', 'server', 'src']) {
    const entries = await readdir(path.join(root, directory), { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !/\.(?:js|mjs)$/.test(entry.name)) continue;
      const relative = `${directory}/${entry.name}`;
      sourceFiles.add(relative);
      if (!checked.has(relative)) missing.push(relative);
    }
  }
  const duplicates = checkedEntries.filter((entry, index) => checkedEntries.indexOf(entry) !== index);
  const generatedArtifacts = new Set(ARTIFACT_ORDER.map((name) => `server/${name}`));
  const stale = [...checked].filter((entry) => !sourceFiles.has(entry) && !generatedArtifacts.has(entry));
  assert.deepEqual(missing, [], `npm run check must syntax-check every top-level source module; missing:\n${missing.join('\n')}`);
  assert.deepEqual(duplicates, [], `npm run check must not duplicate syntax entries:\n${duplicates.join('\n')}`);
  assert.deepEqual(stale, [], `npm run check must not retain stale syntax entries:\n${stale.join('\n')}`);
});

test('REL-04/REL-10 bundle check accepts all three artifacts when they match fresh esbuild output', async (t) => {
  const fresh = await freshArtifactPaths(t);
  const paths = ARTIFACT_ORDER.map((name) => fresh[name]);
  assert.ok(
    paths.every(Boolean),
    `npm run build must produce all three artifacts; missing: ${ARTIFACT_ORDER.filter((name) => !fresh[name]).join(', ')}`,
  );
  const result = runBundleCheck(paths);
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.status, 0, output);
  assert.match(output, /match fresh builds/i);
  for (const name of ARTIFACT_ORDER) assert.match(output, new RegExp(escapeRegExp(name), 'i'));
});

test('REL-04/REL-10 bundle check identifies each stale artifact among all three', async (t) => {
  const fresh = await freshArtifactPaths(t);
  assert.ok(ARTIFACT_ORDER.every((name) => fresh[name]), 'fresh builds must cover all three artifacts');

  for (const name of ARTIFACT_ORDER) {
    await t.test(`flags only ${name} when it alone is stale`, async (t2) => {
      const altered = await alteredCopy(t2, fresh[name], name, `deliberate ${name} drift`);
      const paths = ARTIFACT_ORDER.map((artifact) => (artifact === name ? altered : fresh[artifact]));
      const result = runBundleCheck(paths);
      const output = `${result.stdout}\n${result.stderr}`;
      assert.equal(result.status, 1, output);
      assert.match(output, new RegExp(`${escapeRegExp(name)} is stale`, 'i'));
      for (const other of ARTIFACT_ORDER) {
        if (other === name) continue;
        assert.doesNotMatch(output, new RegExp(`${escapeRegExp(other)} is stale`, 'i'));
      }
    });
  }

  await t.test('names every stale artifact when all three drift', async (t2) => {
    const paths = [];
    for (const name of ARTIFACT_ORDER) {
      paths.push(await alteredCopy(t2, fresh[name], name, `deliberate ${name} drift`));
    }
    const result = runBundleCheck(paths);
    const output = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.status, 1, output);
    for (const name of ARTIFACT_ORDER) {
      assert.match(output, new RegExp(`${escapeRegExp(name)} is stale`, 'i'));
    }
  });

  await t.test('reports a missing artifact by name', async (t2) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'hermes-browser-missing-'));
    t2.after(() => rm(dir, { recursive: true, force: true }));
    const paths = ARTIFACT_ORDER.map((name) => (name === 'state-store-worker.cjs'
      ? path.join(dir, 'state-store-worker.cjs')
      : fresh[name]));
    const result = runBundleCheck(paths);
    const output = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.status, 1, output);
    assert.match(output, /state-store-worker\.cjs is stale/i);
  });
});

test('REL-10 generated state-store worker performs authenticated encrypt/decrypt and structured failures', async (t) => {
  const workerPath = artifactPath('state-store-worker.cjs');
  assert.ok(existsSync(workerPath), 'server/state-store-worker.cjs must be generated by npm run build');

  const key = Buffer.alloc(32, 0x42);
  const wrongKey = Buffer.alloc(32, 0x24);
  const secretMarker = 'REL10-SECRET-MARKER-7f3a';
  const items = [{ id: 'sched_1', secret: secretMarker, nested: { value: 42 } }];
  // Only failure responses are checked for secret leakage: a successful decrypt
  // intentionally returns the plaintext items to the in-process caller.
  const failureTranscript = [];

  // P7: the parent bundle stamps the artifact family+version handshake via
  // workerData; the worker validates it before posting ready.
  const worker = new Worker(workerPath, {
    name: 'rel10-state-store-probe',
    execArgv: [],
    workerData: artifactHandshake(),
  });
  t.after(() => worker.terminate());
  assert.ok(worker.threadId > 0, 'state-store worker must run on a real worker thread');

  const nextMessage = (predicate, label) => new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      worker.off('message', onMessage);
      worker.off('error', onError);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timed out waiting for ${label}`));
    }, 15000);
    const onMessage = (message) => {
      if (message?.ok === false) failureTranscript.push(JSON.stringify(message));
      if (!predicate(message)) return;
      cleanup();
      resolve(message);
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    worker.on('message', onMessage);
    worker.once('error', onError);
  });

  const ready = await nextMessage((message) => message?.type === 'ready', 'worker ready');
  assert.equal(ready?.ok, true, `the P7 artifact handshake must complete: ${JSON.stringify(ready)}`);

  let sequence = 0;
  const request = async (payload) => {
    sequence += 1;
    const id = sequence;
    const response = nextMessage((message) => message?.id === id, `response ${id}`);
    worker.postMessage({ id, ...payload });
    return response;
  };

  const encrypted = await request({
    op: 'encrypt', key, name: 'jobs', updatedAt: '2026-01-01T00:00:00.000Z', items,
  });
  assert.equal(encrypted.ok, true, JSON.stringify(encrypted));
  const envelopeText = encrypted.value?.envelope;
  assert.equal(typeof envelopeText, 'string');
  assert.ok(!envelopeText.includes(secretMarker), 'ciphertext envelope must not leak plaintext');
  const envelope = JSON.parse(envelopeText);
  assert.equal(envelope.version, 2);
  assert.equal(envelope.algorithm, 'aes-256-gcm');
  assert.equal(envelope.collection, 'jobs');
  assert.equal(envelope.updatedAt, '2026-01-01T00:00:00.000Z');
  for (const field of ['iv', 'tag', 'data']) {
    assert.ok(Buffer.from(envelope[field], 'base64').length > 0, `envelope.${field} must be base64`);
  }
  assert.equal(Buffer.from(envelope.iv, 'base64').length, 12);
  assert.equal(Buffer.from(envelope.tag, 'base64').length, 16);

  const decrypted = await request({ op: 'decrypt', key, name: 'jobs', raw: envelopeText });
  assert.equal(decrypted.ok, true, JSON.stringify(decrypted));
  assert.deepEqual(decrypted.value?.items, items, 'authenticated decrypt must round-trip the exact items');

  const tamperWith = (field) => {
    const tampered = { ...envelope };
    const bytes = Buffer.from(tampered[field], 'base64');
    bytes[0] ^= 0xff;
    tampered[field] = bytes.toString('base64');
    return JSON.stringify(tampered);
  };

  const tamperedData = await request({ op: 'decrypt', key, name: 'jobs', raw: tamperWith('data') });
  assert.equal(tamperedData.ok, false);
  assert.equal(tamperedData.error?.code, 'STATE_DECRYPT_FAILED');

  const tamperedTag = await request({ op: 'decrypt', key, name: 'jobs', raw: tamperWith('tag') });
  assert.equal(tamperedTag.ok, false);
  assert.equal(tamperedTag.error?.code, 'STATE_DECRYPT_FAILED');

  const wrongKeyResult = await request({ op: 'decrypt', key: wrongKey, name: 'jobs', raw: envelopeText });
  assert.equal(wrongKeyResult.ok, false);
  assert.equal(wrongKeyResult.error?.code, 'STATE_DECRYPT_FAILED', 'wrong keys and tampering stay indistinguishable');

  const malformed = await request({ op: 'decrypt', key, name: 'jobs', raw: 'this is not json {' });
  assert.equal(malformed.ok, false);
  assert.equal(malformed.error?.code, 'STATE_MALFORMED_JSON');

  const malformedShape = await request({ op: 'decrypt', key, name: 'jobs', raw: '[1,2,3]' });
  assert.equal(malformedShape.ok, false);
  assert.equal(malformedShape.error?.code, 'STATE_MALFORMED_JSON');

  const unsupported = await request({
    op: 'decrypt', key, name: 'jobs', raw: JSON.stringify({ ...envelope, version: 99 }),
  });
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.error?.code, 'STATE_UNSUPPORTED_VERSION');
  assert.equal(unsupported.error?.version, 99);

  const nonArray = await request({
    op: 'encrypt', key, name: 'jobs', updatedAt: '2026-01-01T00:00:00.000Z', items: { not: 'an array' },
  });
  assert.equal(nonArray.ok, true, JSON.stringify(nonArray));
  const nonArrayResult = await request({ op: 'decrypt', key, name: 'jobs', raw: nonArray.value.envelope });
  assert.equal(nonArrayResult.ok, false);
  assert.equal(nonArrayResult.error?.code, 'STATE_NON_ARRAY_PLAINTEXT');

  const shortKey = await request({
    op: 'encrypt', key: Buffer.alloc(16), name: 'jobs', updatedAt: '2026-01-01T00:00:00.000Z', items,
  });
  assert.equal(shortKey.ok, false);
  assert.equal(shortKey.error?.code, 'STATE_WRITE_FAILED');

  const unknownOp = await request({ op: 'noop', key, name: 'jobs' });
  assert.equal(unknownOp.ok, false);
  assert.equal(unknownOp.error?.code, 'STATE_WORKER_FAILED');

  assert.ok(failureTranscript.length >= 8, `expected structured failures, got ${failureTranscript.length}`);
  for (const failure of failureTranscript) {
    const parsed = JSON.parse(failure);
    assert.deepEqual(Object.keys(parsed).sort(), ['error', 'id', 'ok'], `failure must be structured: ${failure}`);
    assert.ok(Object.keys(parsed.error).every((key2) => ['code', 'version'].includes(key2)),
      `failure error must only carry code/version: ${failure}`);
  }
  const failureOutput = failureTranscript.join('\n');
  assert.ok(!failureOutput.includes(secretMarker), 'failure output must never contain plaintext secrets');
  assert.ok(!failureOutput.includes(key.toString('base64')), 'failure output must never contain key material (base64)');
  assert.ok(!failureOutput.includes(key.toString('hex')), 'failure output must never contain key material (hex)');
  assert.ok(!failureOutput.includes(wrongKey.toString('base64')), 'failure output must never echo a wrong key');
  assert.ok(!envelopeText.includes(key.toString('base64')), 'ciphertext envelope must not contain key material');
});

// --- REL-04/REL-10: prove the CJS worker fallback inside the real bundled entry point ---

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

async function spawnBundle(t, { bundlePath, stateDir, homeDir, port, cwd = root }) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('HERMES_BROWSER_')) delete env[key];
  }
  delete env.CHROME_EXTRA_ARGS;
  delete env.REA_CLI;
  Object.assign(env, {
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    HERMES_BROWSER_PORT: String(port),
    HERMES_BROWSER_EXTENSION_ID: 'fljmlgmegdhccacggimenpjgpghifmoh',
    HERMES_BROWSER_TOKEN: 'a'.repeat(64),
    HERMES_BROWSER_STATE_DIR: stateDir,
    HERMES_BROWSER_STATE_KEY: Buffer.alloc(32, 0x42).toString('base64'),
    HERMES_BROWSER_AUDIT_DIR: path.join(homeDir, 'audit'),
  });
  const child = spawn(process.execPath, [bundlePath], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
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
      clientInfo: { name: 'standalone-bundle-test', version: '1' },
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

test('REL-04/REL-10 bundled server uses the adjacent CJS workers for visual diff and state round-trips', { timeout: 180000 }, async (t) => {
  for (const name of ARTIFACT_ORDER) {
    assert.ok(existsSync(artifactPath(name)), `${name} must exist under server/ (run npm run build)`);
  }
  const isolated = await mkdtemp(path.join(os.tmpdir(), 'hermes-browser-isolated-'));
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'hermes-browser-home-'));
  t.after(() => rm(isolated, { recursive: true, force: true }));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  // The isolated directory holds ONLY the three generated artifacts: no source
  // .mjs workers exist there, so any worker the bundle starts must come from the
  // CJS fallback next to the bundle itself.
  for (const name of ARTIFACT_ORDER) {
    await copyFile(artifactPath(name), path.join(isolated, name));
  }
  const stateDir = path.join(homeDir, 'state');
  const marker = 'REL10-ROUNDTRIP-MARKER-9c21';

  const baseline = new PNG({ width: 2, height: 2 });
  const current = new PNG({ width: 2, height: 2 });
  baseline.data.fill(255);
  current.data.fill(0);
  current.data[3] = 255;
  current.data[7] = 255;
  current.data[11] = 255;
  current.data[15] = 255;
  const baselinePath = path.join(isolated, 'baseline.png');
  const currentPath = path.join(isolated, 'current.png');
  await writeFile(baselinePath, PNG.sync.write(baseline));
  await writeFile(currentPath, PNG.sync.write(current));

  // First run: visual-diff worker + state-store encrypt through the bundle.
  const firstPort = await freePort();
  const first = await spawnBundle(t, {
    bundlePath: path.join(isolated, 'standalone.cjs'), stateDir, homeDir, port: firstPort,
  });
  await waitForText(first.child.stderr, `127.0.0.1:${firstPort}`, first.child);
  const initialized = await first.initialize();
  assert.equal(typeof initialized.result?.protocolVersion, 'string',
    `bundled server must finish tools.ready (state worker startup): ${JSON.stringify(initialized)}`);

  const diff = await first.callTool('browser_visual_diff', {
    baseline_path: baselinePath, current_path: currentPath, format: 'json',
  });
  assert.equal(diff.status, 'different', JSON.stringify(diff));
  assert.equal(diff.changed_pixels, 4, JSON.stringify(diff));
  assert.deepEqual(diff.dimensions, { width: 2, height: 2 });

  const created = await first.callTool('browser_schedule', {
    action: 'create',
    confirm: true,
    tab_id: 1,
    steps: [{ action: 'browser_snapshot', params: {} }],
    delay_ms: 86400000,
    name: marker,
  });
  assert.equal(created.job_id, 'sched_1', JSON.stringify(created));
  assert.equal(created.status, 'scheduled');

  const jobsFile = path.join(stateDir, 'jobs.json');
  const rawJobs = await readFile(jobsFile, 'utf8');
  assert.ok(rawJobs.length > 0);
  assert.ok(!rawJobs.includes(marker), 'persisted state must be encrypted, not plaintext');
  assert.ok(!rawJobs.includes(Buffer.alloc(32, 0x42).toString('base64')), 'persisted state must not contain key material');
  const envelope = JSON.parse(rawJobs);
  assert.equal(envelope.algorithm, 'aes-256-gcm');
  assert.equal(envelope.version, 2);
  assert.equal(envelope.collection, 'jobs');

  const beforeRestart = await first.callTool('browser_schedule', { action: 'status', job_id: 'sched_1' });
  assert.equal(beforeRestart.name, marker);
  assert.equal(beforeRestart.status, 'scheduled');
  assert.ok(!first.stderr().includes(Buffer.alloc(32, 0x42).toString('base64')), 'server logs must not leak key material');
  await stopBundle(first.child);

  // Second run against the same state directory: startup restore must decrypt
  // through the adjacent CJS state-store worker.
  const secondPort = await freePort();
  const second = await spawnBundle(t, {
    bundlePath: path.join(isolated, 'standalone.cjs'), stateDir, homeDir, port: secondPort,
  });
  await waitForText(second.child.stderr, `127.0.0.1:${secondPort}`, second.child);
  const reinitialized = await second.initialize();
  assert.equal(typeof reinitialized.result?.protocolVersion, 'string',
    `restart must initialize cleanly: ${JSON.stringify(reinitialized)}`);
  const afterRestart = await second.callTool('browser_schedule', { action: 'status', job_id: 'sched_1' });
  assert.equal(afterRestart.name, marker, `decrypt round-trip lost the job: ${JSON.stringify(afterRestart)}`);
  assert.equal(afterRestart.status, 'paused', 'restored jobs resume as paused (SEC-03)');
  await stopBundle(second.child);
});

test('REL-10 bundled server fails closed when the adjacent CJS state worker is missing', { timeout: 120000 }, async (t) => {
  assert.ok(existsSync(artifactPath('standalone.cjs')), 'server/standalone.cjs must exist (run npm run build)');
  const isolated = await mkdtemp(path.join(os.tmpdir(), 'hermes-browser-isolated-neg-'));
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'hermes-browser-home-neg-'));
  t.after(() => rm(isolated, { recursive: true, force: true }));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  // Deliberately copy ONLY the bundle: no worker siblings.
  await copyFile(artifactPath('standalone.cjs'), path.join(isolated, 'standalone.cjs'));

  const port = await freePort();
  const stateDir = path.join(homeDir, 'state');
  const bundle = await spawnBundle(t, {
    bundlePath: path.join(isolated, 'standalone.cjs'),
    stateDir,
    homeDir,
    port,
  });

  // Missing required state readiness exits before token/WebSocket/MCP startup.
  // No listening announcement or initialize result is permitted.
  const outcome = await Promise.race([
    once(bundle.child, 'exit').then(([code, signal]) => ({ exited: true, code, signal })),
    new Promise((resolve) => setTimeout(() => resolve({ exited: false, code: null, signal: null }), 20000)),
  ]);
  assert.equal(outcome.exited, true, `missing worker must not leave a hanging server: ${bundle.stderr()}`);
  assert.equal(outcome.signal, null, bundle.stderr());
  assert.notEqual(outcome.code, 0, bundle.stderr());
  assert.match(bundle.stderr(), /state worker is unavailable/i, bundle.stderr());
  assert.equal(bundle.stderr().includes('bridge listening'), false,
    'failed required readiness must not announce a listening endpoint');

  const entries = await readdir(stateDir).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  assert.ok(!entries.includes('jobs.json'), `no jobs may be written without the worker: ${entries.join(', ')}`);
  assert.ok(!entries.includes('state.key'), `no key may be created without the worker: ${entries.join(', ')}`);
  assert.ok(!entries.includes('state.lock'), `no lock may remain without the worker: ${entries.join(', ')}`);
  assert.ok(!bundle.stderr().includes(Buffer.alloc(32, 0x42).toString('base64')), 'failure output must not leak key material');
});

test('REL-14 generated standalone starts from a foreign cwd with its actual port and artifact resources', { timeout: 120000 }, async (t) => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'hermes-browser-foreign-home-'));
  const foreignCwd = await mkdtemp(path.join(os.tmpdir(), 'hermes-browser-foreign-cwd-'));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  t.after(() => rm(foreignCwd, { recursive: true, force: true }));
  const bundle = await spawnBundle(t, {
    bundlePath: artifactPath('standalone.cjs'),
    stateDir: path.join(homeDir, 'state'),
    homeDir,
    port: 0,
    cwd: foreignCwd,
  });
  await waitForText(bundle.child.stderr, 'bridge listening on 127.0.0.1:', bundle.child);
  const endpoint = bundle.stderr().match(/bridge listening on 127\.0\.0\.1:(\d+)/);
  assert.ok(endpoint, `actual ephemeral endpoint was not reported: ${bundle.stderr()}`);
  const actualPort = Number(endpoint[1]);
  assert.ok(Number.isInteger(actualPort) && actualPort > 0 && actualPort <= 65535, `invalid actual port ${endpoint[1]}`);

  const initialized = await bundle.initialize();
  assert.equal(typeof initialized.result?.protocolVersion, 'string', `foreign-cwd initialization failed: ${JSON.stringify(initialized)}`);
  const status = await bundle.callTool('browser_setup', { action: 'status' });
  assert.equal(status.bridge.port, actualPort, 'setup status must report the actual bound port, not requested port 0');
  assert.equal(status.extension.suggestedPath, path.join(root, 'extension'), 'extension resources must resolve from the artifact, not foreign cwd');
  assert.equal(status.artifacts.ok, true, `fresh synthetic artifact registry should be healthy: ${JSON.stringify(status.artifacts)}`);
  assert.equal(bundle.stderr().includes('a'.repeat(64)), false, 'pairing token leaked into server logs');
  await stopBundle(bundle.child);
});
