// USER-RATIFIED prudent capture artifact registry — WIRING behavioral tests.
//
// Covers the composition wiring owned by src/browser-tools.mjs,
// src/capture-case.mjs, src/artifact-registry.mjs and server/server.mjs:
//   - registration/capacity PREFLIGHT before any capture temp/file side effect
//     (zero writes when the registry is latched at capacity), while the
//     post-commit retention_registered:false path is preserved for uncertain
//     failure;
//   - ONE createArtifactRegistry per state store, passed to every captureCase
//     call (browser_capture_case registers into store.artifacts);
//   - tools.runRetention combines the exact watcher report with
//     applyArtifactRegistryRetention, each pass disabled by its own latch;
//   - browser_setup recover_state collection:'artifacts' (confirm:true, 0600
//     backup, restart_required) and the additive prune_artifact_registry action;
//   - sanitized (path-free) artifact health/bounds in browser_status/setup;
//   - registry queue settled before state.close/dispose.
//
// All fixtures are synthetic (registerIsolation roots, temp dirs, fake broker,
// synthetic collections). No real user files, no real Chrome, no real state.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { captureCase } from '../src/capture-case.mjs';
import { createArtifactRegistry, ARTIFACT_SCHEMA } from '../src/artifact-registry.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { createStateStore } from '../src/state-store.mjs';
import { registerIsolation } from './test-isolation.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2025-06-01T12:00:00.000Z');
const NOW_ISO = new Date(NOW).toISOString();

function fakeBroker() {
  const tabs = [{ id: 1, attached: true, selected: true, active: true, controllable: true, url: 'https://example.test/', title: 'Example', target_id: 'TARGET-1' }];
  return {
    agentTabIds: new Set([1]),
    calls: [],
    status: () => ({ connected: true, attachedTabs: tabs.map((tab) => ({ id: tab.id })) }),
    async request(method, params = {}) {
      this.calls.push({ method, params });
      if (method === 'browser.tabs') return tabs;
      if (method === 'browser.network.list') return [];
      if (method === 'browser.console') return [];
      if (method === 'browser.snapshot') return { text: 'dom', title: 'T', url: 'https://example.test/' };
      return {};
    },
  };
}

// Only network + console so a capture writes a few real files plus manifest.json.
const MINIMAL_INCLUDES = { network: true, console: true, dom: false, frames: false, scripts: false, screenshots: false };
const DISABLED_CAPTURE = { include_network: false, include_console: false, include_dom: false, include_frames: false, include_scripts: false, include_screenshots: false };

function syntheticCollection(initial = []) {
  const state = { items: JSON.parse(JSON.stringify(initial)), writes: 0 };
  return {
    state,
    async read() { return JSON.parse(JSON.stringify(state.items)); },
    async write(items) { state.writes += 1; state.items = JSON.parse(JSON.stringify(items)); return items; },
    async recover() { state.items = []; return []; },
  };
}

function regInput(id, rootPath, ino) {
  return {
    id,
    root: { path: rootPath, dev: 1, ino },
    files: [{ path: 'manifest.json', dev: 1, ino: ino + 1000, sha256: 'a'.repeat(64), size: 1 }],
    committedAt: NOW_ISO,
  };
}

async function fixture(t, prefix = 'hermes-artifact-wiring-') {
  const base = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(() => rm(base, { recursive: true, force: true }));
  return base;
}

/** Open a store over stateDir, write one collection, and release the lock. */
async function seedCollection(stateDir, env, name, records) {
  const store = createStateStore({ dir: stateDir, env });
  await store.ready;
  const target = store[name]; // jobs / recordings / watchers / artifacts
  assert.ok(target && typeof target.write === 'function', `store exposes the ${name} collection`);
  await target.write(records);
  await store.close();
}

/** Create a real on-disk capture dir and return a valid committed record for it. */
async function makeCaptureRecord(base, id, committedAtMs) {
  const root = path.join(base, id);
  await mkdir(root, { recursive: true });
  const manifestPath = path.join(root, 'manifest.json');
  await writeFile(manifestPath, '{"schema":"hermes-browser-capture/1"}\n');
  const info = await lstat(manifestPath);
  const rootInfo = await lstat(root);
  const record = {
    schema: ARTIFACT_SCHEMA,
    id,
    kind: 'capture',
    status: 'committed',
    committedAt: new Date(committedAtMs).toISOString(),
    root: { path: root, dev: rootInfo.dev, ino: rootInfo.ino },
    files: [{ path: 'manifest.json', dev: info.dev, ino: info.ino, size: info.size, sha256: 'a'.repeat(64) }],
  };
  return { root, manifestPath, record, uid: rootInfo.uid };
}

