import assert from 'node:assert/strict';
import test from 'node:test';
import { createLaunchToolDefinitions } from '../src/launch-tools.mjs';
import { createReaToolDefinitions } from '../src/rea-tools.mjs';
import { createAuditLogToolDefinitions } from '../src/audit-log-tools.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

const browserAction = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

// ---------------------------------------------------------------------------
// browser_launch
// ---------------------------------------------------------------------------

function launchFixture(overrides = {}) {
  const launcherCalls = [];
  const stopCalls = [];
  const cancelCalls = [];
  const launcher = {
    startError: null,
    stopResult: { running: false, stopped: true },
    async start(args) { launcherCalls.push({ m: 'start', args }); if (this.startError) throw this.startError; return { ok: true, started: true }; },
    async stop() { launcherCalls.push({ m: 'stop' }); return this.stopResult; },
    status() { launcherCalls.push({ m: 'status' }); return { running: false, stopped: true }; },
  };
  const settings = overrides.settings ?? { launcher };
  const stopManagedLauncher = async () => {
    stopCalls.push({});
    if (overrides.stopError) throw overrides.stopError;
    return overrides.stopResult ?? { running: false, stopped: true };
  };
  const launcherCancellationWithStopState = (error, stopResult) => {
    cancelCalls.push({ error, stopResult });
    return Object.assign(new Error(`wrapped:${error.message}`), { sentinel: true });
  };
  const definitions = createLaunchToolDefinitions({ settings, stopManagedLauncher, launcherCancellationWithStopState, browserAction });
  const def = new Map(definitions).get('browser_launch');
  return { launcherCalls, stopCalls, cancelCalls, launcher, settings, def, definitions };
}

