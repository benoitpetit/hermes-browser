// REL-13 design-review turn 2 — watcher store-write filtering and quarantine.
//
// Review finding: persistAll snapshotted EVERY watcher, so a persistent peer
// could persist persist:false (ephemeral) records; leaked raw persist:false
// records must instead quarantine with raw bytes preserved and zero rewrite,
// and retention must delete nothing while health/recovery is latched.
//
// Pins the scheduler precedent (src/scheduler.mjs persistentJobs() filter +
// 'ephemeral_job_persisted' quarantine) for the watcher store:
//   - every store write filters to persist!==false;
//   - ephemeral-first/persistent-second AND the reverse order;
//   - both write paths (direct start write and finalize/background write);
//   - mixed restart with a leaked raw persist:false record → quarantine,
//     raw bytes preserved, zero rewrite, latch, retention deletes nothing.
//
// All fixtures are synthetic; no real user files.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { toolErrorResult } from '../src/errors.mjs';
import { createWatcherManager } from '../src/watch.mjs';
import { registerIsolation } from './test-isolation.mjs';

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
      return {};
    },
  };
  return broker;
}

function makeManager(iso, store) {
  return createWatcherManager({
    broker: fakeBroker(),
    outputRoot: iso.root,
    allowedRoots: [iso.root],
    watchers: store,
  });
}

const pollingOptions = (overrides = {}) => ({
  tab_id: 1,
  interval_ms: 250,
  include_network: false,
  include_console: false,
  max_events: 10,
  ...overrides,
});

const storeIds = (store) => store.items.map((item) => item?.id).sort();

test('PERSIST-FILTER: ephemeral-first then persistent — the persistent peer must not persist the ephemeral record (start write path)', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel13-filter-eph-first-' });
  const store = syntheticStore();
  const manager = makeManager(iso, store);
  t.after(() => manager.dispose('test').catch(() => {}));

  const ephemeral = await manager.start(pollingOptions({ tab_id: 1, persist: false }));
  const persistent = await manager.start(pollingOptions({ tab_id: 2, persist: true }));

  assert.deepEqual(
    storeIds(store),
    [persistent.watcher_id],
    'after the persistent start write, the store contains ONLY the persistent record (ephemeral-first order)',
  );
  assert.equal(store.items.some((item) => item.id === ephemeral.watcher_id), false, 'the ephemeral record never reaches the store');

  await manager.stop(ephemeral.watcher_id).catch(() => {});
  await manager.stop(persistent.watcher_id);
  assert.deepEqual(storeIds(store), [persistent.watcher_id], 'stopping both still leaves only the persistent record');
});

test('PERSIST-FILTER: persistent-first then ephemeral (reverse order) — store keeps only the persistent record', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel13-filter-pers-first-' });
  const store = syntheticStore();
  const manager = makeManager(iso, store);
  t.after(() => manager.dispose('test').catch(() => {}));

  const persistent = await manager.start(pollingOptions({ tab_id: 1, persist: true }));
  const ephemeral = await manager.start(pollingOptions({ tab_id: 2, persist: false }));

  assert.deepEqual(storeIds(store), [persistent.watcher_id], 'reverse order: only the persistent record is stored');
  assert.equal(store.items.some((item) => item.id === ephemeral.watcher_id), false);

  await manager.stop(persistent.watcher_id);
  await manager.stop(ephemeral.watcher_id).catch(() => {});
  assert.deepEqual(storeIds(store), [persistent.watcher_id]);
});

test('PERSIST-FILTER: the finalize/background write path also filters ephemeral records', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel13-filter-finalize-' });
  const store = syntheticStore();
  const manager = makeManager(iso, store);
  t.after(() => manager.dispose('test').catch(() => {}));

  const ephemeral = await manager.start(pollingOptions({ tab_id: 1, persist: false }));
  const persistent = await manager.start(pollingOptions({ tab_id: 2, persist: true }));
  const writesBefore = store.writes;

  // Stopping the PERSISTENT watcher triggers finalize → persist → persistAll.
  // That snapshot must still exclude the running ephemeral watcher.
  await manager.stop(persistent.watcher_id);
  assert.ok(store.writes > writesBefore, 'the finalize path wrote to the store');
  assert.deepEqual(
    storeIds(store),
    [persistent.watcher_id],
    'the finalize/background write path filters persist:false records too',
  );
  assert.equal(store.items.some((item) => item.id === ephemeral.watcher_id), false);

  // Stopping the ephemeral watcher itself must not write it either.
  const writesBeforeEphemeralStop = store.writes;
  await manager.stop(ephemeral.watcher_id);
  assert.deepEqual(storeIds(store), [persistent.watcher_id]);
  assert.equal(store.items.some((item) => item.persist === false), false, 'no persisted record carries persist:false');
  assert.ok(store.writes >= writesBeforeEphemeralStop);
});

