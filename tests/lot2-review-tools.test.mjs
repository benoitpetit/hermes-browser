import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { ERROR_CODES, ToolError, toolError, toolErrorResult } from '../src/errors.mjs';
import { StateStoreError, STATE_STORE_ERROR_CODES, createStateStore } from '../src/state-store.mjs';
import { sanitizeToolError } from '../extension/metadata-policy.mjs';
import { registerIsolation } from './test-isolation.mjs';

// Lot-2 review regression tests. Three independent findings, each proven with
// behavioral fakes against the real createBrowserTools registry:
//   1. browser_performance profile/trace tracer cleanup (undefined sleep,
//      leaked trace session) — fake tracer injected via options.tracer.
//   2. Recordable wrapper side-effect-then-error — fake recorder injected via
//      options.recorder plus a real recover_state cycle.
//   3. toolErrorResult flattening plain coded StateStoreError/manager errors
//      to INTERNAL_ERROR.
//
// All fixtures are synthetic and isolated via tests/test-isolation.mjs; no
// real ~/.hermes home, token, state, or browser profile is ever touched.

// ---------------------------------------------------------------------------
// Shared fakes
// ---------------------------------------------------------------------------

function fakeBrokerWithTabs(tabs = [{ id: 1, attached: true, selected: true, url: 'https://example.test/', title: 'Example', target_id: 'TARGET-1' }]) {
  return {
    agentTabIds: new Set(),
    calls: [],
    status: () => ({ connected: true, attachedTabs: tabs.map((tab) => ({ id: tab.id })) }),
    request(method, params) {
      this.calls.push({ method, params });
      if (method === 'browser.tabs') return Promise.resolve(tabs);
      return Promise.resolve({ ok: true, method, params });
    },
  };
}

// SEC-08: CDP-backed handlers resolve the lazy remote config per call; these
// tests inject a synthetic loopback broker config (never a real endpoint).
const syntheticRemoteConfig = { endpoint: 'http://127.0.0.1:4001', credential: 'ab'.repeat(32), tokenFile: null };

function brokerCalls(broker, method) {
  return broker.calls.filter((call) => call.method === method);
}

// Behavioral fake runtime tracer. Records every call and can be configured to
// throw from start/stop so cleanup paths are exercised without a real CDP
// endpoint.
function fakeTracer(behavior = {}) {
  const modes = new Map(); // tab_id -> mode, mirroring the real tracer's sessions
  const tracer = {
    calls: [],
    async start(args) {
      tracer.calls.push({ method: 'start', args });
      if (behavior.startThrows) throw behavior.startThrows;
      modes.set(args.tab_id, args.mode);
      return { tab_id: args.tab_id, active: true, mode: args.mode, started_at: 1 };
    },
    async stop(args) {
      tracer.calls.push({ method: 'stop', args });
      if (behavior.stopThrows) throw behavior.stopThrows;
      const mode = modes.get(args.tab_id) ?? 'cpu';
      modes.delete(args.tab_id);
      return { tab_id: args.tab_id, mode, active: false, duration_ms: 5, samples_count: 3, node_count: 2, top_functions: [] };
    },
    async status(args) {
      tracer.calls.push({ method: 'status', args });
      return { tab_id: args.tab_id, active: modes.has(args.tab_id) };
    },
  };
  return tracer;
}

const tracerCalls = (tracer, method) => tracer.calls.filter((call) => call.method === method);

// Cancellation is not a remote-configuration failure. Keep the established
// AbortError name and any runtime-specific abort code, and never relabel it as
// CDP_REMOTE_NOT_ACTIVE; genuine provider failures retain that separate code.
function assertHonestAbort(error) {
  assert.equal(error?.name, 'AbortError');
  assert.notEqual(error?.code, 'CDP_REMOTE_NOT_ACTIVE');
  assert.match(error?.message ?? '', /abort/i);
  return true;
}

// ---------------------------------------------------------------------------
// Finding 1: browser_performance profile/trace must bound the wait with the
// abortable sleep and ALWAYS release the trace session via tracer.stop.
// ---------------------------------------------------------------------------

test('LOT2-1 browser_performance profile returns the trace result and stops the tracer exactly once', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-lot2-perf-success-' });
  const broker = fakeBrokerWithTabs();
  const tracer = fakeTracer();
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false, tracer, remoteConfig: syntheticRemoteConfig })));

  const result = await tools.get('browser_performance').handler({ tab_id: 1, action: 'profile', duration_ms: 100 });

  assert.equal(result.tab_id, 1);
  assert.equal(result.action, 'profile');
  assert.equal(result.mode, 'cpu');
  assert.equal(result.samples_count, 3, 'the tracer.stop result is returned to the caller');
  assert.equal(tracerCalls(tracer, 'start').length, 1, 'tracer.start called once');
  assert.equal(tracerCalls(tracer, 'stop').length, 1, 'tracer.stop called exactly once on success (no double-stop)');
});

