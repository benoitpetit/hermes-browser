// REL-13 design-review turn 3 — retention inventory bounds (no silent
// eviction) and runtime overflow behavior.
//
// Ratified: per-watcher MAX_RETENTION_FILES = 10000. The turn-2 restore path
// silently sliced over-limit inventories, dropping provenance. The ratified
// no-silent-eviction rule:
//   - RESTORE: exactly 10000 valid unique entries is ALLOWED; 10001 entries,
//     or any invalid/duplicate inventory entry, QUARANTINES the record — raw
//     bytes preserved, zero restore rewrite, health/latch evidence, and
//     retention disabled (the store is latched; the record restores no
//     candidates). Legacy records with NO inventory field still restore with
//     zero candidates (not quarantined).
//   - RUNTIME: when a watcher's inventory is full, registering a NEW file
//     marks retention_overflow, STOPS new registration, and DISABLES that
//     watcher's retention — old entries are never dropped and the new file
//     stays unregistered, so ALL files survive. Health carries additive
//     retention_overflow_records evidence; the mark persists across restart.
//
// All fixtures are synthetic; no real user files, no real Chrome.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readdir, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import * as watchModule from '../src/watch.mjs';
import { registerIsolation } from './test-isolation.mjs';

const { createWatcherManager } = watchModule;

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2025-06-01T12:00:00.000Z');

function syntheticStore() {
  const store = {
    items: [],
    writes: 0,
    read() { return store.items; },
    write(items) { store.writes += 1; store.items = items; return items; },
    recover() { store.items = []; },
  };
  return store;
}

function fakeBroker() {
  const listeners = new Set();
  const broker = {
    calls: [],
    on(event, listener) { if (event === 'browser_event') listeners.add(listener); },
    off(event, listener) { listeners.delete(listener); },
    async request(method, params) {
      broker.calls.push({ method, params });
      if (method === 'browser.snapshot') return { text: 'dom', title: 'T', url: 'https://example.test/' };
      if (method === 'browser.network.list') return [];
      if (method === 'browser.console') return [];
      if (method === 'browser.screenshot') return { data: Buffer.from('png-bytes').toString('base64'), mimeType: 'image/png' };
      return {};
    },
  };
  return broker;
}

function makeManager(iso, store, overrides = {}) {
  return createWatcherManager({
    broker: fakeBroker(),
    outputRoot: iso.root,
    allowedRoots: [iso.root],
    watchers: store,
    ...overrides,
  });
}

async function waitFor(predicate, message, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.fail(message);
}

async function setAge(target, ageMs) {
  const when = new Date(NOW - ageMs);
  await utimes(target, when, when);
}

function inventoryEntry(index) {
  return { path: `screenshots/file-${String(index).padStart(5, '0')}.png`, dev: 1, ino: index + 1 };
}

function baseRecord(overrides = {}) {
  return { id: 'watch_1', tab_id: 1, mode: 'polling', outputDir: null, startedAt: NOW, events: [], eventSeq: 0, ...overrides };
}

test('INVENTORY-BOUNDS: ratified MAX_RETENTION_FILES is exactly 10000', () => {
  assert.equal(watchModule.MAX_RETENTION_FILES, 10000, 'watch.mjs must export the ratified MAX_RETENTION_FILES = 10000');
});

test('INVENTORY-BOUNDS restore: exactly 10000 valid unique entries is ALLOWED (no quarantine, no drop)', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel13-inventory-exact-10000-' });
  const store = syntheticStore();
  store.items = [baseRecord({ retentionFiles: Array.from({ length: 10000 }, (_, index) => inventoryEntry(index)) })];

  const manager = makeManager(iso, store);
  t.after(() => manager.dispose('test').catch(() => {}));
  await manager.ready;

  const health = await manager.health();
  assert.equal(health.ok, true, 'exactly 10000 valid entries must not quarantine');
  assert.equal(health.quarantined_records, 0);
  assert.equal((await manager.list()).length, 1, 'the record restores');
  // The post-restore rewrite persists the FULL inventory — nothing dropped.
  assert.equal(store.items[0].retentionFiles.length, 10000, 'all 10000 entries survive the restore rewrite');
});

