import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { createBatchWatchToolDefinitions } from '../src/batch-watch-tools.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

const browserAction = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const destructiveAction = { ...browserAction, destructiveHint: true };

function batchWatchFixture(overrides = {}) {
  const brokerCalls = [];
  const watcherCalls = [];
  const gateCalls = [];
  const sequence = [];
  const broker = overrides.broker ?? {
    async request(method, params) { brokerCalls.push({ method, params }); sequence.push(`broker:${method}`); return { ok: true, echo: method }; },
  };
  const watchers = overrides.watchers ?? {
    async start(args, context) { watcherCalls.push({ m: 'start', args, context }); sequence.push('watchers:start'); return { watcher_id: 'watch_1', status: 'running' }; },
    async stop(id, context) { watcherCalls.push({ m: 'stop', id, context }); sequence.push('watchers:stop'); return { watcher_id: id, status: 'stopped' }; },
    async events(id, limit) { watcherCalls.push({ m: 'events', id, limit }); sequence.push('watchers:events'); return { events: [] }; },
    async status(id) { watcherCalls.push({ m: 'status', id }); sequence.push('watchers:status'); return { watcher_id: id, status: 'running' }; },
  };
  const assertSec13WatcherStart = overrides.assertSec13WatcherStart ?? ((args) => { gateCalls.push({ args }); sequence.push('gate'); });
  const base = overrides.base ?? {
    tab_id: z.number().int().positive().optional(),
    foreground: z.boolean().optional().default(false),
  };
  const batchStep = overrides.batchStep ?? z.discriminatedUnion('action', [
    z.object({ action: z.literal('navigate'), url: z.string().min(1).max(4000) }),
    z.object({ action: z.literal('downloads_clear'), all: z.literal(true), confirm: z.literal(true).optional() }),
  ]);
  const definitions = createBatchWatchToolDefinitions({
    base, batchStep, browserAction, readOnly, destructiveAction, broker, watchers, assertSec13WatcherStart,
  });
  const byName = new Map(definitions);
  return { brokerCalls, watcherCalls, gateCalls, sequence, broker, watchers, base, batchStep, definitions, byName };
}

