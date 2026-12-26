// USER-RATIFIED prudent capture artifact registry — capture-case integration.
//
// Pins the ratified capture-only registration behavior:
//   - AFTER the successful finalDir rename, captureCase takes a NEW post-rename
//     inventory of EVERY file (including manifest.json) and registers exact
//     relative files + root identity (dev/ino, preferred sha256) through the
//     registry's serialized read-modify-write queue;
//   - the existing capture manifest is NOT altered;
//   - temporary paths and pre-rename inventories are never committed;
//   - existing captures are not backfilled;
//   - a crash/registration failure after commit returns additive
//     retention_registered:false, retains the artifact (never rolls back by
//     deleting it), and surfaces a warning.
//
// All fixtures are synthetic (temp dirs, fake broker, mock/real registry).

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { captureCase } from '../src/capture-case.mjs';
import { createArtifactRegistry } from '../src/artifact-registry.mjs';
import { createStateStore } from '../src/state-store.mjs';

const TEST_KEY = Buffer.alloc(32, 0x42).toString('base64');

function fakeBroker() {
  return {
    calls: [],
    async request(method, params = {}) {
      this.calls.push({ method, params });
      if (method === 'browser.tabs') return [{ id: 7, title: 'T', url: 'https://example.test/', selected: true, active: true, controllable: true }];
      if (method === 'browser.network.list') return [];
      if (method === 'browser.console') return [];
      if (method === 'browser.snapshot') return { text: 'dom', title: 'T', url: 'https://example.test/' };
      return {};
    },
  };
}

// Only network + console are enabled so the bundle has a few real files plus
// manifest.json, without needing DOM/script/screenshot broker behavior.
const MINIMAL_INCLUDES = { network: true, console: true, dom: false, frames: false, scripts: false, screenshots: false };

function mockRegistry(behavior = {}) {
  const calls = [];
  return {
    calls,
    async registerCapture(input) {
      calls.push(input);
      if (behavior.throw) throw new Error('simulated registration crash');
      if (behavior.reject) return { ok: false, code: 'ARTIFACT_REGISTRY_BOUNDS_EXCEEDED', reason: 'records' };
      return {
        ok: true,
        record: { schema: 'hermes-browser-artifact/1', kind: 'capture', status: 'committed', ...input },
      };
    },
  };
}

