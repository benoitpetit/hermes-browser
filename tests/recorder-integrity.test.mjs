// REL-13 adversarial-review recorder integrity tests.
//
// Pins, on top of the round-1 REL-13 bounds/debounce work:
//   - a CLEAN restore performs zero store writes (raw bytes untouched);
//   - a restore that must mark active recordings stopped persists exactly that;
//   - malformed steps and corrupt startedAt/name/other fields are QUARANTINED
//     (never silently sanitized or fabricated), with raw bytes preserved and
//     zero restore writes;
//   - legacy recording IDs beyond 2^53 never collide or overwrite (BigInt
//     sequencing);
//   - stop() is write-first: a failed write leaves memory and store consistent;
//   - transient WRITE-latch messages never offer an impossible "retry the
//     operation" and post-close errors preserve the latched code;
//   - get()/replay() hand out defensive copies.
//
// All fixtures are synthetic (in-memory stores or registerIsolation roots).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createRecorder } from '../src/recorder.mjs';
import { createStateStore } from '../src/state-store.mjs';
import { registerIsolation } from './test-isolation.mjs';

function syntheticStore(overrides = {}) {
  const store = {
    items: [],
    reads: 0,
    writes: 0,
    failWrites: false,
    transientWrites: false,
    async read() {
      store.reads += 1;
      return store.items;
    },
    async write(items) {
      store.writes += 1;
      if (store.failWrites) {
        const error = new Error('synthetic write failure with /home/ben canary');
        error.code = 'STATE_WRITE_FAILED';
        if (store.transientWrites) error.transient = true;
        throw error;
      }
      store.items = items;
      return store.items;
    },
    ...overrides,
  };
  return store;
}

const stopped = (id, overrides = {}) => ({
  id,
  tab_id: 1,
  name: `name-${id}`,
  steps: [{ action: 'browser_wait', params: { ms: 1 } }],
  overflow: false,
  startedAt: 12345,
  stoppedAt: 2,
  ...overrides,
});

test('REL-13 review: a clean restore performs zero store writes and leaves raw entries untouched', async (t) => {
  const store = syntheticStore();
  store.items = [stopped('rec_1'), stopped('rec_2', { tab_id: 2 })];
  const recorder = createRecorder({ recordings: store });
  t.after(() => recorder.dispose());
  await recorder.ready;

  assert.equal(store.writes, 0, 'a clean restore must not rewrite the store');
  assert.equal((await recorder.list()).length, 2);
  assert.deepEqual(store.items.map((entry) => entry.id), ['rec_1', 'rec_2'], 'raw entries untouched');

  await recorder.dispose();
  assert.equal(store.writes, 0, 'disposing a clean restored recorder writes nothing');
});

test('REL-13 review: a restore that marks active recordings stopped persists exactly that marking', async (t) => {
  const store = syntheticStore();
  store.items = [stopped('rec_1', { stoppedAt: null })];
  const recorder = createRecorder({ recordings: store });
  t.after(() => recorder.dispose());
  await recorder.ready;

  assert.equal(store.writes, 1, 'only the stoppedAt marking is persisted');
  assert.equal(typeof store.items[0].stoppedAt, 'number');
  assert.equal((await recorder.list())[0].status, 'stopped');
});

test('REL-13 review: corrupt fields and malformed steps are quarantined, never sanitized or fabricated', async (t) => {
  const corruptStartedAt = { id: 'rec_1', tab_id: 1, name: 'x', steps: [], overflow: false, startedAt: 'not-a-number', stoppedAt: 2 };
  const corruptName = { id: 'rec_2', tab_id: 1, name: 42, steps: [], overflow: false, startedAt: 1, stoppedAt: 2 };
  const malformedStep = { id: 'rec_3', tab_id: 1, name: 'x', steps: [{ action: 42, params: {} }], overflow: false, startedAt: 1, stoppedAt: 2 };
  const paramsArray = { id: 'rec_4', tab_id: 1, name: 'x', steps: [{ action: 'browser_wait', params: [1, 2] }], overflow: false, startedAt: 1, stoppedAt: 2 };
  const missingStartedAt = { id: 'rec_5', tab_id: 1, name: 'x', steps: [], overflow: false, stoppedAt: 2 };
  const valid = stopped('rec_6', { tab_id: 2, name: 'kept' });
  const store = syntheticStore();
  store.items = [corruptStartedAt, corruptName, malformedStep, paramsArray, missingStartedAt, valid];

  const recorder = createRecorder({ recordings: store });
  t.after(() => recorder.dispose());
  await recorder.ready;

  const health = await recorder.health();
  assert.equal(health.ok, false);
  assert.equal(health.quarantined_records, 5, 'every corrupt entry is quarantined, none silently fixed');
  assert.equal(health.restore_error.code, 'STATE_QUARANTINED_RECORDS');

  // The valid entry is restored read-only with its fields preserved exactly.
  const listed = await recorder.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].recording_id, 'rec_6');
  const detail = await recorder.status({ recording_id: 'rec_6' });
  assert.equal(detail.started_at, 12345, 'startedAt is preserved exactly, never fabricated with Date.now()');
  assert.equal(detail.name, 'kept');
  assert.equal(detail.steps[0].params.ms, 1);

  // Zero restore writes and raw entries preserved verbatim.
  assert.equal(store.writes, 0, 'a quarantined restore performs zero writes');
  assert.deepEqual(store.items, [corruptStartedAt, corruptName, malformedStep, paramsArray, missingStartedAt, valid], 'raw entries preserved verbatim');

  await assert.rejects(
    () => recorder.start({ tab_id: 3 }),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED',
  );
  assert.equal(store.writes, 0, 'blocked mutations perform zero writes');
});

