import test from 'node:test';
import assert from 'node:assert/strict';
import { createScheduler } from '../src/scheduler.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const flush = () => new Promise((resolve) => setImmediate(resolve));

// Synthetic store whose read/write failures can be toggled mid-test. Error
// messages deliberately carry path/key canaries: health() must never echo them.
// Methods may be sync or async; consumers must await either form.
function syntheticStore() {
  const store = {
    items: [],
    failReads: false,
    failWrites: false,
    failOnWrite: null,
    reads: 0,
    writes: 0,
    read() {
      store.reads += 1;
      if (store.failReads) {
        const error = new Error('decrypt failed for /home/ben/.hermes/state/jobs.json key=SECRET-KEY-MATERIAL');
        error.code = 'STATE_DECRYPT_FAILED';
        throw error;
      }
      return structuredClone(store.items);
    },
    write(items) {
      store.writes += 1;
      if (store.failWrites || store.failOnWrite === store.writes) {
        const error = new Error('write failed for /home/ben/.hermes/state/jobs.json key=SECRET-KEY-MATERIAL');
        error.code = 'STATE_WRITE_FAILED';
        throw error;
      }
      store.items = structuredClone(items);
      return items;
    },
    clear() {
      store.writes += 1;
      if (store.failWrites) {
        const error = new Error('clear failed for /home/ben/.hermes/state/jobs.json key=SECRET-KEY-MATERIAL');
        error.code = 'STATE_WRITE_FAILED';
        throw error;
      }
      store.items = [];
    },
    // Out-of-band recovery, mimicking state-store recover(): the failure is
    // cleared inside the store without involving the manager.
    recover() {
      store.failReads = false;
      store.failWrites = false;
      store.items = [];
    },
  };
  return store;
}

const validJob = (overrides = {}) => ({
  id: 'sched_1',
  name: 'stored job',
  tab_id: 1,
  steps: [{ action: 'browser_wait', params: {} }],
  status: 'scheduled',
  runs: 0,
  maxRuns: 1,
  intervalMs: 0,
  createdAt: Date.now() - 10000,
  nextRunAt: Date.now() + 60000,
  persist: true,
  ...overrides,
});

function makeScheduler(store, overrides = {}) {
  const runs = [];
  const scheduler = createScheduler({
    jobsStore: store,
    runWorkflow: async (job) => {
      runs.push(job.id);
      return { ok: true, completed: job.steps.length, total: job.steps.length };
    },
    ...overrides,
  });
  return { scheduler, runs };
}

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

const createArgs = { tab_id: 1, delayMs: 60000, steps: [{ action: 'browser_wait', params: {} }] };
const healthy = { ok: true, restore_error: null, recovery_required: false, restart_required: false };

test('REL-10 scheduler factory is synchronous and immediate calls await deferred ready restore', async (t) => {
  const store = syntheticStore();
  store.items = [validJob()];
  let releaseRead;
  const gate = new Promise((resolve) => { releaseRead = resolve; });
  store.read = async () => {
    store.reads += 1;
    await gate;
    return store.items;
  };

  const { scheduler } = makeScheduler(store);
  cleanup(t, scheduler);
  assert.ok(scheduler.ready instanceof Promise);
  assert.equal(store.reads, 0, 'the factory must not perform store I/O in its constructor');

  // Both a read and a mutation are requested before restoration can finish.
  const listing = scheduler.list();
  const creating = scheduler.create(createArgs);
  await flush();
  assert.equal(store.reads, 1, 'ready started exactly one deferred restore');
  let listingSettled = false;
  void listing.then(() => { listingSettled = true; });
  await flush();
  assert.equal(listingSettled, false, 'list raced ahead of ready');

  releaseRead();
  const listed = await listing;
  const created = await creating;
  assert.equal(listed.length, 1, 'list waited for and returned the restored job');
  assert.equal(listed[0].job_id, 'sched_1');
  assert.equal(listed[0].status, 'paused');
  assert.equal(created.persisted, true);
  assert.deepEqual(
    new Set((await scheduler.list()).map((job) => job.job_id)),
    new Set(['sched_1', created.job_id]),
    'the immediate create serialized after restore instead of overwriting it',
  );
  assert.deepEqual(
    new Set(store.items.map((job) => job.id)),
    new Set(['sched_1', created.job_id]),
  );
});

