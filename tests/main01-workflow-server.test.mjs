import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkflowToolDefinitions } from '../src/workflow-tools.mjs';
import { createWorkflowRunner } from '../src/workflow.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

const destructiveAction = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

function directFixture(overrides = {}) {
  const calls = [];
  const dispatchNestedTool = async (args) => {
    calls.push(args);
    if (args.dryRun === true) {
      return { ok: true, dryRun: true, action: args.action, tab_id: args.tab_id, confirm_required: false, action_read_only: false };
    }
    return overrides.stepResult ?? { ok: true, echo: args.action };
  };
  // The runner is created by the caller and shared (browser-tools.mjs keeps the
  // same instance for browser_record replay); the fixture mirrors that wiring.
  const workflow = createWorkflowRunner({
    runStep: async ({ tab_id, action, params, context }) => dispatchNestedTool({ tab_id, action, params, context }),
    validateStep: ({ tab_id, action, params, context }) => dispatchNestedTool({ tab_id, action, params, context, dryRun: true }),
  });
  const definitions = createWorkflowToolDefinitions({ destructiveAction, workflow, dispatchNestedTool });
  const def = new Map(definitions).get('browser_workflow');
  return { calls, def, definitions };
}

test('MAIN-01 workflow server slice preserves the ordered schema and annotations', () => {
  assert.throws(() => createWorkflowToolDefinitions({}), /workflow is required/);
  assert.throws(() => createWorkflowToolDefinitions({ workflow: { run: async () => ({}) } }), /dispatchNestedTool is required/);
  assert.throws(
    () => createWorkflowToolDefinitions({ workflow: { run: async () => ({}) }, dispatchNestedTool: async () => ({}) }),
    /destructiveAction is required/,
  );

  const { definitions, def } = directFixture();
  assert.deepEqual(definitions.map(([name]) => name), ['browser_workflow']);
  assert.equal(expectedTools.indexOf('browser_workflow'), 63);
  assert.equal(def.annotations, destructiveAction, 'annotations identity');
  const schema = def.inputSchema;
  assert.equal(schema.tab_id.safeParse(undefined).success, false, 'tab_id is required');
  assert.equal(schema.tab_id.safeParse(0).success, false);
  assert.equal(schema.tab_id.safeParse(1).success, true);
  assert.equal(schema.steps.safeParse([]).success, false, 'steps min 1');
  assert.equal(schema.steps.safeParse(Array.from({ length: 51 }, () => ({ action: 'a' }))).success, false, 'steps max 50');
  assert.equal(schema.steps.safeParse([{ action: 'a' }]).success, true);
  assert.equal(schema.steps.safeParse([{ action: '' }]).success, false, 'action min 1');
  assert.equal(schema.steps.safeParse([{ action: 'x'.repeat(81) }]).success, false, 'action max 80');
  assert.equal(schema.steps.safeParse([{ action: 'a', retries: 4 }]).success, false, 'retries max 3');
  assert.equal(schema.steps.safeParse([{ action: 'a', timeout_ms: 600001 }]).success, false, 'timeout_ms max 600000');
  assert.equal(schema.concurrency.safeParse(0).success, false, 'concurrency min 1');
  assert.equal(schema.concurrency.safeParse(9).success, false, 'concurrency max 8');
  assert.equal(schema.delay_ms.safeParse(10001).success, false, 'delay_ms max 10000');
  assert.equal(schema.dry_run.safeParse('yes').success, false, 'dry_run is a boolean');
});