test('REL-13 review: corrupt-field quarantine preserves raw bytes on a real encrypted store', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-recorder-integrity-' });
  const state = createStateStore({ dir: iso.stateDir, env: iso.env });
  t.after(() => state.close());
  await state.ready;
  await state.recordings.write([
    { id: 'rec_1', tab_id: 1, name: 'x', steps: [], overflow: false, startedAt: 'corrupt', stoppedAt: 2 },
    stopped('rec_2', { tab_id: 2 }),
  ]);
  const filePath = path.join(iso.stateDir, 'recordings.json');
  const before = await readFile(filePath, 'utf8');

  const recorder = createRecorder({ recordings: state.recordings });
  t.after(() => recorder.dispose());
  await recorder.ready;

  const health = await recorder.health();
  assert.equal(health.ok, false);
  assert.equal(health.quarantined_records, 1);
  assert.equal((await recorder.list()).length, 1);
  assert.equal(await readFile(filePath, 'utf8'), before, 'raw bytes preserved byte-for-byte');
  assert.equal((await state.recordings.read()).length, 2, 'the corrupt raw entry is preserved in the store');
});

test('REL-13 review: legacy IDs at the 2^53 boundary never collide or overwrite', async (t) => {
  const store = syntheticStore();
  store.items = [
    stopped('rec_9007199254740992', { name: 'a', tab_id: 1 }),
    stopped('rec_9007199254740993', { name: 'b', tab_id: 2 }),
  ];
  const recorder = createRecorder({ recordings: store });
  t.after(() => recorder.dispose());
  await recorder.ready;

  const started = await recorder.start({ tab_id: 3, name: 'new' });
  assert.equal(started.recording_id, 'rec_9007199254740994', 'sequencing stays exact beyond 2^53');
  const listed = await recorder.list();
  assert.equal(listed.length, 3, 'no legacy entry is overwritten by a colliding new ID');
  assert.deepEqual(
    new Set(listed.map((entry) => entry.recording_id)),
    new Set(['rec_9007199254740992', 'rec_9007199254740993', 'rec_9007199254740994']),
  );
  assert.equal(listed.find((entry) => entry.recording_id === 'rec_9007199254740993').name, 'b', 'legacy entry intact');
});

test('REL-13 review: arbitrarily large legacy IDs increment exactly (BigInt sequencing)', async (t) => {
  const store = syntheticStore();
  store.items = [stopped('rec_123456789012345678901234567890', { tab_id: 1 })];
  const recorder = createRecorder({ recordings: store });
  t.after(() => recorder.dispose());
  await recorder.ready;

  const started = await recorder.start({ tab_id: 2 });
  assert.equal(started.recording_id, 'rec_123456789012345678901234567891');
  assert.equal((await recorder.list()).length, 2);
});

