import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkflowRunner } from '../src/workflow.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { z } from 'zod';
import { registerIsolation } from './test-isolation.mjs';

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

async function settle(promise) {
  try {
    return { value: await promise };
  } catch (error) {
    return { error };
  }
}

function assertFailedNestedCall(outcome) {
  assert.ok(outcome.error || outcome.value?.ok === false, `nested call should fail closed: ${JSON.stringify(outcome)}`);
}

function attachedTab(id, selected = false) {
  return {
    id,
    attached: true,
    selected,
    target_id: `synthetic-workflow-target-${id}`,
    url: `https://example.test/tab-${id}`,
    title: `Synthetic tab ${id}`,
  };
}

async function toolFixture(t) {
  const iso = registerIsolation(t, { prefix: 'hermes-workflow-dry-' });
  const broker = {
    agentTabIds: new Set(),
    calls: [],
    status: () => ({ connected: true, attachedTabs: [attachedTab(1, true)] }),
    request(method, params) {
      this.calls.push({ method, params });
      if (method === 'browser.tabs') return Promise.resolve([attachedTab(1, true)]);
      return Promise.resolve({ method, params });
    },
  };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  return { tools, broker };
}

test('concurrency runs independent tabs in parallel and keeps step order', async () => {
  const gates = new Map([[1, deferred()], [2, deferred()]]);
  const started = [];
  const runStep = async ({ tab_id, action }) => {
    started.push(tab_id);
    await gates.get(tab_id).promise;
    return { tab_id, action };
  };
  const runner = createWorkflowRunner({ runStep });
  const promise = runner.run({
    tab_id: 1,
    concurrency: 2,
    steps: [
      { action: 'first', tab_id: 1 },
      { action: 'second', tab_id: 2 },
    ],
  });

  await waitFor(() => started.length === 2);
  gates.get(1).resolve({ tab_id: 1, action: 'first' });
  gates.get(2).resolve({ tab_id: 2, action: 'second' });

  const result = await promise;
  assert.equal(result.ok, true);
  assert.equal(result.completed, 2);
  assert.deepEqual(result.results.map((entry) => entry.action), ['first', 'second']);
  assert.deepEqual(result.results.map((entry) => entry.index), [0, 1]);
});

test('concurrency serializes steps on the same tab', async () => {
  const gate = deferred();
  const events = [];
  const runStep = async ({ tab_id, action }) => {
    events.push(`start-${tab_id}:${action}`);
    if (tab_id === 1) await gate.promise;
    events.push(`end-${tab_id}:${action}`);
    return { tab_id, action };
  };
  const runner = createWorkflowRunner({ runStep });
  const promise = runner.run({
    tab_id: 1,
    concurrency: 4,
    steps: [
      { action: 'one', tab_id: 1 },
      { action: 'two', tab_id: 1 },
      { action: 'three', tab_id: 2 },
    ],
  });

  await waitFor(() => events.some((event) => event === 'start-1:one'));
  await waitFor(() => events.filter((event) => event.startsWith('start-1:')).length === 1);
  assert.ok(!events.includes('start-1:two'));

  gate.resolve();
  const result = await promise;
  assert.equal(result.ok, true);
  assert.deepEqual(
    events.filter((event) => event.startsWith('start-1:') || event.startsWith('end-1:')),
    ['start-1:one', 'end-1:one', 'start-1:two', 'end-1:two'],
  );
});

test('concurrency continues after an isolated failure when continue_on_error is set', async () => {
  const runStep = async ({ tab_id, action }) => {
    if (action === 'boom') throw new Error('boom');
    return { tab_id, action };
  };
  const runner = createWorkflowRunner({ runStep });
  const result = await runner.run({
    tab_id: 1,
    concurrency: 3,
    continueOnError: true,
    steps: [
      { action: 'ok', tab_id: 1 },
      { action: 'boom', tab_id: 2 },
      { action: 'ok', tab_id: 1 },
    ],
  });

  assert.equal(result.ok, true);
  assert.equal(result.completed, 2);
  assert.equal(result.results.length, 3);
  assert.equal(result.results[1].ok, false);
  assert.match(result.results[1].error, /boom/);
  assert.equal(result.results[2].ok, true);
});

test('concurrency stops launching new steps after a failure without continue_on_error', async () => {
  const runStep = async ({ tab_id, action }) => {
    if (action === 'boom') throw new Error('boom');
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { tab_id, action };
  };
  const runner = createWorkflowRunner({ runStep });
  const result = await runner.run({
    tab_id: 1,
    concurrency: 2,
    steps: [
      { action: 'slow', tab_id: 1 },
      { action: 'boom', tab_id: 2 },
      { action: 'after', tab_id: 3 },
    ],
  });

  assert.equal(result.ok, false);
  assert.equal(result.stoppedAt, 1);
  assert.ok(!result.results.some((entry) => entry.action === 'after'));
});