test('MAIN-01 workflow slice preserves handler branches with the real runner and a stubbed dispatch', async () => {
  // Dry run: the handler pre-validates every actionable step, then the runner
  // plans through validateStep. Both dispatch calls carry dryRun: true; the
  // pre-loop call carries requireConfirmation: false and the workflow context.
  {
    const { calls, def } = directFixture();
    const result = await def.handler({ tab_id: 1, steps: [{ action: 'browser_press', params: { key: 'Enter' } }], dry_run: true });
    assert.equal(result.ok, true);
    assert.equal(result.dryRun, true);
    assert.equal(result.completed, 0);
    assert.equal(result.total, 1);
    assert.deepEqual(result.planned, [
      { index: 0, action: 'browser_press', tab_id: 1, retries: 0, timeout_ms: 0, confirm_required: false, action_read_only: false },
    ]);
    assert.equal(calls.length, 2, 'pre-loop validation + runner validateStep');
    assert.deepEqual(calls[0], {
      tab_id: 1,
      action: 'browser_press',
      params: { key: 'Enter' },
      context: { kind: 'workflow' },
      dryRun: true,
      requireConfirmation: false,
    });
    assert.deepEqual(calls[1], {
      tab_id: 1,
      action: 'browser_press',
      params: { key: 'Enter' },
      context: { kind: 'workflow' },
      dryRun: true,
    }, 'the runner validateStep call omits requireConfirmation');
  }
  // Non-boolean dry_run is a validation error before anything else.
  {
    const { calls, def } = directFixture();
    await assert.rejects(
      () => def.handler({ tab_id: 1, steps: [{ action: 'browser_press' }], dry_run: 'yes' }),
      (error) => error?.code === 'VALIDATION_ERROR' && /browser_workflow dry_run must be a boolean\./.test(error.message),
    );
    assert.equal(calls.length, 0);
  }
  // Real run: pre-loop validation with requireConfirmation: true, then the
  // runner executes each step through runStep with the step signal inside the
  // nested context (the arrow drops the top-level signal — verbatim behavior).
  {
    const { calls, def } = directFixture();
    const result = await def.handler({ tab_id: 1, steps: [{ action: 'browser_press', params: { key: 'Enter' } }] });
    assert.deepEqual(result, {
      ok: true,
      completed: 1,
      total: 1,
      results: [{ index: 0, action: 'browser_press', ok: true, result: { ok: true, echo: 'browser_press' } }],
    });
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], {
      tab_id: 1,
      action: 'browser_press',
      params: { key: 'Enter' },
      context: { kind: 'workflow' },
      dryRun: true,
      requireConfirmation: true,
    });
    const execution = calls[1];
    assert.equal(execution.tab_id, 1);
    assert.equal(execution.action, 'browser_press');
    assert.deepEqual(execution.params, { key: 'Enter' });
    assert.equal(execution.dryRun, undefined, 'the execution call is not a dry run');
    assert.equal(execution.context.kind, 'workflow');
    assert.ok(execution.context.signal instanceof AbortSignal, 'the step signal travels inside the nested context');
    assert.equal(execution.signal, undefined, 'the arrow drops the top-level signal (verbatim)');
  }
  // Step mapping: retries/timeout_ms/tab_id are mapped with defaults, and an
  // undefined params becomes {} in both dispatch calls.
  {
    const { calls, def } = directFixture();
    const result = await def.handler({
      tab_id: 1,
      steps: [{ action: 'browser_press', retries: 2, timeout_ms: 500, tab_id: 7 }],
      dry_run: true,
    });
    assert.deepEqual(result.planned, [
      { index: 0, action: 'browser_press', tab_id: 7, retries: 2, timeout_ms: 500, confirm_required: false, action_read_only: false },
    ]);
    assert.deepEqual(calls[0].params, {}, 'undefined params becomes {}');
    assert.equal(calls[0].tab_id, 7, 'the step tab_id overrides the workflow tab_id');
  }
  // An invalid step tab_id in dry run: the handler pre-loop skips it and the
  // runner reports the stop before any dispatch call.
  {
    const { calls, def } = directFixture();
    const result = await def.handler({ tab_id: 1, steps: [{ action: 'browser_press', tab_id: 0 }], dry_run: true });
    assert.equal(result.ok, false);
    assert.equal(result.dryRun, true);
    assert.equal(result.stoppedAt, 0);
    assert.match(result.error, /Workflow step tab_id must be a positive tab id\./);
    assert.equal(calls.length, 0, 'no dispatch call is made for the invalid step');
  }
  // Progress reporting and the caller signal are forwarded to the runner.
  {
    const { calls, def } = directFixture();
    const controller = new AbortController();
    const events = [];
    const context = {
      signal: controller.signal,
      reportProgress: async (progress, total, message) => events.push({ progress, total, message }),
    };
    const result = await def.handler({ tab_id: 1, steps: [{ action: 'browser_press' }] }, context);
    assert.equal(result.ok, true);
    assert.deepEqual(events, [{ progress: 1, total: 1, message: 'Step 1/1: browser_press done' }]);
    assert.ok(calls[1].context.signal instanceof AbortSignal);
    assert.notEqual(calls[1].context.signal, controller.signal, 'the runner links a per-step controller');
  }
  // The factory uses the PASSED runner instance, never a fresh one: a runner
  // whose steps return a sentinel must produce that sentinel in the result.
  // (Production wiring has exactly one createWorkflowRunner call, shared with
  // browser_record replay; this pins the factory side of that contract.)
  {
    const calls = [];
    const dispatchNestedTool = async (args) => {
      calls.push(args);
      if (args.dryRun === true) return { ok: true, dryRun: true, confirm_required: false, action_read_only: false };
      return { ok: true, echo: args.action };
    };
    const sentinelRunner = createWorkflowRunner({
      runStep: async ({ action }) => ({ ok: true, sentinel: `runner-A:${action}` }),
      validateStep: async () => ({ ok: true, dryRun: true, confirm_required: false, action_read_only: false }),
    });
    const def = new Map(createWorkflowToolDefinitions({ destructiveAction, workflow: sentinelRunner, dispatchNestedTool })).get('browser_workflow');
    const result = await def.handler({ tab_id: 1, steps: [{ action: 'browser_press' }] });
    assert.equal(result.ok, true);
    assert.deepEqual(result.results[0].result, { ok: true, sentinel: 'runner-A:browser_press' });
    assert.equal(calls.length, 1, 'only the pre-loop validation uses the stubbed dispatch; execution went through the passed runner');
    assert.equal(calls[0].dryRun, true);
  }
});