test('REL-13 review: stop() is write-first — a failed write leaves memory and store consistent', async (t) => {
  const store = syntheticStore();
  const recorder = createRecorder({ recordings: store });
  t.after(() => recorder.dispose());
  const started = await recorder.start({ tab_id: 1 });
  await recorder.record({ tab_id: 1, action: 'browser_click', params: { ref: 'e1' } });
  await recorder.flush();
  store.failWrites = true;

  await assert.rejects(
    () => recorder.stop({ recording_id: started.recording_id }),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED',
  );

  // Memory is untouched: the recording is still active and the tab mapping intact.
  const status = await recorder.status({ recording_id: started.recording_id });
  assert.equal(status.active, true, 'memory still shows the recording active');
  assert.equal(status.stopped_at, null);
  assert.equal((await recorder.status({ tab_id: 1 })).active, true, 'active tab mapping intact');

  // The store is untouched as well: memory and store agree.
  assert.equal(store.items[0].stoppedAt, null, 'store still shows the recording active');
  assert.equal(store.items[0].steps.length, 1);
  assert.equal((await recorder.health()).restore_error.code, 'STATE_WRITE_FAILED');
});

test('REL-13 review: a transient WRITE latch never offers an impossible retry and keeps its code', async (t) => {
  const store = syntheticStore();
  store.transientWrites = true;
  const recorder = createRecorder({ recordings: store });
  t.after(() => recorder.dispose());
  const started = await recorder.start({ tab_id: 1 });
  store.failWrites = true;

  await assert.rejects(
    () => recorder.stop({ recording_id: started.recording_id }),
    (error) => {
      assert.equal(error.code, 'STATE_WRITE_FAILED', 'the accurate transient code is thrown');
      assert.equal(error.transient, true);
      assert.equal(error.recoveryRequired, false);
      assert.doesNotMatch(error.message, /retry the operation/i, 'mutations are latched: retrying the operation is impossible');
      assert.match(error.message, /restart/i, 'the only honest path offered is a restart');
      assert.doesNotMatch(error.message, /recover/i, 'transient I/O never prescribes destructive recovery');
      return true;
    },
  );

  const health = await recorder.health();
  assert.equal(health.ok, false);
  assert.equal(health.recovery_required, false);
  assert.equal(health.restart_required, true);
  assert.equal(health.restore_error.code, 'STATE_WRITE_FAILED');
  assert.doesNotMatch(health.restore_error.message, /retry the operation/i);
  assert.match(health.restore_error.message, /restart/i);
  assert.doesNotMatch(JSON.stringify(health), /\/home\/ben/, 'health must not leak raw error messages');

  await assert.rejects(
    () => recorder.start({ tab_id: 2 }),
    (error) => error.code === 'STATE_WRITE_FAILED' && error.transient === true,
  );
});

test('REL-13 review: post-close errors preserve the latched code instead of masking it', async (t) => {
  const store = syntheticStore();
  const recorder = createRecorder({ recordings: store, persistDebounceMs: 5 });
  t.after(() => recorder.dispose());
  await recorder.start({ tab_id: 1 });
  store.failWrites = true;
  await recorder.record({ tab_id: 1, action: 'browser_click', params: { ref: 'e1' } });
  await assert.rejects(() => recorder.flush(), (error) => error.code === 'STATE_RECOVERY_REQUIRED');

  await assert.rejects(
    () => recorder.close(),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED', 'close surfaces the latched code',
  );
  for (const mutate of [
    () => recorder.start({ tab_id: 2 }),
    () => recorder.stop({ recording_id: 'rec_1' }),
    () => recorder.remove({ recording_id: 'rec_1' }),
    () => recorder.record({ tab_id: 1, action: 'browser_click', params: { ref: 'e2' } }),
  ]) {
    await assert.rejects(mutate, (error) => error.code === 'STATE_RECOVERY_REQUIRED', 'post-close mutations keep the latched code');
  }
});

test('REL-13 review: get() and replay() hand out defensive copies', async (t) => {
  const recorder = createRecorder();
  t.after(() => recorder.dispose());
  const started = await recorder.start({ tab_id: 1, name: 'original' });
  await recorder.record({ tab_id: 1, action: 'browser_click', params: { ref: 'e1' } });

  const leaked = await recorder.get(started.recording_id);
  leaked.name = 'tampered';
  leaked.steps.push({ action: 'evil', params: {} });
  leaked.steps[0].params.ref = 'tampered';

  const status = await recorder.status({ recording_id: started.recording_id });
  assert.equal(status.name, 'original', 'mutating a get() result must not affect internal state');
  assert.equal(status.steps_count, 1);
  assert.equal(status.steps[0].params.ref, 'e1');

  await recorder.replay(started.recording_id, async (recording) => {
    recording.steps.length = 0;
    recording.name = 'tampered-by-replay';
    return { ok: true };
  });
  const after = await recorder.get(started.recording_id);
  assert.equal(after.steps.length, 1, 'mutating the replay callback argument must not affect internal state');
  assert.equal(after.name, 'original');
  assert.equal(after.steps[0].params.ref, 'e1');
});