test('concurrency releases the tab lock after a failure so the next step can run', async () => {
  const runStep = async ({ tab_id, action }) => {
    if (action === 'boom') throw new Error('boom');
    return { tab_id, action };
  };
  const runner = createWorkflowRunner({ runStep });
  const result = await runner.run({
    tab_id: 1,
    concurrency: 2,
    continueOnError: true,
    steps: [
      { action: 'boom', tab_id: 1 },
      { action: 'after', tab_id: 1 },
    ],
  });

  assert.equal(result.results[0].ok, false);
  assert.equal(result.results[1].ok, true);
  assert.equal(result.completed, 1);
});

test('default concurrency remains sequential and preserves step order', async () => {
  const events = [];
  const runStep = async ({ tab_id, action }) => {
    events.push(`start-${tab_id}:${action}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
    events.push(`end-${tab_id}:${action}`);
    return { tab_id, action };
  };
  const runner = createWorkflowRunner({ runStep });
  const result = await runner.run({
    tab_id: 1,
    steps: [
      { action: 'a', tab_id: 1 },
      { action: 'b', tab_id: 2 },
    ],
  });

  assert.deepEqual(events, ['start-1:a', 'end-1:a', 'start-2:b', 'end-2:b']);
  assert.equal(result.ok, true);
});

test('browser_workflow accepts concurrency and runs steps on two tabs', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-workflow-concurrency-' });
  const calls = [];
  const broker = {
    agentTabIds: new Set(),
    calls,
    status: () => ({ connected: true, attachedTabs: [attachedTab(1, true), attachedTab(2)] }),
    request(method, params) {
      calls.push({ method, params });
      if (method === 'browser.tabs') return Promise.resolve([attachedTab(1, true), attachedTab(2)]);
      if (params?.key === 'boom') return Promise.reject(new Error('boom'));
      return new Promise((resolve) => setTimeout(() => resolve({ method, params }), params?.tab_id === 1 ? 30 : 5));
    },
  };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));

  const result = await tools.get('browser_workflow').handler({
    tab_id: 1,
    concurrency: 2,
    steps: [
      { action: 'browser_press', params: { key: 'one' } },
      { action: 'browser_press', params: { key: 'two' }, tab_id: 2 },
    ],
  });

  assert.equal(result.ok, true);
  assert.equal(result.completed, 2);
  const operationCalls = calls.filter((call) => call.method !== 'browser.tabs');
  assert.deepEqual(operationCalls.map((call) => call.params.tab_id).sort(), [1, 2]);
});

// REL-12 deliberate update: the old version of this test used a broker mock
// that resolved after 100ms and asserted only `timedOut: true`. That status
// was dishonest — the workflow reported the timeout at ~20ms while the
// browser call continued invisibly until 100ms. The mock is now gate-controlled
// so the action genuinely cannot abort, and the test pins the honest additive
// `stillRunning` status plus lock-held-until-settlement behavior.
test('REL-12 browser_workflow reports timedOut with honest stillRunning when a step cannot abort', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-workflow-timeout-' });
  const gate = deferred();
  const broker = {
    agentTabIds: new Set(),
    calls: [],
    status: () => ({ connected: true, attachedTabs: [{ id: 1 }] }),
    request(method, params) {
      this.calls.push({ method, params });
      return gate.promise.then(() => ({ method, params }));
    },
  };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));

  try {
    const result = await tools.get('browser_workflow').handler({
      tab_id: 1,
      steps: [{ action: 'browser_press', params: { key: 'slow' }, timeout_ms: 20 }],
    });

    assert.equal(result.ok, false);
    assert.equal(result.stoppedAt, 0);
    assert.equal(result.results[0].timedOut, true);
    assert.equal(result.results[0].stillRunning, true, 'the broker call ignores cancellation and continues; the result must say so');
    assert.equal(result.stillRunning, true, 'the top-level result must surface stillRunning');
    assert.equal(result.timedOut, true, 'F13: the top-level result must preserve the timedOut flag through stopError/failure');
    assert.match(result.error, /timed out/);

    // The tab lock is held until the in-flight browser call settles.
    let followupSettled = false;
    const followup = tools.get('browser_workflow').handler({
      tab_id: 1,
      steps: [{ action: 'browser_press', params: { key: 'after' } }],
    }).then((followupResult) => {
      followupSettled = true;
      return followupResult;
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(followupSettled, false, 'a follow-up workflow must wait for the still-running step lock');

    gate.resolve();
    assert.equal((await followup).ok, true);
  } finally {
    gate.resolve();
  }
});

// REL-12 deliberate update: restructured to be deterministic against the
// abort grace window and to pin the honest additive stillRunning status (the
// runStep mock ignores the step signal, so the action really does continue).
test('REL-12 a timed-out step reports stillRunning and holds the tab lock until the browser call settles', async () => {
  let releaseSlow;
  const slowGate = new Promise((resolve) => {
    releaseSlow = resolve;
  });
  const runStep = async ({ tab_id, action }) => {
    if (action === 'slow') await slowGate;
    return { tab_id, action };
  };
  const runner = createWorkflowRunner({ runStep, abortGraceMs: 40 });

  try {
    const firstResult = await runner.run({
      tab_id: 1,
      steps: [{ action: 'slow', tab_id: 1, timeout_ms: 20 }],
    });
    assert.equal(firstResult.ok, false);
    assert.equal(firstResult.results[0].timedOut, true);
    assert.equal(firstResult.results[0].stillRunning, true, 'honest status: the action is still running past the deadline');
    assert.equal(firstResult.stillRunning, true);
    assert.equal(firstResult.timedOut, true, 'F13: the top-level result must preserve the timedOut flag through stopError/failure');

    let secondSettled = false;
    const second = runner.run({
      tab_id: 1,
      steps: [{ action: 'after', tab_id: 1 }],
    }).then((result) => {
      secondSettled = true;
      return result;
    });

    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(secondSettled, false, 'second workflow should wait for the timed-out step lock');

    releaseSlow();
    const secondResult = await second;
    assert.equal(secondResult.ok, true);
    assert.equal(secondResult.results[0].action, 'after');
    assert.equal(secondSettled, true);
  } finally {
    releaseSlow();
  }
});

// REL-12 deliberate update: the old version aborted at 50ms against a broker
// mock that resolved at 100ms and asserted only `cancelled: true` — the
// workflow reported cancellation while the browser call continued invisibly.
// The mock is now gate-controlled (the action cannot abort until the parent
// wires signal forwarding into tool handlers), and the test pins the honest
// additive stillRunning status plus lock-held-until-settlement behavior.
test('REL-12 browser_workflow reports cancelled with honest stillRunning when an aborted step cannot abort', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-workflow-abort-' });
  const gate = deferred();
  const broker = {
    agentTabIds: new Set(),
    calls: [],
    status: () => ({ connected: true, attachedTabs: [{ id: 1 }] }),
    request(method, params) {
      this.calls.push({ method, params });
      return gate.promise.then(() => ({ method, params }));
    },
  };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  const controller = new AbortController();

  try {
    const promise = tools.get('browser_workflow').handler({
      tab_id: 1,
      steps: [
        { action: 'browser_press', params: { key: 'first' } },
        { action: 'browser_press', params: { key: 'second' } },
      ],
    }, { signal: controller.signal });

    await waitFor(() => broker.calls.length === 1);
    controller.abort();
    const result = await promise;

    assert.equal(result.ok, false);
    assert.equal(result.results.length, 1, 'the second step must never start after cancellation');
    assert.equal(result.results[0].index, 0);
    assert.equal(result.results[0].cancelled, true);
    assert.equal(result.results[0].stillRunning, true, 'the broker call ignores the abort and continues; the result must say so');
    assert.equal(result.stillRunning, true, 'the top-level result must surface stillRunning');
    assert.equal(result.cancelled, true, 'F13: the top-level result must preserve the cancelled flag through stopError/failure');

    // The tab lock is held until the in-flight browser call settles.
    let followupSettled = false;
    const followup = tools.get('browser_workflow').handler({
      tab_id: 1,
      steps: [{ action: 'browser_press', params: { key: 'after' } }],
    }).then((followupResult) => {
      followupSettled = true;
      return followupResult;
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(followupSettled, false, 'a follow-up workflow must wait for the still-running step lock');

    gate.resolve();
    assert.equal((await followup).ok, true);
  } finally {
    gate.resolve();
  }
});

test('browser_workflow dry_run returns planned steps without executing', async (t) => {
  const { tools, broker } = await toolFixture(t);
  const result = await tools.get('browser_workflow').handler({
    tab_id: 1,
    dry_run: true,
    steps: [
      { action: 'browser_press', params: { key: 'secret-value' } },
      { action: 'browser_screenshot', params: {}, tab_id: 2 },
    ],
  });

  assert.equal(result.ok, true);
  assert.equal(result.dryRun, true);
  assert.equal(result.completed, 0);
  assert.equal(result.total, 2);
  assert.equal(result.planned.length, 2);
  assert.deepEqual(result.planned.map((step) => step.action), ['browser_press', 'browser_screenshot']);
  assert.equal(result.planned[0].tab_id, 1);
  assert.equal(result.planned[1].tab_id, 2);
  assert.ok(!('params' in result.planned[0]), 'dry-run must not echo step params');
  assert.equal(result.results.length, 2);
  assert.equal(broker.calls.length, 0);
});

test('browser_workflow dry_run rejects unknown actions and invalid tabs without executing', async (t) => {
  const { tools, broker } = await toolFixture(t);
  await assert.rejects(
    () => tools.get('browser_workflow').handler({ tab_id: 1, dry_run: true, steps: [{ action: 'browser_nope' }] }),
    /Unknown workflow action/,
  );

  const result = await tools.get('browser_workflow').handler({
    tab_id: 1,
    dry_run: true,
    steps: [{ action: 'browser_press', tab_id: 0 }],
  });
  assert.equal(result.ok, false);
  assert.equal(result.dryRun, true);
  assert.equal(result.stoppedAt, 0);
  assert.match(result.error, /positive tab id/);
  assert.equal(result.planned.length, 0);
  assert.equal(broker.calls.length, 0);
});

test('SEC-02 nested workflow calls enforce the same input schemas as direct calls', async (t) => {
  const { tools, broker } = await toolFixture(t);
  const schema = tools.get('browser_press').inputSchema;
  const parser = typeof schema?.safeParse === 'function' ? schema : z.object(schema);
  assert.equal(parser.safeParse({ tab_id: 1, key: 42 }).success, false, 'the direct schema rejects a non-string key');

  for (const dryRun of [false, true]) {
    const before = broker.calls.length;
    const outcome = await settle(tools.get('browser_workflow').handler({
      tab_id: 1,
      dry_run: dryRun,
      steps: [{ action: 'browser_press', params: { key: 42 } }],
    }));
    assertFailedNestedCall(outcome);
    assert.equal(broker.calls.length, before, `dry_run=${dryRun} must not reach the bridge`);
  }
});

test('SEC-02 nested browser_downloads_clear with empty params cannot reach the bridge', async (t) => {
  const { tools, broker } = await toolFixture(t);
  for (const dryRun of [false, true]) {
    const outcome = await settle(tools.get('browser_workflow').handler({
      tab_id: 1,
      dry_run: dryRun,
      steps: [{ action: 'browser_downloads_clear', params: {} }],
    }));
    assertFailedNestedCall(outcome);
    assert.equal(broker.calls.some((call) => call.method === 'browser.downloads_clear'), false);
  }
});

test('SEC-02 nested params cannot override the locked tab id', async (t) => {
  const { tools, broker } = await toolFixture(t);
  const result = await tools.get('browser_workflow').handler({
    tab_id: 1,
    steps: [{ action: 'browser_press', params: { key: 'Enter', tab_id: 2 } }],
  });
  assert.equal(result.ok, true);
  const operationCalls = broker.calls.filter((call) => call.method !== 'browser.tabs');
  assert.equal(operationCalls.length, 1);
  assert.equal(operationCalls[0].method, 'browser.press');
  assert.equal(operationCalls[0].params.tab_id, 1);
});

test('SEC-02 unknown, recursive, and control-plane actions fail in dry-run and real execution', async (t) => {
  const { tools, broker } = await toolFixture(t);
  const cases = [
    ['browser_nope', {}],
    ['browser_workflow', {}],
    ['browser_record', { action: 'list' }],
    ['browser_schedule', { action: 'list' }],
  ];
  for (const [action, params] of cases) {
    for (const dryRun of [false, true]) {
      const before = broker.calls.length;
      const outcome = await settle(tools.get('browser_workflow').handler({
        tab_id: 1,
        dry_run: dryRun,
        steps: [{ action, params }],
      }));
      assertFailedNestedCall(outcome);
      assert.equal(broker.calls.length, before, `${action} dry_run=${dryRun} must not execute`);
    }
  }
});

test('SEC-02 dry-run also enforces nested handler refinements', async (t) => {
  const { tools, broker } = await toolFixture(t);
  const outcome = await settle(tools.get('browser_workflow').handler({
    tab_id: 1,
    dry_run: true,
    steps: [{ action: 'browser_wait', params: { condition: 'text' } }],
  }));
  assertFailedNestedCall(outcome);
  assert.equal(broker.calls.length, 0);
});

test('SEC-02 a non-boolean dry_run value cannot select real execution', async (t) => {
  const { tools, broker } = await toolFixture(t);
  await assert.rejects(
    () => tools.get('browser_workflow').handler({
      tab_id: 1,
      dry_run: 0,
      steps: [{ action: 'browser_press', params: { key: 'Enter' } }],
    }),
    /dry_run must be a boolean/,
  );
  assert.equal(broker.calls.length, 0);
});
