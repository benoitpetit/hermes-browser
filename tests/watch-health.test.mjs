import test from 'node:test';
import assert from 'node:assert/strict';
import { createWatcherManager } from '../src/watch.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const flush = () => new Promise((resolve) => setImmediate(resolve));

async function waitFor(predicate, message, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(10);
  }
  assert.fail(message);
}

// Synthetic store whose read/write failures can be toggled mid-test. Error
// messages deliberately carry path/key canaries: health() must never echo them.
// Methods may be sync or async; consumers must await either form.
function syntheticStore() {
  const store = {
    items: [],
    failReads: false,
    failWrites: false,
    reads: 0,
    writes: 0,
    read() {
      store.reads += 1;
      if (store.failReads) {
        const error = new Error('decrypt failed for /home/ben/.hermes/state/watchers.json key=SECRET-KEY-MATERIAL');
        error.code = 'STATE_DECRYPT_FAILED';
        throw error;
      }
      return store.items;
    },
    write(items) {
      store.writes += 1;
      if (store.failWrites) {
        const error = new Error('write failed for /home/ben/.hermes/state/watchers.json key=SECRET-KEY-MATERIAL');
        error.code = 'STATE_WRITE_FAILED';
        throw error;
      }
      store.items = items;
      return items;
    },
    recover() {
      store.failReads = false;
      store.failWrites = false;
      store.items = [];
    },
  };
  return store;
}

function fakeBroker() {
  const listeners = new Set();
  const broker = {
    listeners,
    calls: [],
    on(event, listener) {
      if (event === 'browser_event') listeners.add(listener);
    },
    off(event, listener) {
      if (event === 'browser_event') listeners.delete(listener);
    },
    emit(message) {
      for (const listener of [...listeners]) listener(message);
    },
    count(method) {
      return broker.calls.filter((call) => call.method === method).length;
    },
    async request(method, params) {
      broker.calls.push({ method, params });
      if (method === 'browser.snapshot') return { text: 'dom', title: 'Test', url: 'https://example.test/' };
      if (method === 'browser.network.list') return [];
      if (method === 'browser.console') return [];
      return {};
    },
  };
  return broker;
}

const pollingOptions = (overrides = {}) => ({
  tab_id: 1,
  interval_ms: 250,
  include_network: false,
  include_console: false,
  ...overrides,
});

const storedWatcher = (overrides = {}) => ({
  id: 'watch_1',
  mode: 'polling',
  tab_id: 1,
  intervalMs: 1000,
  durationMs: 0,
  includeDom: true,
  includeNetwork: false,
  includeConsole: false,
  includeScreenshots: false,
  outputDir: null,
  maxEvents: 1000,
  startedAt: Date.now() - 10000,
  stoppedAt: Date.now() - 5000,
  reason: 'stopped',
  lastError: null,
  fileError: null,
  consecutiveErrors: 0,
  totalErrors: 0,
  overflow: false,
  eventSeq: 0,
  events: [],
  persist: true,
  ...overrides,
});

function cleanup(t, manager) {
  t.after(async () => {
    try {
      await manager.dispose?.();
    } catch {
      // Best-effort test cleanup; assertions above own the behavior under test.
    }
  });
}

function assertSafeHealth(health) {
  const serialized = JSON.stringify(health);
  assert.doesNotMatch(serialized, /SECRET-KEY-MATERIAL/, 'health must not leak key material');
  assert.doesNotMatch(serialized, /\/home\/ben/, 'health must not leak paths');
}

// REVIEW-5: health gained the additive quarantined_records metadata field.
// DESIGN-REVIEW-3 (turn 3): health gained the additive
// retention_overflow_records metadata field (runtime inventory-overflow
// evidence; 0 in the healthy case).
const healthy = { ok: true, restore_error: null, recovery_required: false, restart_required: false, quarantined_records: 0, retention_overflow_records: 0 };