test('LOT2-1 browser_performance trace returns the trace result and stops the tracer exactly once', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-lot2-perf-trace-' });
  const broker = fakeBrokerWithTabs();
  const tracer = fakeTracer();
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false, tracer, remoteConfig: syntheticRemoteConfig })));

  const result = await tools.get('browser_performance').handler({ tab_id: 1, action: 'trace', duration_ms: 100, format: 'trace' });

  assert.equal(result.action, 'trace');
  assert.equal(result.mode, 'trace');
  assert.equal(tracerCalls(tracer, 'start').length, 1);
  assert.equal(tracerCalls(tracer, 'stop').length, 1, 'tracer.stop called exactly once on success');
  assert.equal(tracerCalls(tracer, 'start')[0].args.mode, 'trace');
});

test('LOT2-1 browser_performance profile stops the tracer when the bounded wait is aborted', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-lot2-perf-abort-' });
  const broker = fakeBrokerWithTabs();
  const tracer = fakeTracer();
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false, tracer, remoteConfig: syntheticRemoteConfig })));

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    tools.get('browser_performance').handler(
      { tab_id: 1, action: 'profile', duration_ms: 10000 },
      { signal: controller.signal },
    ),
    assertHonestAbort,
  );

  assert.equal(tracerCalls(tracer, 'start').length, 1, 'tracer.start ran before the wait');
  assert.equal(tracerCalls(tracer, 'stop').length, 1, 'tracer.stop still ran on abort so the session is not leaked');
});

test('LOT2-1 browser_performance profile stops the tracer when the wait itself fails', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-lot2-perf-sleepfail-' });
  const broker = fakeBrokerWithTabs();
  const tracer = fakeTracer();
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false, tracer, remoteConfig: syntheticRemoteConfig })));

  // A signal that aborts mid-wait drives abortableSleep to reject after start.
  const controller = new AbortController();
  const pending = tools.get('browser_performance').handler(
    { tab_id: 1, action: 'profile', duration_ms: 10000 },
    { signal: controller.signal },
  );
  // Let start() and the wait begin, then abort mid-wait.
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await assert.rejects(pending, assertHonestAbort);

  assert.equal(tracerCalls(tracer, 'start').length, 1);
  assert.equal(tracerCalls(tracer, 'stop').length, 1, 'tracer.stop ran when the wait failed mid-flight');
});

test('LOT2-1 coded cancellation keeps its identity instead of becoming CDP_REMOTE_NOT_ACTIVE', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-lot2-coded-abort-' });
  const cancellation = Object.assign(new Error('synthetic cancellation'), {
    name: 'AbortError',
    code: 'ABORT_ERR',
  });
  const tools = iso.trackTools(createBrowserTools(fakeBrokerWithTabs(), iso.toolOptions({
    audit: false,
    remoteConfig: () => { throw cancellation; },
  })));

  await assert.rejects(
    tools.get('browser_set_permission').handler({
      origin: 'https://example.com',
      permission: 'geolocation',
      setting: 'grant',
      confirm: true,
    }),
    (error) => {
      assert.equal(error.name, 'AbortError');
      assert.equal(error.code, 'ABORT_ERR');
      assert.notEqual(error.code, 'CDP_REMOTE_NOT_ACTIVE');
      return true;
    },
  );
});

test('LOT2-1 browser_performance profile propagates a tracer.start failure and still attempts stop', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-lot2-perf-startfail-' });
  const broker = fakeBrokerWithTabs();
  const tracer = fakeTracer({ startThrows: new Error('cdp endpoint unavailable') });
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false, tracer, remoteConfig: syntheticRemoteConfig })));

  await assert.rejects(
    tools.get('browser_performance').handler({ tab_id: 1, action: 'profile', duration_ms: 100 }),
    /cdp endpoint unavailable/,
  );

  assert.equal(tracerCalls(tracer, 'start').length, 1, 'tracer.start was attempted');
  assert.equal(tracerCalls(tracer, 'stop').length, 1, 'tracer.stop is attempted best-effort so a partial session cannot leak');
});