// ---------------------------------------------------------------------------
// Preflight (capture-case level)
// ---------------------------------------------------------------------------

test('PREFLIGHT: a latched (bounds) registry produces ZERO capture temp/file writes', async (t) => {
  const base = await fixture(t);
  const collection = syntheticCollection([]);
  const registry = createArtifactRegistry({ collection, now: () => new Date(NOW), bounds: { maxRecords: 1, maxFilesTotal: 100, maxJsonBytes: 1024 * 1024 } });
  await registry.ready;
  // Fill to the exact cap, then overflow once to engage the GLOBAL bounds latch.
  assert.equal((await registry.registerCapture(regInput('a', '/tmp/a', 1))).ok, true);
  assert.equal((await registry.registerCapture(regInput('b', '/tmp/b', 2))).ok, false, 'cap+1 overflows');
  const health = await registry.health();
  assert.ok(health.boundsLatch, 'precondition: GLOBAL bounds latch engaged');

  const outputDir = path.join(base, 'case');
  const writesBefore = collection.state.writes;
  await assert.rejects(
    captureCase({
      broker: fakeBroker(),
      outputDir,
      roots: [base],
      cwd: base,
      artifactRegistry: registry,
      options: { includes: MINIMAL_INCLUDES, caseId: 'case' },
    }),
    (error) => error?.code === 'CAPTURE_REGISTRY_LATCHED',
    'a latched registry rejects the capture at preflight with a structured code',
  );

  // Zero writes: no committed dir and no temporary dirs anywhere under base.
  assert.equal(existsSync(outputDir), false, 'no committed capture directory was created');
  const entries = await readdir(base);
  assert.ok(!entries.some((entry) => entry.includes('.tmp-')), `no temp dirs left behind: ${entries}`);
  assert.ok(!entries.includes('case'), 'no capture dir created');
  assert.equal(collection.state.writes, writesBefore, 'the preflight itself performed zero registry writes');
});

test('PREFLIGHT: a healthy registry still commits and reports retention_registered:false on post-commit overflow (preserved)', async (t) => {
  const base = await fixture(t);
  const collection = syntheticCollection([]);
  // cap 1: first capture registers (reaches cap, NOT latched), second overflows post-commit.
  const registry = createArtifactRegistry({ collection, now: () => new Date(NOW), bounds: { maxRecords: 1, maxFilesTotal: 100, maxJsonBytes: 1024 * 1024 } });
  await registry.ready;

  const runCapture = (dirName) => captureCase({
    broker: fakeBroker(),
    outputDir: path.join(base, dirName),
    roots: [base],
    cwd: base,
    artifactRegistry: registry,
    options: { includes: MINIMAL_INCLUDES, caseId: dirName },
  });

  const first = await runCapture('case-1');
  assert.equal(first.retention_registered, true, 'first capture registers (preflight passes, under cap)');

  // At the exact cap the registry is NOT latched, so the preflight must NOT
  // reject: the capture commits and the post-commit path reports
  // retention_registered:false (ratified post-side-effect overflow behavior).
  const second = await runCapture('case-2');
  assert.equal(second.status, 'complete', 'the second capture still commits');
  assert.equal(second.retention_registered, false, 'post-commit overflow → retention_registered:false (preserved)');
  assert.ok(existsSync(second.caseDir), 'the committed artifact is retained (never rolled back)');
  assert.ok(existsSync(path.join(second.caseDir, 'manifest.json')), 'manifest.json survives');
});

// ---------------------------------------------------------------------------
// browser-tools wiring: registry passed to captureCase
// ---------------------------------------------------------------------------