test('MAIN-01 launch slice preserves factory validation, schema, and handler branches', async () => {
  assert.throws(() => createLaunchToolDefinitions({}), /settings is required/);
  assert.throws(() => createLaunchToolDefinitions({ settings: {} }), /stopManagedLauncher is required/);
  assert.throws(() => createLaunchToolDefinitions({ settings: {}, stopManagedLauncher: async () => ({}) }), /launcherCancellationWithStopState is required/);
  assert.throws(
    () => createLaunchToolDefinitions({ settings: {}, stopManagedLauncher: async () => ({}), launcherCancellationWithStopState: () => ({}) }),
    /browserAction is required/,
  );

  const { def, definitions } = launchFixture();
  assert.deepEqual(definitions.map(([name]) => name), ['browser_launch']);
  assert.equal(expectedTools.indexOf('browser_launch'), 100);
  assert.equal(def.annotations, browserAction, 'annotations identity');
  const schema = def.inputSchema;
  assert.equal(schema.safeParse({}).success, true, 'all fields optional/defaulted');
  assert.equal(schema.safeParse({ action: 'bogus' }).success, false, 'action enum');
  assert.equal(schema.safeParse({ debug_port: 0 }).success, false, 'debug_port min 1');
  assert.equal(schema.safeParse({ debug_port: 65536 }).success, false, 'debug_port max 65535');
  assert.equal(schema.safeParse({ timeout_ms: 99 }).success, false, 'timeout_ms min 100');
  assert.equal(schema.safeParse({ timeout_ms: 60001 }).success, false, 'timeout_ms max 60000');

  // No launcher configured.
  {
    const { def: noLauncherDef } = launchFixture({ settings: { launcher: null } });
    await assert.rejects(() => noLauncherDef.handler({ action: 'status' }), /Browser launcher is unavailable in this server context\./);
  }
  // Status passthrough.
  {
    const { def: d, launcherCalls } = launchFixture();
    const result = await d.handler({ action: 'status' });
    assert.deepEqual(result, { running: false, stopped: true });
    assert.deepEqual(launcherCalls.map((c) => c.m), ['status']);
  }
  // Start maps args to launcher.start (confirm is NOT forwarded; raw args keep
  // undefined fields because direct calls receive no zod defaults).
  {
    const { def: d, launcherCalls } = launchFixture();
    const context = { signal: new AbortController().signal };
    const result = await d.handler(
      { action: 'start', profile: '/tmp/p', headless: false, url: 'https://x.test', debug_port: 1234, timeout_ms: 5000, pair: false, confirm: true },
      context,
    );
    assert.deepEqual(result, { ok: true, started: true });
    assert.deepEqual(launcherCalls[0], {
      m: 'start',
      args: { profile: '/tmp/p', headless: false, url: 'https://x.test', debugPort: 1234, timeoutMs: 5000, pair: false, signal: context.signal },
    });
  }
  {
    const { def: d, launcherCalls } = launchFixture();
    await d.handler({ action: 'start', confirm: true });
    assert.deepEqual(launcherCalls[0].args, {
      profile: undefined,
      headless: undefined,
      url: undefined,
      debugPort: undefined,
      timeoutMs: undefined,
      pair: undefined,
      signal: null,
    }, 'raw args keep undefined fields; signal defaults to null');
  }
  // Stop passthrough of the stopManagedLauncher result.
  {
    const { def: d, stopCalls } = launchFixture({ stopResult: { running: true, stopped: false, stillRunning: true } });
    const result = await d.handler({ action: 'stop', confirm: true });
    assert.deepEqual(result, { running: true, stopped: false, stillRunning: true });
    assert.equal(stopCalls.length, 1);
  }
  // Start rejection, cancellation-shaped, clean stop -> original error rethrown
  // after joining the explicit stop.
  {
    const original = Object.assign(new Error('launch aborted'), { name: 'AbortError' });
    const { def: d, launcher, stopCalls } = launchFixture();
    launcher.startError = original;
    await assert.rejects(() => d.handler({ action: 'start', confirm: true }), (error) => error === original);
    assert.equal(stopCalls.length, 1, 'the explicit stop is joined before rethrowing');
  }
  // Start rejection, cancellation-shaped, dirty stop -> launcherCancellationWithStopState.
  {
    const original = Object.assign(new Error('launch aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
    const { def: d, launcher, cancelCalls } = launchFixture({ stopResult: { running: true, stopped: false } });
    launcher.startError = original;
    await assert.rejects(
      () => d.handler({ action: 'start', confirm: true }),
      (error) => error?.sentinel === true && /wrapped:launch aborted/.test(error.message),
    );
    assert.equal(cancelCalls.length, 1);
    assert.equal(cancelCalls[0].error, original);
    assert.deepEqual(cancelCalls[0].stopResult, { running: true, stopped: false });
  }
  // Start rejection, cancellation-shaped, stop itself throws -> status-derived stop state.
  {
    const original = Object.assign(new Error('launch aborted'), { name: 'AbortError' });
    const { def: d, launcher, cancelCalls } = launchFixture({ stopError: new Error('stop failed') });
    launcher.startError = original;
    launcher.status = () => ({ running: true });
    await assert.rejects(() => d.handler({ action: 'start', confirm: true }), (error) => error?.sentinel === true);
    assert.deepEqual(cancelCalls[0].stopResult, { running: true, stopped: false, stillRunning: true });
  }
  // Non-cancellation rejection -> rethrown immediately without joining a stop.
  {
    const original = new Error('boom generic');
    const { def: d, launcher, stopCalls, cancelCalls } = launchFixture();
    launcher.startError = original;
    await assert.rejects(() => d.handler({ action: 'start', confirm: true }), (error) => error === original);
    assert.equal(stopCalls.length, 0);
    assert.equal(cancelCalls.length, 0);
  }
});

// ---------------------------------------------------------------------------
// browser_rea
// ---------------------------------------------------------------------------

function reaFixture(overrides = {}) {
  const calls = [];
  const rea = {
    error: null,
    async index(args, opts) { calls.push({ m: 'index', args, opts }); if (this.error) throw this.error; return { ok: true, action: 'index' }; },
    async plan(args, opts) { calls.push({ m: 'plan', args, opts }); if (this.error) throw this.error; return { ok: true, action: 'plan' }; },
    async run(args, opts) { calls.push({ m: 'run', args, opts }); if (this.error) throw this.error; return { ok: true, action: 'run' }; },
    async report(args, opts) { calls.push({ m: 'report', args, opts }); if (this.error) throw this.error; return { ok: true, action: 'report' }; },
  };
  const definitions = createReaToolDefinitions({ rea: overrides.rea ?? rea, browserAction });
  const def = new Map(definitions).get('browser_rea');
  return { calls, rea, def, definitions };
}

test('MAIN-01 rea slice preserves factory validation, schema, handler mapping, and error translation', async () => {
  assert.throws(() => createReaToolDefinitions({}), /rea is required/);
  assert.throws(() => createReaToolDefinitions({ rea: {} }), /rea\.index is required/);
  assert.throws(() => createReaToolDefinitions({ rea: { index: async () => ({}) } }), /rea\.plan is required/);
  assert.throws(() => createReaToolDefinitions({ rea: { index: async () => ({}), plan: async () => ({}) } }), /rea\.run is required/);
  assert.throws(
    () => createReaToolDefinitions({ rea: { index: async () => ({}), plan: async () => ({}), run: async () => ({}) } }),
    /rea\.report is required/,
  );
  assert.throws(
    () => createReaToolDefinitions({ rea: { index: async () => ({}), plan: async () => ({}), run: async () => ({}), report: async () => ({}) } }),
    /browserAction is required/,
  );

  const { def, definitions } = reaFixture();
  assert.deepEqual(definitions.map(([name]) => name), ['browser_rea']);
  assert.equal(expectedTools.indexOf('browser_rea'), 105);
  assert.equal(def.annotations, browserAction);
  const schema = def.inputSchema;
  assert.equal(schema.action.safeParse('bogus').success, false);
  assert.equal(schema.action.safeParse('index').success, true);
  assert.equal(schema.confirm.safeParse(true).success, true);
  assert.equal(schema.confirm.safeParse(false).success, false, 'confirm is z.literal(true)');
  assert.equal(schema.capture_dir.safeParse('').success, false, 'capture_dir min 1');
  assert.equal(schema.capture_dir.safeParse('x'.repeat(4001)).success, false, 'capture_dir max 4000');

  // Default action is index; missing capture_dir is a handler-level error.
  {
    const { def: d, calls } = reaFixture();
    await assert.rejects(() => d.handler({}), /browser_rea index requires capture_dir\./);
    assert.equal(calls.length, 0);
  }
  // Handler-level run confirmation gate (direct call, no outer wrapper).
  {
    const { def: d, calls } = reaFixture();
    await assert.rejects(
      () => d.handler({ action: 'run', capture_dir: '/tmp/cap' }),
      (error) => error?.code === 'CONFIRM_REQUIRED' && /browser_rea run executes the pinned local REA CLI and requires confirm: true\./.test(error.message),
    );
    assert.equal(calls.length, 0);
  }
  // run maps args and adds confirm; index/plan do not add confirm.
  {
    const { def: d, calls } = reaFixture();
    const context = { signal: new AbortController().signal };
    const result = await d.handler({ action: 'run', capture_dir: '/tmp/cap', confirm: true }, context);
    assert.deepEqual(result, { ok: true, action: 'run' });
    assert.deepEqual(calls[0], {
      m: 'run',
      args: { capture_dir: '/tmp/cap', out: undefined, out_dir: undefined, force: false, confirm: true },
      opts: { signal: context.signal },
    });
  }
  {
    const { def: d, calls } = reaFixture();
    await d.handler({ action: 'index', capture_dir: '/tmp/cap', confirm: true });
    assert.deepEqual(calls[0], {
      m: 'index',
      args: { capture_dir: '/tmp/cap', out: undefined, out_dir: undefined, force: false },
      opts: { signal: null },
    });
    assert.equal('confirm' in calls[0].args, false, 'index does not add confirm');
  }
  {
    const { def: d, calls } = reaFixture();
    await d.handler({ action: 'plan', capture_dir: '/tmp/cap', confirm: true });
    assert.equal(calls[0].m, 'plan');
    assert.equal('confirm' in calls[0].args, false);
  }
  // report: rea_dir required; raw concatenation preserves .. segments.
  {
    const { def: d, calls } = reaFixture();
    await assert.rejects(() => d.handler({ action: 'report', confirm: true }), /browser_rea report requires rea_dir or capture_dir\./);
    await d.handler({ action: 'report', capture_dir: '/tmp/cap/../cap2', confirm: true });
    assert.deepEqual(calls[0], {
      m: 'report',
      args: { rea_dir: '/tmp/cap/../cap2/rea', out: undefined },
      opts: { signal: null },
    });
  }
  {
    const { def: d, calls } = reaFixture();
    await d.handler({ action: 'report', rea_dir: '/tmp/explicit', out: '/tmp/out', confirm: true });
    assert.deepEqual(calls[0].args, { rea_dir: '/tmp/explicit', out: '/tmp/out' });
  }
  // Unknown action.
  {
    const { def: d } = reaFixture();
    await assert.rejects(() => d.handler({ action: 'bogus', confirm: true }), /browser_rea action must be index, plan, run, or report\./);
  }
  // Structured error translation.
  {
    const { def: d, rea } = reaFixture();
    rea.error = Object.assign(new Error('node too old'), {
      code: 'REA_NODE_UNSUPPORTED', nodeVersion: '20.0.0', requiredNode: '^22', reaVersion: '7.2.0', reaError: 'detail',
    });
    await assert.rejects(
      () => d.handler({ action: 'index', capture_dir: '/tmp/cap', confirm: true }),
      (error) => error?.code === 'REA_NODE_UNSUPPORTED'
        && error.message === 'node too old'
        && JSON.stringify(error.details) === JSON.stringify({ nodeVersion: '20.0.0', requiredNode: '^22', reaVersion: '7.2.0', reaError: 'detail' }),
    );
  }
  {
    const { def: d, rea } = reaFixture();
    rea.error = Object.assign(new Error('deps missing'), {
      code: 'REA_DEPENDENCIES_MISSING',
      reason: 'lockfile', packageName: 'rea-agents', packageVersion: '7.2.0', reaVersion: '7.2.0', remediation: 'run installer',
      reaError: { reason: 'nested-reason', message: 'nested-msg', extra: 'dropped' },
    });
    await assert.rejects(
      () => d.handler({ action: 'index', capture_dir: '/tmp/cap', confirm: true }),
      (error) => {
        if (error?.code !== 'REA_DEPENDENCIES_MISSING') return false;
        const details = error.details;
        return details.reason === 'lockfile'
          && details.packageName === 'rea-agents'
          && details.remediation === 'run installer'
          && details.reaError?.code === 'REA_DEPENDENCIES_MISSING'
          && details.reaError?.message === 'nested-msg'
          && details.reaError?.reason === 'lockfile'
          && !('extra' in details.reaError)
          && !('extra' in details);
      },
    );
  }
  // Non-object reaError (review-23 closure): the nested allowlist falls back
  // to top-level fields, the nested message falls back to the top-level
  // message, and the EXACT details shape is asserted — including absent keys
  // (top-level extras like `extra` must never leak into details/reaError).
  {
    const { def: d, rea } = reaFixture();
    rea.error = Object.assign(new Error('deps missing'), {
      code: 'REA_DEPENDENCIES_MISSING', reason: 'top-reason', reaError: 'not-an-object', extra: 'dropped-top-level',
    });
    const error = await d.handler({ action: 'index', capture_dir: '/tmp/cap', confirm: true }).then(() => null, (e) => e);
    assert.equal(error?.code, 'REA_DEPENDENCIES_MISSING');
    assert.equal(error.message, 'deps missing');
    assert.deepEqual(error.details, {
      reason: 'top-reason',
      packageName: undefined,
      packageVersion: undefined,
      reaVersion: undefined,
      remediation: undefined,
      reaError: {
        code: 'REA_DEPENDENCIES_MISSING',
        message: 'deps missing',
        reason: 'top-reason',
        packageName: undefined,
        packageVersion: undefined,
        reaVersion: undefined,
        remediation: undefined,
      },
    });
  }
  // Plain errors are rethrown unchanged.
  {
    const { def: d, rea } = reaFixture();
    const original = new Error('plain failure');
    rea.error = original;
    await assert.rejects(() => d.handler({ action: 'index', capture_dir: '/tmp/cap', confirm: true }), (error) => error === original);
  }
});

// ---------------------------------------------------------------------------
// browser_audit_log
// ---------------------------------------------------------------------------

function auditFixture() {
  const calls = [];
  const audit = {
    status: () => { calls.push({ m: 'status' }); return { enabled: true, sentinel: 'status' }; },
    list: (args) => { calls.push({ m: 'list', args }); return { entries: [], sentinel: 'list' }; },
    verify: () => { calls.push({ m: 'verify' }); return { ok: true, sentinel: 'verify' }; },
    rotate: () => { calls.push({ m: 'rotate' }); return { rotated: true, sentinel: 'rotate' }; },
    export: (args) => { calls.push({ m: 'export', args }); return { jsonl: '', sentinel: 'export' }; },
    stream: (args) => { calls.push({ m: 'stream', args }); return { jsonl: '', sentinel: 'stream' }; },
  };
  const definitions = createAuditLogToolDefinitions({ audit, browserAction });
  const def = new Map(definitions).get('browser_audit_log');
  return { calls, audit, def, definitions };
}

test('MAIN-01 audit_log slice preserves factory validation, schema, and action mapping', async () => {
  assert.throws(() => createAuditLogToolDefinitions({}), /audit is required/);
  assert.throws(() => createAuditLogToolDefinitions({ audit: {} }), /audit\.status is required/);
  assert.throws(() => createAuditLogToolDefinitions({ audit: { status: () => ({}) } }), /audit\.list is required/);
  assert.throws(() => createAuditLogToolDefinitions({ audit: { status: () => ({}), list: () => ({}) } }), /audit\.verify is required/);
  assert.throws(() => createAuditLogToolDefinitions({ audit: { status: () => ({}), list: () => ({}), verify: () => ({}) } }), /audit\.rotate is required/);
  assert.throws(() => createAuditLogToolDefinitions({ audit: { status: () => ({}), list: () => ({}), verify: () => ({}), rotate: () => ({}) } }), /audit\.export is required/);
  assert.throws(
    () => createAuditLogToolDefinitions({ audit: { status: () => ({}), list: () => ({}), verify: () => ({}), rotate: () => ({}), export: () => ({}) } }),
    /audit\.stream is required/,
  );
  assert.throws(
    () => createAuditLogToolDefinitions({ audit: { status: () => ({}), list: () => ({}), verify: () => ({}), rotate: () => ({}), export: () => ({}), stream: () => ({}) } }),
    /browserAction is required/,
  );

  const { def, definitions } = auditFixture();
  assert.deepEqual(definitions.map(([name]) => name), ['browser_audit_log']);
  assert.equal(expectedTools.indexOf('browser_audit_log'), 106);
  assert.equal(def.annotations, browserAction);
  const schema = def.inputSchema;
  assert.equal(schema.action.safeParse('bogus').success, false);
  for (const action of ['status', 'list', 'export', 'stream', 'rotate', 'verify']) {
    assert.equal(schema.action.safeParse(action).success, true, `action ${action}`);
  }
  assert.equal(schema.limit.safeParse(0).success, false, 'limit min 1');
  assert.equal(schema.limit.safeParse(1001).success, false, 'limit max 1000');
  assert.equal(schema.offset.safeParse(-1).success, false, 'offset min 0');

  // Default action is status; destructuring defaults apply (limit 100, offset 0).
  {
    const { def: d, calls } = auditFixture();
    const result = await d.handler({});
    assert.deepEqual(result, { enabled: true, sentinel: 'status' });
    assert.deepEqual(calls, [{ m: 'status' }]);
  }
  {
    const { def: d, calls } = auditFixture();
    await d.handler({ action: 'list' });
    assert.deepEqual(calls[0], { m: 'list', args: { limit: 100, offset: 0 } });
  }
  {
    const { def: d, calls } = auditFixture();
    await d.handler({ action: 'list', limit: 5, offset: 2 });
    assert.deepEqual(calls[0], { m: 'list', args: { limit: 5, offset: 2 } });
  }
  // An unknown action falls through to list (characterized pre-existing behavior).
  {
    const { def: d, calls } = auditFixture();
    const result = await d.handler({ action: 'bogus' });
    assert.deepEqual(result, { entries: [], sentinel: 'list' });
    assert.deepEqual(calls[0], { m: 'list', args: { limit: 100, offset: 0 } });
  }
  // verify/rotate/export/stream mapping; export passes only limit.
  {
    const { def: d, calls } = auditFixture();
    await d.handler({ action: 'verify' });
    await d.handler({ action: 'rotate', confirm: true });
    await d.handler({ action: 'export', limit: 5, offset: 9 });
    await d.handler({ action: 'stream', limit: 5, offset: 3 });
    assert.deepEqual(calls, [
      { m: 'verify' },
      { m: 'rotate' },
      { m: 'export', args: { limit: 5 } },
      { m: 'stream', args: { limit: 5, offset: 3 } },
    ]);
  }
});

// ---------------------------------------------------------------------------
// Composition through createBrowserTools (outermost SEC-13 wrapper included)
// ---------------------------------------------------------------------------

test('MAIN-01 control-plane composition preserves 107 slots, positions, wrapper gates, and dispatch', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-main01-controlplane-' });
  const launcherCalls = [];
  const reaCalls = [];
  const fakeLauncher = {
    async start(args) { launcherCalls.push({ m: 'start', args }); return { ok: true, started: true }; },
    async stop() { launcherCalls.push({ m: 'stop' }); return { running: false, stopped: true }; },
    status() { launcherCalls.push({ m: 'status' }); return { running: false, stopped: true }; },
  };
  const fakeRea = {
    async index(args, opts) { reaCalls.push({ m: 'index', args, opts }); return { ok: true, action: 'index' }; },
    async plan(args, opts) { reaCalls.push({ m: 'plan', args, opts }); return { ok: true, action: 'plan' }; },
    async run(args, opts) { reaCalls.push({ m: 'run', args, opts }); return { ok: true, action: 'run' }; },
    async report(args, opts) { reaCalls.push({ m: 'report', args, opts }); return { ok: true, action: 'report' }; },
  };
  const broker = { status: () => ({ connected: false, attachedTabs: [] }), request: async () => ({ ok: true }) };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: true, launcher: fakeLauncher, rea: fakeRea })));
  await tools.ready;
  assert.equal(tools.size, 107);
  assert.deepEqual([...tools.keys()], expectedTools);
  assert.deepEqual([...tools.keys()].slice(100, 101), ['browser_launch']);
  assert.deepEqual([...tools.keys()].slice(105, 107), ['browser_rea', 'browser_audit_log']);

  // The outermost SEC-13 wrapper gates real execution of these control-plane
  // actions even for direct composed calls (characterized by probe).
  await assert.rejects(
    tools.get('browser_launch').handler({ action: 'start' }),
    (error) => error?.code === 'CONFIRM_REQUIRED'
      && /browser_launch action start requires confirm: true before real execution; dry_run may be used for a side-effect-free plan\./.test(error.message),
  );
  await assert.rejects(
    tools.get('browser_launch').handler({ action: 'stop' }),
    (error) => error?.code === 'CONFIRM_REQUIRED' && /browser_launch action stop requires confirm: true/.test(error.message),
  );
  await assert.rejects(
    tools.get('browser_rea').handler({ action: 'index', capture_dir: '/tmp/cap' }),
    (error) => error?.code === 'CONFIRM_REQUIRED' && /browser_rea action index requires confirm: true before real execution/.test(error.message),
  );
  await assert.rejects(
    tools.get('browser_audit_log').handler({ action: 'rotate' }),
    (error) => error?.code === 'CONFIRM_REQUIRED' && /browser_audit_log action rotate requires confirm: true before real execution/.test(error.message),
  );
  assert.equal(launcherCalls.length, 0, 'gated calls never reach the launcher');
  assert.equal(reaCalls.length, 0, 'gated calls never reach REA');

  // Confirmed calls reach the fakes through the extracted handlers.
  const started = await tools.get('browser_launch').handler({ action: 'start', confirm: true });
  assert.deepEqual(started, { ok: true, started: true });
  assert.equal(launcherCalls[0].m, 'start');
  const ran = await tools.get('browser_rea').handler({ action: 'run', capture_dir: '/tmp/cap', confirm: true });
  assert.deepEqual(ran, { ok: true, action: 'run' });
  assert.equal(reaCalls[0].m, 'run');
  assert.equal(reaCalls[0].args.confirm, true);

  // Read-only inspection stays ungated and works against the real synthetic audit.
  const status = await tools.get('browser_launch').handler({ action: 'status' });
  assert.deepEqual(status, { running: false, stopped: true });
  const auditStatus = await tools.get('browser_audit_log').handler({});
  assert.equal(auditStatus.enabled, true);
  assert.equal(auditStatus.audit_status, 'enabled');
  const auditList = await tools.get('browser_audit_log').handler({ action: 'list' });
  assert.equal(auditList.limit, 100);
  assert.equal(auditList.offset, 0);
});