test('LOT2-1 browser_performance profile propagates a tracer.stop failure without double-stopping', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-lot2-perf-stopfail-' });
  const broker = fakeBrokerWithTabs();
  const tracer = fakeTracer({ stopThrows: new Error('profiler stop failed') });
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false, tracer, remoteConfig: syntheticRemoteConfig })));

  await assert.rejects(
    tools.get('browser_performance').handler({ tab_id: 1, action: 'profile', duration_ms: 100 }),
    /profiler stop failed/,
  );

  assert.equal(tracerCalls(tracer, 'start').length, 1);
  assert.equal(tracerCalls(tracer, 'stop').length, 1, 'a failing stop is not retried (no double-stop)');
});

// ---------------------------------------------------------------------------
// Finding 2: the recordable wrapper must NEVER produce a side-effect-then-
// error. An already latched/disposed recorder rejects BEFORE broker.request;
// a recorder that fails only while persisting an already-completed action
// returns the completed result and surfaces degraded health via browser_status.
// ---------------------------------------------------------------------------

// Behavioral fake recorder. `latch()` simulates the store failure that the
// real recorder latches (STATE_RECOVERY_REQUIRED); health() reflects it so
// browser_status can expose the degraded state.
function fakeRecorder(options = {}) {
  const recorder = {
    ready: Promise.resolve(),
    healthy: true,
    disposed: false,
    recordCalls: [],
    // When set, health() returns this exact object so tests can drive the
    // harmonized manager-health shapes (healthy / quarantine / transient I/O).
    healthOverride: null,
    latch() { recorder.healthy = false; },
    async health() {
      if (recorder.healthOverride) return recorder.healthOverride;
      return {
        ok: recorder.healthy && !recorder.disposed,
        restore_error: recorder.healthy ? null : { code: 'STATE_WRITE_FAILED', message: 'Recorder state could not be persisted (STATE_WRITE_FAILED).' },
        recovery_required: !recorder.healthy,
        restart_required: !recorder.healthy || recorder.disposed,
        ...(recorder.disposed ? { disposed: true } : {}),
      };
    },
    async record(step) {
      recorder.recordCalls.push(step);
      if (recorder.disposed) throw new Error('Recorder is disposed and no longer accepts mutations.');
      // recordThrows:false simulates recorder.suppress()/replay() where record()
      // is a deliberate no-op mid-run even while the store is latched.
      if (!recorder.healthy && options.recordThrows !== false) {
        const error = new Error('Recorder state requires explicit recovery before mutations can resume; restart the server or create a new recorder after recovery.');
        error.code = 'STATE_RECOVERY_REQUIRED';
        throw error;
      }
    },
    async dispose() { recorder.disposed = true; },
    async suppress(run) { return run(); },
    async start() { throw new Error('fake recorder: start not implemented'); },
    async stop() { throw new Error('fake recorder: stop not implemented'); },
    async status() { return { active: [] }; },
    async list() { return []; },
    async remove() { throw new Error('fake recorder: remove not implemented'); },
    async get() { return null; },
    async replay() { throw new Error('fake recorder: replay not implemented'); },
  };
  return recorder;
}

test('LOT2-2 recover_state then browser_click rejects BEFORE any broker call (zero broker calls)', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-lot2-recover-click-' });
  const broker = fakeBrokerWithTabs();
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));

  // Drive a real confirmed recovery: this latches recoveryLatch and disposes
  // the recorder/scheduler/watchers, requiring a restart.
  const recovered = await tools.get('browser_setup').handler({ action: 'recover_state', collection: 'recordings', confirm: true });
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.restart_required, true);

  const clicksBefore = brokerCalls(broker, 'browser.click').length;
  await assert.rejects(
    tools.get('browser_click').handler({ tab_id: 1, ref: 'e1' }),
    /recovery|restart|disposed|state/i,
  );
  assert.equal(
    brokerCalls(broker, 'browser.click').length,
    clicksBefore,
    'a latched/disposed recorder must reject BEFORE broker.request so a retry cannot duplicate the click',
  );
});

test('LOT2-2 an already-latched recorder rejects browser_click BEFORE any broker call', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-lot2-latched-click-' });
  const broker = fakeBrokerWithTabs();
  const recorder = fakeRecorder();
  recorder.latch(); // recorder is ALREADY latched before the call
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false, recorder })));

  const clicksBefore = brokerCalls(broker, 'browser.click').length;
  await assert.rejects(
    tools.get('browser_click').handler({ tab_id: 1, ref: 'e1' }),
    /recovery|restart|state/i,
  );
  assert.equal(
    brokerCalls(broker, 'browser.click').length,
    clicksBefore,
    'preflight recorder.health must reject before the broker action runs',
  );
  assert.equal(recorder.recordCalls.length, 0, 'record() is never reached when preflight rejects');
});

