import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { createRecordToolDefinitions } from '../src/record-tools.mjs';
import { createScheduleToolDefinitions } from '../src/schedule-tools.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { ToolError } from '../src/errors.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

const browserAction = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const destructiveAction = { ...browserAction, destructiveHint: true };

// ---------------------------------------------------------------------------
// browser_record
// ---------------------------------------------------------------------------

function makeFakeRecorder(calls, overrides = {}) {
  return {
    recording: overrides.recording ?? null,
    async start(args) { calls.push({ m: 'start', args }); return { recording_id: 'r1', started: true }; },
    async stop(args) { calls.push({ m: 'stop', args }); return { recording_id: args.recording_id, stopped: true }; },
    async status(args) { calls.push({ m: 'status', args }); return { recording_id: args.recording_id, state: 'stopped' }; },
    async list() { calls.push({ m: 'list' }); return [{ recording_id: 'r1' }]; },
    async get(id) { calls.push({ m: 'get', id }); return this.recording; },
    async remove(args) { calls.push({ m: 'remove', args }); return { removed: true }; },
    async replay(id, callback) { calls.push({ m: 'replay', id, callback }); return { replayed: true, steps: 2 }; },
  };
}

function recordFixture(overrides = {}) {
  const recorderCalls = [];
  const workflowCalls = [];
  let currentRecorder = overrides.recorder ?? makeFakeRecorder(recorderCalls, overrides);
  const workflow = overrides.workflow ?? {
    async run(args) { workflowCalls.push({ args }); return { ok: true, ran: true }; },
  };
  const base = overrides.base ?? {
    tab_id: z.number().int().positive().optional(),
    foreground: z.boolean().optional().default(false),
  };
  const definitions = createRecordToolDefinitions({
    base,
    browserAction,
    workflow,
    getRecorder: overrides.getRecorder ?? (() => currentRecorder),
  });
  const def = new Map(definitions).get('browser_record');
  return {
    recorderCalls, workflowCalls, base, def, definitions, workflow,
    switchRecorder(next) { currentRecorder = next; },
  };
}