async function fixture(t) {
  const base = await mkdtemp(path.join(tmpdir(), 'hermes-capture-registry-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  return base;
}

async function runCapture(base, registry, options = {}) {
  return captureCase({
    broker: fakeBroker(),
    outputDir: path.join(base, options.dirName ?? 'case'),
    roots: [base],
    cwd: base,
    artifactRegistry: registry,
    options: {
      includes: MINIMAL_INCLUDES,
      // Distinct caseId per capture: the default is a millisecond timestamp,
      // which concurrent captures would collide on (the registry then correctly
      // rejects the duplicate id, fail-closed).
      caseId: options.dirName ?? 'case',
      ...(options.captureOptions ?? {}),
    },
  });
}

test('CAPTURE-REGISTRY: registers a NEW post-rename inventory of every file including manifest.json', async (t) => {
  const base = await fixture(t);
  const registry = mockRegistry();
  const result = await runCapture(base, registry);

  assert.equal(result.retention_registered, true, 'registration succeeded');
  assert.equal(registry.calls.length, 1, 'exactly one registration for this capture');

  const input = registry.calls[0];
  assert.equal(input.id, result.caseId, 'the record id is the capture caseId');
  assert.equal(input.root.path, result.caseDir, 'the root is the post-rename finalDir');
  assert.ok(Number.isFinite(Date.parse(input.committedAt)), 'committedAt is a valid ISO timestamp');

  // Root identity matches the real finalDir.
  const rootInfo = await lstat(result.caseDir);
  assert.equal(input.root.dev, rootInfo.dev);
  assert.equal(input.root.ino, rootInfo.ino);

  // The registered inventory is a POST-rename inventory of EVERY file,
  // including manifest.json (which the pre-rename manifest.files omits).
  const registeredPaths = input.files.map((file) => file.path).sort();
  assert.ok(registeredPaths.includes('manifest.json'), `manifest.json is registered: ${registeredPaths}`);
  assert.ok(registeredPaths.includes('network.json'), `network.json is registered: ${registeredPaths}`);
  assert.ok(registeredPaths.includes('network.har'), `network.har is registered: ${registeredPaths}`);
  assert.ok(registeredPaths.includes('console.json'), `console.json is registered: ${registeredPaths}`);

  // Every registered file carries exact identity + preferred sha256 + size,
  // and matches the real file on disk.
  for (const file of input.files) {
    assert.ok(!path.isAbsolute(file.path), 'registered paths are relative');
    assert.ok(Number.isInteger(file.dev) && Number.isInteger(file.ino) && file.ino > 0, `identity recorded for ${file.path}`);
    assert.match(file.sha256, /^[0-9a-f]{64}$/, `sha256 recorded for ${file.path}`);
    assert.ok(Number.isInteger(file.size) && file.size >= 0, `size recorded for ${file.path}`);
    const info = await lstat(path.join(result.caseDir, file.path));
    assert.equal(info.dev, file.dev, `dev matches disk for ${file.path}`);
    assert.equal(info.ino, file.ino, `ino matches disk for ${file.path}`);
    assert.equal(info.size, file.size, `size matches disk for ${file.path}`);
  }

  // Temporary paths are never committed.
  assert.ok(registeredPaths.every((p) => !p.includes('.tmp-')), 'no temporary paths are registered');
});

test('CAPTURE-REGISTRY: the registered inventory differs from the pre-rename manifest.files (which omits manifest.json)', async (t) => {
  const base = await fixture(t);
  const registry = mockRegistry();
  const result = await runCapture(base, registry);

  // The existing capture manifest is NOT altered and still carries the
  // pre-rename inventory (which does not include manifest.json itself).
  const manifestOnDisk = JSON.parse(await readFile(path.join(result.caseDir, 'manifest.json'), 'utf8'));
  assert.equal(manifestOnDisk.schema, 'hermes-browser-capture/1');
  assert.deepEqual(manifestOnDisk.files, result.manifest.files, 'the capture manifest is unchanged');
  assert.ok(!manifestOnDisk.files.some((file) => file.path === 'manifest.json'), 'pre-rename manifest.files omits manifest.json');

  // But the REGISTRY inventory is post-rename and DOES include manifest.json.
  const registeredPaths = registry.calls[0].files.map((file) => file.path);
  assert.ok(registeredPaths.includes('manifest.json'), 'the registry inventory includes manifest.json');
  assert.ok(registeredPaths.length > manifestOnDisk.files.length, 'post-rename inventory is a superset (adds manifest.json)');
});

test('CAPTURE-REGISTRY: end-to-end through a real encrypted registry', async (t) => {
  const base = await fixture(t);
  const stateDir = path.join(base, 'state');
  const store = createStateStore({ dir: stateDir, env: { HERMES_BROWSER_STATE_KEY: TEST_KEY } });
  t.after(() => store.close().catch(() => {}));
  await store.ready;
  const registry = createArtifactRegistry({ collection: store.artifacts });
  await registry.ready;

  const result = await runCapture(base, registry);
  assert.equal(result.retention_registered, true);

  const gate = await registry.retentionGate();
  assert.equal(gate.ok, true);
  assert.equal(gate.records.length, 1, 'exactly one committed record');
  const record = gate.records[0];
  assert.equal(record.id, result.caseId);
  assert.equal(record.kind, 'capture');
  assert.equal(record.status, 'committed');
  assert.equal(record.root.path, result.caseDir);
  assert.ok(record.files.some((file) => file.path === 'manifest.json'));

  // The encrypted artifacts.json does not leak plaintext paths/ids.
  const raw = await readFile(path.join(stateDir, 'artifacts.json'), 'utf8');
  assert.doesNotMatch(raw, /manifest\.json/);
  assert.doesNotMatch(raw, new RegExp(result.caseId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('CAPTURE-REGISTRY: a registration crash after commit returns retention_registered:false and retains the artifact', async (t) => {
  const base = await fixture(t);
  const registry = mockRegistry({ throw: true });
  const result = await runCapture(base, registry);

  assert.equal(result.retention_registered, false, 'additive retention_registered:false on crash');
  assert.equal(result.status, 'complete', 'the capture itself still succeeded');
  assert.ok(existsSync(result.caseDir), 'the committed artifact is retained (never rolled back)');
  assert.ok(existsSync(path.join(result.caseDir, 'manifest.json')), 'manifest.json survives');
  assert.ok(existsSync(path.join(result.caseDir, 'network.json')), 'captured files survive');
  assert.ok(result.warnings.some((warning) => /retention registration/i.test(warning)), 'a warning surfaces the degraded registration');
});

test('CAPTURE-REGISTRY: a bounds-declined registration returns retention_registered:false and retains the artifact', async (t) => {
  const base = await fixture(t);
  const registry = mockRegistry({ reject: true });
  const result = await runCapture(base, registry);

  assert.equal(result.retention_registered, false);
  assert.ok(existsSync(result.caseDir), 'the committed artifact is retained (no eviction/rollback)');
  assert.ok(result.warnings.some((warning) => /retention registration/i.test(warning)));
});

test('CAPTURE-REGISTRY: without a registry the result is additive retention_registered:false and unchanged otherwise', async (t) => {
  const base = await fixture(t);
  const result = await runCapture(base, null);
  assert.equal(result.retention_registered, false, 'no registry means not registered');
  assert.equal(result.status, 'complete');
  assert.ok(existsSync(path.join(result.caseDir, 'manifest.json')));
});

test('CAPTURE-REGISTRY: existing captures are not backfilled', async (t) => {
  const base = await fixture(t);
  // A pre-existing capture directory that predates the registry.
  const existingDir = path.join(base, 'existing-case');
  await mkdir(existingDir, { recursive: true });
  await writeFile(path.join(existingDir, 'manifest.json'), '{"schema":"hermes-browser-capture/1"}\n');

  const registry = mockRegistry();
  const result = await runCapture(base, registry, { dirName: 'new-case' });
  assert.equal(result.retention_registered, true);
  assert.equal(registry.calls.length, 1, 'only the new capture is registered');
  assert.equal(registry.calls[0].root.path, path.join(base, 'new-case'));
  assert.ok(!registry.calls.some((call) => call.root.path === existingDir), 'the pre-existing capture is not backfilled');
});

test('CAPTURE-REGISTRY: concurrent captures each register exactly once through the serialized queue', async (t) => {
  const base = await fixture(t);
  const stateDir = path.join(base, 'state');
  const store = createStateStore({ dir: stateDir, env: { HERMES_BROWSER_STATE_KEY: TEST_KEY } });
  t.after(() => store.close().catch(() => {}));
  await store.ready;
  const registry = createArtifactRegistry({ collection: store.artifacts });
  await registry.ready;

  const total = 8;
  const results = await Promise.all(
    Array.from({ length: total }, (_, index) => runCapture(base, registry, { dirName: `case-${index}` })),
  );
  assert.ok(results.every((result) => result.retention_registered === true), 'all captures registered');

  const gate = await registry.retentionGate();
  assert.equal(gate.ok, true);
  assert.equal(gate.records.length, total, `all ${total} concurrent captures are registered (none lost)`);
  const ids = new Set(gate.records.map((record) => record.id));
  assert.equal(ids.size, total, 'all caseIds are distinct');
});
