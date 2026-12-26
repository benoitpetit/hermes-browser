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
    runs,
    makeScheduler,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

// Seeds a raw persisted job as a previous server process would have written it.
const storedJob = (overrides = {}) => ({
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

// Build params whose serialized JSON length is exact, rather than approximating
// the boundary with a string length that ignores JSON punctuation/escaping.
const paramsWithJsonLength = (length) => {
  const overhead = JSON.stringify({ value: '' }).length;
  const params = { value: 'x'.repeat(length - overhead) };
  assert.equal(JSON.stringify(params).length, length);
  return params;
};

test('scheduler persists and restores scheduled jobs across instances', async (t) => {
  const { state, makeScheduler, cleanup } = await fixture();
  t.after(cleanup);
  const scheduler = makeScheduler();
  const created = await scheduler.create({
    tab_id: 1,
    name: 'persisted job',
    delayMs: 60000,
    maxRuns: 1,
    steps: [{ action: 'browser_wait', params: { condition: 'load' } }],
  });
  assert.equal(created.persisted, true);
  assert.equal((await state.jobs.read()).length, 1);

  const reloaded = makeScheduler();
  const listed = await reloaded.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].job_id, created.job_id);
  assert.equal(listed[0].name, 'persisted job');
  assert.equal(listed[0].status, 'paused'); // SEC-03: restored jobs require explicit resume
  assert.equal(listed[0].runs, 0);

  await reloaded.cancel(created.job_id);
  assert.equal((await state.jobs.read()).find((job) => job.id === created.job_id).status, 'cancelled');
});

test('scheduler honors persist:false and does not restore ephemeral jobs', async (t) => {
  const { state, makeScheduler, cleanup } = await fixture();
  t.after(cleanup);
  const scheduler = makeScheduler();
  const ephemeral = await scheduler.create({
    tab_id: 1,
    delayMs: 60000,
    persist: false,
    steps: [{ action: 'browser_wait', params: { condition: 'load' } }],
  });
  assert.equal(ephemeral.persisted, false);
  assert.equal((await state.jobs.read()).length, 0);

  const reloaded = makeScheduler();
  assert.deepEqual(await reloaded.list(), []);
});

