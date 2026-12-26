// REL-12 focused tests: workflow cancellation honesty and per-runner tab locks.
//
// These tests pin the REL-12 requirements for src/workflow.mjs:
//   - tab locks are per-runner (no module-global cross-runner leakage),
//     bounded, and idle-evicted;
//   - an optional AbortSignal propagates into every step;
//   - an action that cannot abort is reported with the additive honest
//     `stillRunning` status while its lock is held until settlement — a
//     cancelled/timedOut step must never continue invisibly;
//   - a queued step whose deadline fires before lock acquisition never
//     executes later.
//
// Pure runner tests: no browser, state, or home directory is touched, so no
// isolation fixture is required (matching the direct-runner tests in
// tests/workflow-concurrency.test.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkflowRunner } from '../src/workflow.mjs';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate, timeoutMs = 1000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** True when `promise` settles (either way) within `ms`, false on timeout. */
async function settlesWithin(promise, ms) {
  return Promise.race([
    promise.then(() => true, () => true),
    sleep(ms).then(() => false),
  ]);
}

/** An abort-aware runStep: rejects as soon as the step signal aborts. */
function abortAwareRunStep(impl = async () => 'ok') {
  return async (step) => {
    const { signal } = step;
    if (!signal || typeof signal.addEventListener !== 'function') {
      throw new TypeError('runStep did not receive an AbortSignal');
    }
    return impl(step);
  };
}

test('REL-12 tab locks are isolated per runner (no module-global cross-runner leakage)', async () => {
  const gate = deferred();
  let aStarted = false;
  const runnerA = createWorkflowRunner({
    runStep: async () => {
      aStarted = true;
      await gate.promise;
      return 'A';
    },
  });
  const runnerB = createWorkflowRunner({ runStep: async () => 'B' });

  try {
    const a = runnerA.run({ tab_id: 1, steps: [{ action: 'hold', tab_id: 1 }] });
    await waitFor(() => aStarted);

    // Runner B uses the same tab id. With a module-global lock manager this
    // would queue behind runner A's held lock and never settle.
    const b = runnerB.run({ tab_id: 1, steps: [{ action: 'free', tab_id: 1 }] });
    assert.equal(await settlesWithin(b, 500), true, 'an independent runner must not wait on another runner\'s tab lock');
    assert.equal((await b).ok, true);

    gate.resolve();
    assert.equal((await a).ok, true);
  } finally {
    gate.resolve();
  }
});