test('MAIN-01 record slice preserves factory validation, schema, and handler branches', async () => {
  const base = { tab_id: z.number().int().positive().optional() };
  const workflow = { async run() { return {}; } };
  const getRecorder = () => makeFakeRecorder([]);
  assert.throws(() => createRecordToolDefinitions({}), /base is required/);
  assert.throws(() => createRecordToolDefinitions({ base }), /browserAction is required/);
  assert.throws(() => createRecordToolDefinitions({ base, browserAction }), /workflow is required/);
  assert.throws(() => createRecordToolDefinitions({ base, browserAction, workflow: {} }), /workflow\.run is required/);
  assert.throws(() => createRecordToolDefinitions({ base, browserAction, workflow }), /getRecorder is required/);

  const { def, definitions, base: fixtureBase } = recordFixture();
  assert.deepEqual(definitions.map(([name]) => name), ['browser_record']);
  assert.equal(expectedTools.indexOf('browser_record'), 101);
  assert.equal(def.annotations, browserAction, 'annotations identity');
  const schema = def.inputSchema;
  // base spread identities: record declares no tab_id of its own.
  assert.equal(schema.tab_id, fixtureBase.tab_id, 'base spread identity for tab_id');
  assert.equal(schema.foreground, fixtureBase.foreground, 'base spread identity for foreground');
  assert.equal(schema.action.safeParse(undefined).data, 'status', 'action default status');
  assert.equal(schema.action.safeParse('bogus').success, false, 'action enum');
  for (const action of ['start', 'stop', 'status', 'list', 'get', 'replay', 'delete']) {
    assert.equal(schema.action.safeParse(action).success, true, `action ${action}`);
  }
  assert.equal(schema.recording_id.safeParse('').success, false, 'recording_id min 1');
  assert.equal(schema.recording_id.safeParse('x'.repeat(81)).success, false, 'recording_id max 80');
  assert.equal(schema.name.safeParse('').success, true, 'name has no min');
  assert.equal(schema.name.safeParse('x'.repeat(81)).success, false, 'name max 80');
  assert.equal(schema.continue_on_error.safeParse(undefined).data, false, 'continue_on_error default false');
  assert.equal(schema.delay_ms.safeParse(undefined).data, 0, 'delay_ms default 0');
  assert.equal(schema.delay_ms.safeParse(-1).success, false, 'delay_ms min 0');
  assert.equal(schema.delay_ms.safeParse(10001).success, false, 'delay_ms max 10000');
  assert.equal(schema.dry_run.safeParse(undefined).data, false, 'dry_run default false');
  assert.equal('confirm' in schema, false, 'the tool own schema has no confirm field (the SEC-13 wrapper adds it later)');

  // Handler-level dry_run restriction (direct call): only replay/delete support it.
  {
    const { def: d, recorderCalls } = recordFixture();
    await assert.rejects(
      () => d.handler({ action: 'start', dry_run: true }),
      /browser_record dry_run supports replay or delete only\./,
    );
    await assert.rejects(() => d.handler({ dry_run: true }), /browser_record dry_run supports replay or delete only\./);
    assert.equal(recorderCalls.length, 0);
  }
  // start/stop/status forward only their documented keys (raw args, no zod defaults).
  {
    const { def: d, recorderCalls } = recordFixture();
    await d.handler({ action: 'start', tab_id: 1, name: 'n', extra: 'dropped' });
    assert.deepEqual(recorderCalls[0], { m: 'start', args: { tab_id: 1, name: 'n' } });
    await d.handler({ action: 'start' });
    assert.deepEqual(recorderCalls[1], { m: 'start', args: { tab_id: undefined, name: undefined } }, 'raw undefined fields kept');
    await d.handler({ action: 'stop', recording_id: 'r1', tab_id: 2 });
    assert.deepEqual(recorderCalls[2], { m: 'stop', args: { recording_id: 'r1', tab_id: 2 } });
    await d.handler({ action: 'status', recording_id: 'r1' });
    assert.deepEqual(recorderCalls[3], { m: 'status', args: { recording_id: 'r1', tab_id: undefined } });
  }
  // list wraps the recorder result.
  {
    const { def: d, recorderCalls } = recordFixture();
    const result = await d.handler({ action: 'list' });
    assert.deepEqual(result, { recordings: [{ recording_id: 'r1' }] });
    assert.deepEqual(recorderCalls[0], { m: 'list' });
  }
  // get requires recording_id; unknown id is NOT_FOUND; known id returns the
  // recorder STATUS (not the recording itself).
  {
    const { def: d, recorderCalls } = recordFixture();
    await assert.rejects(() => d.handler({ action: 'get' }), /browser_record get requires recording_id\./);
    await assert.rejects(
      () => d.handler({ action: 'get', recording_id: 'nope' }),
      (error) => error?.code === 'NOT_FOUND' && error.message === 'Recording not found.',
    );
    const { def: d2 } = recordFixture({ recording: { recording_id: 'r1', tab_id: 3, steps: [] } });
    const result = await d2.handler({ action: 'get', recording_id: 'r1' });
    assert.deepEqual(result, { recording_id: 'r1', state: 'stopped' }, 'get returns recorder.status, not the recording');
  }
  // delete forwards recording_id only.
  {
    const { def: d, recorderCalls } = recordFixture();
    await d.handler({ action: 'delete', recording_id: 'r1', tab_id: 9 });
    assert.deepEqual(recorderCalls[0], { m: 'remove', args: { recording_id: 'r1' } });
  }
  // replay requires recording_id; unknown id is NOT_FOUND.
  {
    const { def: d } = recordFixture();
    await assert.rejects(() => d.handler({ action: 'replay' }), /browser_record replay requires recording_id\./);
    await assert.rejects(
      () => d.handler({ action: 'replay', recording_id: 'nope' }),
      (error) => error?.code === 'NOT_FOUND' && error.message === 'Recording not found.',
    );
  }
  // replay maps each item through the SHARED workflow runner with the exact
  // call shape (retries forced to 0, raw ?? defaults, nested context kind).
  {
    const { def: d, recorderCalls, workflowCalls } = recordFixture({
      recording: { recording_id: 'r1', tab_id: 7, steps: [{ action: 'browser_press', params: { key: 'Enter' }, retries: 3 }] },
    });
    const result = await d.handler({ action: 'replay', recording_id: 'r1' });
    assert.deepEqual(result, { recording_id: 'r1', replayed: true, steps: 2 });
    const replayCall = recorderCalls.find((c) => c.m === 'replay');
    assert.equal(replayCall.id, 'r1');
    assert.equal(typeof replayCall.callback, 'function');
    await replayCall.callback({ tab_id: 7, steps: [{ action: 'browser_press', params: { key: 'Enter' }, retries: 3 }] });
    assert.deepEqual(workflowCalls[0].args, {
      tab_id: 7,
      steps: [{ action: 'browser_press', params: { key: 'Enter' }, retries: 0 }],
      continueOnError: false,
      delayMs: 0,
      dryRun: false,
      signal: null,
      nestedContext: { kind: 'recording' },
      onProgress: undefined,
    });
  }
  // replay forwards raw continue_on_error/delay_ms/dry_run and the caller
  // context (signal, progress reporter, nested kind).
  {
    const { def: d, recorderCalls, workflowCalls } = recordFixture({
      recording: { recording_id: 'r1', tab_id: 7, steps: [] },
    });
    const progressEvents = [];
    const signal = new AbortController().signal;
    const context = {
      signal,
      user: { id: 'u1' },
      reportProgress: (progress, total, message) => progressEvents.push({ progress, total, message }),
    };
    await d.handler({ action: 'replay', recording_id: 'r1', continue_on_error: true, delay_ms: 250, dry_run: true }, context);
    const replayCall = recorderCalls.find((c) => c.m === 'replay');
    await replayCall.callback({ tab_id: 7, steps: [] });
    const runArgs = workflowCalls[0].args;
    assert.equal(runArgs.continueOnError, true);
    assert.equal(runArgs.delayMs, 250);
    assert.equal(runArgs.dryRun, true);
    assert.equal(runArgs.signal, signal);
    assert.deepEqual(runArgs.nestedContext, { signal, user: { id: 'u1' }, reportProgress: context.reportProgress, kind: 'recording' });
    assert.equal(typeof runArgs.onProgress, 'function');
    runArgs.onProgress({ progress: 1, total: 2, message: 'half' });
    assert.deepEqual(progressEvents, [{ progress: 1, total: 2, message: 'half' }]);
  }
  // Unknown action.
  {
    const { def: d } = recordFixture();
    await assert.rejects(
      () => d.handler({ action: 'bogus' }),
      /browser_record action must be start, stop, status, list, get, replay, or delete\./,
    );
  }
  // Lazy getter: the recorder is resolved at CALL time, not factory time.
  {
    const first = makeFakeRecorder([]);
    const secondCalls = [];
    const second = makeFakeRecorder(secondCalls);
    const { def: d, switchRecorder } = recordFixture({ recorder: first });
    await d.handler({ action: 'list' });
    switchRecorder(second);
    await d.handler({ action: 'list' });
    assert.equal(secondCalls.filter((c) => c.m === 'list').length, 1, 'after the switch the new recorder serves calls');
  }
  // Review-25 closure: factory creation never invokes the getter; the first
  // handler call resolves it exactly once.
  {
    let getterCalls = 0;
    const counting = () => { getterCalls += 1; return makeFakeRecorder([]); };
    const { def: d } = recordFixture({ getRecorder: counting });
    assert.equal(getterCalls, 0, 'factory creation performs zero getter calls');
    await d.handler({ action: 'list' });
    assert.equal(getterCalls, 1, 'the first handler call resolves the getter exactly once');
  }
});

