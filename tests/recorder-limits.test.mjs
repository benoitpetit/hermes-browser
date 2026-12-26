// REL-13 recorder resource bounds and debounced persistence.
//
// Ratified bounds (docs/correction-plan.md section 2, "Recorder" row):
//   - 100 recordings, 50 steps/recording; the 101st recording is REJECTED
//     with a structured error and NEVER evicted; legacy stores holding more
//     than 100 recordings stay fully visible (no silent truncation).
//   - Per-step persistence is debounced/async instead of rewriting all state
//     synchronously per step, with deterministic flush()/close()/dispose()
//     and restart consistency.
// REL-10 health/quarantine/latch semantics are preserved (pinned by
// recorder-health.test.mjs and state-integrity-review.test.mjs).
//
// All fixtures are synthetic: in-memory fake stores or registerIsolation
// roots. No real ~/.hermes, browser profile, or credential is ever touched.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRecorder, RECORDER_LIMIT_CODE } from '../src/recorder.mjs';
import { toolErrorResult } from '../src/errors.mjs';
import { createStateStore } from '../src/state-store.mjs';
import { registerIsolation } from './test-isolation.mjs';

function syntheticStore(overrides = {}) {
  const store = {
    items: [],
    reads: 0,
    writes: 0,
    failWrites: false,
    async read() {
      store.reads += 1;
      return store.items;
    },
    async write(items) {
      store.writes += 1;
      if (store.failWrites) {
        const error = new Error('synthetic write failure with /home/ben canary');
        error.code = 'STATE_WRITE_FAILED';
        throw error;
      }
      store.items = items.map((item) => ({ ...item, steps: item.steps.map((step) => ({ ...step })) }));
      return store.items;
    },
    ...overrides,
  };
  return store;
}