test('LOT2-2 recorder failing DURING a completed action returns the result (one call) and degrades health', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-lot2-midaction-' });
  const recorder = fakeRecorder();
  const broker = fakeBrokerWithTabs();
  // Inject the recorder failure DURING the broker action: the click handler
  // latches the recorder before returning, so the post-action record() fails
  // even though preflight saw a healthy recorder.
  const originalRequest = broker.request.bind(broker);
  broker.request = (method, params) => {
    if (method === 'browser.click') recorder.latch();
    return originalRequest(method, params);
  };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false, recorder })));

  const result = await tools.get('browser_click').handler({ tab_id: 1, ref: 'e1' });

  assert.equal(result.ok, true, 'the completed broker result is returned, NOT a side-effect-then-error');
  assert.equal(brokerCalls(broker, 'browser.click').length, 1, 'exactly one broker call (the client must not retry a completed action)');

  const status = await tools.get('browser_status').handler();
  assert.equal(status.consumers.recorder.ok, false, 'browser_status exposes the degraded recorder health');
  assert.equal(status.consumers.recorder.recovery_required, true);
});

test('LOT2-2 a healthy recorder still records a completed action (happy path preserved)', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-lot2-happy-' });
  const recorder = fakeRecorder();
  const broker = fakeBrokerWithTabs();
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false, recorder })));

  const result = await tools.get('browser_click').handler({ tab_id: 1, ref: 'e1' });

  assert.equal(result.ok, true);
  assert.equal(brokerCalls(broker, 'browser.click').length, 1);
  assert.equal(recorder.recordCalls.length, 1, 'the completed action is recorded exactly once');
  assert.equal(recorder.recordCalls[0].action, 'browser_click');
  assert.equal(recorder.recordCalls[0].tab_id, 1);
  assert.equal(recorder.recordCalls[0].params.ref, 'e1');
  assert.equal(recorder.recordCalls[0].params.tab_id, undefined, 'tab_id is stripped from recorded params');

  const status = await tools.get('browser_status').handler();
  assert.equal(status.consumers.recorder.ok, true, 'healthy recorder stays healthy');
});

// ---------------------------------------------------------------------------
// Finding 3: toolErrorResult must honor safe machine-readable code/category on
// plain coded errors (StateStoreError / manager errors) instead of flattening
// them to INTERNAL_ERROR, preserve safe collection/causeCode/recoveryRequired
// additively, and sanitizeToolError must retain those fields without leaking
// paths. Unsafe code formats still fall back to INTERNAL_ERROR.
// ---------------------------------------------------------------------------

test('LOT2-3 toolErrorResult honors a plain coded manager error (STATE_RECOVERY_REQUIRED) through the real handler path', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-lot2-coded-error-' });
  // Initialize a valid encrypted recordings collection, then corrupt it on
  // disk so the real recorder latches on restore and its mutations throw a
  // plain coded STATE_RECOVERY_REQUIRED error (mirrors state-recovery-tools).
  const seedStore = createStateStore({ dir: iso.stateDir, env: iso.env });
  try {
    await seedStore.ready;
    await seedStore.recordings.write([{ id: 'rec_1', tab_id: 1, name: 'seed', steps: [], startedAt: 1, stoppedAt: 2 }]);
  } finally {
    await seedStore.close();
  }
  await writeFile(path.join(iso.stateDir, 'recordings.json'), '{not-json CANARY', 'utf8');
  const broker = fakeBrokerWithTabs();
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));

  // The handler runs through the real audit wrapper (sanitizeToolError) and
  // throws; the server then converts the caught error via toolErrorResult.
  let caught;
  try {
    await tools.get('browser_record').handler({ action: 'start', tab_id: 1, name: 'x', confirm: true });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, 'expected the latched recorder to reject the start');
  assert.equal(caught.code, 'STATE_RECOVERY_REQUIRED', 'the thrown error carries the machine-readable code');

  const result = toolErrorResult(caught);
  assert.equal(result.isError, true);
  assert.equal(
    result.structuredContent.code,
    'STATE_RECOVERY_REQUIRED',
    'toolErrorResult must not flatten a safe coded manager error to INTERNAL_ERROR',
  );
});