test('WIRING: browser_capture_case registers the capture into store.artifacts via the one registry', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-artifact-wiring-capture-' });
  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions({ audit: false })));
  await tools.ready;

  const result = await tools.get('browser_capture_case').handler({
    tab_id: 1,
    output_dir: path.join(iso.root, 'cap'),
    confirm: true,
    ...DISABLED_CAPTURE,
  });
  assert.equal(result.retention_registered, true, 'the wired registry registers the capture');
  assert.ok(existsSync(path.join(iso.root, 'cap', 'manifest.json')), 'capture bundle written');

  await tools.dispose('test_read');
  const store = createStateStore({ dir: iso.stateDir, env: iso.env });
  await store.ready;
  const records = await store.artifacts.read();
  await store.close();
  assert.equal(records.length, 1, 'exactly one artifact record persisted');
  assert.equal(records[0].kind, 'capture');
  assert.equal(records[0].status, 'committed');
  assert.ok(records[0].files.some((file) => file.path === 'manifest.json'), 'post-rename inventory includes manifest.json');
});

// ---------------------------------------------------------------------------
// Combined retention (watcher + artifact registry)
// ---------------------------------------------------------------------------

test('COMBINED RETENTION: tools.runRetention removes expired watcher AND registered capture files', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-artifact-wiring-retention-' });

  // Watcher file: registered + expired (mtime-based expiry for the watcher category).
  const watchDir = path.join(iso.root, 'watch-out');
  await mkdir(watchDir, { recursive: true });
  const watchFile = path.join(watchDir, 'watch.jsonl');
  await writeFile(watchFile, 'expired\n');
  const old = new Date(NOW - 31 * DAY_MS);
  await utimes(watchFile, old, old);
  const watchInfo = await lstat(watchFile);
  await seedCollection(iso.stateDir, iso.env, 'watchers', [{
    id: 'watch_1', tab_id: 1, mode: 'polling', outputDir: watchDir, startedAt: NOW,
    intervalMs: 1000, durationMs: 0, maxEvents: 10, events: [], eventSeq: 0,
    retentionFiles: [{ path: 'watch.jsonl', dev: watchInfo.dev, ino: watchInfo.ino }],
  }]);

  // Capture artifact: committed + expired (committedAt-based expiry).
  const capture = await makeCaptureRecord(iso.root, 'old-capture', NOW - 31 * DAY_MS);
  await seedCollection(iso.stateDir, iso.env, 'artifacts', [capture.record]);

  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions({ audit: false })));
  const report = await tools.runRetention({ now: NOW });

  assert.equal(existsSync(watchFile), false, 'expired registered watcher file removed');
  assert.equal(existsSync(capture.manifestPath), false, 'expired registered capture file removed');
  assert.ok(report.removed.includes(watchFile), 'combined report.removed includes the watcher file');
  assert.ok(report.removed.includes(capture.manifestPath), 'combined report.removed includes the capture file');
  assert.ok(report.artifacts, 'the combined report carries the artifact-registry sub-report');
  assert.equal(report.artifacts.category, 'captures');
  assert.equal(report.metadata?.secureErasure, false, 'honest erasure metadata preserved');
});

test('COMBINED RETENTION: a latched registry disables only the artifact pass; the watcher pass still runs', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-artifact-wiring-retention-latch-' });

  // Watcher file: registered + expired.
  const watchDir = path.join(iso.root, 'watch-out');
  await mkdir(watchDir, { recursive: true });
  const watchFile = path.join(watchDir, 'watch.jsonl');
  await writeFile(watchFile, 'expired\n');
  const old = new Date(NOW - 31 * DAY_MS);
  await utimes(watchFile, old, old);
  const watchInfo = await lstat(watchFile);
  await seedCollection(iso.stateDir, iso.env, 'watchers', [{
    id: 'watch_1', tab_id: 1, mode: 'polling', outputDir: watchDir, startedAt: NOW,
    intervalMs: 1000, durationMs: 0, maxEvents: 10, events: [], eventSeq: 0,
    retentionFiles: [{ path: 'watch.jsonl', dev: watchInfo.dev, ino: watchInfo.ino }],
  }]);

  // Artifact registry latched via restore-time overflow (3 records vs cap 2).
  const c1 = await makeCaptureRecord(iso.root, 'cap-1', NOW - 31 * DAY_MS);
  const c2 = await makeCaptureRecord(iso.root, 'cap-2', NOW - 31 * DAY_MS);
  const c3 = await makeCaptureRecord(iso.root, 'cap-3', NOW - 31 * DAY_MS);
  await seedCollection(iso.stateDir, iso.env, 'artifacts', [c1.record, c2.record, c3.record]);

  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions({
    audit: false,
    artifactRegistryBounds: { maxRecords: 2, maxFilesTotal: 1000, maxJsonBytes: 1024 * 1024 },
  })));
  const report = await tools.runRetention({ now: NOW });

  assert.equal(existsSync(watchFile), false, 'the watcher pass still runs and removes its expired file');
  assert.equal(existsSync(c1.manifestPath), true, 'latched registry disables the artifact pass (cap-1 survives)');
  assert.equal(existsSync(c2.manifestPath), true, 'latched registry disables the artifact pass (cap-2 survives)');
  assert.equal(existsSync(c3.manifestPath), true, 'latched registry disables the artifact pass (cap-3 survives)');
  assert.equal(report.artifacts.latched, true, 'the artifact sub-report reports the latch');
  assert.ok(report.removed.includes(watchFile), 'combined removed still includes the watcher file');
  assert.ok(!report.removed.includes(c1.manifestPath), 'combined removed excludes latched capture files');
});

