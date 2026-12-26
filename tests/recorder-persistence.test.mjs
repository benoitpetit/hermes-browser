import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRecorder } from '../src/recorder.mjs';
import { createStateStore } from '../src/state-store.mjs';

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'hermes-recorder-state-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = createStateStore({ dir });
  return {
    dir,
    state,
    makeRecorder: (overrides = {}) => createRecorder({ recordings: state.recordings, ...overrides }),
  };
}

test('recorder persists completed steps and restores them encrypted', async (t) => {
  const { dir, state, makeRecorder } = await fixture(t);
  const recorder = makeRecorder();
  t.after(() => recorder.dispose());
  const started = await recorder.start({ tab_id: 1, name: 'checkout' });
  await recorder.record({ tab_id: 1, action: 'browser_click', params: { ref: 'e1', secret: 'top-secret' } });
  await recorder.record({ tab_id: 1, action: 'browser_fill', params: { ref: 'e2', value: 'hello' } });
  const stopped = await recorder.stop({ recording_id: started.recording_id });
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.steps.length, 2);
  assert.equal(stopped.steps[1].params.value, 'hello');

  const raw = await readFile(path.join(dir, 'recordings.json'), 'utf8');
  assert.doesNotMatch(raw, /top-secret/);
  assert.doesNotMatch(raw, /hello/);

  const restored = makeRecorder();
  t.after(() => restored.dispose());
  const listed = await restored.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].recording_id, started.recording_id);
  assert.equal(listed[0].steps_count, 2);
  const detail = await restored.status({ recording_id: started.recording_id });
  assert.equal(detail.active, false);
  assert.equal(detail.steps.length, 2);
  assert.equal(detail.steps[0].action, 'browser_click');
  assert.equal((await state.recordings.read()).length, 1);
});

test('recorder marks an active recording stopped on restart and keeps recorded steps', async (t) => {
  const { makeRecorder } = await fixture(t);
  const recorder = makeRecorder();
  t.after(() => recorder.dispose());
  const started = await recorder.start({ tab_id: 2, name: 'active' });
  await recorder.record({ tab_id: 2, action: 'browser_press', params: { key: 'Enter' } });
  // REL-13: per-step persistence is debounced/async, so flush() is the
  // deterministic consistency point before a restart (close()/dispose()
  // flush as well). Without a flush, an unclean restart may miss steps
  // still inside the debounce window.
  await recorder.flush();

  const restored = makeRecorder();
  t.after(() => restored.dispose());
  const listed = await restored.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].status, 'stopped');
  assert.equal(listed[0].steps_count, 1);
  assert.ok(listed[0].stopped_at >= started.started_at);
  assert.equal((await restored.status({ tab_id: 2 })).active, false);
  assert.equal((await restored.status({ recording_id: started.recording_id })).steps[0].action, 'browser_press');

  const next = await restored.start({ tab_id: 2, name: 'next' });
  assert.equal(next.recording_id, 'rec_2');
  assert.equal(next.status, 'recording');
});

// REVIEW-1 migration: invalid restored entries are no longer silently dropped
// and rewritten away. They are quarantined in place (raw bytes preserved),
// surfaced via health.quarantined_records, and mutations fail closed until
// explicit recovery plus a restart. Valid restart/ID behavior is unchanged.
test('recorder quarantines invalid restored entries, preserves them, and fails mutations closed', async (t) => {
  const { state, makeRecorder } = await fixture(t);
  await state.recordings.write([
    null,
    { id: 'bad' },
    { id: 'rec_9', tab_id: 1, steps: [{ action: 'browser_wait', params: {} }], startedAt: 0, stoppedAt: 1 },
  ]);
  const recorder = makeRecorder();
  t.after(() => recorder.dispose());
  const listed = await recorder.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].recording_id, 'rec_9');

  const health = await recorder.health();
  assert.equal(health.ok, false);
  assert.equal(health.quarantined_records, 2);
  assert.equal(health.recovery_required, true);
  assert.equal(health.restart_required, true);

  // The invalid entries are preserved in the store: no silent drop, no rewrite.
  assert.equal((await state.recordings.read()).length, 3);

  // Mutations fail closed instead of issuing new IDs over a partial restore.
  await assert.rejects(
    () => recorder.start({ tab_id: 1 }),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED',
  );

  // Explicit out-of-band recovery does not clear the latch; a fresh manager
  // after restart restores a working recorder (REL-10 central recovery).
  await state.recordings.recover({ acceptDataLoss: true });
  assert.equal((await recorder.health()).ok, false);
  const restarted = makeRecorder();
  t.after(() => restarted.dispose());
  assert.equal((await restarted.health()).ok, true);
  assert.equal((await restarted.health()).quarantined_records, 0);
  const next = await restarted.start({ tab_id: 1 });
  assert.equal(next.recording_id, 'rec_1');
});