test('REL-10 watcher factory is synchronous and immediate calls await deferred ready restore', async (t) => {
  const store = syntheticStore();
  store.items = [storedWatcher()];
  let releaseRead;
  const gate = new Promise((resolve) => { releaseRead = resolve; });
  store.read = async () => {
    store.reads += 1;
    await gate;
    return store.items;
  };

  const broker = fakeBroker();
  const manager = createWatcherManager({ broker, watchers: store });
  cleanup(t, manager);
  assert.ok(manager.ready instanceof Promise);
  assert.equal(store.reads, 0, 'the factory must not perform store I/O in its constructor');

  const listing = manager.list();
  const starting = manager.start(pollingOptions({ tab_id: 2 }));
  await flush();
  assert.equal(store.reads, 1);
  let listingSettled = false;
  void listing.then(() => { listingSettled = true; });
  await flush();
  assert.equal(listingSettled, false, 'list raced ahead of ready');

  releaseRead();
  const listed = await listing;
  assert.equal(listed.length, 1, 'list waited for and returned the restored watcher');
  assert.equal(listed[0].watcher_id, 'watch_1');
  assert.equal(listed[0].status, 'stopped');
  const started = await starting;
  assert.equal(started.status, 'running');
  assert.deepEqual(
    new Set((await manager.list()).map((watcher) => watcher.watcher_id)),
    new Set(['watch_1', started.watcher_id]),
    'the immediate start serialized after restore instead of overwriting it',
  );
  assert.deepEqual(new Set(store.items.map((watcher) => watcher.id)), new Set(['watch_1', started.watcher_id]));
});

test('REL-10 watcher manager latches a store read failure: ready resolves, list works, start fails closed', async (t) => {
  const store = syntheticStore();
  store.failReads = true;
  const broker = fakeBroker();
  const manager = createWatcherManager({ broker, watchers: store });
  cleanup(t, manager);
  await manager.ready;

  const health = await manager.health();
  assert.equal(health.ok, false);
  assert.equal(health.recovery_required, true);
  assert.equal(health.restart_required, true);
  assert.equal(health.restore_error.code, 'STATE_DECRYPT_FAILED');
  assert.equal(typeof health.restore_error.message, 'string');
  assertSafeHealth(health);

  assert.deepEqual(await manager.list(), []);
  await assert.rejects(() => manager.status('watch_1'), /unknown watcher/i);

  await assert.rejects(
    () => manager.start(pollingOptions()),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED' && /recovery/i.test(error.message),
  );
  await assert.rejects(
    () => manager.start(pollingOptions({ persist: false })),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED' && /recovery/i.test(error.message),
  );
  assert.deepEqual(await manager.list(), []);
  assert.equal(store.writes, 0, 'a latched manager must not write to the store');
  assert.equal(broker.count('browser.snapshot'), 0, 'no polling may start while latched');
});