test('LOT2-3 toolErrorResult preserves safe StateStoreError metadata additively (collection/causeCode/recoveryRequired)', () => {
  const error = new StateStoreError('State collection "recordings" is unavailable after STATE_WRITE_FAILED.', STATE_STORE_ERROR_CODES.RECOVERY_REQUIRED, {
    collection: 'recordings',
    recoveryRequired: true,
    causeCode: STATE_STORE_ERROR_CODES.WRITE_FAILED,
  });

  const result = toolErrorResult(error);
  assert.equal(result.structuredContent.code, 'STATE_RECOVERY_REQUIRED');
  assert.equal(result.structuredContent.collection, 'recordings', 'collection preserved additively');
  assert.equal(result.structuredContent.causeCode, 'STATE_WRITE_FAILED', 'causeCode preserved additively');
  assert.equal(result.structuredContent.recoveryRequired, true, 'recoveryRequired preserved additively');
  assert.equal(result.structuredContent.message, error.message);
});

test('LOT2-3 toolErrorResult still falls back to INTERNAL_ERROR for unsafe code formats', () => {
  const unsafeCodes = [
    '../../etc/passwd', // path traversal
    '/home/ben/.hermes/state', // absolute path
    'lowercase', // not SCREAMING_SNAKE_CASE
    'STATE RECOVERY REQUIRED', // spaces
    'STATE-RECOVERY-REQUIRED', // dashes
    'x'.repeat(200), // over-long
    '', // empty
    42, // non-string
    { code: 'STATE_RECOVERY_REQUIRED' }, // non-string object
  ];
  for (const code of unsafeCodes) {
    const error = new Error('boom');
    error.code = code;
    const result = toolErrorResult(error);
    assert.equal(
      result.structuredContent.code,
      ERROR_CODES.INTERNAL,
      `unsafe code ${JSON.stringify(code)} must fall back to INTERNAL_ERROR`,
    );
  }

  // A plain uncoded error still maps to INTERNAL_ERROR.
  const plain = toolErrorResult(new Error('unexpected'));
  assert.equal(plain.structuredContent.code, ERROR_CODES.INTERNAL);
  assert.equal(plain.structuredContent.category, 'tool');
});

test('LOT2-3 toolErrorResult does not leak unsafe collection/causeCode metadata', () => {
  const error = new StateStoreError('boom', STATE_STORE_ERROR_CODES.RECOVERY_REQUIRED, {
    collection: '/home/ben/.hermes/state/recordings.json', // path-like collection must not leak
    recoveryRequired: true,
    causeCode: '../../secret', // unsafe causeCode must not leak
  });
  const result = toolErrorResult(error);
  assert.equal(result.structuredContent.code, 'STATE_RECOVERY_REQUIRED');
  assert.equal(result.structuredContent.collection, undefined, 'path-like collection is not echoed');
  assert.equal(result.structuredContent.causeCode, undefined, 'unsafe causeCode is not echoed');
  assert.equal(result.structuredContent.recoveryRequired, true, 'boolean recoveryRequired is still safe');
  assert.ok(!JSON.stringify(result).includes('/home/ben'), 'no absolute path leaks into the result');
});

test('LOT2-3 sanitizeToolError retains code/collection/causeCode/recoveryRequired without leaking paths', () => {
  const SECRET_PATH = '/home/ben/private/payroll-canary.pdf';
  const error = new StateStoreError(`State collection "recordings" could not be written: ${SECRET_PATH}`, STATE_STORE_ERROR_CODES.RECOVERY_REQUIRED, {
    collection: 'recordings',
    recoveryRequired: true,
    causeCode: STATE_STORE_ERROR_CODES.WRITE_FAILED,
  });

  const sanitized = sanitizeToolError(error);
  assert.notEqual(sanitized, error, 'a message containing a path is rewritten');
  assert.equal(sanitized.code, 'STATE_RECOVERY_REQUIRED', 'code retained');
  assert.equal(sanitized.collection, 'recordings', 'collection retained');
  assert.equal(sanitized.causeCode, 'STATE_WRITE_FAILED', 'causeCode retained');
  assert.equal(sanitized.recoveryRequired, true, 'recoveryRequired retained');
  assert.ok(!sanitized.message.includes('payroll-canary'), 'message path canary scrubbed');
  assert.ok(!sanitized.message.includes('/home/ben'), 'message absolute path scrubbed');

  // The retained fields then survive the full sanitize -> toolErrorResult path.
  const result = toolErrorResult(sanitized);
  assert.equal(result.structuredContent.code, 'STATE_RECOVERY_REQUIRED');
  assert.equal(result.structuredContent.collection, 'recordings');
  assert.equal(result.structuredContent.causeCode, 'STATE_WRITE_FAILED');
  assert.equal(result.structuredContent.recoveryRequired, true);
  assert.ok(!JSON.stringify(result).includes('/home/ben'), 'no path leaks through the combined path');
});

