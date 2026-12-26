import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { createStateStore } from '../src/state-store.mjs';
import { registerIsolation } from './test-isolation.mjs';

function fakeBroker(status = { connected: false, attachedTabs: [] }) {
  return {
    agentTabIds: new Set(),
    calls: [],
    status: () => status,
    request(method, params) {
      this.calls.push({ method, params });
      return Promise.resolve({ method, params });
    },
  };
}

async function fixture(t) {
  const iso = registerIsolation(t, { prefix: 'hermes-scheduler-tools-' });
  const stateDir = iso.stateDir;
  const env = iso.env;
  const makeTools = () => iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions()));
  const trackState = (state) => {
    // Direct stores expose close(), not dispose(); route their release through
    // the isolation cleanup so the shared state-store refcount reaches zero
    // (releasing the writer lock/worker) before the synthetic root is removed.
    iso.trackTools({ dispose: () => state.close() });
    return state;
  };
  return {
    home: iso.root,
    stateDir,
    env,
    makeTools,
    trackState,
    schedule: async (tools, args) => {
      await tools.ready;
      return tools.get('browser_schedule').handler(args);
    },
  };
}

test('browser_schedule persists and restores jobs, and purge requires confirmation', async (t) => {
  const { makeTools, schedule, stateDir } = await fixture(t);
  const first = makeTools();
  const created = await schedule(first, {
    action: 'create',
    tab_id: 1,
    name: 'persisted via tool',
    delay_ms: 60000,
    confirm: true,
    max_runs: 1,
    steps: [{ action: 'browser_wait', params: { condition: 'load' } }],
  });
  assert.equal(created.persisted, true);
  assert.equal((await schedule(first, { action: 'list' })).jobs.length, 1);

  const raw = await readFile(path.join(stateDir, 'jobs.json'), 'utf8');
  assert.doesNotMatch(raw, /persisted via tool/);

  await assert.rejects(
    () => schedule(first, { action: 'purge' }),
    /requires confirm: true/,
  );
  assert.equal((await schedule(first, { action: 'purge', confirm: true })).purged, 1);
  assert.deepEqual((await schedule(first, { action: 'list' })).jobs, []);

  const second = makeTools();
  const restored = await schedule(second, { action: 'create', tab_id: 2, delay_ms: 60000, confirm: true, steps: [{ action: 'browser_wait', params: { condition: 'load' } }] });
  const restoredList = await schedule(makeTools(), { action: 'list' });
  assert.equal(restoredList.jobs.length, 1);
  assert.equal(restoredList.jobs[0].job_id, restored.job_id);
  assert.equal(restoredList.jobs[0].status, 'paused');
});

test('browser_schedule persist:false is ephemeral and not restored', async (t) => {
  const { makeTools, schedule, stateDir } = await fixture(t);
  const first = makeTools();
  const ephemeral = await schedule(first, {
    action: 'create',
    tab_id: 1,
    delay_ms: 60000,
    confirm: true,
    persist: false,
    steps: [{ action: 'browser_wait', params: { condition: 'load' } }],
  });
  assert.equal(ephemeral.persisted, false);

  const second = makeTools();
  const listed = await schedule(second, { action: 'list' });
  assert.deepEqual(listed.jobs, []);
});

test('SEC-02 restored scheduler steps are validated before they can be armed', async (t) => {
  const { stateDir, env, makeTools, trackState, schedule } = await fixture(t);
  const state = trackState(createStateStore({ dir: stateDir, env }));
  await state.jobs.write([{
    id: 'sched_malicious',
    name: 'malicious restored step',
    tab_id: 1,
    steps: [{ action: 'browser_press', params: {} }],
    status: 'scheduled',
    runs: 0,
    maxRuns: 1,
    intervalMs: 60000,
    createdAt: Date.now(),
    nextRunAt: Date.now() + 60000,
    persist: true,
  }]);

  const tools = makeTools();
  const listed = await schedule(tools, { action: 'list' });
  assert.equal(listed.jobs.some((job) => job.job_id === 'sched_malicious' && job.status === 'scheduled'), false);
});

test('SEC-03 tool creation requires confirmation and dry-run shows normalized actions', async (t) => {
  const { makeTools, schedule } = await fixture(t);
  const tools = makeTools();
  const request = {
    action: 'create',
    tab_id: 1,
    delay_ms: 60000,
    steps: [{ action: 'browser_wait', params: { condition: 'load' } }],
  };

  await assert.rejects(schedule(tools, request), /confirm/i);
  assert.deepEqual((await schedule(tools, { action: 'list' })).jobs, []);
  const plan = await schedule(tools, { ...request, dry_run: true });
  assert.equal(plan.dry_run, true);
  assert.equal(plan.normalized_steps[0].action, 'browser_wait');
  assert.deepEqual((await schedule(tools, { action: 'list' })).jobs, []);
});