test('MAIN-01 batch/watches slice preserves factory validation, schemas, and handler branches', async () => {
  const base = { tab_id: z.number().int().positive().optional() };
  const batchStep = z.discriminatedUnion('action', [z.object({ action: z.literal('navigate'), url: z.string() })]);
  const broker = { async request() { return {}; } };
  const watchers = { async start() {}, async stop() {}, async events() {}, async status() {} };
  const gate = () => {};
  const valid = { base, batchStep, browserAction, readOnly, destructiveAction, broker, watchers, assertSec13WatcherStart: gate };
  assert.throws(() => createBatchWatchToolDefinitions({}), /base is required/);
  assert.throws(() => createBatchWatchToolDefinitions({ base }), /batchStep is required/);
  assert.throws(() => createBatchWatchToolDefinitions({ base, batchStep }), /browserAction is required/);
  assert.throws(() => createBatchWatchToolDefinitions({ base, batchStep, browserAction }), /readOnly is required/);
  assert.throws(() => createBatchWatchToolDefinitions({ base, batchStep, browserAction, readOnly }), /destructiveAction is required/);
  assert.throws(() => createBatchWatchToolDefinitions({ base, batchStep, browserAction, readOnly, destructiveAction }), /broker is required/);
  assert.throws(() => createBatchWatchToolDefinitions({ base, batchStep, browserAction, readOnly, destructiveAction, broker: {} }), /broker\.request is required/);
  assert.throws(() => createBatchWatchToolDefinitions({ ...valid, broker: undefined, watchers: undefined }), /broker is required/);
  assert.throws(() => createBatchWatchToolDefinitions({ ...valid, watchers: {} }), /watchers\.start is required/);
  assert.throws(() => createBatchWatchToolDefinitions({ ...valid, watchers: { start: async () => {} } }), /watchers\.stop is required/);
  assert.throws(() => createBatchWatchToolDefinitions({ ...valid, watchers: { start: async () => {}, stop: async () => {} } }), /watchers\.events is required/);
  assert.throws(() => createBatchWatchToolDefinitions({ ...valid, watchers: { start: async () => {}, stop: async () => {}, events: async () => {} } }), /watchers\.status is required/);
  assert.throws(() => createBatchWatchToolDefinitions({ ...valid, assertSec13WatcherStart: undefined }), /assertSec13WatcherStart is required/);

  const { definitions, byName, base: fixtureBase, batchStep: fixtureStep } = batchWatchFixture();
  assert.deepEqual(
    definitions.map(([name]) => name),
    ['browser_batch', 'browser_watch_start', 'browser_watch_stop', 'browser_watch_events', 'browser_watch_status'],
    'registry order within the slice',
  );
  assert.equal(expectedTools.indexOf('browser_batch'), 58);
  assert.equal(expectedTools.indexOf('browser_watch_start'), 59);
  assert.equal(expectedTools.indexOf('browser_watch_stop'), 60);
  assert.equal(expectedTools.indexOf('browser_watch_events'), 61);
  assert.equal(expectedTools.indexOf('browser_watch_status'), 62);
  assert.equal(byName.get('browser_batch').annotations, destructiveAction);
  assert.equal(byName.get('browser_watch_start').annotations, browserAction);
  assert.equal(byName.get('browser_watch_stop').annotations, browserAction);
  assert.equal(byName.get('browser_watch_events').annotations, readOnly);
  assert.equal(byName.get('browser_watch_status').annotations, readOnly);

  // batch schema: base spread identities + steps array of the batchStep dep.
  const batchSchema = byName.get('browser_batch').inputSchema;
  assert.equal(batchSchema.tab_id, fixtureBase.tab_id, 'base spread identity for tab_id');
  assert.equal(batchSchema.foreground, fixtureBase.foreground, 'base spread identity for foreground');
  assert.equal(batchSchema.steps.element, fixtureStep, 'steps array wraps the batchStep dep');
  assert.equal(batchSchema.steps.safeParse([]).success, false, 'steps min 1');
  assert.equal(batchSchema.steps.safeParse(new Array(21).fill({ action: 'navigate', url: 'https://x.test' })).success, false, 'steps max 20');
  assert.equal(batchSchema.steps.safeParse([{ action: 'navigate', url: 'https://x.test' }]).success, true);
  assert.equal(batchSchema.steps.safeParse([{ action: 'bogus' }]).success, false, 'step discriminated union');
  assert.equal(batchSchema.dry_run.safeParse(undefined).data, false, 'dry_run default false');

  // watch_start schema: own shape (NO base spread), tab_id REQUIRED.
  const startSchema = byName.get('browser_watch_start').inputSchema;
  assert.equal('foreground' in startSchema, false, 'watch_start does not spread base');
  assert.equal(startSchema.tab_id.safeParse(undefined).success, false, 'tab_id required');
  assert.equal(startSchema.tab_id.safeParse(0).success, false, 'tab_id positive');
  assert.equal(startSchema.tab_id.safeParse(1).success, true);
  assert.equal(startSchema.mode.safeParse(undefined).data, 'polling', 'mode default polling');
  assert.equal(startSchema.mode.safeParse('bogus').success, false, 'mode enum');
  assert.equal(startSchema.interval_ms.safeParse(undefined).data, 1000, 'interval_ms default 1000');
  assert.equal(startSchema.interval_ms.safeParse(249).success, false, 'interval_ms min 250');
  assert.equal(startSchema.interval_ms.safeParse(10001).success, false, 'interval_ms max 10000');
  assert.equal(startSchema.duration_ms.safeParse(undefined).data, 0, 'duration_ms default 0');
  assert.equal(startSchema.duration_ms.safeParse(86400001).success, false, 'duration_ms max 86400000');
  assert.equal(startSchema.include_dom.safeParse(undefined).data, true);
  assert.equal(startSchema.include_network.safeParse(undefined).data, true);
  assert.equal(startSchema.include_console.safeParse(undefined).data, true);
  assert.equal(startSchema.include_screenshots.safeParse(undefined).data, false);
  assert.equal(startSchema.output_dir.safeParse('').success, false, 'output_dir min 1');
  assert.equal(startSchema.output_dir.safeParse('x'.repeat(4001)).success, false, 'output_dir max 4000');
  assert.equal(startSchema.max_events.safeParse(undefined).data, 1000, 'max_events default 1000');
  assert.equal(startSchema.max_events.safeParse(9).success, false, 'max_events min 10');
  assert.equal(startSchema.max_events.safeParse(10001).success, false, 'max_events max 10000');
  assert.equal(startSchema.persist.safeParse(undefined).data, true, 'persist default true');

  // watch_stop/events/status schemas.
  const stopSchema = byName.get('browser_watch_stop').inputSchema;
  assert.equal(stopSchema.watcher_id.safeParse('').success, false, 'watcher_id min 1');
  assert.equal(stopSchema.watcher_id.safeParse('x'.repeat(121)).success, false, 'watcher_id max 120');
  const eventsSchema = byName.get('browser_watch_events').inputSchema;
  assert.equal(eventsSchema.limit.safeParse(undefined).data, 100, 'limit default 100');
  assert.equal(eventsSchema.limit.safeParse(0).success, false, 'limit min 1');
  assert.equal(eventsSchema.limit.safeParse(1001).success, false, 'limit max 1000');
  const statusSchema = byName.get('browser_watch_status').inputSchema;
  assert.equal(statusSchema.watcher_id.safeParse('w1').success, true);

  // batch handler: dry_run plan (real sec13 policy + real redactUrl), zero broker calls.
  {
    const { byName: b, brokerCalls } = batchWatchFixture();
    const plan = await b.get('browser_batch').handler({
      tab_id: 1,
      steps: [{ action: 'navigate', url: 'https://user:pass@x.test/p?secret=1#frag' }],
      dry_run: true,
    });
    assert.deepEqual(plan, {
      ok: true,
      dry_run: true,
      tool: 'browser_batch',
      tab_id: 1,
      confirm_required: false,
      completed: 0,
      total: 1,
      planned: [{
        index: 0,
        action: 'navigate',
        planned: true,
        confirm_required: false,
        url: 'https://%5BREDACTED%5D:%5BREDACTED%5D@x.test/p?secret=%5BREDACTED%5D#frag',
      }],
      results: [{ index: 0, action: 'navigate', ok: true, dry_run: true, planned: true, confirm_required: false }],
      note: 'No browser action was executed; step params such as text, values, and keys are not echoed.',
    });
    assert.equal(brokerCalls.length, 0, 'dry_run makes zero broker calls');
  }
  // batch dry_run marks confirm-requiring steps.
  {
    const { byName: b } = batchWatchFixture();
    const plan = await b.get('browser_batch').handler({ tab_id: 1, steps: [{ action: 'downloads_clear', all: true }], dry_run: true });
    assert.equal(plan.planned[0].confirm_required, true);
    assert.equal(plan.results[0].confirm_required, true);
    assert.equal(plan.confirm_required, false, 'top-level confirm_required stays false (automation exception)');
  }
  // batch handler: real run forwards { tab_id, steps, foreground } (raw destructuring default false).
  {
    const { byName: b, brokerCalls } = batchWatchFixture();
    const steps = [{ action: 'navigate', url: 'https://x.test' }];
    const result = await b.get('browser_batch').handler({ tab_id: 1, steps });
    assert.deepEqual(result, { ok: true, echo: 'browser.batch' });
    assert.deepEqual(brokerCalls, [{ method: 'browser.batch', params: { tab_id: 1, steps, foreground: false } }]);
  }
  // batch handler: confirm-requiring step without step-level confirm throws
  // (direct call: raw Sec13ConfirmationError shape, no wrapper sanitization).
  {
    const { byName: b, brokerCalls } = batchWatchFixture();
    await assert.rejects(
      () => b.get('browser_batch').handler({ tab_id: 1, steps: [{ action: 'downloads_clear', all: true }] }),
      (error) => error?.code === 'CONFIRM_REQUIRED'
        && error?.name === 'Sec13ConfirmationError'
        && error.message === 'browser_downloads_clear action downloads_clear requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.',
    );
    assert.equal(brokerCalls.length, 0);
  }
  // ... and executes with the step-level confirm.
  {
    const { byName: b, brokerCalls } = batchWatchFixture();
    await b.get('browser_batch').handler({ tab_id: 1, steps: [{ action: 'downloads_clear', all: true, confirm: true }] });
    assert.equal(brokerCalls.length, 1);
    assert.equal(brokerCalls[0].params.steps[0].confirm, true);
  }

  // watch_start handler: gate runs FIRST with the raw args, then watchers.start
  // receives the identical args and context objects.
  {
    const { byName: b, gateCalls, watcherCalls, sequence } = batchWatchFixture();
    const rawArgs = { tab_id: 1, mode: 'polling' };
    const context = { signal: new AbortController().signal };
    const result = await b.get('browser_watch_start').handler(rawArgs, context);
    assert.deepEqual(result, { watcher_id: 'watch_1', status: 'running' });
    assert.deepEqual(sequence, ['gate', 'watchers:start'], 'gate precedes the watcher start');
    assert.equal(gateCalls[0].args, rawArgs, 'gate receives the identical args object');
    assert.equal(watcherCalls[0].args, rawArgs, 'watchers.start receives the identical args object');
    assert.equal(watcherCalls[0].context, context, 'context forwarded by identity');
  }
  // watch_stop/events/status handler mappings (raw destructuring defaults).
  {
    const { byName: b, watcherCalls } = batchWatchFixture();
    const context = { signal: null };
    await b.get('browser_watch_stop').handler({ watcher_id: 'w1' }, context);
    assert.deepEqual(watcherCalls[0], { m: 'stop', id: 'w1', context });
    await b.get('browser_watch_events').handler({ watcher_id: 'w1' });
    assert.deepEqual(watcherCalls[1], { m: 'events', id: 'w1', limit: 100 }, 'limit defaults to 100 on raw undefined');
    await b.get('browser_watch_events').handler({ watcher_id: 'w1', limit: 5 });
    assert.deepEqual(watcherCalls[2], { m: 'events', id: 'w1', limit: 5 });
    await b.get('browser_watch_status').handler({ watcher_id: 'w1' });
    assert.deepEqual(watcherCalls[3], { m: 'status', id: 'w1' });
  }
});