// ---------------------------------------------------------------------------
// browser_schedule
// ---------------------------------------------------------------------------

function makeFakeScheduler(calls, overrides = {}) {
  return {
    error: overrides.error ?? null,
    purgeError: overrides.purgeError ?? null,
    async list() { calls.push({ m: 'list' }); return [{ id: 'j1' }]; },
    async status(id) { calls.push({ m: 'status', id }); if (this.error) throw this.error; return { id, state: 'paused' }; },
    async cancel(id) { calls.push({ m: 'cancel', id }); if (this.error) throw this.error; return { id, cancelled: true }; },
    async remove(id) { calls.push({ m: 'remove', id }); if (this.error) throw this.error; return { id, removed: true }; },
    async resume(id, opts) { calls.push({ m: 'resume', id, opts }); return { id, resumed: true }; },
    async purge() { calls.push({ m: 'purge' }); if (this.purgeError) throw this.purgeError; return { purged: 2 }; },
    async create(args) { calls.push({ m: 'create', args }); return { id: 'j1', created: true }; },
  };
}

function scheduleFixture(overrides = {}) {
  const schedulerCalls = [];
  const recorderCalls = [];
  let currentScheduler = overrides.scheduler ?? makeFakeScheduler(schedulerCalls, overrides);
  let currentRecorder = overrides.recorder ?? makeFakeRecorder(recorderCalls, overrides);
  const base = overrides.base ?? {
    tab_id: z.number().int().positive().optional(),
    foreground: z.boolean().optional().default(false),
  };
  const definitions = createScheduleToolDefinitions({
    base,
    destructiveAction,
    getScheduler: overrides.getScheduler ?? (() => currentScheduler),
    getRecorder: overrides.getRecorder ?? (() => currentRecorder),
  });
  const def = new Map(definitions).get('browser_schedule');
  return {
    schedulerCalls, recorderCalls, base, def, definitions,
    switchScheduler(next) { currentScheduler = next; },
    switchRecorder(next) { currentRecorder = next; },
  };
}