test('REL-10 scheduler latches a store read failure: ready resolves, health is safe, mutations fail closed', async (t) => {
  const store = syntheticStore();
  store.items = [validJob()];
  store.failReads = true;
  const { scheduler, runs } = makeScheduler(store);
  cleanup(t, scheduler);
  await scheduler.ready;

  const health = await scheduler.health();
  assert.equal(health.ok, false);
  assert.equal(health.recovery_required, true);
  assert.equal(health.restart_required, true);
  assert.equal(health.restore_error.code, 'STATE_DECRYPT_FAILED');
  assert.equal(typeof health.restore_error.message, 'string');
  assertSafeHealth(health);

  // Read-only surfaces remain available; the empty list is not silent because
  // health() reports the latch and every mutation refuses to proceed.
  assert.deepEqual(await scheduler.list(), []);
  await assert.rejects(() => scheduler.status('sched_1'), /not found/i);

  for (const mutate of [
    () => scheduler.create(createArgs),
    () => scheduler.cancel('sched_1'),
    () => scheduler.resume('sched_1', { approvedBy: 'tester' }),
    () => scheduler.remove('sched_1'),
    () => scheduler.purge(),
  ]) {
    await assert.rejects(mutate, (error) => error.code === 'STATE_RECOVERY_REQUIRED');
  }
  assert.deepEqual(runs, []);
  assert.equal(store.writes, 0, 'a latched scheduler must not write to the store');
});

test('REL-10 scheduler health falls back to a safe code for uncoded or unsafe store errors', async (t) => {
  const store = syntheticStore();
  store.read = () => {
    const error = new Error('random failure with /secret/path and KEY-MATERIAL-123');
    error.code = 'SECRET_KEY_MATERIAL_123';
    throw error;
  };
  const { scheduler } = makeScheduler(store);
  cleanup(t, scheduler);
  await scheduler.ready;
  const health = await scheduler.health();
  assert.equal(health.ok, false);
  assert.equal(health.recovery_required, true);
  assert.equal(health.restart_required, true);
  assert.equal(health.restore_error.code, 'STATE_READ_FAILED');
  assertSafeHealth(health);
});

test('REL-10 scheduler surfaces a direct write failure, latches, and blocks further mutations', async (t) => {
  const store = syntheticStore();
  const { scheduler } = makeScheduler(store);
  cleanup(t, scheduler);
  assert.deepEqual(await scheduler.health(), healthy);

  store.failWrites = true;
  await assert.rejects(
    () => scheduler.create(createArgs),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED',
  );
  assert.deepEqual(await scheduler.list(), [], 'a failed creation write must leave no in-memory job');

  const health = await scheduler.health();
  assert.equal(health.ok, false);
  assert.equal(health.recovery_required, true);
  assert.equal(health.restart_required, true);
  assert.equal(health.restore_error.code, 'STATE_WRITE_FAILED');
  assertSafeHealth(health);

  const writesAfterLatch = store.writes;
  await assert.rejects(() => scheduler.purge(), (error) => error.code === 'STATE_RECOVERY_REQUIRED');
  await assert.rejects(
    () => scheduler.create({ ...createArgs, persist: false }),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED',
  );
  assert.equal(store.writes, writesAfterLatch);
  assert.deepEqual(await scheduler.list(), []);
});