test('REL-10 watcher start write failure surfaces coded, rolls back insertion, and latches', async (t) => {
  const store = syntheticStore();
  store.failWrites = true;
  const broker = fakeBroker();
  const manager = createWatcherManager({ broker, watchers: store });
  cleanup(t, manager);
  assert.equal((await manager.health()).ok, true);

  const unhandled = [];
  const onUnhandled = (error) => unhandled.push(error);
  process.on('unhandledRejection', onUnhandled);
  try {
    await assert.rejects(
      () => manager.start(pollingOptions()),
      (error) => error.code === 'STATE_RECOVERY_REQUIRED' && /recovery/i.test(error.message),
    );
    assert.deepEqual(await manager.list(), []);
    assert.deepEqual(store.items, []);
    assert.equal(broker.listeners.size, 0, 'no broker listener may leak from a failed start');

    const health = await manager.health();
    assert.equal(health.ok, false);
    assert.equal(health.recovery_required, true);
    assert.equal(health.restart_required, true);
    assert.equal(health.restore_error.code, 'STATE_WRITE_FAILED');
    assertSafeHealth(health);
    await sleep(100);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  assert.deepEqual(unhandled, [], 'a failed start must not produce unhandled rejections');
});

test('REL-10 watcher events-mode start write failure still cleans up the attempted stream exactly once', async (t) => {
  const store = syntheticStore();
  store.failWrites = true;
  const broker = fakeBroker();
  const manager = createWatcherManager({ broker, watchers: store });
  cleanup(t, manager);

  await assert.rejects(
    () => manager.start({ tab_id: 9, mode: 'events' }),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED',
  );
  assert.deepEqual(await manager.list(), []);
  assert.deepEqual(store.items, []);
  assert.equal(broker.listeners.size, 0);
  assert.equal(broker.count('browser.watch.events_stop'), 1, 'the attempted stream is cleaned up exactly once');
  assert.equal((await manager.health()).ok, false);
});

test('REL-10 watcher background finalize write failure latches without blocking cleanup or unhandled rejections', async (t) => {
  const store = syntheticStore();
  const broker = fakeBroker();
  const manager = createWatcherManager({ broker, watchers: store });
  cleanup(t, manager);
  const started = await manager.start(pollingOptions());
  assert.equal(store.items.length, 1);

  const unhandled = [];
  const onUnhandled = (error) => unhandled.push(error);
  process.on('unhandledRejection', onUnhandled);
  try {
    store.failWrites = true;
    const stopped = await manager.stop(started.watcher_id);
    assert.equal(stopped.status, 'stopped');
    assert.equal((await manager.status(started.watcher_id)).status, 'stopped');

    const health = await manager.health();
    assert.equal(health.ok, false, 'the finalize write failure must latch');
    assert.equal(health.recovery_required, true);
    assert.equal(health.restart_required, true);
    assert.equal(health.restore_error.code, 'STATE_WRITE_FAILED');
    assertSafeHealth(health);

    const writesAfterLatch = store.writes;
    await sleep(300);
    assert.equal(store.writes, writesAfterLatch);
    assert.equal(store.items[0].reason ?? null, null, 'the failed write did not reach the store');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  assert.deepEqual(unhandled, [], 'background finalize must not produce unhandled rejections');
});

test('REL-10 watcher tab detach still finalizes while latched (REL-09 cleanup preserved)', async (t) => {
  const store = syntheticStore();
  const broker = fakeBroker();
  const manager = createWatcherManager({ broker, watchers: store });
  cleanup(t, manager);
  const started = await manager.start(pollingOptions({ tab_id: 7 }));
  assert.equal(broker.listeners.size, 1, 'the detach listener is registered while a watcher runs');

  const unhandled = [];
  const onUnhandled = (error) => unhandled.push(error);
  process.on('unhandledRejection', onUnhandled);
  try {
    store.failWrites = true;
    broker.emit({ method: 'Hermes.tabDetached', tab_id: 7, event: {} });
    await waitFor(async () => (await manager.status(started.watcher_id)).status === 'stopped', 'detached watcher did not finalize');
    assert.equal((await manager.status(started.watcher_id)).reason, 'tab_detached');
    await waitFor(() => broker.listeners.size === 0, 'detach listener leaked after finalize');
    assert.equal((await manager.health()).ok, false, 'the finalize write failure latched');
    await sleep(50);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  assert.deepEqual(unhandled, [], 'the detach path must not produce unhandled rejections');
});

test('REL-10 watcher latch is not cleared by out-of-band store recovery; a fresh manager after restart works', async (t) => {
  const store = syntheticStore();
  store.failReads = true;
  const broker = fakeBroker();
  const manager = createWatcherManager({ broker, watchers: store });
  cleanup(t, manager);
  await manager.ready;
  assert.equal((await manager.health()).ok, false);

  await store.recover();
  assert.equal(store.failReads, false, 'the store itself recovered out-of-band');

  assert.equal((await manager.health()).ok, false);
  assert.equal((await manager.health()).restart_required, true);
  await assert.rejects(
    () => manager.start(pollingOptions()),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED',
  );
  await manager.dispose();

  const restartedBroker = fakeBroker();
  const restarted = createWatcherManager({ broker: restartedBroker, watchers: store });
  cleanup(t, restarted);
  assert.deepEqual(await restarted.health(), healthy);
  const started = await restarted.start(pollingOptions());
  assert.equal(started.status, 'running');
  assert.equal(store.items.length, 1);
  await restarted.dispose();
});

test('REL-10 watcher dispose while latched still completes cleanup and blocks new starts', async (t) => {
  const store = syntheticStore();
  const broker = fakeBroker();
  const manager = createWatcherManager({ broker, watchers: store });
  cleanup(t, manager);
  const first = await manager.start(pollingOptions({ tab_id: 1 }));
  const second = await manager.start(pollingOptions({ tab_id: 2 }));

  store.failWrites = true;
  await manager.stop(first.watcher_id);
  assert.equal((await manager.health()).ok, false);

  const unhandled = [];
  const onUnhandled = (error) => unhandled.push(error);
  process.on('unhandledRejection', onUnhandled);
  try {
    await manager.dispose('server_shutdown');
    assert.equal((await manager.status(second.watcher_id)).status, 'stopped');
    assert.equal((await manager.status(second.watcher_id)).reason, 'server_shutdown');
    assert.equal(broker.listeners.size, 0, 'dispose removed the last broker listener');
    assert.deepEqual(await manager.dispose('server_shutdown'), [], 'dispose is idempotent');

    assert.equal((await manager.health()).ok, false);
    assert.equal((await manager.health()).restart_required, true);
    await assert.rejects(() => manager.start(pollingOptions({ tab_id: 3 })), /disposed|recovery/i);
    await sleep(50);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  assert.deepEqual(unhandled, [], 'dispose while latched must not produce unhandled rejections');
});

test('REL-10 healthy watcher manager exposes additive health and dispose blocks starts', async (t) => {
  const store = syntheticStore();
  const broker = fakeBroker();
  const manager = createWatcherManager({ broker, watchers: store });
  cleanup(t, manager);
  assert.deepEqual(await manager.health(), healthy);

  const started = await manager.start(pollingOptions());
  assert.equal(started.status, 'running');
  await manager.dispose('server_shutdown');
  assert.equal((await manager.status(started.watcher_id)).reason, 'server_shutdown');
  assert.equal((await manager.health()).ok, true, 'dispose itself is not a degradation');
  await assert.rejects(() => manager.start(pollingOptions({ tab_id: 2 })), /disposed/i);
  assert.equal((await manager.list()).length, 1, 'read-only list remains available after dispose');
});

// REVIEW-5: malformed persisted entries are quarantined in place (raw bytes
// preserved, no restore rewrite) instead of being silently dropped, with an
// additive health.quarantined_records count and STATE_RECOVERY_REQUIRED
// mutation blocking until explicit recovery plus a restart.
test('REVIEW-5 watcher quarantine latch is not cleared by out-of-band store recovery; a fresh manager after restart works', async (t) => {
  const store = syntheticStore();
  store.items = [null, { id: '' }, storedWatcher()];
  const broker = fakeBroker();
  const manager = createWatcherManager({ broker, watchers: store });
  cleanup(t, manager);
  await manager.ready;

  const health = await manager.health();
  assert.equal(health.ok, false);
  assert.equal(health.quarantined_records, 2);
  assert.equal(health.recovery_required, true);
  assert.equal(health.restart_required, true);
  assert.equal(health.restore_error.code, 'STATE_QUARANTINED_RECORDS');
  assertSafeHealth(health);
  assert.equal((await manager.list()).length, 1, 'valid watchers remain read-only and stopped');
  assert.equal((await manager.list())[0].status, 'stopped');
  await assert.rejects(
    () => manager.start(pollingOptions()),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED',
  );
  assert.equal(store.writes, 0, 'a quarantined manager must not rewrite the store');

  await store.recover();
  assert.equal(store.items.length, 0, 'the store itself recovered out-of-band');
  assert.equal((await manager.health()).ok, false, 'out-of-band recovery does not clear the latch');
  await assert.rejects(
    () => manager.start(pollingOptions()),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED',
  );

  const restartedBroker = fakeBroker();
  const restarted = createWatcherManager({ broker: restartedBroker, watchers: store });
  cleanup(t, restarted);
  assert.deepEqual(await restarted.health(), healthy);
  const started = await restarted.start(pollingOptions());
  assert.equal(started.status, 'running');
  await restarted.dispose();
});