// ---------------------------------------------------------------------------
// recover_state collection:'artifacts'
// ---------------------------------------------------------------------------

test('RECOVERY: browser_setup recover_state collection:artifacts preserves the original backup and requires restart', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-artifact-wiring-recover-' });
  // Seed a valid artifact record, then corrupt artifacts.json.
  const capture = await makeCaptureRecord(iso.root, 'seed-capture', NOW - 31 * DAY_MS);
  await seedCollection(iso.stateDir, iso.env, 'artifacts', [capture.record]);
  const original = '{not-json SECRET-CANARY';
  await writeFile(path.join(iso.stateDir, 'artifacts.json'), original);

  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions({ audit: false })));
  await tools.ready;

  await assert.rejects(
    tools.get('browser_setup').handler({ action: 'recover_state', collection: 'artifacts', confirm: false }),
    /confirm/i,
    'recover_state artifacts requires confirm:true',
  );

  const result = await tools.get('browser_setup').handler({ action: 'recover_state', collection: 'artifacts', confirm: true });
  assert.equal(result.recovered, true);
  assert.equal(result.collection, 'artifacts');
  assert.equal(result.restart_required, true);
  assert.ok(!JSON.stringify(result).includes('SECRET-CANARY'), 'no canary leaks into the result');

  const names = await readdir(iso.stateDir);
  const backup = names.find((name) => name.startsWith('artifacts.json.corrupt-'));
  assert.ok(backup, 'original corrupt artifacts collection preserved as a backup');
  assert.equal(await readFile(path.join(iso.stateDir, backup), 'utf8'), original, 'backup holds the original bytes');

  await tools.dispose('test_read');

  // Restart against the same state dir: the recovered artifacts collection is clean.
  const restarted = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions({
    audit: false,
    auditDir: path.join(iso.root, 'audit-restarted'),
  })));
  const status = await restarted.get('browser_status').handler();
  assert.equal(status.state.ok, true, 'state healthy after restart');
  assert.equal(status.artifacts.ok, true, 'artifact registry healthy after restart');
  assert.equal(status.artifacts.latched, false);
});

// ---------------------------------------------------------------------------
// prune_artifact_registry action
// ---------------------------------------------------------------------------

async function latchedTools(t, iso, records, bounds) {
  await seedCollection(iso.stateDir, iso.env, 'artifacts', records);
  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions({
    audit: false,
    artifactRegistryBounds: bounds,
  })));
  await tools.ready;
  return tools;
}

function emptyRecord(id, ino) {
  return {
    schema: ARTIFACT_SCHEMA, id, kind: 'capture', status: 'committed', committedAt: NOW_ISO,
    root: { path: `/tmp/${id}`, dev: 1, ino }, files: [],
  };
}

