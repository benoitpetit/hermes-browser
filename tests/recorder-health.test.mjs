import test from 'node:test';
import assert from 'node:assert/strict';
import { createRecorder } from '../src/recorder.mjs';

const flush = () => new Promise((resolve) => setImmediate(resolve));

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
        const error = new Error('decrypt failed for /home/ben/.hermes/state/recordings.json key=SECRET-KEY-MATERIAL');
        error.code = 'STATE_DECRYPT_FAILED';
        throw error;
      }
      return store.items;
    },
    write(items) {
      store.writes += 1;
      if (store.failWrites) {
        const error = new Error('write failed for /home/ben/.hermes/state/recordings.json key=SECRET-KEY-MATERIAL');
        error.code = 'STATE_WRITE_FAILED';
        throw error;
      }
      store.items = items;
      return items;
    },
    clear() {
      store.writes += 1;
      if (store.failWrites) {
        const error = new Error('clear failed for /home/ben/.hermes/state/recordings.json key=SECRET-KEY-MATERIAL');
        error.code = 'STATE_WRITE_FAILED';
        throw error;
      }
      store.items = [];
    },
    recover() {
      store.failReads = false;
      store.failWrites = false;
      store.items = [];
    },
  };
  return store;
}

const storedRecording = (overrides = {}) => ({
  id: 'rec_1',
  tab_id: 1,
  name: 'stored',
  steps: [{ action: 'browser_wait', params: {} }],
  overflow: false,
  startedAt: Date.now() - 10000,
  stoppedAt: Date.now() - 5000,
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

// REVIEW-1: health gained the additive quarantined_records metadata field.
const healthy = { ok: true, restore_error: null, recovery_required: false, restart_required: false, quarantined_records: 0 };

test('REL-10 recorder factory is synchronous and immediate calls await deferred ready restore', async (t) => {
  const store = syntheticStore();
  store.items = [storedRecording()];
  let releaseRead;
  const gate = new Promise((resolve) => { releaseRead = resolve; });
  store.read = async () => {
    store.reads += 1;
    await gate;
    return store.items;
  };

  const recorder = createRecorder({ recordings: store });
  cleanup(t, recorder);
  assert.ok(recorder.ready instanceof Promise);
  assert.equal(store.reads, 0, 'the factory must not perform store I/O in its constructor');

  const listing = recorder.list();
  const starting = recorder.start({ tab_id: 2, name: 'immediate' });
  await flush();
  assert.equal(store.reads, 1);
  let listingSettled = false;
  void listing.then(() => { listingSettled = true; });
  await flush();
  assert.equal(listingSettled, false, 'list raced ahead of ready');

  releaseRead();
  assert.equal((await listing).length, 1, 'list waited for and returned the restored recording');
  const started = await starting;
  assert.equal(started.status, 'recording');
  assert.deepEqual(
    new Set((await recorder.list()).map((recording) => recording.recording_id)),
    new Set(['rec_1', started.recording_id]),
    'the immediate start serialized after restore instead of overwriting it',
  );
  assert.deepEqual(new Set(store.items.map((recording) => recording.id)), new Set(['rec_1', started.recording_id]));
});

test('REL-10 recorder latches a store read failure: ready resolves, read-only surfaces work, mutations fail closed', async (t) => {
  const store = syntheticStore();
  store.items = [storedRecording()];
  store.failReads = true;
  const recorder = createRecorder({ recordings: store });
  cleanup(t, recorder);
  await recorder.ready;

  const health = await recorder.health();
  assert.equal(health.ok, false);
  assert.equal(health.recovery_required, true);
  assert.equal(health.restart_required, true);
  assert.equal(health.restore_error.code, 'STATE_DECRYPT_FAILED');
  assert.equal(typeof health.restore_error.message, 'string');
  assertSafeHealth(health);

  assert.deepEqual(await recorder.list(), []);
  assert.deepEqual(await recorder.status({}), { active: [] });
  assert.equal(await recorder.get('rec_1'), null);

  for (const mutate of [
    () => recorder.start({ tab_id: 1 }),
    () => recorder.stop({ recording_id: 'rec_1' }),
    () => recorder.remove({ recording_id: 'rec_1' }),
    () => recorder.record({ tab_id: 1, action: 'browser_click', params: { ref: 'e1' } }),
  ]) {
    await assert.rejects(mutate, (error) => error.code === 'STATE_RECOVERY_REQUIRED');
  }
  assert.equal(store.writes, 0, 'a latched recorder must not write to the store');
});

test('REL-10/REL-13 recorder latches a debounced per-step write failure surfaced by flush and blocks further mutations', async (t) => {
  const store = syntheticStore();
  const recorder = createRecorder({ recordings: store, persistDebounceMs: 5 });
  cleanup(t, recorder);
  assert.deepEqual(await recorder.health(), healthy);

  const started = await recorder.start({ tab_id: 1, name: 'checkout' });
  assert.equal(started.status, 'recording');
  store.failWrites = true;

  // REL-13: per-step persistence is debounced/async — record() updates memory
  // and resolves without awaiting the store write...
  await recorder.record({ tab_id: 1, action: 'browser_click', params: { ref: 'e1' } });
  assert.equal((await recorder.status({ recording_id: started.recording_id })).steps_count, 1);

  // ...and the deterministic flush surfaces the async write failure, latching
  // the recorder with the unchanged REL-10 contract.
  await assert.rejects(
    () => recorder.flush(),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED',
  );

  const health = await recorder.health();
  assert.equal(health.ok, false);
  assert.equal(health.recovery_required, true);
  assert.equal(health.restart_required, true);
  assert.equal(health.restore_error.code, 'STATE_WRITE_FAILED');
  assertSafeHealth(health);

  const writesAfterLatch = store.writes;
  for (const mutate of [
    () => recorder.start({ tab_id: 2 }),
    () => recorder.stop({ recording_id: started.recording_id }),
    () => recorder.remove({ recording_id: started.recording_id }),
    () => recorder.record({ tab_id: 1, action: 'browser_click', params: { ref: 'e2' } }),
  ]) {
    await assert.rejects(mutate, (error) => error.code === 'STATE_RECOVERY_REQUIRED');
  }
  // Let any pending debounce timer fire: it must not write while latched.
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(store.writes, writesAfterLatch, 'automatic persistence is blocked while latched');
  assert.equal((await recorder.list()).length, 1);
  assert.equal((await recorder.status({ recording_id: started.recording_id })).recording_id, started.recording_id);
});

test('REL-10 recorder start write failure is write-first: no silent active recording is left behind', async (t) => {
  const store = syntheticStore();
  store.failWrites = true;
  const recorder = createRecorder({ recordings: store });
  cleanup(t, recorder);

  await assert.rejects(
    () => recorder.start({ tab_id: 1 }),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED',
  );
  assert.deepEqual(await recorder.list(), [], 'a failed start write must not leave an in-memory recording');
  assert.deepEqual(await recorder.status({ tab_id: 1 }), { active: false });
  assert.equal((await recorder.health()).ok, false);
  assert.equal((await recorder.health()).restore_error.code, 'STATE_WRITE_FAILED');
  assert.deepEqual(store.items, [], 'the failed write did not reach the store');
});

test('REL-10 recorder restore-time rewrite failure resolves ready and latches visibly', async (t) => {
  const store = syntheticStore();
  // REL-13 review: a CLEAN restore (everything valid and already stopped)
  // performs zero writes, so this test uses an ACTIVE persisted recording:
  // restore must mark it stopped and persist that marking, and the failed
  // write must latch visibly.
  store.items = [storedRecording({ stoppedAt: null })];
  store.failWrites = true;

  const recorder = createRecorder({ recordings: store });
  cleanup(t, recorder);
  await recorder.ready;

  assert.equal((await recorder.list()).length, 1);
  assert.equal((await recorder.list())[0].recording_id, 'rec_1');
  const health = await recorder.health();
  assert.equal(health.ok, false);
  assert.equal(health.recovery_required, true);
  assert.equal(health.restart_required, true);
  assert.equal(health.restore_error.code, 'STATE_WRITE_FAILED');
  assertSafeHealth(health);
});

test('REL-10 recorder latch is not cleared by out-of-band store recovery; a fresh manager after restart works', async (t) => {
  const store = syntheticStore();
  store.failReads = true;
  const recorder = createRecorder({ recordings: store });
  cleanup(t, recorder);
  await recorder.ready;
  assert.equal((await recorder.health()).ok, false);

  await store.recover();
  assert.equal(store.failReads, false, 'the store itself recovered out-of-band');

  assert.equal((await recorder.health()).ok, false);
  assert.equal((await recorder.health()).restart_required, true);
  await assert.rejects(
    () => recorder.start({ tab_id: 1 }),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED',
  );

  const restarted = createRecorder({ recordings: store });
  cleanup(t, restarted);
  assert.deepEqual(await restarted.health(), healthy);
  const started = await restarted.start({ tab_id: 1 });
  assert.equal(started.status, 'recording');
  assert.equal(store.items.length, 1);
});

test('REL-10 recorder dispose blocks mutations but keeps read-only surfaces and health', async (t) => {
  const store = syntheticStore();
  const recorder = createRecorder({ recordings: store });
  const started = await recorder.start({ tab_id: 1 });
  await recorder.record({ tab_id: 1, action: 'browser_click', params: { ref: 'e1' } });
  await recorder.dispose();
  await recorder.dispose(); // idempotent
  cleanup(t, recorder);

  for (const mutate of [
    () => recorder.start({ tab_id: 2 }),
    () => recorder.stop({ recording_id: started.recording_id }),
    () => recorder.remove({ recording_id: started.recording_id }),
    () => recorder.record({ tab_id: 1, action: 'browser_click', params: { ref: 'e2' } }),
    () => recorder.replay(started.recording_id, async () => ({ ok: true })),
    () => recorder.suppress(async () => ({ ok: true })),
  ]) {
    await assert.rejects(mutate, /disposed/i);
  }

  assert.equal((await recorder.list()).length, 1);
  assert.equal((await recorder.status({ recording_id: started.recording_id })).steps_count, 1);
  assert.equal((await recorder.get(started.recording_id)).id, started.recording_id);
  assert.equal((await recorder.health()).ok, true);
});

test('REL-10 recorder record stays suppressed during replay/suppress even while latched', async (t) => {
  const store = syntheticStore();
  store.failReads = true;
  const recorder = createRecorder({ recordings: store });
  cleanup(t, recorder);
  await recorder.ready;
  assert.equal((await recorder.health()).ok, false);

  await recorder.suppress(async () => {
    await recorder.record({ tab_id: 1, action: 'browser_click', params: { ref: 'e1' } });
  });
  assert.equal(store.writes, 0);
});
