import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createScheduler } from '../src/scheduler.mjs';
import { createStateStore } from '../src/state-store.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A runWorkflow double whose executions block until the test releases them,
// so cancellation can be requested while a job is provably mid-run. The
// in-flight action itself is never aborted here; abort propagation is REL-12.
function controlledWorkflow() {
  const runs = [];
  const gates = [];
  const waiters = [];
  const runWorkflow = (job) => {
    runs.push(job.id);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    gates.push({
      jobId: job.id,
      succeed: () => release({ ok: true, completed: job.steps.length, total: job.steps.length }),
      fail: () => release({ ok: false, completed: 0, total: job.steps.length, error: 'controlled failure' }),
    });
    for (const waiter of waiters.splice(0)) waiter();
    return gate;
  };
  const waitForRun = (count = 1, timeoutMs = 5000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`run ${count} did not start within ${timeoutMs}ms`)), timeoutMs);
    const check = () => {
      if (gates.length >= count) {
        clearTimeout(timer);
        resolve(gates[count - 1]);
      } else {
        waiters.push(check);
      }
    };
    check();
  });
  return { runs, gates, runWorkflow, waitForRun };
}

// Records every store write so tests can assert that no persistence happens
// after a job is deleted or purged while its execution is still in flight.
function countingStore(store) {
  const writes = [];
  return {
    writes,
    read: () => store.read(),
    write: (items) => {
      writes.push(items.map((job) => ({ id: job.id, status: job.status })));
      return store.write(items);
    },
    clear: () => store.clear(),
  };
}

async function fixture(t, { countWrites = false } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'hermes-scheduler-lifecycle-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = createStateStore({ dir });
  const runner = controlledWorkflow();
  const store = countWrites ? countingStore(state.jobs) : state.jobs;
  const makeScheduler = (overrides = {}) => createScheduler({
    jobsStore: store,
    runWorkflow: runner.runWorkflow,
    ...overrides,
  });
  return { dir, state, store, runner, makeScheduler };
}

// Waits until the job leaves the running state and returns the new status.
async function waitForSettle(scheduler, jobId, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const current = (await scheduler.status(jobId)).status;
    if (current !== 'running') return current;
    if (Date.now() > deadline) throw new Error(`job ${jobId} still running after ${timeoutMs}ms`);
    await sleep(10);
  }
}

const steps = [{ action: 'browser_wait', params: {} }];

test('REL-07 cancel during a deferred run is visible immediately and settles to cancelled', async (t) => {
  const { state, runner, makeScheduler } = await fixture(t);
  const scheduler = makeScheduler();
  const job = await scheduler.create({ tab_id: 1, delayMs: 0, maxRuns: 1, steps });
  const control = await runner.waitForRun(1);
  assert.equal((await scheduler.status(job.job_id)).status, 'running');

  const cancelResult = await scheduler.cancel(job.job_id);
  assert.equal(cancelResult.status, 'running', 'the job keeps running until the active execution settles');
  assert.equal(cancelResult.cancel_requested, true, 'the cancel request must be visible immediately');
  assert.equal((await scheduler.status(job.job_id)).cancel_requested, true);
  const stored = (await state.jobs.read()).find((entry) => entry.id === job.job_id);
  assert.equal(stored.status, 'running');
  assert.equal(stored.cancelRequested, true, 'the latch must be persisted so a restart honors it');

  // The in-flight action is NOT aborted (REL-12 owns abort propagation); it
  // completes, its outcome is recorded, and only then does the job become
  // cancelled.
  control.succeed();
  assert.equal(await waitForSettle(scheduler, job.job_id), 'cancelled');
  const settled = await scheduler.status(job.job_id);
  assert.equal(settled.cancel_requested, false);
  assert.equal(settled.last_result.ok, true, 'the settled run outcome is recorded, not reported as aborted');
  assert.equal((await state.jobs.read()).find((entry) => entry.id === job.job_id).status, 'cancelled');
  await sleep(60);
  assert.deepEqual(runner.runs, [job.job_id], 'a cancelled one-shot job must never run again');
});

test('REL-07 cancelling a running recurring job prevents re-arm and any later execution', async (t) => {
  const { runner, makeScheduler } = await fixture(t);
  const scheduler = makeScheduler();
  const job = await scheduler.create({ tab_id: 1, delayMs: 0, intervalMs: 1000, maxRuns: 10, steps });
  const control = await runner.waitForRun(1);
  await scheduler.cancel(job.job_id);
  assert.equal((await scheduler.status(job.job_id)).cancel_requested, true);
  control.succeed();
  assert.equal(
    await waitForSettle(scheduler, job.job_id),
    'cancelled',
    'a latched cancellation must win over the recurring re-arm transition',
  );

  await sleep(1200);
  assert.deepEqual(runner.runs, [job.job_id], 'a cancelled recurring job must not re-arm or run again');
  assert.equal((await scheduler.status(job.job_id)).status, 'cancelled');
});

test('REL-07 latched cancellation wins over the post-run failure transition', async (t) => {
  const { runner, makeScheduler } = await fixture(t);
  const scheduler = makeScheduler();
  const job = await scheduler.create({ tab_id: 1, delayMs: 0, maxRuns: 1, steps });
  const control = await runner.waitForRun(1);
  await scheduler.cancel(job.job_id);
  control.fail();
  assert.equal(await waitForSettle(scheduler, job.job_id), 'cancelled');
  const settled = await scheduler.status(job.job_id);
  assert.equal(settled.last_result.ok, false, 'the failure outcome is still recorded for audit');
  assert.match(settled.last_error, /controlled failure/);
});