async function waitFor(predicate, { timeoutMs = 3000, intervalMs = 5 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return predicate();
}

const legacyRecording = (n) => ({
  id: `rec_${n}`,
  tab_id: n,
  name: `legacy-${n}`,
  steps: [{ action: 'browser_wait', params: {} }],
  overflow: false,
  startedAt: 1,
  stoppedAt: 2,
});

test('REL-13 recorder rejects the 101st recording with a structured error and never evicts', async (t) => {
  const store = syntheticStore();
  const recorder = createRecorder({ recordings: store });
  t.after(() => recorder.dispose());

  for (let i = 1; i <= 100; i += 1) {
    const started = await recorder.start({ tab_id: i });
    assert.equal(started.recording_id, `rec_${i}`);
  }
  assert.equal((await recorder.list()).length, 100);

  // The 101st is rejected with a structured, safe-coded error.
  let limitError = null;
  try {
    await recorder.start({ tab_id: 101 });
  } catch (error) {
    limitError = error;
  }
  assert.ok(limitError, 'the 101st start must reject');
  assert.equal(limitError.code, RECORDER_LIMIT_CODE);
  assert.equal(limitError.code, 'RECORDER_LIMIT_REACHED');
  assert.equal(limitError.recoveryRequired, false, 'a limit rejection is not a state-recovery situation');
  assert.equal(limitError.details?.limit, 100);
  assert.equal(limitError.details?.recordings, 100);
  assert.match(limitError.message, /never evicted/i);
  assert.match(limitError.message, /delete/i);

  // The structured error survives the tool-result gate with code + details.
  const structured = toolErrorResult(limitError);
  assert.equal(structured.isError, true);
  assert.equal(structured.structuredContent.code, 'RECORDER_LIMIT_REACHED');
  assert.deepEqual(structured.structuredContent.details, { limit: 100, recordings: 100 });
  assert.equal(structured.structuredContent.recoveryRequired, false);

  // NEVER evict: all 100 recordings remain visible and intact.
  const listed = await recorder.list();
  assert.equal(listed.length, 100);
  assert.deepEqual(
    listed.map((recording) => recording.recording_id),
    Array.from({ length: 100 }, (_, index) => `rec_${index + 1}`),
  );
  // A limit rejection is not a store failure: health stays ok.
  assert.equal((await recorder.health()).ok, true);

  // Capacity frees only through explicit deletion, never automatic eviction.
  await recorder.remove({ recording_id: 'rec_1' });
  const started = await recorder.start({ tab_id: 101 });
  assert.equal(started.recording_id, 'rec_101');
  assert.equal((await recorder.list()).length, 100);
});

test('REL-13 recorder enforces an injected smaller recording limit at the exact boundary', async (t) => {
  const recorder = createRecorder({ maxRecordings: 2 });
  t.after(() => recorder.dispose());
  await recorder.start({ tab_id: 1 });
  await recorder.start({ tab_id: 2 });
  await assert.rejects(
    () => recorder.start({ tab_id: 3 }),
    (error) => error.code === 'RECORDER_LIMIT_REACHED' && error.details?.limit === 2 && error.details?.recordings === 2,
  );
  assert.equal((await recorder.list()).length, 2, 'nothing is evicted at the boundary');
});

test('REL-13 legacy stores with more than 100 recordings stay fully visible and block new starts without truncation', async (t) => {
  const store = syntheticStore();
  store.items = Array.from({ length: 105 }, (_, index) => legacyRecording(index + 1));
  const recorder = createRecorder({ recordings: store });
  t.after(() => recorder.dispose());
  await recorder.ready;

  const listed = await recorder.list();
  assert.equal(listed.length, 105, 'legacy overflow stays visible: no silent truncation to 100');
  assert.equal(listed[0].recording_id, 'rec_1');
  assert.equal(listed[104].recording_id, 'rec_105');
  assert.equal((await recorder.health()).ok, true, 'valid legacy entries are not quarantined');

  await assert.rejects(
    () => recorder.start({ tab_id: 200 }),
    (error) => error.code === 'RECORDER_LIMIT_REACHED',
  );
  // Explicit deletion works but capacity only frees below the limit.
  await recorder.remove({ recording_id: 'rec_105' });
  assert.equal((await recorder.list()).length, 104);
  await assert.rejects(
    () => recorder.start({ tab_id: 200 }),
    (error) => error.code === 'RECORDER_LIMIT_REACHED',
  );
});

test('REL-13 recorder keeps the 50-step bound with visible overflow instead of silent truncation', async (t) => {
  const recorder = createRecorder();
  t.after(() => recorder.dispose());
  const started = await recorder.start({ tab_id: 1 });
  for (let i = 0; i < 50; i += 1) {
    await recorder.record({ tab_id: 1, action: 'browser_wait', params: { index: i } });
  }
  let status = await recorder.status({ recording_id: started.recording_id });
  assert.equal(status.steps_count, 50, 'exactly 50 steps are recorded');
  assert.equal(status.overflow, false);

  // The 51st step does not throw mid-run; the overflow is flagged visibly.
  await recorder.record({ tab_id: 1, action: 'browser_wait', params: { index: 50 } });
  status = await recorder.status({ recording_id: started.recording_id });
  assert.equal(status.steps_count, 50, 'steps stay bounded at 50');
  assert.equal(status.overflow, true, 'overflow is visible, never silent');
  assert.equal(status.steps.length, 50);
  assert.equal((await recorder.list())[0].overflow, true);
});

test('REL-13 per-step persistence is debounced: rapid steps coalesce into one async write', async (t) => {
  const store = syntheticStore();
  const recorder = createRecorder({ recordings: store, persistDebounceMs: 100 });
  t.after(() => recorder.dispose());
  const started = await recorder.start({ tab_id: 1 });
  const writesAfterStart = store.writes;

  for (let i = 0; i < 5; i += 1) {
    await recorder.record({ tab_id: 1, action: 'browser_wait', params: { index: i } });
  }
  // No synchronous per-step rewrite of the whole state...
  assert.equal(store.writes, writesAfterStart, 'record() must not rewrite the store synchronously per step');
  // ...but memory is updated immediately.
  assert.equal((await recorder.status({ recording_id: started.recording_id })).steps_count, 5);

  // The debounced write lands asynchronously and coalesces the burst.
  assert.equal(await waitFor(() => store.writes > writesAfterStart), true, 'the debounced write eventually lands');
  assert.equal(store.writes, writesAfterStart + 1, 'rapid steps coalesce into a single debounced write');
  assert.equal(store.items[0].steps.length, 5);
});

test('REL-13 flush() deterministically persists pending steps and performs no write when clean', async (t) => {
  const store = syntheticStore();
  const recorder = createRecorder({ recordings: store, persistDebounceMs: 60000 });
  t.after(() => recorder.dispose());
  const started = await recorder.start({ tab_id: 1 });
  await recorder.record({ tab_id: 1, action: 'browser_click', params: { ref: 'e1' } });
  await recorder.record({ tab_id: 1, action: 'browser_fill', params: { ref: 'e2', value: 'x' } });

  const writesBefore = store.writes;
  assert.equal(await recorder.flush(), true);
  assert.equal(store.writes, writesBefore + 1, 'flush forces exactly one write');
  assert.equal(store.items[0].steps.length, 2);

  assert.equal(await recorder.flush(), true);
  assert.equal(store.writes, writesBefore + 1, 'a clean flush performs no redundant write');
  assert.equal((await recorder.status({ recording_id: started.recording_id })).steps_count, 2);
});

test('REL-13 flush then restart restores exactly the flushed state (restart consistency)', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-recorder-restart-' });
  const state = createStateStore({ dir: iso.stateDir, env: iso.env });
  t.after(() => state.close());
  await state.ready;

  const recorder = createRecorder({ recordings: state.recordings, persistDebounceMs: 60000 });
  t.after(() => recorder.dispose());
  const started = await recorder.start({ tab_id: 1, name: 'checkout' });
  await recorder.record({ tab_id: 1, action: 'browser_click', params: { ref: 'e1' } });
  await recorder.record({ tab_id: 1, action: 'browser_fill', params: { ref: 'e2', value: 'hello' } });
  await recorder.flush();

  // Restart: a fresh manager over the same store sees exactly the flushed state.
  const restarted = createRecorder({ recordings: state.recordings });
  t.after(() => restarted.dispose());
  const listed = await restarted.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].recording_id, started.recording_id);
  assert.equal(listed[0].steps_count, 2);
  const detail = await restarted.status({ recording_id: started.recording_id });
  assert.equal(detail.steps[0].action, 'browser_click');
  assert.equal(detail.steps[1].params.value, 'hello');
});