test('INVENTORY-BOUNDS restore: 10001 entries quarantines with raw bytes preserved, zero rewrite, latch, retention disabled', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel13-inventory-10001-' });
  const store = syntheticStore();
  store.items = [baseRecord({ retentionFiles: Array.from({ length: 10001 }, (_, index) => inventoryEntry(index)) })];
  const rawBefore = JSON.stringify(store.items);

  const manager = makeManager(iso, store);
  t.after(() => manager.dispose('test').catch(() => {}));
  await manager.ready;

  const health = await manager.health();
  assert.equal(health.ok, false, '10001 entries must latch health');
  assert.equal(health.quarantined_records, 1);
  assert.equal(health.recovery_required, true);
  assert.equal(health.restore_error?.code, 'STATE_QUARANTINED_RECORDS');
  assert.equal(store.writes, 0, 'zero restore rewrite');
  assert.equal(JSON.stringify(store.items), rawBefore, 'raw bytes preserved exactly');
  assert.deepEqual(await manager.list(), [], 'the over-limit record restores no candidates');

  const report = await manager.runRetention({ now: NOW });
  assert.deepEqual(report.removed, [], 'retention is disabled while latched');
});

test('INVENTORY-BOUNDS restore: invalid inventory entries quarantine (bad path, bad identity, bad shape)', async (t) => {
  const cases = [
    { name: 'traversal path', retentionFiles: [{ path: '../evil.png', dev: 1, ino: 1 }] },
    { name: 'absolute path', retentionFiles: [{ path: '/etc/passwd', dev: 1, ino: 1 }] },
    { name: 'zero ino', retentionFiles: [{ path: 'watch.jsonl', dev: 1, ino: 0 }] },
    { name: 'missing dev', retentionFiles: [{ path: 'watch.jsonl', ino: 5 }] },
    { name: 'non-object entry', retentionFiles: ['watch.jsonl'] },
    { name: 'non-array inventory', retentionFiles: 'watch.jsonl' },
  ];
  for (const fixture of cases) {
    await t.test(fixture.name, async (t2) => {
      const iso = registerIsolation(t2, { prefix: 'hermes-rel13-inventory-invalid-' });
      const store = syntheticStore();
      store.items = [baseRecord({ retentionFiles: fixture.retentionFiles })];
      const rawBefore = JSON.stringify(store.items);

      const manager = makeManager(iso, store);
      t2.after(() => manager.dispose('test').catch(() => {}));
      await manager.ready;

      const health = await manager.health();
      assert.equal(health.ok, false, `${fixture.name} must quarantine`);
      assert.equal(health.quarantined_records, 1);
      assert.equal(store.writes, 0, 'zero restore rewrite');
      assert.equal(JSON.stringify(store.items), rawBefore, 'raw bytes preserved');
      const report = await manager.runRetention({ now: NOW });
      assert.deepEqual(report.removed, [], 'retention disabled while latched');
    });
  }
});

test('INVENTORY-BOUNDS restore: duplicate inventory paths quarantine', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel13-inventory-duplicate-' });
  const store = syntheticStore();
  store.items = [baseRecord({
    retentionFiles: [
      { path: 'watch.jsonl', dev: 1, ino: 1 },
      { path: 'watch.jsonl', dev: 1, ino: 2 },
    ],
  })];
  const rawBefore = JSON.stringify(store.items);

  const manager = makeManager(iso, store);
  t.after(() => manager.dispose('test').catch(() => {}));
  await manager.ready;

  const health = await manager.health();
  assert.equal(health.ok, false, 'duplicate inventory paths must quarantine');
  assert.equal(health.quarantined_records, 1);
  assert.equal(store.writes, 0);
  assert.equal(JSON.stringify(store.items), rawBefore, 'raw bytes preserved');
});

test('INVENTORY-BOUNDS restore: legacy records with NO inventory field still restore with zero candidates (not quarantined)', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel13-inventory-legacy-' });
  const store = syntheticStore();
  const outputDir = path.join(iso.root, 'legacy-out');
  await mkdir(outputDir, { recursive: true });
  store.items = [baseRecord({ outputDir })]; // no retentionFiles field at all

  const manager = makeManager(iso, store);
  t.after(() => manager.dispose('test').catch(() => {}));
  await manager.ready;

  assert.equal((await manager.health()).ok, true, 'legacy records are not quarantined');
  assert.equal((await manager.list()).length, 1);
  const report = await manager.runRetention({ now: NOW });
  assert.deepEqual(report.removed, [], 'legacy records produce zero candidates');
  assert.match(report.skipped.map((entry) => entry.reason).join(','), /inventory/i);
});