test('PERSIST-FILTER: mixed restart — a leaked raw persist:false record quarantines with raw bytes preserved and zero rewrite', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel13-filter-mixed-restart-' });
  const store = syntheticStore();
  const leaked = {
    id: 'watch_9',
    tab_id: 3,
    mode: 'polling',
    outputDir: null,
    startedAt: Date.now(),
    events: [],
    eventSeq: 0,
    persist: false, // leaked by the turn-1 persistAll bug
  };
  const valid = {
    id: 'watch_1',
    tab_id: 1,
    mode: 'polling',
    outputDir: null,
    startedAt: Date.now(),
    events: [],
    eventSeq: 0,
    persist: true,
  };
  store.items = [valid, leaked];
  const rawBefore = JSON.stringify(store.items);

  const manager = makeManager(iso, store);
  t.after(() => manager.dispose('test').catch(() => {}));
  await manager.ready;

  const health = await manager.health();
  assert.equal(health.ok, false, 'a leaked ephemeral record latches health');
  assert.equal(health.quarantined_records, 1, 'exactly the leaked record is quarantined');
  assert.equal(health.recovery_required, true);
  assert.equal(health.restore_error?.code, 'STATE_QUARANTINED_RECORDS');
  assert.equal(store.writes, 0, 'zero rewrite: raw bytes are preserved while quarantined');
  assert.equal(JSON.stringify(store.items), rawBefore, 'the raw store bytes are untouched');

  const listed = await manager.list();
  assert.deepEqual(listed.map((entry) => entry.watcher_id), ['watch_1'], 'only the valid record restores (read-only, stopped)');
  assert.equal(listed[0].status, 'stopped');

  // Retention deletes nothing while latched.
  const report = await manager.runRetention({ now: Date.now() });
  assert.deepEqual(report.removed, [], 'retention deletes nothing while health is latched');

  // New watchers are blocked until explicit recovery + restart.
  await assert.rejects(
    () => manager.start(pollingOptions()),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED',
  );

  // Out-of-band recovery does not clear the latch; a fresh manager after
  // recovery+restart works (mirrors the REVIEW-5 contract).
  await store.recover();
  assert.equal((await manager.health()).ok, false, 'out-of-band recovery does not clear the latch');
  const restarted = makeManager(iso, store);
  t.after(() => restarted.dispose('test').catch(() => {}));
  assert.equal((await restarted.health()).ok, true, 'a fresh manager after recovery and restart is healthy');
});

test('V3 RULE (deliberate migration): persist:false combined with output_dir fails BEFORE any file/state side effect with structured EPHEMERAL_OUTPUT_DIR_FORBIDDEN', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel13-v3-ephemeral-output-dir-' });
  const store = syntheticStore();
  const broker = fakeBroker();
  const manager = createWatcherManager({
    broker,
    outputRoot: iso.root,
    allowedRoots: [iso.root],
    watchers: store,
  });
  t.after(() => manager.dispose('test').catch(() => {}));
  const outputDir = path.join(iso.root, 'eph-out');

  await assert.rejects(
    () => manager.start(pollingOptions({ tab_id: 1, persist: false, output_dir: outputDir })),
    (error) => {
      assert.equal(error.code, 'EPHEMERAL_OUTPUT_DIR_FORBIDDEN');
      assert.match(error.code, /^[A-Z][A-Z0-9_]{1,63}$/, 'the code is a safe structured identifier');
      const structured = toolErrorResult(error);
      assert.equal(structured.isError, true);
      assert.equal(structured.structuredContent?.code, 'EPHEMERAL_OUTPUT_DIR_FORBIDDEN');
      return true;
    },
    'persist:false + output_dir must be rejected at the manager boundary',
  );
  assert.equal(existsSync(outputDir), false, 'no directory is created (zero file side effects)');
  assert.equal(store.writes, 0, 'zero state side effects');
  assert.equal(broker.calls.length, 0, 'zero broker side effects');
  assert.deepEqual(await manager.list(), [], 'no watcher is inserted');

  // Ephemeral watchers remain allowed when memory-only (no output_dir).
  const ephemeral = await manager.start(pollingOptions({ tab_id: 2, persist: false }));
  assert.equal(ephemeral.status, 'running', 'memory-only ephemeral watchers still start');
  await manager.stop(ephemeral.watcher_id);
  assert.deepEqual(storeIds(store), [], 'the memory-only ephemeral watcher never reaches the store');

  // persist:true + output_dir is unchanged (preservation).
  const persistent = await manager.start(pollingOptions({ tab_id: 3, persist: true, output_dir: outputDir }));
  assert.equal(persistent.status, 'running');
  await manager.stop(persistent.watcher_id);
  assert.deepEqual(storeIds(store), [persistent.watcher_id]);
});