test('LOT2-3 sanitizeToolError remains a no-op identity for safe coded errors', () => {
  const safe = new StateStoreError('State collection "jobs" is unavailable.', STATE_STORE_ERROR_CODES.RECOVERY_REQUIRED, {
    collection: 'jobs',
    recoveryRequired: true,
    causeCode: STATE_STORE_ERROR_CODES.READ_FAILED,
  });
  assert.equal(sanitizeToolError(safe), safe, 'safe errors keep object identity');
});

// ---------------------------------------------------------------------------
// Follow-up review: recording preflight refinements.
//   Issue 1: only scheduler + recording replay/suppress kinds skip the health
//     preflight (their outer manager already checks/latches). Direct calls and
//     direct browser_workflow steps (kind:'workflow', NOT suppressed) must
//     reject before broker when the recorder is degraded.
//   Issue 2: do not map every !health.ok to STATE_STORE_ERROR / an explicit-
//     recovery message. Use the harmonized additive health fields
//     (recovery_required, restart_required, restore_error.code): corruption /
//     quarantine preserves the safe specific code + recoveryRequired:true;
//     persistent transient I/O (recovery_required:false, restart_required:true)
//     throws an accurate code with recoveryRequired:false + transient:true and
//     a fixed restart/retry message — never destructive-recovery instructions.
// ---------------------------------------------------------------------------

test('LOT2-4 direct browser_workflow step rejects BEFORE broker when recorder is degraded (zero broker calls)', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-lot2-workflow-preflight-' });
  const recorder = fakeRecorder();
  recorder.latch(); // degraded recorder (quarantine shape: recovery_required:true)
  const broker = fakeBrokerWithTabs();
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false, recorder })));

  // browser_workflow dispatches steps with kind:'workflow', which is NOT wrapped
  // in recorder.suppress()/replay() — so the recordable preflight must apply.
  const result = await tools.get('browser_workflow').handler({
    tab_id: 1,
    steps: [{ action: 'browser_click', params: { ref: 'e1' } }],
  });

  assert.equal(
    brokerCalls(broker, 'browser.click').length,
    0,
    'a degraded recorder must reject a direct workflow step BEFORE broker.request (no side effect to retry)',
  );
  assert.equal(result.ok, false, 'the workflow reports the step failure');
  assert.equal(result.results[0].ok, false);
  assert.match(String(result.results[0].error ?? result.error ?? ''), /recovery|restart|state|quarantined/i);
});

test('LOT2-4 scheduler-kind steps still skip the health preflight (outer manager guards)', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-lot2-scheduler-skip-' });
  // recordThrows:false simulates recorder.suppress(): record() is a no-op
  // mid-run even while latched, so this isolates the preflight skip behavior.
  const recorder = fakeRecorder({ recordThrows: false });
  recorder.latch();
  const broker = fakeBrokerWithTabs();
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false, recorder })));

  // A scheduler-dispatched step carries kind:'scheduler'; recorder.suppress()
  // (the outer manager) already guards disposed/latched state before any step.
  const result = await tools.get('browser_click').handler({ tab_id: 1, ref: 'e1' }, { kind: 'scheduler' });
  assert.equal(result.ok, true, 'scheduler-kind step proceeds because the outer manager guards it');
  assert.equal(brokerCalls(broker, 'browser.click').length, 1, 'preflight was skipped, so the broker was reached');
});

test('LOT2-4 recording-replay-kind steps still skip the health preflight (outer manager guards)', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-lot2-replay-skip-' });
  const recorder = fakeRecorder({ recordThrows: false });
  recorder.latch();
  const broker = fakeBrokerWithTabs();
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false, recorder })));

  // recorder.replay() calls assertMutable() before running any step, so the
  // outer manager already guards; the preflight is skipped for kind:'recording'.
  const result = await tools.get('browser_click').handler({ tab_id: 1, ref: 'e1' }, { kind: 'recording' });
  assert.equal(result.ok, true, 'recording-replay-kind step proceeds because the outer manager guards it');
  assert.equal(brokerCalls(broker, 'browser.click').length, 1, 'preflight was skipped, so the broker was reached');
});