test('INVENTORY-BOUNDS runtime: exact boundary is allowed — a full-but-not-over inventory keeps retention enabled', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel13-inventory-runtime-boundary-' });
  const store = syntheticStore();
  // Injectable bound for a deterministic runtime test; the ratified default
  // remains MAX_RETENTION_FILES = 10000.
  const manager = makeManager(iso, store, { maxRetentionFiles: 1 });
  t.after(() => manager.dispose('test').catch(() => {}));
  const outputDir = path.join(iso.root, 'out');

  const started = await manager.start({
    tab_id: 1,
    output_dir: outputDir,
    interval_ms: 250,
    include_network: false,
    include_console: false,
    include_screenshots: false,
    max_events: 10,
  });
  await waitFor(() => existsSync(path.join(outputDir, 'watch.jsonl')), 'watch.jsonl was not written');
  await manager.stop(started.watcher_id);

  // Exactly at the bound (1 entry): no overflow, retention still enabled.
  assert.equal((await manager.health()).retention_overflow_records, 0, 'exactly at the bound is not overflow');
  const record = store.items.find((item) => item.id === started.watcher_id);
  assert.equal(record.retentionFiles.length, 1);
  assert.equal(record.retentionOverflow, false);

  await setAge(path.join(outputDir, 'watch.jsonl'), 31 * DAY_MS);
  const report = await manager.runRetention({ now: NOW });
  assert.deepEqual(report.removed, [path.join(outputDir, 'watch.jsonl')], 'retention stays enabled at the exact boundary');
  assert.equal(existsSync(path.join(outputDir, 'watch.jsonl')), false);
});

test('INVENTORY-BOUNDS runtime: limit+1 marks retention_overflow, stops registration, disables that watcher retention — all files survive', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel13-inventory-runtime-overflow-' });
  const store = syntheticStore();
  const manager = makeManager(iso, store, { maxRetentionFiles: 2 });
  t.after(() => manager.dispose('test').catch(() => {}));
  const outputDir = path.join(iso.root, 'out');

  const started = await manager.start({
    tab_id: 1,
    output_dir: outputDir,
    interval_ms: 250,
    include_network: false,
    include_console: false,
    include_screenshots: true,
    max_events: 10,
  });
  // watch.jsonl + first screenshot fill the bound of 2; the next NEW
  // screenshot file is the limit+1 registration attempt.
  await waitFor(async () => (await manager.health()).retention_overflow_records === 1, 'runtime overflow was not marked');
  await manager.stop(started.watcher_id);

  const record = store.items.find((item) => item.id === started.watcher_id);
  assert.equal(record.retentionOverflow, true, 'the overflow mark persists');
  assert.equal(record.retentionFiles.length, 2, 'old entries are never dropped');
  const registeredPaths = record.retentionFiles.map((entry) => entry.path).sort();
  assert.ok(registeredPaths.includes('watch.jsonl'));
  assert.equal(registeredPaths.filter((entry) => entry.startsWith('screenshots/')).length, 1, 'exactly the first screenshot is registered; the limit+1 file is not');

  // Age EVERY file past expiry, then run retention: the overflowed watcher is
  // disabled, so even its registered expired files survive.
  const allFiles = [
    path.join(outputDir, 'watch.jsonl'),
    ...(await readdir(path.join(outputDir, 'screenshots'))).map((name) => path.join(outputDir, 'screenshots', name)),
  ];
  assert.ok(allFiles.length >= 3, 'at least watch.jsonl + two screenshots exist on disk');
  for (const file of allFiles) await setAge(file, 31 * DAY_MS);

  const report = await manager.runRetention({ now: NOW });
  assert.deepEqual(report.removed, [], 'an overflowed watcher has retention disabled');
  assert.match(report.skipped.map((entry) => entry.reason).join(','), /retention-overflow-disabled/);
  for (const file of allFiles) {
    assert.equal(existsSync(file), true, `${file} survives — overflow never drops or deletes files`);
  }

  // The mark survives restart: a fresh manager over the same store keeps the
  // watcher retention-disabled.
  const restarted = makeManager(iso, store);
  t.after(() => restarted.dispose('test').catch(() => {}));
  await restarted.ready;
  assert.equal((await restarted.health()).retention_overflow_records, 1, 'overflow evidence survives restart');
  const afterRestart = await restarted.runRetention({ now: NOW });
  assert.deepEqual(afterRestart.removed, [], 'retention stays disabled for the overflowed watcher after restart');
  for (const file of allFiles) assert.equal(existsSync(file), true);
});