test('REL-13 close() flushes deterministically, blocks mutations, and keeps read-only surfaces', async (t) => {
  const store = syntheticStore();
  const recorder = createRecorder({ recordings: store, persistDebounceMs: 60000 });
  t.after(() => recorder.dispose());
  const started = await recorder.start({ tab_id: 1 });
  await recorder.record({ tab_id: 1, action: 'browser_click', params: { ref: 'e1' } });

  assert.equal(await recorder.close(), true);
  assert.equal(store.items[0].steps.length, 1, 'close flushed the pending debounced steps');
  const writesAfterClose = store.writes;

  await assert.rejects(() => recorder.start({ tab_id: 2 }), /closed/i);
  await assert.rejects(() => recorder.stop({ recording_id: started.recording_id }), /closed/i);
  await assert.rejects(() => recorder.remove({ recording_id: started.recording_id }), /closed/i);
  await assert.rejects(() => recorder.record({ tab_id: 1, action: 'browser_click', params: { ref: 'e2' } }), /closed/i);

  assert.equal((await recorder.list()).length, 1, 'read-only surfaces keep working after close');
  assert.equal((await recorder.status({ recording_id: started.recording_id })).steps_count, 1);
  assert.equal((await recorder.health()).ok, true);

  assert.equal(await recorder.close(), true, 'close is idempotent');
  assert.equal(store.writes, writesAfterClose, 'an idempotent close performs no extra write');

  await recorder.dispose();
  await assert.rejects(() => recorder.start({ tab_id: 2 }), /disposed/i, 'dispose keeps the disposed contract');
});

test('REL-13 dispose() flushes pending debounced steps deterministically before teardown', async (t) => {
  const store = syntheticStore();
  const recorder = createRecorder({ recordings: store, persistDebounceMs: 60000 });
  const started = await recorder.start({ tab_id: 1 });
  await recorder.record({ tab_id: 1, action: 'browser_click', params: { ref: 'e1' } });
  await recorder.dispose();
  assert.equal(store.items[0].steps.length, 1, 'dispose flushed pending steps before teardown');

  // Restart consistency after dispose: a fresh manager sees the flushed state.
  const restarted = createRecorder({ recordings: store });
  t.after(() => restarted.dispose());
  const listed = await restarted.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].recording_id, started.recording_id);
  assert.equal(listed[0].steps_count, 1);
});

test('REL-13 a debounced write failure latches REL-10 style and surfaces via flush/health', async (t) => {
  const store = syntheticStore();
  const recorder = createRecorder({ recordings: store, persistDebounceMs: 5 });
  t.after(() => recorder.dispose());
  const started = await recorder.start({ tab_id: 1 });
  store.failWrites = true;

  // record() updates memory and resolves; the store write is asynchronous.
  await recorder.record({ tab_id: 1, action: 'browser_click', params: { ref: 'e1' } });
  assert.equal((await recorder.status({ recording_id: started.recording_id })).steps_count, 1);

  // The deterministic flush surfaces the async write failure and latches.
  await assert.rejects(
    () => recorder.flush(),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED',
  );
  const health = await recorder.health();
  assert.equal(health.ok, false);
  assert.equal(health.recovery_required, true);
  assert.equal(health.restart_required, true);
  assert.equal(health.restore_error.code, 'STATE_WRITE_FAILED');
  assert.doesNotMatch(JSON.stringify(health), /\/home\/ben/, 'health must not leak raw error messages');

  const writesAfterLatch = store.writes;
  await assert.rejects(
    () => recorder.record({ tab_id: 1, action: 'browser_click', params: { ref: 'e2' } }),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED',
  );
  await assert.rejects(
    () => recorder.start({ tab_id: 2 }),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED',
  );
  // No pending debounce timer may write while latched.
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(store.writes, writesAfterLatch, 'automatic persistence is blocked while latched');
});
