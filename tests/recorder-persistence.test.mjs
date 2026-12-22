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
  const started = recorder.start({ tab_id: 1, name: 'checkout' });
  recorder.record({ tab_id: 1, action: 'browser_click', params: { ref: 'e1', secret: 'top-secret' } });
  recorder.record({ tab_id: 1, action: 'browser_fill', params: { ref: 'e2', value: 'hello' } });
  const stopped = recorder.stop({ recording_id: started.recording_id });
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.steps.length, 2);
  assert.equal(stopped.steps[1].params.value, 'hello');

  const raw = await readFile(path.join(dir, 'recordings.json'), 'utf8');
  assert.doesNotMatch(raw, /top-secret/);
  assert.doesNotMatch(raw, /hello/);

  const restored = makeRecorder();
  const listed = restored.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].recording_id, started.recording_id);
  assert.equal(listed[0].steps_count, 2);
  const detail = restored.status({ recording_id: started.recording_id });
  assert.equal(detail.active, false);
  assert.equal(detail.steps.length, 2);
  assert.equal(detail.steps[0].action, 'browser_click');
  assert.equal(state.recordings.read().length, 1);
});

test('recorder marks an active recording stopped on restart and keeps recorded steps', async (t) => {
  const { makeRecorder } = await fixture(t);
  const recorder = makeRecorder();
  const started = recorder.start({ tab_id: 2, name: 'active' });
  recorder.record({ tab_id: 2, action: 'browser_press', params: { key: 'Enter' } });

  const restored = makeRecorder();
  const listed = restored.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].status, 'stopped');
  assert.equal(listed[0].steps_count, 1);
  assert.ok(listed[0].stopped_at >= started.started_at);
  assert.equal(restored.status({ tab_id: 2 }).active, false);
  assert.equal(restored.status({ recording_id: started.recording_id }).steps[0].action, 'browser_press');

  const next = restored.start({ tab_id: 2, name: 'next' });
  assert.equal(next.recording_id, 'rec_2');
  assert.equal(next.status, 'recording');
});

test('recorder drops invalid restored entries and does not reuse IDs', async (t) => {
  const { state, makeRecorder } = await fixture(t);
  state.recordings.write([
    null,
    { id: 'bad' },
    { id: 'rec_9', tab_id: 1, steps: [{ action: 'browser_wait', params: {} }], startedAt: 0, stoppedAt: 1 },
  ]);
  const recorder = makeRecorder();
  const listed = recorder.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].recording_id, 'rec_9');
  const next = recorder.start({ tab_id: 1 });
  assert.equal(next.recording_id, 'rec_10');
});

test('recorder works in memory when no state store is supplied', () => {
  const recorder = createRecorder();
  const started = recorder.start({ tab_id: 1 });
  recorder.record({ tab_id: 1, action: 'browser_click', params: { ref: 'e1' } });
  recorder.stop({ recording_id: started.recording_id });
  assert.equal(recorder.list().length, 1);
  assert.equal(recorder.status({ recording_id: started.recording_id }).steps_count, 1);
});