test('MAIN-01 workflow composition preserves 107 slots, registry position, and characterized dispatch', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-main01-workflow-server-' });
  const calls = [];
  const broker = {
    agentTabIds: new Set([1]),
    calls,
    status: () => ({ connected: true, attachedTabs: [{ id: 1 }] }),
    async request(method, params, timeoutMs, options) {
      calls.push({ method, params, options });
      if (method === 'browser.tabs') {
        return [{ id: 1, attached: true, selected: true, url: 'https://app.example.test/', title: 'T', target_id: 'TARGET-1' }];
      }
      return { ok: true, echo: method };
    },
  };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
  await tools.ready;
  assert.equal(tools.size, 107);
  assert.deepEqual([...tools.keys()], expectedTools);
  assert.deepEqual([...tools.keys()].slice(63, 64), ['browser_workflow']);

  // Characterized direct-call behavior (probed before writing assertions):
  // a dry run never reaches the broker; a real run executes through it. The
  // SEC-13 confirmation gate lives in the MCP request-context layer, not in
  // direct handler calls.
  const handler = tools.get('browser_workflow').handler;
  calls.length = 0;
  const dry = await handler({ tab_id: 1, steps: [{ action: 'browser_press', params: { key: 'Enter' } }], dry_run: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.equal(calls.length, 0, 'a dry run never reaches the broker');

  calls.length = 0;
  const real = await handler({ tab_id: 1, steps: [{ action: 'browser_press', params: { key: 'Enter' } }], confirm: true });
  assert.equal(real.ok, true);
  assert.equal(real.completed, 1);
  assert.ok(calls.length > 0, 'a real run executes steps through the broker');
  assert.ok(calls.some((call) => call.method === 'browser.press'), 'the step action reaches the broker');

  // Characterized direct-call behavior without confirm: the SEC-13 gate lives
  // in the MCP request-context layer, so a direct composed call executes too.
  calls.length = 0;
  const noConfirm = await handler({ tab_id: 1, steps: [{ action: 'browser_press', params: { key: 'Enter' } }] });
  assert.equal(noConfirm.ok, true, 'a direct composed call without confirm executes (characterized)');
  assert.ok(calls.some((call) => call.method === 'browser.press'), 'the no-confirm direct call still reaches the broker');
});