// ---------------------------------------------------------------------------
// Review-23 closure: the real stopManagedLauncher normalization stays in
// browser-tools.mjs and the direct factory fixture stubs it, so these
// scenarios drive the genuine closure through composition with synthetic
// launchers (previously source-inspected only).
// ---------------------------------------------------------------------------

test('MAIN-01 launch stop normalization fallback is preserved through real composition', async (t) => {
  const broker = { status: () => ({ connected: false, attachedTabs: [] }), request: async () => ({ ok: true }) };
  const stopWith = async (st, prefix, launcher) => {
    const iso = registerIsolation(st, { prefix });
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false, launcher })));
    await tools.ready;
    return tools.get('browser_launch').handler({ action: 'stop', confirm: true });
  };

  await t.test('non-object stop result falls back to launcher status (running)', async (st) => {
    const result = await stopWith(st, 'hermes-main01-stopnorm-a-', {
      async start() { return { ok: true }; },
      async stop() { return undefined; },
      status() { return { running: true }; },
    });
    assert.deepEqual(result, { running: true, stopped: false, stillRunning: true });
  });

  await t.test('non-object stop result falls back to launcher status (idle)', async (st) => {
    const result = await stopWith(st, 'hermes-main01-stopnorm-b-', {
      async start() { return { ok: true }; },
      async stop() { return undefined; },
      status() { return { running: false }; },
    });
    assert.deepEqual(result, { running: false, stopped: true });
    assert.equal('stillRunning' in result, false);
  });

  await t.test('unknown status stays conservative (stopped:false)', async (st) => {
    const result = await stopWith(st, 'hermes-main01-stopnorm-c-', {
      async start() { return { ok: true }; },
      async stop() { return undefined; },
      status() { throw new Error('status unavailable'); },
    });
    assert.deepEqual(result, { running: false, stopped: false });
  });

  await t.test('array stop result is treated as non-object and falls back', async (st) => {
    const result = await stopWith(st, 'hermes-main01-stopnorm-d-', {
      async start() { return { ok: true }; },
      async stop() { return []; },
      status() { return { running: false }; },
    });
    assert.deepEqual(result, { running: false, stopped: true });
  });

  await t.test('running stop result is normalized and keeps extra keys', async (st) => {
    const result = await stopWith(st, 'hermes-main01-stopnorm-e-', {
      async start() { return { ok: true }; },
      async stop() { return { running: true, stopped: false, extra: 'kept' }; },
      status() { return { running: false }; },
    });
    assert.deepEqual(result, { running: true, stopped: false, extra: 'kept', stillRunning: true });
  });

  await t.test('post-exit cleanup-failure result passes through exactly', async (st) => {
    const result = await stopWith(st, 'hermes-main01-stopnorm-f-', {
      async start() { return { ok: true }; },
      async stop() { return { stopped: false, reason: 'post-exit cleanup failure' }; },
      status() { return { running: true }; },
    });
    assert.deepEqual(result, { stopped: false, reason: 'post-exit cleanup failure' });
    assert.equal('stillRunning' in result, false, 'status().running must not overwrite a proven exit');
  });
});
