import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createScheduler } from '../src/scheduler.mjs';
import { createStateStore } from '../src/state-store.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), 'hermes-scheduler-state-'));
  const state = createStateStore({ dir });
  const runs = [];
  const makeScheduler = (overrides = {}) => createScheduler({
    jobsStore: state.jobs,
    runWorkflow: async (job) => {
      runs.push(job.id);
      return { ok: true, completed: job.steps.length, total: job.steps.length };
    },
    ...overrides,
  });
  return {
    dir,
    state,
    makeScheduler,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

test('scheduler persists and restores scheduled jobs across instances', async (t) => {
  const { state, makeScheduler, cleanup } = await fixture();
  t.after(cleanup);
  const scheduler = makeScheduler();
  const created = scheduler.create({
    tab_id: 1,
    name: 'persisted job',
    delayMs: 60000,
    maxRuns: 1,
    steps: [{ action: 'browser_wait', params: { condition: 'load' } }],
  });
  assert.equal(created.persisted, true);
  assert.equal(state.jobs.read().length, 1);

  const reloaded = makeScheduler();
  const listed = reloaded.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].job_id, created.job_id);
  assert.equal(listed[0].name, 'persisted job');
  assert.equal(listed[0].status, 'scheduled');
  assert.equal(listed[0].runs, 0);

  reloaded.cancel(created.job_id);
  assert.equal(state.jobs.read().find((job) => job.id === created.job_id).status, 'cancelled');
});

test('scheduler honors persist:false and does not restore ephemeral jobs', async (t) => {
  const { state, makeScheduler, cleanup } = await fixture();
  t.after(cleanup);
  const scheduler = makeScheduler();
  const ephemeral = scheduler.create({
    tab_id: 1,
    delayMs: 60000,
    persist: false,
    steps: [{ action: 'browser_wait', params: { condition: 'load' } }],
  });
  assert.equal(ephemeral.persisted, false);
  assert.equal(state.jobs.read().length, 0);

  const reloaded = makeScheduler();
  assert.deepEqual(reloaded.list(), []);
});

test('scheduler marks crashed and missed jobs and reschedules recurring jobs', async (t) => {
  const { state, makeScheduler, cleanup } = await fixture();
  t.after(cleanup);
  const now = Date.now();
  state.jobs.write([
    {
      id: 'sched_1',
      name: 'crashed',
      tab_id: 1,
      steps: [{ action: 'browser_wait', params: {} }],
      status: 'running',
      runs: 1,
      createdAt: now - 10000,
      nextRunAt: now,
      persist: true,
    },
    {
      id: 'sched_2',
      name: 'missed',
      tab_id: 1,
      steps: [{ action: 'browser_wait', params: {} }],
      status: 'scheduled',
      runs: 0,
      createdAt: now - 20000,
      nextRunAt: now - 1000,
      intervalMs: 0,
      persist: true,
    },
    {
      id: 'sched_3',
      name: 'recurring',
      tab_id: 1,
      steps: [{ action: 'browser_wait', params: {} }],
      status: 'scheduled',
      runs: 0,
      createdAt: now - 30000,
      nextRunAt: now - 1000,
      intervalMs: 60000,
      maxRuns: 10,
      persist: true,
    },
  ]);

  const scheduler = makeScheduler();
  const byId = Object.fromEntries(scheduler.list().map((job) => [job.job_id, job]));
  assert.equal(byId.sched_1.status, 'failed');
  assert.match(byId.sched_1.last_error, /server_restart/);
  assert.equal(byId.sched_2.status, 'failed');
  assert.match(byId.sched_2.last_error, /missed/);
  assert.equal(byId.sched_3.status, 'scheduled');
  assert.ok(byId.sched_3.next_run_at >= now - 1000);

  scheduler.cancel('sched_3');
});

test('scheduler persists the running state before executing a scheduled job', async (t) => {
  const { dir, state, cleanup } = await fixture();
  t.after(cleanup);
  let releaseRun;
  let markStarted;
  const runGate = new Promise((resolve) => { releaseRun = resolve; });
  const started = new Promise((resolve) => { markStarted = resolve; });
  const scheduler = createScheduler({
    jobsStore: state.jobs,
    runWorkflow: async () => {
      markStarted();
      await runGate;
      return { ok: true, completed: 1, total: 1 };
    },
  });
  const job = scheduler.create({
    tab_id: 1,
    delayMs: 0,
    steps: [{ action: 'browser_wait', params: {} }],
  });

  let startTimeout;
  try {
    await Promise.race([
      started,
      new Promise((_, reject) => {
        startTimeout = setTimeout(() => reject(new Error('Scheduled job did not start within 5 seconds')), 5000);
      }),
    ]);
  } finally {
    clearTimeout(startTimeout);
  }
  assert.equal(state.jobs.read().find((entry) => entry.id === job.job_id).status, 'running');
  const restored = createScheduler({ jobsStore: state.jobs, runWorkflow: async () => ({ ok: true }) });
  assert.equal(restored.status(job.job_id).status, 'failed');
  assert.match(restored.status(job.job_id).last_error, /server_restart/);
  releaseRun();
});

test('scheduler persists completions and restores completed history', async (t) => {
  const { state, makeScheduler, cleanup } = await fixture();
  t.after(cleanup);
  const scheduler = makeScheduler();
  const job = scheduler.create({
    tab_id: 1,
    delayMs: 5,
    maxRuns: 1,
    steps: [{ action: 'browser_wait', params: {} }],
  });
  await sleep(150);
  assert.equal(scheduler.status(job.job_id).status, 'completed');
  assert.equal(state.jobs.read().find((entry) => entry.id === job.job_id).status, 'completed');

  const reloaded = makeScheduler();
  assert.equal(reloaded.status(job.job_id).status, 'completed');
  assert.equal(reloaded.list().length, 1);
});

test('scheduler purge clears memory and storage', async (t) => {
  const { state, makeScheduler, cleanup } = await fixture();
  t.after(cleanup);
  const scheduler = makeScheduler();
  scheduler.create({ tab_id: 1, delayMs: 60000, steps: [{ action: 'browser_wait', params: {} }] });
  scheduler.create({ tab_id: 1, delayMs: 60000, steps: [{ action: 'browser_wait', params: {} }] });
  assert.equal(scheduler.list().length, 2);
  const purged = scheduler.purge();
  assert.equal(purged.purged, 2);
  assert.deepEqual(scheduler.list(), []);
  assert.deepEqual(state.jobs.read(), []);
});