// Follow-up turn 2 — GLOBAL bounds latch + empty-record pruning + confirmed recovery.
//
// Ratified change: ANY records/files/JSON bounds overflow must GLOBALLY disable
// artifact-registry retention AND reject new registrations until explicit
// confirmed recovery — not merely disable the overflowed artifact.
//   - Automatic pruning removes ONLY records whose every file has confirmed
//     removal or ENOENT; live provenance and parent roots are never pruned.
//   - An explicit recover/prune API requiring confirm:true prunes only empty
//     records and re-evaluates capacity; if live records still exceed bounds,
//     the global latch stays engaged.
//   - Post-side-effect overflow stays committed with retention_registered:false,
//     degraded health, and the artifact retained.
//
// Tests inject small `bounds` (default = ratified constants) so latch/recovery
// behavior is fast and deterministic — same injectable-testability pattern as
// `now`/`uid`. All fixtures synthetic.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  createArtifactRegistry,
  checkRegistrationBounds,
  ARTIFACT_SCHEMA,
} from '../src/artifact-registry.mjs';
import { applyArtifactRegistryRetention } from '../src/retention.mjs';
import { captureCase } from '../src/capture-case.mjs';
import { createStateStore } from '../src/state-store.mjs';

const TEST_KEY = Buffer.alloc(32, 0x42).toString('base64');

function fakeBroker() {
  return {
    async request(method) {
      if (method === 'browser.tabs') return [{ id: 7, selected: true, active: true, controllable: true }];
      if (method === 'browser.network.list') return [];
      if (method === 'browser.console') return [];
      if (method === 'browser.snapshot') return { text: 'dom', title: 'T', url: 'https://example.test/' };
      return {};
    },
  };
}

const MINIMAL_INCLUDES = { network: true, console: true, dom: false, frames: false, scripts: false, screenshots: false };

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2025-06-01T12:00:00.000Z');
const NOW_ISO = new Date(NOW).toISOString();

// Small injected bounds for fast, deterministic latch/recovery tests.
const SMALL = { maxRecords: 2, maxFilesTotal: 100, maxJsonBytes: 1024 * 1024 };

function validFile(overrides = {}) {
  return { path: 'manifest.json', dev: 1, ino: 101, sha256: 'a'.repeat(64), size: 123, ...overrides };
}

function validRecord(overrides = {}) {
  return {
    schema: ARTIFACT_SCHEMA,
    id: 'case-1',
    kind: 'capture',
    status: 'committed',
    committedAt: NOW_ISO,
    root: { path: '/tmp/case-1', dev: 1, ino: 100 },
    files: [validFile()],
    ...overrides,
  };
}

function registrationInput(overrides = {}) {
  return {
    id: 'case-1',
    root: { path: '/tmp/case-1', dev: 1, ino: 100 },
    files: [validFile()],
    committedAt: NOW_ISO,
    ...overrides,
  };
}

function syntheticCollection(initial = []) {
  const state = { items: JSON.parse(JSON.stringify(initial)), writes: 0 };
  return {
    state,
    async read() { return JSON.parse(JSON.stringify(state.items)); },
    async write(items) { state.writes += 1; state.items = JSON.parse(JSON.stringify(items)); return items; },
    async recover() { state.items = []; return []; },
  };
}

// Build `empty` zero-file records and `live` one-file records, each with a
// unique root path (so the cross-record duplicate-file check never fires).
function makeRecords({ empty = 0, live = 0, startIno = 1 } = {}) {
  const records = [];
  let ino = startIno;
  for (let index = 0; index < empty; index += 1) {
    records.push(validRecord({ id: `empty-${index}`, root: { path: `/tmp/empty-${index}`, dev: 1, ino: ino++ }, files: [] }));
  }
  for (let index = 0; index < live; index += 1) {
    records.push(validRecord({ id: `live-${index}`, root: { path: `/tmp/live-${index}`, dev: 1, ino: ino++ }, files: [validFile({ ino: ino++ })] }));
  }
  return records;
}