test('REL-12 lock manager is bounded and evicts the least-recently-used idle entry at capacity', async () => {
  const runner = createWorkflowRunner({
    runStep: async ({ tab_id }) => ({ tab_id }),
    lockOptions: { maxEntries: 2, idleEvictionMs: 60_000 },
  });

  await runner.run({ tab_id: 1, steps: [{ action: 'a', tab_id: 1 }] });
  await runner.run({ tab_id: 2, steps: [{ action: 'b', tab_id: 2 }] });
  assert.equal(runner.lockStats().size, 2);

  // Limit+1: a third tab must evict an idle entry instead of growing the map.
  await runner.run({ tab_id: 3, steps: [{ action: 'c', tab_id: 3 }] });
  const stats = runner.lockStats();
  assert.equal(stats.size, 2, 'the lock map must stay within maxEntries');
  assert.equal(stats.maxEntries, 2);

  // Eviction must not break correctness: the evicted tab still works and
  // same-tab steps still serialize on a fresh entry.
  const events = [];
  const serialRunner = createWorkflowRunner({
    runStep: async ({ action }) => {
      events.push(`start-${action}`);
      await sleep(10);
      events.push(`end-${action}`);
      return action;
    },
    lockOptions: { maxEntries: 2, idleEvictionMs: 60_000 },
  });
  await serialRunner.run({ tab_id: 1, steps: [{ action: 'x', tab_id: 1 }] });
  await serialRunner.run({ tab_id: 2, steps: [{ action: 'y', tab_id: 2 }] });
  await serialRunner.run({ tab_id: 3, steps: [{ action: 'z', tab_id: 3 }] }); // evicts tab 1's idle entry
  const result = await serialRunner.run({
    tab_id: 1,
    concurrency: 2,
    steps: [{ action: 'p', tab_id: 1 }, { action: 'q', tab_id: 1 }],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(events.slice(-4), ['start-p', 'end-p', 'start-q', 'end-q'], 'same-tab serialization must survive eviction');
});

test('REL-12 idle tab-lock entries are evicted after the idle timeout', async () => {
  const runner = createWorkflowRunner({
    runStep: async () => 'ok',
    lockOptions: { maxEntries: 8, idleEvictionMs: 40 },
  });

  await runner.run({ tab_id: 1, steps: [{ action: 'a', tab_id: 1 }] });
  assert.equal(runner.lockStats().size, 1);
  assert.equal(runner.lockStats().busy, 0);

  await sleep(140);
  assert.equal(runner.lockStats().size, 0, 'an idle entry must be evicted after idleEvictionMs');

  const again = await runner.run({ tab_id: 1, steps: [{ action: 'b', tab_id: 1 }] });
  assert.equal(again.ok, true, 'the tab must keep working on a fresh entry after eviction');
});

test('REL-12 busy tab-lock entries are never evicted and keep serializing', async () => {
  const gate = deferred();
  const events = [];
  const runner = createWorkflowRunner({
    runStep: async ({ action }) => {
      events.push(`start-${action}`);
      if (action === 'hold') await gate.promise;
      events.push(`end-${action}`);
      return action;
    },
    lockOptions: { maxEntries: 2, idleEvictionMs: 30 },
  });

  try {
    const first = runner.run({ tab_id: 1, steps: [{ action: 'hold', tab_id: 1 }] });
    await waitFor(() => events.includes('start-hold'));
    await sleep(90); // well past idleEvictionMs
    assert.equal(runner.lockStats().size, 1, 'a busy entry must be retained past the idle timeout');
    assert.equal(runner.lockStats().busy, 1);

    const second = runner.run({ tab_id: 1, steps: [{ action: 'queued', tab_id: 1 }] });
    await sleep(50);
    assert.ok(!events.includes('start-queued'), 'a queued step must wait for the busy lock');

    gate.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(events, ['start-hold', 'end-hold', 'start-queued', 'end-queued']);
  } finally {
    gate.resolve();
  }
});

test('REL-12 runStep receives the step AbortSignal directly and via context.signal', async () => {
  const seen = [];
  const runner = createWorkflowRunner({
    runStep: async ({ signal, context }) => {
      seen.push({ signal, contextSignal: context?.signal });
      return 'ok';
    },
  });
  const controller = new AbortController();
  const result = await runner.run({
    tab_id: 1,
    steps: [{ action: 'a', tab_id: 1 }],
    signal: controller.signal,
    nestedContext: { kind: 'workflow' },
  });

  assert.equal(result.ok, true);
  assert.equal(seen.length, 1);
  assert.ok(seen[0].signal instanceof AbortSignal, 'runStep must receive an AbortSignal');
  assert.equal(seen[0].signal.aborted, false);
  assert.equal(seen[0].contextSignal, seen[0].signal, 'context.signal must carry the same step signal for nested handlers');
});

test('REL-12 an abort-aware action reports cancelled without stillRunning and releases the lock', async () => {
  const runner = createWorkflowRunner({
    abortGraceMs: 50,
    runStep: abortAwareRunStep(async ({ signal, action }) => {
      if (action === 'wait') {
        await new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
      return action;
    }),
  });
  const controller = new AbortController();
  const first = runner.run({ tab_id: 1, steps: [{ action: 'wait', tab_id: 1 }], signal: controller.signal });
  await waitFor(() => runner.lockStats().busy === 1);
  controller.abort();

  const firstResult = await first;
  assert.equal(firstResult.ok, false);
  assert.equal(firstResult.results[0].cancelled, true);
  assert.equal(firstResult.cancelled, true, 'F13: the top-level result must preserve the cancelled flag through stopError/failure');
  assert.notEqual(firstResult.results[0].stillRunning, true, 'an action that actually aborted must not be reported as still running');
  assert.notEqual(firstResult.stillRunning, true);

  const second = await runner.run({ tab_id: 1, steps: [{ action: 'after', tab_id: 1 }] });
  assert.equal(second.ok, true, 'the lock must be released once the action aborted');
  assert.equal(second.results[0].result, 'after');
});

test('REL-12 a non-abortable action reports honest stillRunning on abort and holds the lock until settlement', async () => {
  const gate = deferred();
  const runner = createWorkflowRunner({
    abortGraceMs: 40,
    runStep: async ({ action }) => {
      if (action === 'slow') await gate.promise; // ignores the signal entirely
      return action;
    },
  });
  const controller = new AbortController();

  try {
    const first = runner.run({
      tab_id: 1,
      steps: [{ action: 'slow', tab_id: 1 }, { action: 'never', tab_id: 1 }],
      signal: controller.signal,
    });
    await waitFor(() => runner.lockStats().busy === 1);
    controller.abort();

    const firstResult = await first;
    assert.equal(firstResult.ok, false);
    assert.equal(firstResult.results.length, 1, 'the second step must not start after cancellation');
    assert.equal(firstResult.results[0].cancelled, true);
    assert.equal(firstResult.results[0].stillRunning, true, 'additive honest status: the action continues past the abort');
    assert.equal(firstResult.stillRunning, true, 'the top-level result must surface stillRunning');
    assert.equal(firstResult.cancelled, true, 'F13: the top-level result must preserve the cancelled flag through stopError/failure');

    let secondSettled = false;
    const second = runner.run({ tab_id: 1, steps: [{ action: 'after', tab_id: 1 }] })
      .then((result) => {
        secondSettled = true;
        return result;
      });
    await sleep(80);
    assert.equal(secondSettled, false, 'the lock must be held while the action continues');

    gate.resolve();
    const secondResult = await second;
    assert.equal(secondResult.ok, true);
    assert.equal(secondSettled, true);
  } finally {
    gate.resolve();
  }
});

test('REL-12 a non-abortable action reports timedOut with stillRunning and holds the lock', async () => {
  const gate = deferred();
  const runner = createWorkflowRunner({
    abortGraceMs: 40,
    runStep: async ({ action }) => {
      if (action === 'slow') await gate.promise; // ignores the signal entirely
      return action;
    },
  });

  try {
    const firstResult = await runner.run({ tab_id: 1, steps: [{ action: 'slow', tab_id: 1, timeout_ms: 30 }] });
    assert.equal(firstResult.ok, false);
    assert.equal(firstResult.results[0].timedOut, true);
    assert.equal(firstResult.results[0].stillRunning, true, 'additive honest status: the action continues past the deadline');
    assert.equal(firstResult.stillRunning, true);
    assert.equal(firstResult.timedOut, true, 'F13: the top-level result must preserve the timedOut flag through stopError/failure');

    let secondSettled = false;
    const second = runner.run({ tab_id: 1, steps: [{ action: 'after', tab_id: 1 }] })
      .then((result) => {
        secondSettled = true;
        return result;
      });
    await sleep(80);
    assert.equal(secondSettled, false, 'the lock must be held until the timed-out action settles');

    gate.resolve();
    assert.equal((await second).ok, true);
  } finally {
    gate.resolve();
  }
});

test('REL-12 an abort-aware action that stops on timeout reports timedOut without stillRunning', async () => {
  const runner = createWorkflowRunner({
    abortGraceMs: 50,
    runStep: abortAwareRunStep(async ({ signal, action }) => {
      if (action === 'slow') {
        await new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
      return action;
    }),
  });

  const firstResult = await runner.run({ tab_id: 1, steps: [{ action: 'slow', tab_id: 1, timeout_ms: 30 }] });
  assert.equal(firstResult.ok, false);
  assert.equal(firstResult.results[0].timedOut, true);
  assert.equal(firstResult.timedOut, true, 'F13: the top-level result must preserve the timedOut flag through stopError/failure');
  assert.notEqual(firstResult.results[0].stillRunning, true, 'the action stopped on the deadline; stillRunning would be dishonest');
  assert.notEqual(firstResult.stillRunning, true);

  const second = await runner.run({ tab_id: 1, steps: [{ action: 'after', tab_id: 1 }] });
  assert.equal(second.ok, true, 'the lock must be released once the action stopped');
});

test('REL-12 a pre-aborted signal cancels before any step runs', async () => {
  let calls = 0;
  const runner = createWorkflowRunner({
    runStep: async () => {
      calls += 1;
      return 'ok';
    },
  });
  const controller = new AbortController();
  controller.abort();

  const result = await runner.run({ tab_id: 1, steps: [{ action: 'a', tab_id: 1 }], signal: controller.signal });
  assert.equal(result.ok, false);
  assert.equal(calls, 0, 'no step may reach runStep after a pre-aborted signal');
  assert.equal(result.results[0].cancelled, true);
  assert.equal(result.cancelled, true, 'F13: the top-level result must preserve the cancelled flag through stopError/failure');
  assert.notEqual(result.results[0].stillRunning, true, 'nothing is running, so stillRunning must not be set');
});

test('REL-12 an aborted step is not retried', async () => {
  let attempts = 0;
  const runner = createWorkflowRunner({
    abortGraceMs: 50,
    runStep: abortAwareRunStep(async ({ signal }) => {
      attempts += 1;
      await new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    }),
  });
  const controller = new AbortController();
  const promise = runner.run({
    tab_id: 1,
    steps: [{ action: 'flaky', tab_id: 1, retries: 3 }],
    signal: controller.signal,
    delayMs: 5,
  });
  await waitFor(() => attempts === 1);
  controller.abort();

  const result = await promise;
  assert.equal(result.ok, false);
  await sleep(60);
  assert.equal(attempts, 1, 'no retry may start after cancellation');
});

test('REL-12 a queued step whose deadline fires before lock acquisition never executes', async () => {
  const gate = deferred();
  const executed = [];
  const runner = createWorkflowRunner({
    abortGraceMs: 30,
    runStep: async ({ action }) => {
      executed.push(action);
      if (action === 'hold') await gate.promise;
      return action;
    },
  });

  try {
    const first = runner.run({ tab_id: 1, steps: [{ action: 'hold', tab_id: 1 }] });
    await waitFor(() => executed.includes('hold'));

    // The second run queues on the same tab lock and times out while queued.
    const secondResult = await runner.run({ tab_id: 1, steps: [{ action: 'queued', tab_id: 1, timeout_ms: 30 }] });
    assert.equal(secondResult.ok, false);
    assert.equal(secondResult.results[0].timedOut, true);
    assert.notEqual(secondResult.results[0].stillRunning, true, 'a step that never started is not still running');

    gate.resolve();
    await first;
    await sleep(50);
    assert.deepEqual(executed, ['hold'], 'the timed-out queued step must never execute invisibly after the lock frees');
  } finally {
    gate.resolve();
  }
});

test('F5 no new side effect starts after a sibling failure during the concurrent cooldown sleep', async () => {
  const started = [];
  const runner = createWorkflowRunner({
    runStep: async ({ action }) => {
      started.push(action);
      if (action === 'fail') throw new Error('boom');
      return action;
    },
  });

  // Both workers register the same cooldown timer in one macrotask; the first
  // worker's failure cascade is pure microtasks, so it lands before the
  // sibling's timer callback. The sibling must re-check stoppedAt AFTER the
  // sleep and never start its side effect.
  const result = await runner.run({
    tab_id: 1,
    concurrency: 2,
    delayMs: 30,
    steps: [
      { action: 'fail', tab_id: 1 },
      { action: 'side-effect', tab_id: 2 },
    ],
  });

  assert.equal(result.ok, false);
  assert.equal(result.stoppedAt, 0);
  assert.equal(result.results.length, 1, 'the stopped sibling must not record a result');
  await sleep(60);
  assert.deepEqual(started, ['fail'], 'no step may start after a sibling hard stop during the cooldown sleep');
});

test('REL-12 failure progress backpressure cannot release a sibling side effect', async () => {
  const holdGate = deferred();
  const progressGate = deferred();
  const failureReported = deferred();
  const events = [];
  const runner = createWorkflowRunner({
    runStep: async ({ action }) => {
      events.push(`start:${action}`);
      if (action === 'hold') {
        await holdGate.promise;
        events.push('end:hold');
        return action;
      }
      if (action === 'fail') throw new Error('synthetic progress-blocked failure');
      return action;
    },
  });

  const runPromise = runner.run({
    tab_id: 1,
    concurrency: 2,
    steps: [
      { action: 'hold', tab_id: 1 },
      { action: 'fail', tab_id: 2 },
      { action: 'side', tab_id: 3 },
    ],
    onProgress: async ({ index, status }) => {
      if (index === 1 && status === 'failed') {
        failureReported.resolve();
        await progressGate.promise;
      }
    },
  });
  try {
    await failureReported.promise;
    holdGate.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    const beforeProgressRelease = [...events];
    progressGate.resolve();
    const result = await runPromise;
    assert.equal(result.ok, false);
    assert.equal(result.stoppedAt, 1, 'the first hard stop must retain its original index');
    assert.equal(beforeProgressRelease.includes('start:side'), false, 'progress backpressure must not release a new side effect');
    assert.equal(events.includes('start:side'), false);
  } finally {
    holdGate.resolve();
    progressGate.resolve();
    await runPromise;
  }
});

test('REL-12 a claimed same-tab step rechecks a sibling hard stop before starting', async () => {
  const holdGate = deferred();
  const failureReported = deferred();
  const events = [];
  const runner = createWorkflowRunner({
    runStep: async ({ action }) => {
      events.push(`start:${action}`);
      if (action === 'hold') {
        await holdGate.promise;
        events.push('end:hold');
        return action;
      }
      if (action === 'fail') throw new Error('synthetic sibling hard stop');
      return action;
    },
  });

  const runPromise = runner.run({
    tab_id: 1,
    concurrency: 3,
    steps: [
      { action: 'hold', tab_id: 1 },
      { action: 'queued', tab_id: 1 },
      { action: 'fail', tab_id: 2 },
    ],
    onProgress: ({ index, status }) => {
      if (index === 2 && status === 'failed') failureReported.resolve();
    },
  });
  try {
    await failureReported.promise;
    // Let the current implementation finish its post-report stop latch. The
    // queued lock callback must nevertheless recheck that latch independently.
    await new Promise((resolve) => setImmediate(resolve));
    holdGate.resolve();
    const result = await runPromise;
    assert.equal(result.ok, false);
    assert.equal(result.stoppedAt, 2, 'a skipped sibling must not replace the first hard stop');
    assert.deepEqual(events, ['start:hold', 'start:fail', 'end:hold'], 'a claimed step must not start after a sibling hard stop');
  } finally {
    holdGate.resolve();
    await runPromise;
  }
});

test('REL-12 a deadline latches its hard stop before the abort grace window', async () => {
  const slowGate = deferred();
  const siblingGate = deferred();
  const blockerGate = deferred();
  const graceGate = deferred();
  const graceStarted = deferred();
  const events = [];
  const runner = createWorkflowRunner({
    abortGraceMs: 1000,
    sleep: (ms) => {
      if (ms === 1000) {
        graceStarted.resolve();
        return graceGate.promise;
      }
      return sleep(ms);
    },
    runStep: async ({ action }) => {
      events.push(`start:${action}`);
      if (action === 'slow') {
        await slowGate.promise; // Ignore the abort signal until the fixture releases it.
        return action;
      }
      if (action === 'sibling') {
        await siblingGate.promise;
        throw new Error('second-stop');
      }
      if (action === 'blocker') {
        await blockerGate.promise;
        return action;
      }
      return action;
    },
  });

  const runPromise = runner.run({
    tab_id: 1,
    concurrency: 3,
    steps: [
      { action: 'slow', tab_id: 1, timeout_ms: 20 },
      { action: 'sibling', tab_id: 2 },
      { action: 'blocker', tab_id: 3 },
      { action: 'side', tab_id: 4 },
    ],
  });

  try {
    // The timeout has fired and the current implementation is waiting for the
    // abort grace. Release the third worker while the sibling is still pending:
    // no new side effect may be claimed during this window.
    await graceStarted.promise;
    blockerGate.resolve();
    await sleep(40);
    const sideStartedDuringGrace = events.includes('start:side');

    // Let a sibling fail before the grace ends. The earlier deadline must win
    // the first-stop race, including its index and error.
    siblingGate.resolve();
    graceGate.resolve();
    slowGate.resolve();
    const result = await runPromise;
    assert.equal(sideStartedDuringGrace, false, 'a deadline must block new work before the grace wait');
    assert.equal(result.stoppedAt, 0, 'the earlier timeout must retain the first stoppedAt index');
    assert.equal(result.error, 'Step timed out after 20ms.');
    assert.equal(result.timedOut, true);
    assert.equal(result.results.some((entry) => entry.action === 'side'), false);
    assert.equal(events.includes('start:side'), false);
  } finally {
    slowGate.resolve();
    siblingGate.resolve();
    blockerGate.resolve();
    graceGate.resolve();
    await runPromise;
  }
});

test('F12 all-busy overflow is a documented soft bound: busy entries are never evicted and the map returns under the cap when idle', async () => {
  const gates = new Map([[1, deferred()], [2, deferred()], [3, deferred()]]);
  const events = [];
  const runner = createWorkflowRunner({
    runStep: async ({ tab_id, action }) => {
      events.push(`start-${tab_id}:${action}`);
      if (action === 'hold') await gates.get(tab_id).promise;
      events.push(`end-${tab_id}:${action}`);
      return action;
    },
    lockOptions: { maxEntries: 2, idleEvictionMs: 40 },
  });

  try {
    // Three tabs busy at once with maxEntries 2: the map transiently exceeds
    // the cap rather than evicting a busy entry (soft bound, serialization
    // first). This pins the residual the parent registers alongside 256/60000.
    const runs = [1, 2, 3].map((tabId) => runner.run({ tab_id: tabId, steps: [{ action: 'hold', tab_id: tabId }] }));
    await waitFor(() => runner.lockStats().busy === 3);
    const overflow = runner.lockStats();
    assert.equal(overflow.size, 3, 'F12 evidence: all-busy overflow transiently exceeds maxEntries');
    assert.ok(overflow.size > overflow.maxEntries, 'the bound is soft while every entry is busy');

    // Serialization stays intact during overflow: a queued same-tab step waits.
    const queued = runner.run({ tab_id: 1, steps: [{ action: 'queued', tab_id: 1 }] });
    await sleep(60);
    assert.ok(!events.includes('start-1:queued'), 'a busy entry must never be evicted during overflow');

    for (const gate of gates.values()) gate.resolve();
    const settled = await Promise.all([...runs, queued]);
    assert.ok(settled.every((result) => result.ok === true));
    const tab1Events = events.filter((event) => event.startsWith('start-1:') || event.startsWith('end-1:'));
    assert.deepEqual(tab1Events, ['start-1:hold', 'end-1:hold', 'start-1:queued', 'end-1:queued']);

    // Once every entry is idle, eviction returns the map under the cap.
    await sleep(140);
    const drained = runner.lockStats();
    assert.equal(drained.busy, 0);
    assert.ok(drained.size <= drained.maxEntries, `idle eviction must return the map under the cap (size ${drained.size})`);
  } finally {
    for (const gate of gates.values()) gate.resolve();
  }
});