test('PRUNE: prune_artifact_registry requires confirm:true', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-artifact-wiring-prune-confirm-' });
  const bounds = { maxRecords: 2, maxFilesTotal: 1000, maxJsonBytes: 1024 * 1024 };
  // 3 empty records vs cap 2 → latched on restore.
  const tools = await latchedTools(t, iso, [emptyRecord('e0', 1), emptyRecord('e1', 2), emptyRecord('e2', 3)], bounds);

  await assert.rejects(
    tools.get('browser_setup').handler({ action: 'prune_artifact_registry' }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
    'prune without confirm:true fails with CONFIRM_REQUIRED',
  );
  await assert.rejects(
    tools.get('browser_setup').handler({ action: 'prune_artifact_registry', confirm: false }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
    'prune with confirm:false fails with CONFIRM_REQUIRED',
  );

  // SEC-13: the confirmation-gated action supports a side-effect-free dry_run
  // plan that reports confirm_required and prunes nothing.
  const plan = await tools.get('browser_setup').handler({ action: 'prune_artifact_registry', dry_run: true });
  assert.equal(plan.dry_run, true);
  assert.equal(plan.confirm_required, true, 'dry-run truthfully reports the confirmation gate');
  const status = await tools.get('browser_status').handler();
  assert.equal(status.artifacts.bounds.records, 3, 'dry_run pruned nothing (side-effect-free)');
});

test('PRUNE: confirmed prune frees capacity, clears the latch, and returns pruned ids without paths', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-artifact-wiring-prune-ok-' });
  const bounds = { maxRecords: 2, maxFilesTotal: 1000, maxJsonBytes: 1024 * 1024 };
  // cap 2; 3 records = 2 empty + 1 live → over by one → latched on restore.
  const live = await makeCaptureRecord(iso.root, 'live-0', NOW - 31 * DAY_MS);
  const tools = await latchedTools(t, iso, [emptyRecord('empty-0', 11), emptyRecord('empty-1', 12), live.record], bounds);

  const result = await tools.get('browser_setup').handler({ action: 'prune_artifact_registry', confirm: true });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual([...result.pruned].sort(), ['empty-0', 'empty-1'], 'only the empty records are pruned');
  assert.equal(result.capacityOk, true, 'capacity recovered after pruning empties');
  assert.equal(result.boundsLatchEngaged, false, 'latch cleared after capacity recovered');
  // No paths exposed: pruned ids are identifiers, and the result carries no root/file paths.
  assert.ok(!JSON.stringify(result).includes(iso.root), 'no absolute paths in the prune result');
  assert.ok(!JSON.stringify(result).includes(live.root), 'no capture root path in the prune result');

  // The live record is preserved and retention/registrations are re-enabled.
  const status = await tools.get('browser_status').handler();
  assert.equal(status.artifacts.latched, false, 'registry unlatched after successful prune');
  assert.equal(status.artifacts.ok, true);
});

test('PRUNE: remained-latched when live records still exceed capacity after pruning', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-artifact-wiring-prune-latched-' });
  const bounds = { maxRecords: 2, maxFilesTotal: 1000, maxJsonBytes: 1024 * 1024 };
  // cap 2; 4 records = 1 empty + 3 live → pruning the empty leaves 3 live (> cap).
  const live1 = await makeCaptureRecord(iso.root, 'live-1', NOW - 31 * DAY_MS);
  const live2 = await makeCaptureRecord(iso.root, 'live-2', NOW - 31 * DAY_MS);
  const live3 = await makeCaptureRecord(iso.root, 'live-3', NOW - 31 * DAY_MS);
  const tools = await latchedTools(t, iso, [emptyRecord('empty-0', 21), live1.record, live2.record, live3.record], bounds);

  const result = await tools.get('browser_setup').handler({ action: 'prune_artifact_registry', confirm: true });
  assert.equal(result.ok, true);
  assert.deepEqual(result.pruned, ['empty-0'], 'the empty record is pruned');
  assert.equal(result.capacityOk, false, 'live records still exceed capacity');
  assert.equal(result.boundsLatchEngaged, true, 'the GLOBAL latch REMAINS engaged');

  // Live provenance is never pruned and retention stays disabled.
  const status = await tools.get('browser_status').handler();
  assert.equal(status.artifacts.latched, true, 'registry remains latched');
  assert.equal(status.artifacts.ok, false);
  assert.ok(existsSync(live1.manifestPath) && existsSync(live2.manifestPath) && existsSync(live3.manifestPath), 'live capture files untouched');
});

// ---------------------------------------------------------------------------
// Sanitized artifact health (redaction)
// ---------------------------------------------------------------------------