async function makeRegistry(records, bounds = SMALL) {
  const collection = syntheticCollection(records);
  const registry = createArtifactRegistry({ collection, now: () => new Date(NOW), bounds });
  await registry.ready;
  return { collection, registry };
}

// ---------------------------------------------------------------------------
// Global latch on overflow
// ---------------------------------------------------------------------------

test('BOUNDS-LATCH: overflow GLOBALLY disables retention and rejects registrations until recovery', async (t) => {
  const { registry } = await makeRegistry([]);
  // Fill to the exact cap (2) — allowed, not yet latched.
  assert.equal((await registry.registerCapture(registrationInput({ id: 'a', root: { path: '/tmp/a', dev: 1, ino: 1 } }))).ok, true);
  assert.equal((await registry.registerCapture(registrationInput({ id: 'b', root: { path: '/tmp/b', dev: 1, ino: 2 } }))).ok, true);
  let gate = await registry.retentionGate();
  assert.equal(gate.ok, true, 'at the exact cap the registry is not yet latched');

  // cap+1 overflows → global latch engages.
  const overflow = await registry.registerCapture(registrationInput({ id: 'c', root: { path: '/tmp/c', dev: 1, ino: 3 } }));
  assert.equal(overflow.ok, false);
  assert.equal(overflow.code, 'ARTIFACT_REGISTRY_BOUNDS_EXCEEDED');

  // Retention is GLOBALLY disabled (not just for the overflowed artifact).
  gate = await registry.retentionGate();
  assert.equal(gate.ok, false, 'retention is globally disabled after overflow');
  assert.equal(gate.latched, true);
  assert.deepEqual(gate.records, [], 'no retention candidates while latched');

  // New registrations are rejected while latched.
  const rejected = await registry.registerCapture(registrationInput({ id: 'd', root: { path: '/tmp/d', dev: 1, ino: 4 } }));
  assert.equal(rejected.ok, false);
  assert.equal(rejected.latched, true, 'registrations rejected while the global latch is engaged');

  // Health is degraded and reports the bounds latch.
  const health = await registry.health();
  assert.equal(health.status, 'degraded');
  assert.equal(health.ok, false);
  assert.ok(health.boundsLatch, 'health reports the engaged bounds latch');
});

test('BOUNDS-LATCH: exact cap is allowed, cap+1 is rejected (registry level)', async (t) => {
  const { registry } = await makeRegistry([]);
  assert.equal((await registry.registerCapture(registrationInput({ id: 'a', root: { path: '/tmp/a', dev: 1, ino: 1 } }))).ok, true);
  assert.equal((await registry.registerCapture(registrationInput({ id: 'b', root: { path: '/tmp/b', dev: 1, ino: 2 } }))).ok, true, 'reaching the exact cap is allowed');
  const over = await registry.registerCapture(registrationInput({ id: 'c', root: { path: '/tmp/c', dev: 1, ino: 3 } }));
  assert.equal(over.ok, false, 'cap+1 is rejected');
  assert.equal(over.code, 'ARTIFACT_REGISTRY_BOUNDS_EXCEEDED');

  // Direct bounds check with injected bounds: at cap allowed, cap+1 rejected.
  const one = [validRecord({ id: 'x', root: { path: '/tmp/x', dev: 1, ino: 9 } })];
  const two = [...one, validRecord({ id: 'y', root: { path: '/tmp/y', dev: 1, ino: 10 } })];
  assert.equal(checkRegistrationBounds(one, validRecord({ id: 'z', root: { path: '/tmp/z', dev: 1, ino: 11 } }), SMALL).ok, true, 'cap exact allowed');
  assert.equal(checkRegistrationBounds(two, validRecord({ id: 'z', root: { path: '/tmp/z', dev: 1, ino: 11 } }), SMALL).ok, false, 'cap+1 rejected');
});