test('recorder works in memory when no state store is supplied', async () => {
  const recorder = createRecorder();
  const started = await recorder.start({ tab_id: 1 });
  await recorder.record({ tab_id: 1, action: 'browser_click', params: { ref: 'e1' } });
  await recorder.stop({ recording_id: started.recording_id });
  assert.equal((await recorder.list()).length, 1);
  assert.equal((await recorder.status({ recording_id: started.recording_id })).steps_count, 1);
  await recorder.dispose();
});

// REVIEW-8: duplicate recording IDs are quarantined invalid records — the
// first valid occurrence wins, raw bytes are preserved with zero restore
// writes, mutations fail with STATE_RECOVERY_REQUIRED, and recovery requires
// explicit out-of-band recovery plus a restart (REL-10 central recovery).
test('duplicate recording IDs quarantine the restore and recover only via explicit recovery plus restart', async (t) => {
  const { dir, state, makeRecorder } = await fixture(t);
  await state.recordings.write([
    { id: 'rec_1', tab_id: 1, name: 'first', steps: [{ action: 'browser_wait', params: {} }], startedAt: 1, stoppedAt: 2 },
    { id: 'rec_1', tab_id: 9, name: 'second', steps: [{ action: 'browser_click', params: { ref: 'e9' } }], startedAt: 1, stoppedAt: 2 },
    { id: 'rec_2', tab_id: 2, name: 'unique', steps: [{ action: 'browser_wait', params: {} }], startedAt: 1, stoppedAt: 2 },
  ]);
  const filePath = path.join(dir, 'recordings.json');
  const before = await readFile(filePath, 'utf8');

  const recorder = makeRecorder();
  t.after(() => recorder.dispose());
  await recorder.ready;

  const health = await recorder.health();
  assert.equal(health.ok, false);
  assert.equal(health.quarantined_records, 1, 'the duplicate is counted as an invalid record');
  assert.equal(health.recovery_required, true);
  assert.equal(health.restart_required, true);
  assert.equal(health.restore_error.code, 'STATE_QUARANTINED_RECORDS');

  const listed = await recorder.list();
  assert.equal(listed.length, 2, 'only valid unique recordings are restored');
  assert.equal(listed.find((r) => r.recording_id === 'rec_1').name, 'first', 'first occurrence wins, not last-wins');
  assert.ok(listed.every((r) => r.status === 'stopped'));

  await assert.rejects(
    () => recorder.start({ tab_id: 3 }),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED',
  );
  assert.equal(await readFile(filePath, 'utf8'), before, 'no restore rewrite while quarantined');
  assert.equal((await state.recordings.read()).length, 3, 'the duplicate raw record is preserved in the store');

  // Out-of-band recovery does not clear the latch; a fresh manager after
  // restart works and ID sequencing restarts from the recovered store.
  await state.recordings.recover({ acceptDataLoss: true });
  assert.equal((await recorder.health()).ok, false, 'out-of-band recovery does not clear the latch');
  await assert.rejects(
    () => recorder.start({ tab_id: 3 }),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED',
  );

  const restarted = makeRecorder();
  t.after(() => restarted.dispose());
  assert.equal((await restarted.health()).ok, true);
  assert.equal((await restarted.health()).quarantined_records, 0);
  const started = await restarted.start({ tab_id: 1 });
  assert.equal(started.recording_id, 'rec_1', 'ID sequencing restarts from the recovered store');
  assert.equal(started.status, 'recording');
});