test('HEALTH: browser_status/browser_setup expose sanitized artifact bounds with no paths', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-artifact-wiring-health-' });
  // Quarantine the registry with an invalid record whose reason embeds a path.
  const badRecord = {
    schema: ARTIFACT_SCHEMA, id: 'bad', kind: 'capture', status: 'committed', committedAt: NOW_ISO,
    root: { path: '/tmp/secret-root', dev: 1, ino: 5 },
    files: [{ path: '../escape-secret', dev: 1, ino: 6 }],
  };
  await seedCollection(iso.stateDir, iso.env, 'artifacts', [badRecord]);
  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions({ audit: false })));
  await tools.ready;

  const status = await tools.get('browser_status').handler();
  assert.ok(status.artifacts, 'browser_status exposes artifact health');
  assert.equal(status.artifacts.ok, false, 'quarantined registry reports degraded');
  assert.equal(status.artifacts.latched, true);
  const serialized = JSON.stringify(status.artifacts);
  assert.ok(!serialized.includes('escape-secret'), 'no file path fragment leaks into artifact health');
  assert.ok(!serialized.includes('/tmp/secret-root'), 'no root path leaks into artifact health');
  assert.ok(!serialized.includes(iso.root), 'no absolute test-root path leaks into artifact health');
  // Bounds counts are exposed (additive, sanitized).
  assert.equal(typeof status.artifacts.bounds.records, 'number');
  assert.equal(typeof status.artifacts.bounds.maxRecords, 'number');

  const setup = await tools.get('browser_setup').handler({ action: 'status' });
  assert.ok(setup.artifacts, 'browser_setup status exposes artifact health');
  const setupSerialized = JSON.stringify(setup.artifacts);
  assert.ok(!setupSerialized.includes('escape-secret'), 'browser_setup artifact health is path-free');
  assert.ok(!setupSerialized.includes('/tmp/secret-root'), 'browser_setup artifact health has no root path');
});

// ---------------------------------------------------------------------------
// Disposal: registry queue settled before state.close
// ---------------------------------------------------------------------------

test('DISPOSAL: tools.dispose settles the registry queue and closes the store cleanly', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-artifact-wiring-dispose-' });
  const settleCalls = [];
  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions({ audit: false })));
  await tools.ready;

  // Register a capture so the registry has real persisted work.
  const result = await tools.get('browser_capture_case').handler({
    tab_id: 1,
    output_dir: path.join(iso.root, 'cap'),
    confirm: true,
    ...DISABLED_CAPTURE,
  });
  assert.equal(result.retention_registered, true);

  await tools.dispose('test_dispose');

  // The store is released cleanly (no STATE_LOCKED on reopen) and the
  // registered record persisted before close.
  const store = createStateStore({ dir: iso.stateDir, env: iso.env });
  await store.ready;
  const records = await store.artifacts.read();
  await store.close();
  assert.equal(records.length, 1, 'the registered artifact persisted before the store closed');
});

test('DISPOSAL: dispose awaits the registry settle() before closing the store', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-artifact-wiring-dispose-settle-' });
  const events = [];
  const mockRegistry = {
    ready: Promise.resolve(),
    async settle() { events.push('settle'); },
    async health() { return { ok: true, status: 'ok', latched: false, latch: null, boundsLatch: null, bounds: { records: 0, files: 0, jsonBytes: 0, maxRecords: 10000, maxFilesTotal: 100000, maxJsonBytes: 16777216 }, boundsPressure: false, candidates: 0 }; },
    async registerCapture() { return { ok: true, record: {} }; },
    async preflightRegistration() { return { ok: true, latched: false }; },
    async retentionGate() { return { ok: true, latched: false, records: [] }; },
    async pruneFiles() { return { ok: true, pruned: [] }; },
    async pruneRecordIfEmpty() { return { ok: true, pruned: false }; },
    async pruneEmptyRecords() { return { ok: true, pruned: [], capacityOk: true, boundsLatchEngaged: false }; },
    async recover() { return { ok: true }; },
  };
  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions({ audit: false, artifactRegistry: mockRegistry })));
  await tools.ready;
  await tools.dispose('test_dispose');
  assert.ok(events.includes('settle'), 'dispose called the registry settle() to drain queued work');
});