test('SEC-03 scheduler restores interrupted, missed, and past-due jobs as paused without firing them', async (t) => {
  const { state, makeScheduler, runs, cleanup } = await fixture();
  t.after(cleanup);
  const now = Date.now();
  await state.jobs.write([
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
  const byId = Object.fromEntries((await scheduler.list()).map((job) => [job.job_id, job]));
  assert.equal(byId.sched_1.status, 'paused');
  assert.match(byId.sched_1.last_error, /server_restart/);
  assert.equal(byId.sched_2.status, 'paused');
  assert.equal(byId.sched_3.status, 'paused');
  assert.equal(byId.sched_3.next_run_at, now - 1000, 'restore must not silently rewrite the stored schedule');

  // Nothing may fire during startup, even for past-due jobs.
  await sleep(60);
  assert.deepEqual(runs, []);

  await scheduler.cancel('sched_1');
  await scheduler.cancel('sched_2');
  await scheduler.cancel('sched_3');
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
  const job = await scheduler.create({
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
  assert.equal((await state.jobs.read()).find((entry) => entry.id === job.job_id).status, 'running');
  const restored = createScheduler({ jobsStore: state.jobs, runWorkflow: async () => ({ ok: true }) });
  assert.equal((await restored.status(job.job_id)).status, 'paused'); // SEC-03: interrupted jobs restore paused
  assert.match((await restored.status(job.job_id)).last_error, /server_restart/);
  releaseRun();
});

test('scheduler persists completions and restores completed history', async (t) => {
  const { state, makeScheduler, cleanup } = await fixture();
  t.after(cleanup);
  const scheduler = makeScheduler();
  const job = await scheduler.create({
    tab_id: 1,
    delayMs: 5,
    maxRuns: 1,
    steps: [{ action: 'browser_wait', params: {} }],
  });
  await sleep(150);
  assert.equal((await scheduler.status(job.job_id)).status, 'completed');
  assert.equal((await state.jobs.read()).find((entry) => entry.id === job.job_id).status, 'completed');

  const reloaded = makeScheduler();
  assert.equal((await reloaded.status(job.job_id)).status, 'completed');
  assert.equal((await reloaded.list()).length, 1);
});

test('scheduler purge clears memory and storage', async (t) => {
  const { state, makeScheduler, cleanup } = await fixture();
  t.after(cleanup);
  const scheduler = makeScheduler();
  await scheduler.create({ tab_id: 1, delayMs: 60000, steps: [{ action: 'browser_wait', params: {} }] });
  await scheduler.create({ tab_id: 1, delayMs: 60000, steps: [{ action: 'browser_wait', params: {} }] });
  assert.equal((await scheduler.list()).length, 2);
  const purged = await scheduler.purge();
  assert.equal(purged.purged, 2);
  assert.deepEqual(await scheduler.list(), []);
  assert.deepEqual(await state.jobs.read(), []);
});

test('SEC-03 restored jobs stay paused and never fire until explicitly resumed', async (t) => {
  const { state, makeScheduler, runs, cleanup } = await fixture();
  t.after(cleanup);
  await state.jobs.write([storedJob({ id: 'sched_1', nextRunAt: Date.now() + 40 })]);

  const scheduler = makeScheduler();
  assert.equal((await scheduler.status('sched_1')).status, 'paused');
  assert.equal((await scheduler.status('sched_1')).runs, 0);

  // Wait well past the stored next_run_at: a restored job must not fire on its own.
  await sleep(120);
  assert.deepEqual(runs, []);
  assert.equal((await scheduler.status('sched_1')).status, 'paused');
  assert.equal((await scheduler.status('sched_1')).runs, 0);
});

test('SEC-03 missed one-shot jobs do not fire at startup and run only after explicit resume', async (t) => {
  const { state, makeScheduler, runs, cleanup } = await fixture();
  t.after(cleanup);
  const now = Date.now();
  await state.jobs.write([storedJob({ id: 'sched_2', createdAt: now - 20000, nextRunAt: now - 1000 })]);

  const scheduler = makeScheduler();
  const restored = await scheduler.status('sched_2');
  assert.equal(restored.status, 'paused');
  assert.equal(restored.runs, 0);
  await sleep(60);
  assert.deepEqual(runs, [], 'missed one-shot job must not fire during startup');

  const resumed = await scheduler.resume('sched_2', { approvedBy: 'tester' });
  assert.equal(resumed.status, 'scheduled');
  await sleep(80);
  assert.deepEqual(runs, ['sched_2'], 'explicit resume may fire a past-due job');
  assert.equal((await scheduler.status('sched_2')).status, 'completed');
});

test('SEC-03 past-due recurring jobs do not fire at startup and re-arm only after explicit resume', async (t) => {
  const { state, makeScheduler, runs, cleanup } = await fixture();
  t.after(cleanup);
  const now = Date.now();
  await state.jobs.write([storedJob({
    id: 'sched_3',
    createdAt: now - 30000,
    nextRunAt: now - 1000,
    intervalMs: 60000,
    maxRuns: 10,
  })]);

  const scheduler = makeScheduler();
  assert.equal((await scheduler.status('sched_3')).status, 'paused');
  await sleep(60);
  assert.deepEqual(runs, [], 'past-due recurring job must not fire during startup');

  await scheduler.resume('sched_3', { approvedBy: 'tester' });
  await sleep(80);
  assert.deepEqual(runs, ['sched_3']);
  const after = await scheduler.status('sched_3');
  assert.equal(after.status, 'scheduled', 'recurring job re-arms after its resumed run');
  assert.ok(after.next_run_at > Date.now(), 're-armed run must be scheduled in the future');
  await scheduler.cancel('sched_3');
});

test('SEC-03 resume rejects unknown jobs and jobs that are not paused', async (t) => {
  const { makeScheduler, cleanup } = await fixture();
  t.after(cleanup);
  const scheduler = makeScheduler();
  await assert.rejects(() => scheduler.resume('sched_missing'), /not found/i);

  const active = await scheduler.create({
    tab_id: 1,
    delayMs: 60000,
    steps: [{ action: 'browser_wait', params: {} }],
  });
  await assert.rejects(() => scheduler.resume(active.job_id), /paused/i);

  await scheduler.cancel(active.job_id);
  await assert.rejects(() => scheduler.resume(active.job_id), /paused/i);
});

test('SEC-03 restored jobs with invalid steps remain visible but quarantined and unable to run', async (t) => {
  const { state, makeScheduler, runs, cleanup } = await fixture();
  t.after(cleanup);
  const validateSteps = ({ steps }) => {
    for (const step of steps) {
      if (step.action === 'browser_evil') throw new Error('action is not allowed for scheduler');
    }
  };
  await state.jobs.write([
    storedJob({ id: 'sched_bad', steps: [{ action: 'browser_evil', params: {} }] }),
    storedJob({ id: 'sched_good', steps: [{ action: 'browser_wait', params: {} }] }),
  ]);

  const scheduler = makeScheduler({ validateSteps });
  const listed = await scheduler.list();
  const bad = listed.find((job) => job.job_id === 'sched_bad');
  assert.ok(bad, 'invalid restored job must remain visible for explicit recovery');
  assert.equal(bad.status, 'failed');
  assert.equal(bad.quarantined, true);
  assert.match(bad.last_error, /quarantined/i);
  assert.equal((await scheduler.status('sched_good')).status, 'paused');

  await assert.rejects(() => scheduler.resume('sched_bad', { approvedBy: 'tester' }), /quarantined/i);
  await sleep(40);
  assert.deepEqual(runs, []);
});

test('SEC-03 resume re-validates steps and fails closed when validation fails', async (t) => {
  const { state, makeScheduler, runs, cleanup } = await fixture();
  t.after(cleanup);
  let allow = true;
  const validateSteps = () => {
    if (!allow) throw new Error('scheduler allowlist changed');
  };
  await state.jobs.write([storedJob({ id: 'sched_1' })]);

  const scheduler = makeScheduler({ validateSteps });
  assert.equal((await scheduler.status('sched_1')).status, 'paused');

  allow = false;
  await assert.rejects(() => scheduler.resume('sched_1', { approvedBy: 'tester' }), /allowlist changed/);
  assert.equal((await scheduler.status('sched_1')).status, 'paused', 'rejected resume must leave the job paused');
  await sleep(40);
  assert.deepEqual(runs, []);
});

test('SEC-03 scheduler records approval metadata on create, restore, and resume', async (t) => {
  const { state, makeScheduler, cleanup } = await fixture();
  t.after(cleanup);
  const scheduler = makeScheduler();
  const before = Date.now();
  const created = await scheduler.create({
    tab_id: 1,
    delayMs: 60000,
    approvedBy: 'alice@example.com',
    steps: [{ action: 'browser_wait', params: {} }],
  });
  assert.equal(created.approved_by, 'alice@example.com');
  assert.ok(Number.isFinite(created.approved_at));
  assert.ok(created.approved_at >= before);

  const stored = (await state.jobs.read()).find((job) => job.id === created.job_id);
  assert.equal(stored.approvedBy, 'alice@example.com');
  assert.ok(Number.isFinite(stored.approvedAt));

  // Restore keeps the original approval visible for audit but requires reapproval.
  const reloaded = makeScheduler();
  const restored = await reloaded.status(created.job_id);
  assert.equal(restored.status, 'paused');
  assert.equal(restored.approved_by, 'alice@example.com');
  assert.equal(restored.approved_at, created.approved_at);

  const resumed = await reloaded.resume(created.job_id, { approvedBy: 'bob@example.com' });
  assert.equal(resumed.status, 'scheduled');
  assert.equal(resumed.approved_by, 'bob@example.com');
  assert.ok(resumed.approved_at >= restored.approved_at);
  await reloaded.cancel(created.job_id);
  await scheduler.cancel(created.job_id);
});

test('REL-06 creating a persistent job never writes coexisting persist:false jobs', async (t) => {
  const { state, makeScheduler, cleanup } = await fixture();
  t.after(cleanup);
  const scheduler = makeScheduler();
  const ephemeral = await scheduler.create({
    tab_id: 1,
    delayMs: 5,
    persist: false,
    steps: [{ action: 'browser_wait', params: { condition: 'load' } }],
  });
  const persistent = await scheduler.create({
    tab_id: 1,
    delayMs: 60000,
    steps: [{ action: 'browser_wait', params: { condition: 'load' } }],
  });
  assert.equal(ephemeral.persisted, false);
  assert.equal(persistent.persisted, true);
  assert.deepEqual(
    (await state.jobs.read()).map((job) => job.id),
    [persistent.job_id],
    'the creation write must filter persist:false jobs out of the store',
  );

  // The ephemeral job runs to completion; none of its write paths may persist it.
  await sleep(150);
  assert.equal((await scheduler.status(ephemeral.job_id)).status, 'completed');
  assert.deepEqual((await state.jobs.read()).map((job) => job.id), [persistent.job_id]);

  await scheduler.cancel(persistent.job_id);
  assert.deepEqual(
    (await state.jobs.read()).map((job) => ({ id: job.id, status: job.status })),
    [{ id: persistent.job_id, status: 'cancelled' }],
  );
  await scheduler.remove(persistent.job_id);
  assert.deepEqual(await state.jobs.read(), []);
});

test('REL-06 mixed ephemeral/persistent jobs restart with only the persistent job', async (t) => {
  const { makeScheduler, cleanup } = await fixture();
  t.after(cleanup);
  const scheduler = makeScheduler();
  const ephemeral = await scheduler.create({
    tab_id: 1,
    delayMs: 60000,
    persist: false,
    steps: [{ action: 'browser_wait', params: {} }],
  });
  const persistent = await scheduler.create({
    tab_id: 1,
    delayMs: 60000,
    steps: [{ action: 'browser_wait', params: {} }],
  });

  const reloaded = makeScheduler();
  const listed = await reloaded.list();
  assert.deepEqual(listed.map((job) => job.job_id), [persistent.job_id]);
  assert.equal(listed[0].status, 'paused'); // SEC-03: restored jobs require explicit resume
  assert.equal(listed[0].persisted, true);
  await assert.rejects(() => reloaded.status(ephemeral.job_id), /not found/i);
});

test('REL-06 leaked persist:false entries are quarantined and preserved for explicit recovery', async (t) => {
  const { state, makeScheduler, cleanup } = await fixture();
  t.after(cleanup);
  const original = [
    storedJob({ id: 'sched_1', persist: false }),
    storedJob({ id: 'sched_2' }),
  ];
  await state.jobs.write(original);

  const scheduler = makeScheduler();
  assert.deepEqual((await scheduler.list()).map((job) => job.job_id), ['sched_1', 'sched_2']);
  const quarantined = await scheduler.status('sched_1');
  assert.equal(quarantined.status, 'failed');
  assert.equal(quarantined.quarantined, true);
  assert.equal(quarantined.persisted, false, 'quarantine must not rewrite the original persist:false meaning');
  assert.match(quarantined.last_error, /quarantined/i);
  assert.match(quarantined.last_error, /persist|ephemeral/i);
  assert.equal((await scheduler.status('sched_2')).status, 'paused');
  assert.equal((await scheduler.status('sched_2')).persistence_latched, true);
  await assert.rejects(() => scheduler.resume('sched_1', { approvedBy: 'tester' }), /quarantined/i);
  assert.deepEqual(await state.jobs.read(), original, 'restore must not rewrite the raw invalid record');
});

test('REL-06 restore quarantines jobs outside the 1..50 step-count bound without dropping them', async (t) => {
  const { state, makeScheduler, cleanup } = await fixture();
  t.after(cleanup);
  const original = [
    storedJob({ id: 'sched_many', steps: Array.from({ length: 51 }, () => ({ action: 'browser_wait', params: {} })) }),
    storedJob({ id: 'sched_bound', steps: Array.from({ length: 50 }, () => ({ action: 'browser_wait', params: {} })) }),
    storedJob({ id: 'sched_empty', steps: [] }),
  ];
  await state.jobs.write(original);

  const scheduler = makeScheduler();
  assert.deepEqual((await scheduler.list()).map((job) => job.job_id), ['sched_many', 'sched_bound', 'sched_empty']);
  for (const id of ['sched_many', 'sched_empty']) {
    const job = await scheduler.status(id);
    assert.equal(job.status, 'failed');
    assert.equal(job.quarantined, true);
    assert.match(job.last_error, /quarantined/i);
    await assert.rejects(() => scheduler.resume(id, { approvedBy: 'tester' }), /quarantined/i);
  }
  assert.equal((await scheduler.status('sched_bound')).status, 'paused');
  assert.equal((await scheduler.status('sched_bound')).steps_count, 50);
  assert.deepEqual(await state.jobs.read(), original);
});

test('REL-06 restore accepts exactly 65536 serialized params characters and quarantines 65537', async (t) => {
  const { state, makeScheduler, cleanup } = await fixture();
  t.after(cleanup);
  const original = [
    storedJob({
      id: 'sched_limit',
      steps: [{ action: 'browser_evaluate', params: paramsWithJsonLength(65536) }],
    }),
    storedJob({
      id: 'sched_over',
      steps: [{ action: 'browser_evaluate', params: paramsWithJsonLength(65537) }],
    }),
  ];
  await state.jobs.write(original);

  const scheduler = makeScheduler();
  const atLimit = await scheduler.status('sched_limit');
  assert.equal(atLimit.status, 'paused');
  assert.equal(atLimit.quarantined, false);
  const overLimit = await scheduler.status('sched_over');
  assert.equal(overLimit.status, 'failed');
  assert.equal(overLimit.quarantined, true);
  assert.match(overLimit.last_error, /65536/);
  await assert.rejects(() => scheduler.resume('sched_over', { approvedBy: 'tester' }), /quarantined/i);
  assert.deepEqual(await state.jobs.read(), original, 'the over-limit raw record must remain untouched');
});

test('REL-06 restore quarantines missing, non-numeric, or negative timestamps with explicit errors', async (t) => {
  const { state, makeScheduler, runs, cleanup } = await fixture();
  t.after(cleanup);
  const missingNext = storedJob({ id: 'sched_missing_next' });
  delete missingNext.nextRunAt;
  const original = [
    storedJob({ id: 'sched_null_created', createdAt: null }),
    storedJob({ id: 'sched_text_next', nextRunAt: 'soon' }),
    storedJob({ id: 'sched_negative', createdAt: -1000 }),
    missingNext,
    storedJob({ id: 'sched_valid' }),
  ];
  await state.jobs.write(original);

  const scheduler = makeScheduler();
  assert.deepEqual(
    (await scheduler.list()).map((job) => job.job_id),
    ['sched_null_created', 'sched_text_next', 'sched_negative', 'sched_missing_next', 'sched_valid'],
  );
  for (const id of ['sched_null_created', 'sched_text_next', 'sched_negative', 'sched_missing_next']) {
    const job = await scheduler.status(id);
    assert.equal(job.status, 'failed');
    assert.equal(job.quarantined, true);
    assert.match(job.last_error, /quarantined/i);
    assert.match(job.last_error, /created_at|next_run_at|timestamp/i);
    await assert.rejects(() => scheduler.resume(id, { approvedBy: 'tester' }), /quarantined/i);
  }
  assert.equal((await scheduler.status('sched_valid')).status, 'paused');
  assert.deepEqual(await state.jobs.read(), original);
  await sleep(60);
  assert.deepEqual(runs, []);
});

test('REL-06 restore quarantines unknown statuses and never executes or resumes them', async (t) => {
  const { state, makeScheduler, runs, cleanup } = await fixture();
  t.after(cleanup);
  const original = [storedJob({ id: 'sched_unknown', status: 'bogus', nextRunAt: Date.now() + 30 })];
  await state.jobs.write(original);

  const scheduler = makeScheduler();
  const restored = await scheduler.status('sched_unknown');
  assert.equal(restored.status, 'failed');
  assert.equal(restored.quarantined, true);
  assert.match(restored.last_error, /quarantined/i);
  assert.match(restored.last_error, /status/i);
  await assert.rejects(() => scheduler.resume('sched_unknown', { approvedBy: 'tester' }), /quarantined/i);
  assert.deepEqual(await state.jobs.read(), original);
  await sleep(80);
  assert.deepEqual(runs, []);
});

test('REL-06 create accepts exactly 65536 serialized params characters and rejects 65537', async (t) => {
  const { state, makeScheduler, cleanup } = await fixture();
  t.after(cleanup);
  const scheduler = makeScheduler();
  const created = await scheduler.create({
    tab_id: 1,
    delayMs: 60000,
    steps: [{ action: 'browser_evaluate', params: paramsWithJsonLength(65536) }],
  });
  assert.equal(created.persisted, true);
  assert.equal(JSON.stringify((await state.jobs.read())[0].steps[0].params).length, 65536);

  await assert.rejects(
    () => scheduler.create({
      tab_id: 1,
      delayMs: 60000,
      steps: [{ action: 'browser_evaluate', params: paramsWithJsonLength(65537) }],
    }),
    /65536/,
  );
  assert.equal((await scheduler.list()).length, 1, 'an over-limit create must not add a job');
  assert.equal((await state.jobs.read()).length, 1, 'an over-limit create must not rewrite the store');
  await scheduler.cancel(created.job_id);
});

test('REL-06 quarantine latches automatic persistence and preserves the original raw collection', async (t) => {
  const { state, makeScheduler, runs, cleanup } = await fixture();
  t.after(cleanup);
  const original = [
    storedJob({ id: 'sched_invalid', createdAt: null }),
    storedJob({ id: 'sched_valid' }),
  ];
  await state.jobs.write(original);
  const beforeRestore = await state.jobs.read();

  const scheduler = makeScheduler();
  assert.deepEqual(await state.jobs.read(), beforeRestore, 'restore must not sanitize or drop invalid raw data');
  assert.deepEqual((await scheduler.list()).map((job) => job.job_id), ['sched_invalid', 'sched_valid']);
  const quarantined = await scheduler.status('sched_invalid');
  assert.equal(quarantined.status, 'failed');
  assert.equal(quarantined.quarantined, true);
  assert.equal(quarantined.persistence_latched, true);
  assert.match(quarantined.last_error, /quarantined/i);
  assert.equal((await scheduler.status('sched_valid')).status, 'paused');

  // These are attempted unrelated mutations, not explicit recovery. They must
  // fail closed before changing memory or overwriting the raw collection.
  await assert.rejects(() => scheduler.resume('sched_valid', { approvedBy: 'tester' }), /latched|quarantined/i);
  await assert.rejects(() => scheduler.cancel('sched_valid'), /latched|quarantined/i);
  await assert.rejects(
    () => scheduler.create({ tab_id: 1, delayMs: 60000, steps: [{ action: 'browser_wait', params: {} }] }),
    /latched|quarantined/i,
  );
  assert.deepEqual(await state.jobs.read(), beforeRestore);
  assert.equal((await scheduler.status('sched_valid')).status, 'paused');
  await sleep(60);
  assert.deepEqual(runs, []);
});

test('REL-06 explicit remove preserves other raw quarantined records and lifts the latch after the last removal', async (t) => {
  const { state, makeScheduler, cleanup } = await fixture();
  t.after(cleanup);
  const firstInvalid = storedJob({ id: 'sched_bad_1', createdAt: null });
  const secondInvalid = storedJob({ id: 'sched_bad_2', nextRunAt: 'invalid' });
  const valid = storedJob({ id: 'sched_good' });
  await state.jobs.write([firstInvalid, secondInvalid, valid]);

  const scheduler = makeScheduler();
  assert.equal((await scheduler.list()).length, 3);
  await scheduler.remove('sched_bad_1');
  await assert.rejects(() => scheduler.status('sched_bad_1'), /not found/i);
  let stored = await state.jobs.read();
  assert.deepEqual(stored.map((job) => job.id), ['sched_bad_2', 'sched_good']);
  assert.deepEqual(stored[0], secondInvalid, 'removing one bad record must not sanitize another');
  assert.equal((await scheduler.status('sched_bad_2')).quarantined, true);
  assert.equal((await scheduler.status('sched_bad_2')).persistence_latched, true);
  await assert.rejects(
    () => scheduler.create({ tab_id: 1, delayMs: 60000, steps: [{ action: 'browser_wait', params: {} }] }),
    /latched|quarantined/i,
  );

  await scheduler.remove('sched_bad_2');
  stored = await state.jobs.read();
  assert.deepEqual(stored.map((job) => job.id), ['sched_good']);
  assert.equal(stored[0].status, 'paused');
  assert.equal((await scheduler.status('sched_good')).persistence_latched, false);
  const resumed = await scheduler.resume('sched_good', { approvedBy: 'tester' });
  assert.equal(resumed.status, 'scheduled');
  await scheduler.cancel('sched_good');
});

test('REL-06 explicit purge clears quarantined and valid entries and permits new persistence', async (t) => {
  const { state, makeScheduler, cleanup } = await fixture();
  t.after(cleanup);
  await state.jobs.write([
    storedJob({ id: 'sched_bad', createdAt: null }),
    storedJob({ id: 'sched_good' }),
  ]);
  const scheduler = makeScheduler();
  assert.equal((await scheduler.list()).length, 2);

  const purged = await scheduler.purge();
  assert.equal(purged.purged, 2);
  assert.deepEqual(await scheduler.list(), []);
  assert.deepEqual(await state.jobs.read(), []);
  const created = await scheduler.create({ tab_id: 1, delayMs: 60000, steps: [{ action: 'browser_wait', params: {} }] });
  assert.equal(created.persisted, true);
  assert.equal((await state.jobs.read()).length, 1);
  await scheduler.cancel(created.job_id);
});

test('REL-06 malformed records without usable IDs receive visible synthetic quarantine identities', async (t) => {
  const { state, makeScheduler, runs, cleanup } = await fixture();
  t.after(cleanup);
  const original = [null, { name: 'missing id', steps: [] }, storedJob({ id: 'sched_valid' })];
  await state.jobs.write(original);

  const scheduler = makeScheduler();
  const listed = await scheduler.list();
  assert.equal(listed.length, 3);
  const synthetic = listed.filter((job) => job.quarantined);
  assert.equal(synthetic.length, 2);
  for (const job of synthetic) {
    assert.match(job.job_id, /^quarantine_/);
    assert.equal(job.status, 'failed');
    assert.match(job.last_error, /quarantined/i);
    assert.equal((await scheduler.status(job.job_id)).quarantined, true);
    await assert.rejects(() => scheduler.resume(job.job_id, { approvedBy: 'tester' }), /quarantined/i);
  }
  assert.deepEqual(await state.jobs.read(), original);
  await sleep(60);
  assert.deepEqual(runs, []);
});