test('MAIN-01 schedule slice preserves factory validation, schema, and handler branches', async () => {
  const base = { tab_id: z.number().int().positive().optional() };
  const getScheduler = () => makeFakeScheduler([]);
  const getRecorder = () => makeFakeRecorder([]);
  assert.throws(() => createScheduleToolDefinitions({}), /base is required/);
  assert.throws(() => createScheduleToolDefinitions({ base }), /destructiveAction is required/);
  assert.throws(() => createScheduleToolDefinitions({ base, destructiveAction }), /getScheduler is required/);
  assert.throws(() => createScheduleToolDefinitions({ base, destructiveAction, getScheduler }), /getRecorder is required/);

  const { def, definitions, base: fixtureBase } = scheduleFixture();
  assert.deepEqual(definitions.map(([name]) => name), ['browser_schedule']);
  assert.equal(expectedTools.indexOf('browser_schedule'), 102);
  assert.equal(def.annotations, destructiveAction, 'annotations identity');
  const schema = def.inputSchema;
  assert.equal(schema.tab_id, fixtureBase.tab_id, 'base spread identity for tab_id');
  assert.equal(schema.foreground, fixtureBase.foreground, 'base spread identity for foreground');
  assert.equal(schema.action.safeParse(undefined).data, 'status', 'action default status');
  assert.equal(schema.action.safeParse('bogus').success, false, 'action enum');
  for (const action of ['create', 'list', 'status', 'cancel', 'delete', 'purge', 'resume']) {
    assert.equal(schema.action.safeParse(action).success, true, `action ${action}`);
  }
  assert.equal(schema.job_id.safeParse('').success, false, 'job_id min 1');
  assert.equal(schema.job_id.safeParse('x'.repeat(81)).success, false, 'job_id max 80');
  assert.equal(schema.recording_id.safeParse('').success, false, 'recording_id min 1');
  assert.equal(schema.steps.safeParse([]).success, false, 'steps min 1');
  assert.equal(schema.steps.safeParse(new Array(51).fill({ action: 'a' })).success, false, 'steps max 50');
  assert.equal(schema.steps.safeParse([{ action: '' }]).success, false, 'step action min 1');
  assert.equal(schema.steps.safeParse([{ action: 'x'.repeat(81) }]).success, false, 'step action max 80');
  assert.equal(schema.steps.safeParse([{ action: 'a', retries: -1 }]).success, false, 'step retries min 0');
  assert.equal(schema.steps.safeParse([{ action: 'a', retries: 4 }]).success, false, 'step retries max 3');
  assert.equal(schema.steps.safeParse([{ action: 'a', params: { k: 1 }, retries: 2 }]).success, true);
  assert.equal(schema.delay_ms.safeParse(undefined).data, 0, 'delay_ms default 0');
  assert.equal(schema.delay_ms.safeParse(86400001).success, false, 'delay_ms max 86400000');
  assert.equal(schema.interval_ms.safeParse(undefined).data, 0, 'interval_ms default 0');
  assert.equal(schema.max_runs.safeParse(undefined).data, 1, 'max_runs default 1');
  assert.equal(schema.max_runs.safeParse(0).success, false, 'max_runs min 1');
  assert.equal(schema.max_runs.safeParse(101).success, false, 'max_runs max 100');
  assert.equal(schema.continue_on_error.safeParse(undefined).data, false);
  assert.equal(schema.step_delay_ms.safeParse(undefined).data, 0);
  assert.equal(schema.step_delay_ms.safeParse(10001).success, false, 'step_delay_ms max 10000');
  assert.equal(schema.persist.safeParse(undefined).data, true, 'persist default true');
  assert.equal(schema.confirm.safeParse(true).success, true);
  assert.equal(schema.confirm.safeParse(false).success, false, 'confirm is z.literal(true)');

  // list is a plain pass-through wrap.
  {
    const { def: d, schedulerCalls } = scheduleFixture();
    const result = await d.handler({ action: 'list' });
    assert.deepEqual(result, { jobs: [{ id: 'j1' }] });
    assert.deepEqual(schedulerCalls[0], { m: 'list' });
  }
  // runScheduled translation: ToolError rethrown as-is, /not found/i messages
  // become NOT_FOUND, other errors rethrown unchanged.
  {
    const { def: d } = scheduleFixture({ error: new Error('job not found for j9') });
    await assert.rejects(
      () => d.handler({ action: 'status', job_id: 'j9' }),
      (error) => error?.code === 'NOT_FOUND' && error.message === 'job not found for j9',
    );
  }
  {
    const original = new ToolError('STATE_RECOVERY_REQUIRED', 'recover first');
    const { def: d } = scheduleFixture({ error: original });
    await assert.rejects(() => d.handler({ action: 'status', job_id: 'j9' }), (error) => error === original);
  }
  {
    const original = new Error('boom plain');
    const { def: d } = scheduleFixture({ error: original });
    await assert.rejects(() => d.handler({ action: 'cancel', job_id: 'j9' }), (error) => error === original);
  }
  // cancel/delete forward job_id through runScheduled.
  {
    const { def: d, schedulerCalls } = scheduleFixture();
    await d.handler({ action: 'cancel', job_id: 'j1' });
    await d.handler({ action: 'delete', job_id: 'j2' });
    assert.deepEqual(schedulerCalls, [{ m: 'cancel', id: 'j1' }, { m: 'remove', id: 'j2' }]);
  }
  // resume requires fresh confirm and forwards { approvedBy }.
  {
    const { def: d, schedulerCalls } = scheduleFixture();
    await assert.rejects(
      () => d.handler({ action: 'resume', job_id: 'j1' }),
      (error) => error?.code === 'CONFIRM_REQUIRED' && error.message === 'browser_schedule resume requires fresh confirm: true.',
    );
    assert.equal(schedulerCalls.length, 0);
    await d.handler({ action: 'resume', job_id: 'j1', confirm: true }, { user: { email: 'a@b.c' } });
    assert.deepEqual(schedulerCalls[0], { m: 'resume', id: 'j1', opts: { approvedBy: 'a@b.c' } });
  }
  // purge requires confirm and is NOT wrapped in runScheduled (plain errors
  // are rethrown untranslated — verbatim asymmetry).
  {
    const { def: d, schedulerCalls } = scheduleFixture();
    await assert.rejects(
      () => d.handler({ action: 'purge' }),
      (error) => error?.code === 'CONFIRM_REQUIRED' && error.message === 'browser_schedule purge requires confirm: true.',
    );
    assert.equal(schedulerCalls.length, 0);
    const result = await d.handler({ action: 'purge', confirm: true });
    assert.deepEqual(result, { purged: 2 });
    assert.deepEqual(schedulerCalls[0], { m: 'purge' });
  }
  {
    const original = new Error('not found: nothing to purge');
    const { def: d } = scheduleFixture({ purgeError: original });
    await assert.rejects(() => d.handler({ action: 'purge', confirm: true }), (error) => error === original && error?.code === undefined);
  }
  // create requires confirm after reviewing normalized steps.
  {
    const { def: d, schedulerCalls } = scheduleFixture();
    await assert.rejects(
      () => d.handler({ action: 'create', tab_id: 1, steps: [{ action: 'a' }] }),
      (error) => error?.code === 'CONFIRM_REQUIRED'
        && error.message === 'browser_schedule create requires confirm: true after reviewing normalized steps.',
    );
    assert.equal(schedulerCalls.length, 0);
  }
  // create validations: tab_id (or recording), then steps.
  {
    const { def: d } = scheduleFixture();
    await assert.rejects(
      () => d.handler({ action: 'create', confirm: true }),
      (error) => error?.code === 'VALIDATION_ERROR'
        && error.message === 'browser_schedule create requires tab_id (or a recording_id tied to a tab).',
    );
    await assert.rejects(
      () => d.handler({ action: 'create', tab_id: 1, confirm: true }),
      (error) => error?.code === 'VALIDATION_ERROR'
        && error.message === 'browser_schedule create requires steps or a non-empty recording_id.',
    );
  }
  // create from a recording: unknown id is NOT_FOUND; known recording supplies
  // tab_id/steps by identity when not provided.
  {
    const { def: d } = scheduleFixture();
    await assert.rejects(
      () => d.handler({ action: 'create', recording_id: 'nope', confirm: true }),
      (error) => error?.code === 'NOT_FOUND' && error.message === 'Recording not found.',
    );
  }
  {
    const recording = { recording_id: 'r1', tab_id: 5, steps: [{ action: 'browser_wait', params: { condition: 'load' } }] };
    const { def: d, schedulerCalls } = scheduleFixture({ recording });
    await d.handler({ action: 'create', recording_id: 'r1', confirm: true });
    const createArgs = schedulerCalls.find((c) => c.m === 'create').args;
    assert.equal(createArgs.tab_id, 5);
    assert.equal(createArgs.steps, recording.steps, 'steps taken by identity from the recording');
    assert.deepEqual(
      { ...createArgs, steps: undefined, tab_id: undefined },
      {
        name: undefined, delayMs: 0, intervalMs: 0, maxRuns: 1, continueOnError: false,
        stepDelayMs: 0, persist: true, approvedBy: 'local-mcp-user', steps: undefined, tab_id: undefined,
      },
      'raw ?? defaults applied',
    );
  }
  // create happy path maps every raw arg and derives approvedBy from context.
  {
    const { def: d, schedulerCalls } = scheduleFixture();
    const steps = [{ action: 'browser_press', params: { key: 'Enter' }, retries: 1 }];
    await d.handler(
      {
        action: 'create', tab_id: 3, steps, name: 'job', delay_ms: 1000, interval_ms: 2000,
        max_runs: 5, continue_on_error: true, step_delay_ms: 500, persist: false, confirm: true,
      },
      { session: { id: 's1' } },
    );
    assert.deepEqual(schedulerCalls[0], {
      m: 'create',
      args: {
        tab_id: 3, steps, name: 'job', delayMs: 1000, intervalMs: 2000, maxRuns: 5,
        continueOnError: true, stepDelayMs: 500, persist: false, approvedBy: 's1',
      },
    });
  }
  // approvedBy fallbacks and the 120-char slice.
  {
    const { def: d, schedulerCalls } = scheduleFixture();
    const steps = [{ action: 'a' }];
    await d.handler({ action: 'create', tab_id: 1, steps, confirm: true }, { user: { id: 'u1' } });
    assert.equal(schedulerCalls[0].args.approvedBy, 'u1');
    await d.handler({ action: 'create', tab_id: 1, steps, confirm: true }, {});
    assert.equal(schedulerCalls[1].args.approvedBy, 'local-mcp-user');
    const longEmail = `${'e'.repeat(130)}@x.test`;
    await d.handler({ action: 'create', tab_id: 1, steps, confirm: true }, { user: { email: longEmail } });
    assert.equal(schedulerCalls[2].args.approvedBy, longEmail.slice(0, 120));
    assert.equal(schedulerCalls[2].args.approvedBy.length, 120);
  }
  // Unknown action.
  {
    const { def: d } = scheduleFixture();
    await assert.rejects(
      () => d.handler({ action: 'bogus' }),
      /browser_schedule action must be create, list, status, cancel, delete, purge, or resume\./,
    );
  }
  // Lazy getters: scheduler and recorder are resolved at CALL time.
  {
    const firstCalls = [];
    const first = makeFakeScheduler(firstCalls);
    const secondCalls = [];
    const second = makeFakeScheduler(secondCalls);
    const { def: d, switchScheduler } = scheduleFixture({ scheduler: first });
    await d.handler({ action: 'list' });
    switchScheduler(second);
    await d.handler({ action: 'list' });
    assert.equal(firstCalls.filter((c) => c.m === 'list').length, 1);
    assert.equal(secondCalls.filter((c) => c.m === 'list').length, 1, 'after the switch the new scheduler serves calls');
  }
  // Review-25 closure: factory creation never invokes either getter; each
  // handler call resolves both exactly once (the adapters run at handler top).
  {
    let schedulerGetterCalls = 0;
    let recorderGetterCalls = 0;
    const countingScheduler = () => { schedulerGetterCalls += 1; return makeFakeScheduler([]); };
    const countingRecorder = () => { recorderGetterCalls += 1; return makeFakeRecorder([]); };
    const { def: d } = scheduleFixture({ getScheduler: countingScheduler, getRecorder: countingRecorder });
    assert.equal(schedulerGetterCalls, 0, 'factory creation performs zero scheduler getter calls');
    assert.equal(recorderGetterCalls, 0, 'factory creation performs zero recorder getter calls');
    await d.handler({ action: 'list' });
    assert.equal(schedulerGetterCalls, 1, 'the handler call resolves the scheduler getter once');
    assert.equal(recorderGetterCalls, 1, 'the handler call resolves the recorder getter once');
  }
  // Review-25 closure: the schedule recorder is also resolved lazily — a
  // create-from-recording call after a switch uses the CURRENT recorder.
  {
    const firstRecorderCalls = [];
    const firstRecorder = makeFakeRecorder(firstRecorderCalls, { recording: { recording_id: 'r1', tab_id: 5, steps: [{ action: 'a' }] } });
    const secondRecorderCalls = [];
    const secondRecorder = makeFakeRecorder(secondRecorderCalls, { recording: { recording_id: 'r2', tab_id: 6, steps: [{ action: 'b' }] } });
    const { def: d, switchRecorder, schedulerCalls } = scheduleFixture({ recorder: firstRecorder });
    await d.handler({ action: 'create', recording_id: 'r1', confirm: true });
    switchRecorder(secondRecorder);
    await d.handler({ action: 'create', recording_id: 'r2', confirm: true });
    assert.equal(firstRecorderCalls.filter((c) => c.m === 'get').length, 1);
    assert.equal(secondRecorderCalls.filter((c) => c.m === 'get').length, 1, 'after the switch the new recorder serves the recording lookup');
    const creates = schedulerCalls.filter((c) => c.m === 'create');
    assert.equal(creates[0].args.tab_id, 5);
    assert.equal(creates[1].args.tab_id, 6, 'the second create used the switched recorder recording');
  }
});