test('REL-07 restart honors a cancellation latched before the restart', async (t) => {
  const { state, runner, makeScheduler } = await fixture(t);
  const now = Date.now();
  await state.jobs.write([{
    id: 'sched_1',
    name: 'latched cancel',
    tab_id: 1,
    steps: [{ action: 'browser_wait', params: {} }],
    status: 'running',
    cancelRequested: true,
    runs: 1,
    maxRuns: 10,
    intervalMs: 60000,
    createdAt: now - 10000,
    nextRunAt: now,
    persist: true,
  }]);

  const scheduler = makeScheduler();
  const restored = await scheduler.status('sched_1');
  assert.equal(restored.status, 'cancelled', 'a latched cancellation must survive restart as cancelled, not paused');
  assert.equal(restored.cancel_requested, false);
  await assert.rejects(() => scheduler.resume('sched_1', { approvedBy: 'tester' }), /paused/i);
  await sleep(60);
  assert.deepEqual(runner.runs, [], 'a job cancelled before restart must never fire');
  assert.equal((await state.jobs.read()).find((job) => job.id === 'sched_1').status, 'cancelled');
});

test('REL-07 restart after a settled cancellation keeps the job cancelled and never re-arms', async (t) => {
  const { runner, makeScheduler } = await fixture(t);
  const first = makeScheduler();
  const job = await first.create({ tab_id: 1, delayMs: 0, intervalMs: 60000, maxRuns: 10, steps });
  const control = await runner.waitForRun(1);
  await first.cancel(job.job_id);
  control.succeed();
  assert.equal(await waitForSettle(first, job.job_id), 'cancelled');

  const second = makeScheduler();
  const restored = await second.status(job.job_id);
  assert.equal(restored.status, 'cancelled');
  await assert.rejects(() => second.resume(job.job_id, { approvedBy: 'tester' }), /paused/i);
  await sleep(80);
  assert.deepEqual(runner.runs, [job.job_id], 'no execution may happen after restart');
});

test('REL-07 delete during an active run discards the outcome and prevents orphaned re-arm', async (t) => {
  const { state, store, runner, makeScheduler } = await fixture(t, { countWrites: true });
  const scheduler = makeScheduler();
  const job = await scheduler.create({ tab_id: 1, delayMs: 0, intervalMs: 1000, maxRuns: 10, steps });
  const control = await runner.waitForRun(1);
  assert.equal((await scheduler.status(job.job_id)).status, 'running');

  const removed = await scheduler.remove(job.job_id);
  assert.deepEqual(removed, { job_id: job.job_id, deleted: true });
  assert.deepEqual(await scheduler.list(), [], 'a deleted job disappears immediately even mid-run');
  await assert.rejects(() => scheduler.status(job.job_id), /not found/i);
  const writesAtDelete = store.writes.length;

  // The in-flight action is not aborted (REL-12); when it settles its outcome
  // must be discarded: no transition, no persistence, no re-armed timer.
  control.succeed();
  await sleep(100);
  assert.equal(store.writes.length, writesAtDelete, 'no store write may happen after a deleted job settles');
  assert.deepEqual(await state.jobs.read(), [], 'the store must not regain the deleted job');

  await sleep(1200);
  assert.deepEqual(runner.runs, [job.job_id], 'no orphaned timer may re-arm the deleted job');
});

test('REL-07 purge during an active run prevents post-settle persistence and re-arm', async (t) => {
  const { state, store, runner, makeScheduler } = await fixture(t, { countWrites: true });
  const scheduler = makeScheduler();
  const job = await scheduler.create({ tab_id: 1, delayMs: 0, intervalMs: 1000, maxRuns: 10, steps });
  const control = await runner.waitForRun(1);

  const purged = await scheduler.purge();
  assert.equal(purged.purged, 1);
  assert.deepEqual(await scheduler.list(), []);
  assert.deepEqual(await state.jobs.read(), []);
  const writesAtPurge = store.writes.length;

  control.succeed();
  await sleep(100);
  assert.equal(store.writes.length, writesAtPurge, 'no store write may happen after a purged job settles');
  assert.deepEqual(await state.jobs.read(), []);

  await sleep(1200);
  assert.deepEqual(runner.runs, [job.job_id], 'no orphaned timer may re-arm a purged job');
});

test('REL-07 cancelling a scheduled job clears its timer and it never executes', async (t) => {
  const { runner, makeScheduler } = await fixture(t);
  const scheduler = makeScheduler();
  const job = await scheduler.create({ tab_id: 1, delayMs: 40, maxRuns: 1, steps });
  const cancelled = await scheduler.cancel(job.job_id);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.cancel_requested, false);
  await sleep(120);
  assert.deepEqual(runner.runs, []);
  assert.equal((await scheduler.status(job.job_id)).status, 'cancelled');
});

test('REL-07 deferred recurring jobs re-arm and complete normally when not cancelled', async (t) => {
  const { runner, makeScheduler } = await fixture(t);
  const scheduler = makeScheduler();
  const job = await scheduler.create({ tab_id: 1, delayMs: 0, intervalMs: 1000, maxRuns: 2, steps });

  const first = await runner.waitForRun(1);
  first.succeed();
  assert.equal(await waitForSettle(scheduler, job.job_id), 'scheduled', 'recurring job re-arms after a successful run');
  assert.ok((await scheduler.status(job.job_id)).next_run_at > Date.now(), 're-armed run is scheduled in the future');

  const second = await runner.waitForRun(2);
  second.succeed();
  assert.equal(await waitForSettle(scheduler, job.job_id), 'completed', 'reaching max_runs completes the job');
  assert.deepEqual(runner.runs, [job.job_id, job.job_id]);
});