test('SEC-03 schedule dry-run resolves normalized steps from a recording', async (t) => {
  const { makeTools, schedule } = await fixture(t);
  const tools = makeTools();
  const started = await tools.get('browser_record').handler({ action: 'start', tab_id: 1, name: 'schedule-source', confirm: true });
  await tools.get('browser_wait').handler({ tab_id: 1, condition: 'load' });
  const stopped = await tools.get('browser_record').handler({ action: 'stop', recording_id: started.recording_id, confirm: true });
  assert.equal(stopped.steps_count, 1);

  const plan = await schedule(tools, {
    action: 'create',
    recording_id: stopped.recording_id,
    dry_run: true,
  });
  assert.equal(plan.normalized_steps.length, 1);
  assert.equal(plan.normalized_steps[0].action, 'browser_wait');
});

test('SEC-03 tool resume requires fresh confirmation and records reapproval', async (t) => {
  const { stateDir, env, makeTools, trackState, schedule } = await fixture(t);
  const state = trackState(createStateStore({ dir: stateDir, env }));
  await state.jobs.write([{
    id: 'sched_paused',
    name: 'paused job',
    tab_id: 1,
    steps: [{ action: 'browser_wait', params: { condition: 'load' } }],
    status: 'scheduled',
    runs: 0,
    maxRuns: 1,
    intervalMs: 0,
    createdAt: Date.now(),
    nextRunAt: Date.now() + 60000,
    persist: true,
  }]);
  const tools = makeTools();
  assert.equal((await schedule(tools, { action: 'status', job_id: 'sched_paused' })).status, 'paused');

  await assert.rejects(
    schedule(tools, { action: 'resume', job_id: 'sched_paused' }),
    /confirm/i,
  );
  const resumed = await schedule(tools, { action: 'resume', job_id: 'sched_paused', confirm: true });
  assert.equal(resumed.status, 'scheduled');
  assert.equal(typeof resumed.approved_by, 'string');
  assert.ok(Number.isFinite(resumed.approved_at));
  await schedule(tools, { action: 'cancel', job_id: 'sched_paused', confirm: true });
});

test('REL-06 browser_schedule never persists or restores persist:false jobs alongside persistent ones', async (t) => {
  const { makeTools, trackState, schedule, stateDir, env } = await fixture(t);
  const first = makeTools();
  const ephemeral = await schedule(first, {
    action: 'create',
    tab_id: 1,
    delay_ms: 60000,
    confirm: true,
    persist: false,
    steps: [{ action: 'browser_wait', params: { condition: 'load' } }],
  });
  assert.equal(ephemeral.persisted, false);
  const persistent = await schedule(first, {
    action: 'create',
    tab_id: 1,
    name: 'rel06 persistent',
    delay_ms: 60000,
    confirm: true,
    steps: [{ action: 'browser_wait', params: { condition: 'load' } }],
  });
  assert.equal(persistent.persisted, true);

  const state = trackState(createStateStore({ dir: stateDir, env }));
  assert.deepEqual(
    (await state.jobs.read()).map((job) => job.id),
    [persistent.job_id],
    'the creation write must filter persist:false jobs out of the store',
  );

  const listed = await schedule(makeTools(), { action: 'list' });
  assert.deepEqual(listed.jobs.map((job) => job.job_id), [persistent.job_id]);
  assert.equal(listed.jobs[0].status, 'paused');
});

test('REL-06 browser_schedule exposes quarantine and requires explicit delete recovery', async (t) => {
  const { stateDir, env, makeTools, trackState, schedule } = await fixture(t);
  const state = trackState(createStateStore({ dir: stateDir, env }));
  const invalid = {
    id: 'sched_invalid_tool',
    name: 'invalid tool job',
    tab_id: 1,
    steps: [{ action: 'browser_wait', params: {} }],
    status: 'scheduled',
    runs: 0,
    maxRuns: 1,
    intervalMs: 0,
    createdAt: null,
    nextRunAt: Date.now() + 60000,
    persist: true,
  };
  await state.jobs.write([invalid]);

  const tools = makeTools();
  const listed = await schedule(tools, { action: 'list' });
  assert.equal(listed.jobs.length, 1);
  assert.equal(listed.jobs[0].job_id, invalid.id);
  assert.equal(listed.jobs[0].status, 'failed');
  assert.equal(listed.jobs[0].quarantined, true);
  assert.equal(listed.jobs[0].persistence_latched, true);
  assert.match(listed.jobs[0].last_error, /quarantined/i);
  await assert.rejects(
    schedule(tools, { action: 'resume', job_id: invalid.id, confirm: true }),
    /quarantined/i,
  );
  assert.deepEqual(await state.jobs.read(), [invalid]);

  await schedule(tools, { action: 'delete', job_id: invalid.id, confirm: true });
  assert.deepEqual((await schedule(tools, { action: 'list' })).jobs, []);
  assert.deepEqual(await state.jobs.read(), []);
});