test('LOT2-5 corruption/quarantine health uses top-level STATE_RECOVERY_REQUIRED with the root cause as additive causeCode', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-lot2-corrupt-preflight-' });
  const recorder = fakeRecorder();
  recorder.healthOverride = {
    ok: false,
    recovery_required: true,
    restart_required: true,
    restore_error: { code: 'STATE_DECRYPT_FAILED', message: 'decrypt failed' },
  };
  const broker = fakeBrokerWithTabs();
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false, recorder })));

  let caught;
  try {
    await tools.get('browser_click').handler({ tab_id: 1, ref: 'e1' });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, 'a degraded recorder must reject the direct call');
  assert.equal(brokerCalls(broker, 'browser.click').length, 0, 'rejects before broker');

  const result = toolErrorResult(caught);
  assert.equal(result.structuredContent.code, 'STATE_RECOVERY_REQUIRED', 'top-level code matches the manager/state-store recoveryRequiredError pattern (no preflight/manager discrepancy)');
  assert.equal(result.structuredContent.causeCode, 'STATE_DECRYPT_FAILED', 'root cause preserved as a validated additive causeCode');
  assert.equal(result.structuredContent.recoveryRequired, true, 'proven corruption requires recovery');
  assert.equal(result.structuredContent.transient, undefined, 'corruption is not marked transient');
});

test('LOT2-5 persistent transient I/O health throws an accurate code with recoveryRequired:false, transient:true, and a retry/restart message', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-lot2-transient-preflight-' });
  const recorder = fakeRecorder();
  recorder.healthOverride = {
    ok: false,
    recovery_required: false,
    restart_required: true,
    restore_error: { code: 'STATE_READ_FAILED', message: 'read failed' },
  };
  const broker = fakeBrokerWithTabs();
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false, recorder })));

  let caught;
  try {
    await tools.get('browser_click').handler({ tab_id: 1, ref: 'e1' });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, 'a degraded recorder must reject the direct call');
  assert.equal(brokerCalls(broker, 'browser.click').length, 0, 'rejects before broker');

  const result = toolErrorResult(caught);
  assert.equal(result.structuredContent.code, 'STATE_READ_FAILED', 'accurate transient code');
  assert.equal(result.structuredContent.recoveryRequired, false, 'transient I/O does NOT require destructive recovery');
  assert.equal(result.structuredContent.transient, true, 'transient metadata preserved additively');
  assert.equal(result.structuredContent.causeCode, undefined, 'transient top-level code IS the root cause (no separate causeCode)');
  assert.match(result.structuredContent.message, /retry|restart/i, 'fixed restart/retry message');
  assert.doesNotMatch(
    result.structuredContent.message,
    /explicit recovery|acceptDataLoss|permanent data loss|destructive/i,
    'never instructs destructive recovery for a transient I/O failure',
  );
});

test('LOT2-5 sanitizeToolError retains transient/recoveryRequired metadata while scrubbing paths', () => {
  const SECRET_PATH = '/home/ben/private/state-canary.json';
  const error = new Error(`Recorder state blocked by transient I/O at ${SECRET_PATH}`);
  error.code = 'STATE_READ_FAILED';
  error.category = 'state';
  error.recoveryRequired = false;
  error.transient = true;

  const sanitized = sanitizeToolError(error);
  assert.notEqual(sanitized, error, 'a message containing a path is rewritten');
  assert.equal(sanitized.code, 'STATE_READ_FAILED', 'code retained');
  assert.equal(sanitized.recoveryRequired, false, 'recoveryRequired retained');
  assert.equal(sanitized.transient, true, 'transient retained through sanitization');
  assert.ok(!sanitized.message.includes('state-canary'), 'path canary scrubbed');
  assert.ok(!sanitized.message.includes('/home/ben'), 'absolute path scrubbed');

  const result = toolErrorResult(sanitized);
  assert.equal(result.structuredContent.code, 'STATE_READ_FAILED');
  assert.equal(result.structuredContent.recoveryRequired, false);
  assert.equal(result.structuredContent.transient, true, 'transient survives the full sanitize -> toolErrorResult path');
  assert.ok(!JSON.stringify(result).includes('/home/ben'), 'no path leaks through the combined path');
});

test('LOT2-5 toolErrorResult ToolError branch preserves recoveryRequired/transient additively', () => {
  const error = toolError('STATE_READ_FAILED', 'Recorder state is blocked by a transient store I/O error; retry or restart.', {
    category: 'state',
    recoveryRequired: false,
    transient: true,
  });
  const result = toolErrorResult(error);
  assert.equal(result.structuredContent.code, 'STATE_READ_FAILED');
  assert.equal(result.structuredContent.category, 'state');
  assert.equal(result.structuredContent.recoveryRequired, false, 'ToolError recoveryRequired hoisted additively');
  assert.equal(result.structuredContent.transient, true, 'ToolError transient hoisted additively');
});