test('BOUNDS-LATCH: an over-bounds registry is latched on load (restore-time overflow)', async (t) => {
  // 3 records against a cap of 2 — over bounds at restore time.
  const { registry } = await makeRegistry(makeRecords({ live: 3 }));
  const gate = await registry.retentionGate();
  assert.equal(gate.ok, false, 'over-bounds restore latches retention');
  assert.equal(gate.latched, true);
  const health = await registry.health();
  assert.ok(health.boundsLatch, 'bounds latch engaged on load');
  assert.equal(health.status, 'degraded');
});

// ---------------------------------------------------------------------------
// Confirm-required recovery / prune API
// ---------------------------------------------------------------------------

test('BOUNDS-LATCH: recover/prune API requires confirm:true', async (t) => {
  const { registry } = await makeRegistry(makeRecords({ empty: 1, live: 2 })); // 3 records, cap 2 → latched on load
  assert.equal((await registry.retentionGate()).latched, true, 'precondition: latched');

  const noConfirm = await registry.pruneEmptyRecords();
  assert.equal(noConfirm.ok, false);
  assert.equal(noConfirm.code, 'ARTIFACT_REGISTRY_CONFIRM_REQUIRED');

  const falseConfirm = await registry.pruneEmptyRecords({ confirm: false });
  assert.equal(falseConfirm.ok, false);
  assert.equal(falseConfirm.code, 'ARTIFACT_REGISTRY_CONFIRM_REQUIRED');

  // Still latched — the refused calls changed nothing.
  assert.equal((await registry.retentionGate()).latched, true);
});

test('BOUNDS-LATCH: successful recovery when enough empty records exist frees capacity and clears the latch', async (t) => {
  // cap 2; 3 records = 2 empty + 1 live (over by one). Pruning the 2 empty
  // records leaves 1 live record (<= cap) → capacity OK → latch clears.
  const { collection, registry } = await makeRegistry(makeRecords({ empty: 2, live: 1 }));
  assert.equal((await registry.retentionGate()).latched, true, 'precondition: latched on load');

  const result = await registry.pruneEmptyRecords({ confirm: true });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual([...result.pruned].sort(), ['empty-0', 'empty-1'], 'only the empty records are pruned');
  assert.equal(result.capacityOk, true);
  assert.equal(result.boundsLatchEngaged, false, 'latch cleared after capacity recovered');
  assert.equal(collection.state.items.length, 1, 'only the live record remains');
  assert.equal(collection.state.items[0].id, 'live-0', 'the live record is preserved');

  // Retention re-enabled and registrations allowed again.
  assert.equal((await registry.retentionGate()).ok, true, 'retention re-enabled after recovery');
  const registration = await registry.registerCapture(registrationInput({ id: 'new', root: { path: '/tmp/new', dev: 1, ino: 50 } }));
  assert.equal(registration.ok, true, 'registrations allowed after recovery');
});

test('BOUNDS-LATCH: remained-latched when live records still exceed capacity after pruning', async (t) => {
  // cap 2; 4 records = 1 empty + 3 live. Pruning the 1 empty leaves 3 live
  // records (> cap) → capacity still exceeded → latch REMAINS engaged.
  const { registry } = await makeRegistry(makeRecords({ empty: 1, live: 3 }));
  assert.equal((await registry.retentionGate()).latched, true, 'precondition: latched on load');

  const result = await registry.pruneEmptyRecords({ confirm: true });
  assert.equal(result.ok, true);
  assert.deepEqual(result.pruned, ['empty-0'], 'the empty record is pruned');
  assert.equal(result.capacityOk, false, 'live records still exceed capacity');
  assert.equal(result.boundsLatchEngaged, true, 'the global latch REMAINS engaged');

  // Retention still disabled and registrations still rejected.
  assert.equal((await registry.retentionGate()).latched, true, 'retention still disabled');
  const rejected = await registry.registerCapture(registrationInput({ id: 'new', root: { path: '/tmp/new', dev: 1, ino: 50 } }));
  assert.equal(rejected.ok, false);
  assert.equal(rejected.latched, true);
});