test('REL-10 scheduler background timer write failure latches without unhandled rejections', async (t) => {
  const store = syntheticStore();
  const { scheduler, runs } = makeScheduler(store);
  cleanup(t, scheduler);
  // Create succeeds as write #1; the timer's pre-run persistence is write #2
  // and fails deterministically, independent of timer/microtask timing.
  store.failOnWrite = 2;
  const job = await scheduler.create({ tab_id: 1, delayMs: 5, steps: [{ action: 'browser_wait', params: {} }] });
  assert.equal(store.items.length, 1);

  const unhandled = [];
  const onUnhandled = (error) => unhandled.push(error);
  process.on('unhandledRejection', onUnhandled);
  try {
    await sleep(150);
    assert.deepEqual(runs, [job.job_id], 'the armed job still executed in memory');
    assert.equal((await scheduler.status(job.job_id)).status, 'completed');

    const health = await scheduler.health();
    assert.equal(health.ok, false, 'the background write failure must latch');
    assert.equal(health.recovery_required, true);
    assert.equal(health.restart_required, true);
    assert.equal(health.restore_error.code, 'STATE_WRITE_FAILED');
    assertSafeHealth(health);

    const writesAfterLatch = store.writes;
    await sleep(80);
    assert.equal(store.writes, writesAfterLatch);
    assert.equal(store.items[0].status, 'scheduled');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  assert.deepEqual(unhandled, [], 'background persistence must not produce unhandled rejections');
});

test('REL-10 scheduler latch is not cleared by out-of-band store recovery; a fresh manager after restart works', async (t) => {
  const store = syntheticStore();
  store.failReads = true;
  const { scheduler } = makeScheduler(store);
  cleanup(t, scheduler);
  await scheduler.ready;
  assert.equal((await scheduler.health()).ok, false);

  await store.recover();
  assert.equal(store.failReads, false, 'the store itself recovered out-of-band');

  const health = await scheduler.health();
  assert.equal(health.ok, false);
  assert.equal(health.recovery_required, true);
  assert.equal(health.restart_required, true);
  await assert.rejects(
    () => scheduler.create(createArgs),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED',
  );

  const { scheduler: restarted } = makeScheduler(store);
  cleanup(t, restarted);
  assert.deepEqual(await restarted.health(), healthy);
  const created = await restarted.create(createArgs);
  assert.equal(created.persisted, true);
  assert.equal(store.items.length, 1);
});

test('REL-10 scheduler dispose awaits ready, blocks mutations and timers, and keeps read-only surfaces', async (t) => {
  const store = syntheticStore();
  const { scheduler, runs } = makeScheduler(store);
  const job = await scheduler.create({ tab_id: 1, delayMs: 20, steps: [{ action: 'browser_wait', params: {} }] });
  await scheduler.dispose();
  await scheduler.dispose(); // idempotent
  cleanup(t, scheduler);

  for (const mutate of [
    () => scheduler.create(createArgs),
    () => scheduler.cancel(job.job_id),
    () => scheduler.resume(job.job_id, { approvedBy: 'tester' }),
    () => scheduler.remove(job.job_id),
    () => scheduler.purge(),
  ]) {
    await assert.rejects(mutate, /disposed/i);
  }

  assert.equal((await scheduler.list()).length, 1);
  assert.equal((await scheduler.status(job.job_id)).job_id, job.job_id);
  assert.equal((await scheduler.health()).ok, true);

  await sleep(80);
  assert.deepEqual(runs, []);
  assert.equal(store.writes, 1, 'dispose performed no store writes');
});

test('REL-10 scheduler dispose requested immediately still awaits ready before cleaning up', async () => {
  const store = syntheticStore();
  let releaseRead;
  const gate = new Promise((resolve) => { releaseRead = resolve; });
  store.read = async () => {
    store.reads += 1;
    await gate;
    return [];
  };
  const { scheduler, runs } = makeScheduler(store);
  const disposing = scheduler.dispose();
  await flush();
  assert.equal(store.reads, 1);
  let disposed = false;
  void disposing.then(() => { disposed = true; });
  await flush();
  assert.equal(disposed, false, 'dispose raced ahead of ready');
  releaseRead();
  await disposing;
  await assert.rejects(() => scheduler.create(createArgs), /disposed/i);
  assert.deepEqual(runs, []);
});

test('REL-10 scheduler preserves REL-06 quarantine semantics: coded latch, explicit remove recovers without restart', async (t) => {
  const store = syntheticStore();
  store.items = [validJob({ id: 'sched_bad', createdAt: null }), validJob({ id: 'sched_good' })];
  const { scheduler } = makeScheduler(store);
  cleanup(t, scheduler);

  const health = await scheduler.health();
  assert.equal(health.ok, false);
  assert.equal(health.recovery_required, true);
  assert.equal(health.restart_required, false);
  assert.equal(health.restore_error, null);
  assert.equal((await scheduler.status('sched_bad')).quarantined, true);
  assert.equal((await scheduler.status('sched_good')).persistence_latched, true);

  await assert.rejects(
    () => scheduler.create(createArgs),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED',
  );
  await assert.rejects(
    () => scheduler.resume('sched_good', { approvedBy: 'tester' }),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED',
  );

  await scheduler.remove('sched_bad');
  assert.deepEqual(await scheduler.health(), healthy);
  const resumed = await scheduler.resume('sched_good', { approvedBy: 'tester' });
  assert.equal(resumed.status, 'scheduled');
  await scheduler.cancel('sched_good');
});