test('LOT2-5 preflight honors the REAL recorder harmonized health shape (top-level STATE_RECOVERY_REQUIRED + root-cause causeCode, zero broker calls)', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-lot2-real-health-' });
  // Corrupt the recordings collection so the real recorder latches on restore
  // with a proven-corruption (non-transient) harmonized health shape.
  const seedStore = createStateStore({ dir: iso.stateDir, env: iso.env });
  try {
    await seedStore.ready;
    await seedStore.recordings.write([{ id: 'rec_1', tab_id: 1, name: 'seed', steps: [], startedAt: 1, stoppedAt: 2 }]);
  } finally {
    await seedStore.close();
  }
  await writeFile(path.join(iso.stateDir, 'recordings.json'), '{not-json CANARY', 'utf8');
  const broker = fakeBrokerWithTabs();
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));

  // The real recorder reports the harmonized corruption health shape.
  const status = await tools.get('browser_status').handler();
  assert.equal(status.consumers.recorder.ok, false, 'real recorder is degraded');
  assert.equal(status.consumers.recorder.recovery_required, true, 'malformed JSON is proven corruption, not transient');

  let caught;
  try {
    await tools.get('browser_click').handler({ tab_id: 1, ref: 'e1' });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, 'the real latched recorder must reject the direct call');
  assert.equal(brokerCalls(broker, 'browser.click').length, 0, 'rejects before broker');

  const result = toolErrorResult(caught);
  assert.equal(result.structuredContent.code, 'STATE_RECOVERY_REQUIRED', 'top-level code matches the manager mutation code (discrepancy removed)');
  assert.equal(result.structuredContent.causeCode, 'STATE_MALFORMED_JSON', 'real root cause preserved as additive causeCode');
  assert.equal(result.structuredContent.recoveryRequired, true, 'corruption maps to recoveryRequired:true');
  assert.equal(result.structuredContent.transient, undefined, 'corruption is not transient');
});

// ---------------------------------------------------------------------------
// Final error-contract follow-up: ToolError/toolErrorResult must carry safe
// causeCode/collection metadata in BOTH branches (top-level code PLUS root
// cause); unsafe values remain dropped.
// ---------------------------------------------------------------------------

test('LOT2-6 toolErrorResult ToolError branch carries safe causeCode/collection additively (top-level code PLUS root cause)', () => {
  const error = toolError('STATE_RECOVERY_REQUIRED', 'Recorder state requires explicit recovery before recordable actions can run.', {
    category: 'state',
    recoveryRequired: true,
    causeCode: 'STATE_MALFORMED_JSON',
    collection: 'recordings',
  });
  const result = toolErrorResult(error);
  assert.equal(result.structuredContent.code, 'STATE_RECOVERY_REQUIRED', 'top-level code');
  assert.equal(result.structuredContent.causeCode, 'STATE_MALFORMED_JSON', 'root cause preserved as additive causeCode in the ToolError branch');
  assert.equal(result.structuredContent.collection, 'recordings', 'collection preserved in the ToolError branch');
  assert.equal(result.structuredContent.recoveryRequired, true);
});

test('LOT2-6 toolErrorResult drops unsafe causeCode/collection in BOTH branches', () => {
  // ToolError branch: unsafe values are stored but must be dropped at the gate.
  const toolErr = toolError('STATE_RECOVERY_REQUIRED', 'boom', {
    category: 'state',
    causeCode: '../../etc/passwd',
    collection: '/home/ben/.hermes/secret',
  });
  const toolResult = toolErrorResult(toolErr);
  assert.equal(toolResult.structuredContent.code, 'STATE_RECOVERY_REQUIRED');
  assert.equal(toolResult.structuredContent.causeCode, undefined, 'unsafe ToolError causeCode dropped');
  assert.equal(toolResult.structuredContent.collection, undefined, 'unsafe ToolError collection dropped');
  assert.ok(!JSON.stringify(toolResult).includes('/home/ben'), 'no path leaks via ToolError branch');

  // Plain branch: same guarantee.
  const plainErr = new Error('boom');
  plainErr.code = 'STATE_RECOVERY_REQUIRED';
  plainErr.category = 'state';
  plainErr.causeCode = '../../etc/passwd';
  plainErr.collection = '/home/ben/.hermes/secret';
  const plainResult = toolErrorResult(plainErr);
  assert.equal(plainResult.structuredContent.code, 'STATE_RECOVERY_REQUIRED');
  assert.equal(plainResult.structuredContent.causeCode, undefined, 'unsafe plain causeCode dropped');
  assert.equal(plainResult.structuredContent.collection, undefined, 'unsafe plain collection dropped');
  assert.ok(!JSON.stringify(plainResult).includes('/home/ben'), 'no path leaks via plain branch');
});