test('BOUNDS-LATCH: pruneEmptyRecords never prunes live (non-empty) records', async (t) => {
  // cap 2; 3 live records (over). No empty records exist, so nothing is pruned
  // and the latch remains (live provenance is never evicted to free capacity).
  const { collection, registry } = await makeRegistry(makeRecords({ live: 3 }));
  const result = await registry.pruneEmptyRecords({ confirm: true });
  assert.equal(result.ok, true);
  assert.deepEqual(result.pruned, [], 'no live record is ever pruned');
  assert.equal(result.capacityOk, false);
  assert.equal(result.boundsLatchEngaged, true);
  assert.equal(collection.state.items.length, 3, 'all live records preserved');
});

// ---------------------------------------------------------------------------
// Automatic empty-record pruning during retention (confirmed absence only)
// ---------------------------------------------------------------------------

async function makeCaptureFixture(t, { id, ageDays = 31, files: fileSpecs = ['manifest.json'] } = {}) {
  const base = await mkdtemp(path.join(tmpdir(), 'hermes-bounds-latch-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'capture');
  await mkdir(root, { recursive: true });
  const files = [];
  for (const rel of fileSpecs) {
    const abs = path.join(root, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, `content:${rel}\n`);
    const info = await lstat(abs);
    files.push({ path: rel, dev: info.dev, ino: info.ino, size: info.size, sha256: 'a'.repeat(64) });
  }
  const rootInfo = await lstat(root);
  const record = {
    schema: ARTIFACT_SCHEMA,
    id,
    kind: 'capture',
    status: 'committed',
    committedAt: new Date(NOW - ageDays * DAY_MS).toISOString(),
    root: { path: root, dev: rootInfo.dev, ino: rootInfo.ino },
    files,
  };
  return { base, root, files, record, uid: rootInfo.uid };
}

test('BOUNDS-LATCH retention: a record whose every file is confirmed gone is automatically pruned', async (t) => {
  const fixture = await makeCaptureFixture(t, { id: 'gone', ageDays: 31, files: ['a.json', 'b.json'] });
  // Both files already absent → confirmed ENOENT.
  await rm(path.join(fixture.root, 'a.json'));
  await rm(path.join(fixture.root, 'b.json'));
  const { collection, registry } = await makeRegistry([fixture.record], { maxRecords: 100, maxFilesTotal: 1000, maxJsonBytes: 1024 * 1024 });

  const result = await applyArtifactRegistryRetention({ registry, now: NOW, uid: fixture.uid });
  assert.equal(result.ok, true);
  assert.deepEqual(result.prunedRecords, ['gone'], 'the fully-confirmed-absent record is automatically pruned');
  assert.equal(collection.state.items.length, 0, 'the empty record is removed from the registry');
});

test('BOUNDS-LATCH retention: a record with any surviving (live) file is NEVER pruned', async (t) => {
  const fixture = await makeCaptureFixture(t, { id: 'partial', ageDays: 31, files: ['gone.json', 'live.json'] });
  // gone.json is removed (confirmed); live.json is REPLACED (identity-mismatch → survives).
  await rm(path.join(fixture.root, 'gone.json'));
  await rm(path.join(fixture.root, 'live.json'));
  await writeFile(path.join(fixture.root, 'live.json'), 'replacement\n'); // new identity → survives
  const { collection, registry } = await makeRegistry([fixture.record], { maxRecords: 100, maxFilesTotal: 1000, maxJsonBytes: 1024 * 1024 });

  const result = await applyArtifactRegistryRetention({ registry, now: NOW, uid: fixture.uid });
  assert.equal(result.ok, true);
  assert.deepEqual(result.prunedRecords, [], 'a record with a surviving file is never pruned');
  assert.equal(existsSync(path.join(fixture.root, 'live.json')), true, 'the live file survives');
  const record = collection.state.items.find((item) => item.id === 'partial');
  assert.ok(record, 'the record is preserved');
  assert.deepEqual(record.files.map((file) => file.path), ['live.json'], 'only the confirmed-gone file entry is pruned; the live file entry remains');
});

test('BOUNDS-LATCH retention: a fresh (unexpired) record is never pruned', async (t) => {
  const fixture = await makeCaptureFixture(t, { id: 'fresh', ageDays: 2, files: ['manifest.json'] });
  const { collection, registry } = await makeRegistry([fixture.record], { maxRecords: 100, maxFilesTotal: 1000, maxJsonBytes: 1024 * 1024 });
  const result = await applyArtifactRegistryRetention({ registry, now: NOW, uid: fixture.uid });
  assert.equal(result.ok, true);
  assert.deepEqual(result.prunedRecords, [], 'a fresh record is never pruned');
  assert.equal(collection.state.items.length, 1, 'the fresh record is preserved');
  assert.equal(existsSync(path.join(fixture.root, 'manifest.json')), true, 'the fresh file survives');
});

test('BOUNDS-LATCH retention: parent/root directories are never removed by automatic pruning', async (t) => {
  const fixture = await makeCaptureFixture(t, { id: 'dirs', ageDays: 31, files: ['subdir/file.json'] });
  const { registry } = await makeRegistry([fixture.record], { maxRecords: 100, maxFilesTotal: 1000, maxJsonBytes: 1024 * 1024 });
  const result = await applyArtifactRegistryRetention({ registry, now: NOW, uid: fixture.uid });
  assert.equal(result.ok, true);
  assert.deepEqual(result.prunedRecords, ['dirs'], 'the fully-removed record is pruned');
  assert.equal(existsSync(path.join(fixture.root, 'subdir')), true, 'the parent directory survives');
  assert.equal(existsSync(fixture.root), true, 'the root directory survives');
});

test('BOUNDS-LATCH integration: post-side-effect overflow stays committed with retention_registered:false, degraded health, artifact retained', async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), 'hermes-bounds-e2e-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const stateDir = path.join(base, 'state');
  const store = createStateStore({ dir: stateDir, env: { HERMES_BROWSER_STATE_KEY: TEST_KEY } });
  t.after(() => store.close().catch(() => {}));
  await store.ready;
  // cap = 1 record so the second capture overflows AFTER its commit side effect.
  const registry = createArtifactRegistry({ collection: store.artifacts, bounds: { maxRecords: 1, maxFilesTotal: 1000, maxJsonBytes: 1024 * 1024 } });
  await registry.ready;

  const runCapture = (dirName) => captureCase({
    broker: fakeBroker(),
    outputDir: path.join(base, dirName),
    roots: [base],
    cwd: base,
    artifactRegistry: registry,
    options: { includes: MINIMAL_INCLUDES, caseId: dirName },
  });

  // First capture registers (reaches the cap of 1).
  const first = await runCapture('case-1');
  assert.equal(first.retention_registered, true, 'first capture registers');

  // Second capture commits (files renamed) but overflows the registry AFTER the
  // side effect → retention_registered:false, artifact retained, global latch.
  const second = await runCapture('case-2');
  assert.equal(second.status, 'complete', 'the capture itself committed successfully');
  assert.equal(second.retention_registered, false, 'post-side-effect overflow → retention_registered:false');
  assert.ok(existsSync(second.caseDir), 'the committed artifact is RETAINED (never rolled back)');
  assert.ok(existsSync(path.join(second.caseDir, 'manifest.json')), 'manifest.json survives');
  assert.ok(existsSync(path.join(second.caseDir, 'network.json')), 'captured files survive');

  // The registry engaged the GLOBAL latch → degraded health + retention disabled.
  const health = await registry.health();
  assert.equal(health.status, 'degraded', 'overflow degrades health');
  assert.ok(health.boundsLatch, 'global bounds latch engaged');
  assert.equal((await registry.retentionGate()).latched, true, 'retention globally disabled');

  // The first (registered) capture's record is intact; the overflowed capture
  // was never registered (so it is not a retention candidate).
  const gate = await registry.retentionGate();
  assert.equal(gate.latched, true);
  const stored = await store.artifacts.read();
  assert.deepEqual(stored.map((record) => record.id), ['case-1'], 'only the first capture is registered; the overflowed one is not');
});