// ---------------------------------------------------------------------------
// Composition through createBrowserTools (SEC-09 preflight + outermost SEC-13
// wrapper included; both stay in browser-tools.mjs)
// ---------------------------------------------------------------------------

test('MAIN-01 batch/watches composition preserves 107 slots, positions, gates, and dispatch', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-main01-batchwatch-' });
  const calls = [];
  const broker = {
    status: () => ({ connected: false, attachedTabs: [] }),
    async request(method, params) { calls.push({ method, params }); return { ok: true, echo: method }; },
  };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
  await tools.ready;
  assert.equal(tools.size, 107);
  assert.deepEqual([...tools.keys()], expectedTools);
  assert.deepEqual(
    [...tools.keys()].slice(58, 63),
    ['browser_batch', 'browser_watch_start', 'browser_watch_stop', 'browser_watch_events', 'browser_watch_status'],
  );
  const batch = tools.get('browser_batch').handler;
  const watchStart = tools.get('browser_watch_start').handler;
  const watchStop = tools.get('browser_watch_stop').handler;
  const watchEvents = tools.get('browser_watch_events').handler;
  const drain = () => calls.splice(0, calls.length);

  // batch is a SEC-13 automation exception: no wrapper gate; the SEC-09
  // preflight fetches the tab inventory first (non-array synthetic inventory
  // → server defers to the extension), then the batch request executes.
  const navigated = await batch({ tab_id: 1, steps: [{ action: 'navigate', url: 'https://x.test/path?secret=1' }] });
  assert.deepEqual(navigated, { ok: true, echo: 'browser.batch' });
  assert.deepEqual(drain(), [
    { method: 'browser.tabs', params: {} },
    { method: 'browser.batch', params: { tab_id: 1, steps: [{ action: 'navigate', url: 'https://x.test/path?secret=1' }], foreground: false } },
  ]);

  // Confirm-requiring step without step confirm: handler-level gate surfaces
  // through the outermost sanitizer as a ToolError, zero broker calls.
  await assert.rejects(
    batch({ tab_id: 1, steps: [{ action: 'downloads_clear', all: true }] }),
    (error) => error?.code === 'CONFIRM_REQUIRED'
      && error?.name === 'ToolError'
      && error.message === 'browser_downloads_clear action downloads_clear requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.',
  );
  assert.deepEqual(drain(), [], 'gated batch step makes zero broker calls');

  // batch dry_run plans without broker side effects.
  const plan = await batch({ tab_id: 1, steps: [{ action: 'navigate', url: 'https://x.test' }], dry_run: true });
  assert.equal(plan.dry_run, true);
  assert.deepEqual(drain(), []);

  // watch_start/stop are SEC-13 managed: wrapper gates without confirm (no
  // action part in the message; details carry confirm_required only).
  await assert.rejects(
    watchStart({ tab_id: 1 }),
    (error) => error?.code === 'CONFIRM_REQUIRED'
      && error.message === 'browser_watch_start requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.'
      && JSON.stringify(error.details) === JSON.stringify({ confirm_required: true }),
  );
  await assert.rejects(
    watchStop({ watcher_id: 'w1' }),
    (error) => error?.code === 'CONFIRM_REQUIRED'
      && error.message === 'browser_watch_stop requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.'
      && JSON.stringify(error.details) === JSON.stringify({ confirm_required: true }),
  );
  assert.deepEqual(drain(), []);

  // The real assertSec13WatcherStart gate fires for persist:false + output_dir.
  await assert.rejects(
    watchStart({ tab_id: 1, persist: false, output_dir: '/tmp/x', confirm: true }),
    (error) => error?.code === 'EPHEMERAL_OUTPUT_DIR_FORBIDDEN'
      && error.message === 'persist:false watchers are memory-only: output_dir requires persist:true (the default). Omit output_dir for an ephemeral watcher.',
  );
  assert.deepEqual(drain(), []);

  // Confirmed watch lifecycle reaches the real watcher manager on synthetic
  // state (long interval so no second polling round fires during the test).
  const started = await watchStart({ tab_id: 1, confirm: true, interval_ms: 10000, duration_ms: 60000 });
  assert.equal(started.watcher_id, 'watch_1', 'fresh synthetic state sequences the first watcher as watch_1 (review-26 closure)');
  assert.equal(started.status, 'running');
  const stopped = await watchStop({ watcher_id: started.watcher_id, confirm: true });
  assert.equal(stopped.watcher_id, started.watcher_id);
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.reason, 'stopped');

  // Read-only watch inspection is ungated; unknown ids fail with the manager's
  // plain error.
  await assert.rejects(
    watchEvents({ watcher_id: 'w_nope' }),
    (error) => error?.message === 'Unknown watcher_id: w_nope' && error?.code === undefined,
  );
});