// ---------------------------------------------------------------------------
// Composition through createBrowserTools (real recorder/scheduler on
// synthetic state; SEC-13 wrapper included)
// ---------------------------------------------------------------------------

test('MAIN-01 record/schedule composition preserves 107 slots, positions, wrapper gates, and dispatch', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-main01-recordschedule-' });
  const brokerCalls = [];
  const broker = {
    status: () => ({ connected: false, attachedTabs: [] }),
    async request(method, params) { brokerCalls.push({ method, params }); return { ok: true, echo: method }; },
  };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
  await tools.ready;
  assert.equal(tools.size, 107);
  assert.deepEqual([...tools.keys()], expectedTools);
  assert.deepEqual([...tools.keys()].slice(101, 103), ['browser_record', 'browser_schedule']);
  const record = tools.get('browser_record').handler;
  const schedule = tools.get('browser_schedule').handler;

  // The outermost SEC-13 wrapper gates real execution of write actions even
  // for direct composed calls; read-only actions stay ungated.
  await assert.rejects(
    record({ action: 'start', tab_id: 1 }),
    (error) => error?.code === 'CONFIRM_REQUIRED'
      && error.message === 'browser_record action start requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.',
  );
  await assert.rejects(
    record({ action: 'delete', recording_id: 'r1' }),
    (error) => error?.code === 'CONFIRM_REQUIRED'
      && error.message === 'browser_record action delete requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.',
  );
  await assert.rejects(
    schedule({ action: 'create', tab_id: 1, steps: [{ action: 'a' }] }),
    (error) => error?.code === 'CONFIRM_REQUIRED'
      && error.message === 'browser_schedule action create requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.',
  );
  await assert.rejects(
    schedule({ action: 'purge' }),
    (error) => error?.code === 'CONFIRM_REQUIRED'
      && error.message === 'browser_schedule action purge requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.',
  );

  // Read-only inspection is ungated and works against the real synthetic
  // recorder/scheduler state.
  const recordStatus = await record({ action: 'status' });
  assert.deepEqual(recordStatus, { active: [] });
  const recordList = await record({ action: 'list' });
  assert.deepEqual(recordList, { recordings: [] });
  const scheduleList = await schedule({ action: 'list' });
  assert.deepEqual(scheduleList, { jobs: [] });

  // Confirmed writes reach the real recorder through the extracted handler.
  const started = await record({ action: 'start', tab_id: 1, name: 'composed', confirm: true });
  assert.equal(started.recording_id, 'rec_1', 'fresh synthetic state sequences the first recording as rec_1 (review-25 closure)');
  const afterStart = await record({ action: 'list' });
  assert.equal(afterStart.recordings.length, 1);
  const stopped = await record({ action: 'stop', recording_id: started.recording_id, confirm: true });
  assert.equal(stopped.recording_id, started.recording_id);

  // Confirmed schedule create reaches the real scheduler (long delay so the
  // job stays pending and never fires during the test).
  const created = await schedule({
    action: 'create', tab_id: 1, name: 'composed job', confirm: true, delay_ms: 60000,
    steps: [{ action: 'browser_wait', params: { condition: 'load' } }],
  });
  assert.equal(typeof created.job_id, 'string');
  const jobsAfter = await schedule({ action: 'list' });
  assert.equal(jobsAfter.jobs.length, 1);

  // dry_run plans without side effects.
  const plan = await schedule({ action: 'purge', confirm: true, dry_run: true });
  assert.equal(plan.dry_run, true);
  const jobsAfterPlan = await schedule({ action: 'list' });
  assert.equal(jobsAfterPlan.jobs.length, 1, 'dry_run purge did not execute');
  assert.equal(brokerCalls.length, 0, 'no broker side effects in this composition scenario');
});
