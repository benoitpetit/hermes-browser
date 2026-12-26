import assert from 'node:assert/strict';
import test from 'node:test';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createStatusSetupToolDefinitions } from '../src/status-setup-tools.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { createStateStore } from '../src/state-store.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

const browserAction = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const destructiveAction = { ...browserAction, destructiveHint: true };

const STATUS_SETUP_NAMES = ['browser_status', 'browser_setup'];

const PAIRING_RECOVERY = 'If the token is missing, call browser_pair with confirm:true to create it. If it is invalid or the token store is not private, call browser_rotate_token with confirm:true (destructive), restart Hermes/MCP, then call browser_pair with confirm:true.';

function fakeBroker() {
  return {
    agentTabIds: new Set(),
    calls: [],
    status: () => ({ connected: true, attachedTabs: [{ id: 7, attached: true }] }),
    request(method, params) {
      this.calls.push({ method, params });
      return Promise.resolve({ ok: true, echo: method });
    },
  };
}

function statusSetupFixture(overrides = {}) {
  const depCalls = {
    getScheduler: 0, getRecorder: 0, getRecoveryLatch: 0, getRecoverState: 0,
    getPruneArtifactRegistry: 0, sanitized: [], detectExtension: [],
    isTokenConfigured: 0, recover: [], prune: [],
  };
  const schedulerHealth = overrides.schedulerHealth ?? { ok: true, restore_error: null, recovery_required: false, restart_required: false };
  const recorderHealth = overrides.recorderHealth ?? { ok: true, restore_error: null, recovery_required: false, restart_required: false, quarantined_records: 0 };
  const watcherHealth = overrides.watcherHealth ?? { ok: true, restore_error: null, recovery_required: false, restart_required: false, quarantined_records: 0, retention_overflow_records: 0 };
  const stateHealth = overrides.stateHealth ?? { ok: true, status: 'ok', corruptions: [], io_errors: [], legacy_collections: [], recoveries: [] };
  const artifactRaw = overrides.artifactRaw ?? { ok: true, status: 'ok', latched: false };
  const bridgeStatus = overrides.bridgeStatus ?? { connected: true, attachedTabs: [{ id: 7 }] };
  let latchValue = overrides.latchValue ?? null;
  const broker = overrides.broker ?? { status: () => bridgeStatus, request: async () => ({}) };
  const definitions = createStatusSetupToolDefinitions({
    readOnly,
    destructiveAction,
    broker,
    state: overrides.state ?? { health: async () => stateHealth },
    watchers: overrides.watchers ?? { health: async () => watcherHealth },
    artifactRegistry: overrides.artifactRegistry ?? { health: async () => artifactRaw },
    settings: overrides.settings ?? {
      extensionId: 'synthetic-ext-id',
      extensionDir: '/synthetic/extension',
      homeDirectory: '/synthetic/home',
      roots: undefined,
      port: 9999,
    },
    isTokenConfigured: overrides.isTokenConfigured ?? (() => { depCalls.isTokenConfigured += 1; return false; }),
    detectExtension: overrides.detectExtension ?? ((args) => {
      depCalls.detectExtension.push(args);
      return { detected: false, profiles: [], rootsScanned: 0, note: 'stub note' };
    }),
    sanitizedArtifactHealth: overrides.sanitizedArtifactHealth ?? ((health) => {
      depCalls.sanitized.push(health);
      return { sanitized: true, from: health };
    }),
    getScheduler: overrides.getScheduler ?? (() => { depCalls.getScheduler += 1; return { health: async () => schedulerHealth }; }),
    getRecorder: overrides.getRecorder ?? (() => { depCalls.getRecorder += 1; return { health: async () => recorderHealth }; }),
    getRecoveryLatch: overrides.getRecoveryLatch ?? (() => { depCalls.getRecoveryLatch += 1; return latchValue; }),
    getRecoverState: overrides.getRecoverState ?? (() => {
      depCalls.getRecoverState += 1;
      return async (args, context) => { depCalls.recover.push([args, context]); return { recovered: true, collection: args?.collection ?? null, restart_required: true }; };
    }),
    getPruneArtifactRegistry: overrides.getPruneArtifactRegistry ?? (() => {
      depCalls.getPruneArtifactRegistry += 1;
      return async (args, context) => { depCalls.prune.push([args, context]); return { ok: true, pruned: [], remaining: 0, capacityOk: true, boundsLatchEngaged: false }; };
    }),
  });
  const byName = new Map(definitions);
  return {
    depCalls, byName, definitions, broker,
    schedulerHealth, recorderHealth, watcherHealth, stateHealth, artifactRaw, bridgeStatus,
    setLatch: (value) => { latchValue = value; },
  };
}

test('MAIN-01 status/setup slice preserves factory validation, schemas, annotations, and handler branches', async () => {
  // Factory validation (10 by-value deps + 5 lazy getters).
  {
    const f = statusSetupFixture();
    const valid = {
      readOnly, destructiveAction,
      broker: { status: () => ({}), request: async () => ({}) },
      state: { health: async () => ({}) },
      watchers: { health: async () => ({}) },
      artifactRegistry: {},
      settings: { extensionId: 'x' },
      isTokenConfigured: () => false,
      detectExtension: () => ({}),
      sanitizedArtifactHealth: (h) => h,
      getScheduler: () => ({}),
      getRecorder: () => ({}),
      getRecoveryLatch: () => null,
      getRecoverState: () => async () => ({}),
      getPruneArtifactRegistry: () => async () => ({}),
    };
    assert.throws(() => createStatusSetupToolDefinitions({}), /readOnly is required/);
    assert.throws(() => createStatusSetupToolDefinitions({ readOnly }), /destructiveAction is required/);
    assert.throws(() => createStatusSetupToolDefinitions({ readOnly, destructiveAction }), /broker is required/);
    assert.throws(() => createStatusSetupToolDefinitions({ readOnly, destructiveAction, broker: {} }), /broker\.status is required/);
    assert.throws(() => createStatusSetupToolDefinitions({ ...valid, broker: undefined }), /broker is required/);
    assert.throws(() => createStatusSetupToolDefinitions({ ...valid, state: undefined }), /state is required/);
    assert.throws(() => createStatusSetupToolDefinitions({ ...valid, state: {} }), /state\.health is required/);
    assert.throws(() => createStatusSetupToolDefinitions({ ...valid, watchers: undefined }), /watchers is required/);
    assert.throws(() => createStatusSetupToolDefinitions({ ...valid, watchers: {} }), /watchers\.health is required/);
    assert.throws(() => createStatusSetupToolDefinitions({ ...valid, artifactRegistry: undefined }), /artifactRegistry is required/);
    assert.throws(() => createStatusSetupToolDefinitions({ ...valid, settings: undefined }), /settings is required/);
    assert.throws(() => createStatusSetupToolDefinitions({ ...valid, isTokenConfigured: undefined }), /isTokenConfigured is required/);
    assert.throws(() => createStatusSetupToolDefinitions({ ...valid, detectExtension: undefined }), /detectExtension is required/);
    assert.throws(() => createStatusSetupToolDefinitions({ ...valid, sanitizedArtifactHealth: undefined }), /sanitizedArtifactHealth is required/);
    assert.throws(() => createStatusSetupToolDefinitions({ ...valid, getScheduler: undefined }), /getScheduler is required/);
    assert.throws(() => createStatusSetupToolDefinitions({ ...valid, getRecorder: undefined }), /getRecorder is required/);
    assert.throws(() => createStatusSetupToolDefinitions({ ...valid, getRecoveryLatch: undefined }), /getRecoveryLatch is required/);
    assert.throws(() => createStatusSetupToolDefinitions({ ...valid, getRecoverState: undefined }), /getRecoverState is required/);
    assert.throws(() => createStatusSetupToolDefinitions({ ...valid, getPruneArtifactRegistry: undefined }), /getPruneArtifactRegistry is required/);
    assert.ok(f.byName.get('browser_status'));
  }

  const f = statusSetupFixture();
  assert.deepEqual(f.definitions.map(([name]) => name), STATUS_SETUP_NAMES);
  STATUS_SETUP_NAMES.forEach((name, i) => assert.equal(expectedTools.indexOf(name), i, `${name} at index ${i}`));

  // Annotations and schemas (direct level: raw, no SEC-13 wrapper).
  assert.equal(f.byName.get('browser_status').annotations, readOnly);
  assert.deepEqual(f.byName.get('browser_setup').annotations, { ...destructiveAction, openWorldHint: false });
  assert.deepEqual(f.byName.get('browser_status').inputSchema, {});
  assert.deepEqual(Object.keys(f.byName.get('browser_setup').inputSchema), ['action', 'collection', 'confirm']);

  // --- browser_status direct handler: lazy getters resolved at call time ---
  {
    const fx = statusSetupFixture();
    const result = await fx.byName.get('browser_status').handler({});
    assert.deepEqual(result, {
      ...fx.bridgeStatus,
      state: fx.stateHealth,
      consumers: { scheduler: fx.schedulerHealth, recorder: fx.recorderHealth, watchers: fx.watcherHealth },
      artifacts: { sanitized: true, from: fx.artifactRaw },
    });
    assert.equal(fx.depCalls.getScheduler, 1, 'getScheduler resolved at call time');
    assert.equal(fx.depCalls.getRecorder, 1, 'getRecorder resolved at call time');
    assert.equal(fx.depCalls.getRecoveryLatch, 2, 'getRecoveryLatch read at each use site');
    assert.deepEqual(fx.depCalls.sanitized, [fx.artifactRaw], 'sanitizedArtifactHealth received the raw artifact health');
    // No latch: consumer health objects untouched.
    assert.equal(fx.schedulerHealth.ok, true);
    assert.equal(fx.recorderHealth.ok, true);
    assert.equal(fx.watcherHealth.ok, true);
    assert.equal(result.artifacts.ok, undefined, 'no latch -> artifacts not mutated');
  }

  // artifactRegistry without a health function -> null passed to the sanitizer.
  {
    const fx = statusSetupFixture({ artifactRegistry: {} });
    const result = await fx.byName.get('browser_status').handler({});
    assert.deepEqual(fx.depCalls.sanitized, [null]);
    assert.deepEqual(result.artifacts, { sanitized: true, from: null });
  }

  // Latch engaged: consumers marked disposed/restart_required, artifacts too.
  {
    const fx = statusSetupFixture();
    fx.setLatch({ collection: 'jobs' });
    const result = await fx.byName.get('browser_status').handler({});
    for (const health of [fx.schedulerHealth, fx.recorderHealth, fx.watcherHealth]) {
      assert.equal(health.ok, false, 'latched consumer ok:false');
      assert.equal(health.restart_required, true, 'latched consumer restart_required:true');
      assert.equal(health.disposed, true, 'latched consumer disposed:true');
    }
    assert.equal(result.artifacts.ok, false, 'latched artifacts ok:false');
    assert.equal(result.artifacts.restart_required, true, 'latched artifacts restart_required:true');
    assert.equal(result.consumers.scheduler, fx.schedulerHealth, 'consumers expose the same health objects');
  }

  // --- browser_setup direct handler: lazy dispatch + status path ---
  {
    const fx = statusSetupFixture();
    const context = { kind: 'direct', signal: null };
    // recover_state dispatches through getRecoverState with (args, context).
    const recovered = await fx.byName.get('browser_setup').handler({ action: 'recover_state', collection: 'jobs', confirm: true }, context);
    assert.deepEqual(recovered, { recovered: true, collection: 'jobs', restart_required: true });
    assert.equal(fx.depCalls.getRecoverState, 1);
    assert.equal(fx.depCalls.recover.length, 1);
    assert.deepEqual(fx.depCalls.recover[0][0], { action: 'recover_state', collection: 'jobs', confirm: true });
    assert.equal(fx.depCalls.recover[0][1], context, 'context passed by identity');
    // prune_artifact_registry dispatches through getPruneArtifactRegistry.
    const pruned = await fx.byName.get('browser_setup').handler({ action: 'prune_artifact_registry', confirm: true }, context);
    assert.deepEqual(pruned, { ok: true, pruned: [], remaining: 0, capacityOk: true, boundsLatchEngaged: false });
    assert.equal(fx.depCalls.getPruneArtifactRegistry, 1);
    assert.equal(fx.depCalls.prune.length, 1);
    assert.equal(fx.depCalls.prune[0][1], context, 'context passed by identity');
    // Unknown action -> handler-level validation error (direct: no wrapper gate).
    await assert.rejects(
      () => fx.byName.get('browser_setup').handler({ action: 'bogus' }),
      (error) => error?.code === 'VALIDATION_ERROR'
        && error.message === 'browser_setup action must be status, recover_state, or prune_artifact_registry.',
    );
    // Status path (default action): real buildSetupStatus with stub deps.
    const status = await fx.byName.get('browser_setup').handler({});
    assert.equal(status.ready, true);
    assert.deepEqual(status.bridge, { connected: true, attachedTabs: 1, port: 9999 });
    assert.equal(status.extension.suggestedPath, '/synthetic/extension');
    assert.equal(status.extension.note, 'stub note');
    assert.equal(status.pairing.tokenConfigured, false);
    assert.equal(status.tokenPath, '[LOCAL_TOKEN_PATH]');
    assert.equal(status.pairing.tokenPath, '[LOCAL_TOKEN_PATH]');
    assert.equal(status.pairing.recovery, PAIRING_RECOVERY);
    assert.deepEqual(status.artifacts, { sanitized: true, from: fx.artifactRaw });
    assert.equal(fx.depCalls.isTokenConfigured, 1);
    assert.deepEqual(fx.depCalls.detectExtension, [{ homeDirectory: '/synthetic/home', extensionId: 'synthetic-ext-id', roots: undefined }]);
    assert.equal(status.nextSteps[0], 'The Chrome extension is connected. Use browser_tabs to list tabs, then browser_snapshot or another browser tool on the selected tab.');
    assert.equal(status.nextSteps[1], 'No pairing token is configured yet. Ask Hermes to generate one, or run the setup/pairing command in the Hermes Browser project, then paste it into Extension options.');
    // Explicit action:status behaves identically.
    const explicit = await fx.byName.get('browser_setup').handler({ action: 'status' });
    assert.equal(explicit.tokenPath, '[LOCAL_TOKEN_PATH]');
    assert.equal(explicit.pairing.recovery, PAIRING_RECOVERY);
  }
});

// ---------------------------------------------------------------------------
// Composition through createBrowserTools (SEC-13 wrapper + real managers).
// ---------------------------------------------------------------------------

test('MAIN-01 status/setup composition preserves gates, health aggregation, recovery latch reflection, and setup flows', async (t) => {
  // Happy path: status aggregation + setup status action + schema/annotations.
  {
    const iso = registerIsolation(t, { prefix: 'hermes-main01-statussetup-happy-' });
    const broker = fakeBroker();
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({
      audit: false,
      extensionDir: path.join(iso.root, 'extension'),
    })));
    await tools.ready;
    assert.equal(tools.size, 107);
    assert.deepEqual([...tools.keys()].slice(0, 2), STATUS_SETUP_NAMES);
    assert.deepEqual([...tools.keys()], expectedTools);

    const status = await tools.get('browser_status').handler({});
    assert.equal(status.connected, true);
    assert.deepEqual(status.attachedTabs, [{ id: 7, attached: true }]);
    assert.equal(status.state.ok, true);
    assert.equal(status.state.status, 'ok');
    assert.deepEqual(status.state.corruptions, []);
    assert.equal(status.consumers.scheduler.ok, true);
    assert.equal(status.consumers.scheduler.recovery_required, false);
    assert.equal(status.consumers.recorder.ok, true);
    assert.equal(status.consumers.watchers.ok, true);
    assert.equal(status.artifacts.ok, true);
    assert.equal(status.artifacts.latched, false);
    assert.deepEqual(tools.get('browser_status').inputSchema, {});
    assert.deepEqual(tools.get('browser_status').annotations, readOnly);

    const setup = await tools.get('browser_setup').handler({});
    assert.equal(setup.ready, true);
    assert.equal(setup.bridge.connected, true);
    assert.equal(setup.bridge.attachedTabs, 1);
    assert.equal(typeof setup.bridge.port, 'number');
    assert.equal(setup.extension.detected, false);
    assert.equal(setup.extension.suggestedPath, path.join(iso.root, 'extension'));
    assert.equal(setup.pairing.tokenConfigured, false);
    assert.equal(setup.tokenPath, '[LOCAL_TOKEN_PATH]');
    assert.equal(setup.pairing.tokenPath, '[LOCAL_TOKEN_PATH]');
    assert.equal(setup.pairing.recovery, PAIRING_RECOVERY);
    assert.equal(setup.artifacts.ok, true);
    assert.equal(setup.nextSteps[0], 'The Chrome extension is connected. Use browser_tabs to list tabs, then browser_snapshot or another browser tool on the selected tab.');
    assert.equal(setup.nextSteps[1], 'No pairing token is configured yet. Ask Hermes to generate one, or run the setup/pairing command in the Hermes Browser project, then paste it into Extension options.');
    const explicit = await tools.get('browser_setup').handler({ action: 'status' });
    assert.equal(explicit.tokenPath, '[LOCAL_TOKEN_PATH]');

    // Composed schema: managed tool -> wrapper extended (confirm describe
    // replaced, dry_run added); annotations forced.
    assert.deepEqual(Object.keys(tools.get('browser_setup').inputSchema), ['action', 'collection', 'confirm', 'dry_run']);
    assert.equal(
      tools.get('browser_setup').inputSchema.confirm.description,
      'Required for every non-excepted write action; omit for dry_run planning.',
    );
    assert.deepEqual(tools.get('browser_setup').annotations, {
      readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false,
    });

    // dry_run plans (managed tool -> generic planner, broker-free).
    broker.calls.length = 0;
    const planStatus = await tools.get('browser_setup').handler({ action: 'status', dry_run: true });
    assert.deepEqual(planStatus, {
      ok: true,
      dry_run: true,
      tool: 'browser_setup',
      action: 'status',
      target: {},
      confirm: null,
      confirm_required: false,
      effects: 'Plans read-only browser_setup action status without performing it.',
      planned: true,
      note: 'No browser, extension, filesystem, process, token, or state change was made.',
    });
    const planRecover = await tools.get('browser_setup').handler({ action: 'recover_state', collection: 'jobs', dry_run: true });
    assert.deepEqual(planRecover, {
      ok: true,
      dry_run: true,
      tool: 'browser_setup',
      action: 'recover_state',
      target: {},
      confirm: null,
      confirm_required: true,
      effects: 'Destructive browser/extension/storage operation not executed.',
      planned: true,
      note: 'No browser, extension, filesystem, process, token, or state change was made.',
    });
    assert.deepEqual(broker.calls, [], 'dry-run plans are broker-free');

    // Unknown action without confirm -> wrapper gate (precedes handler validation).
    await assert.rejects(
      () => tools.get('browser_setup').handler({ action: 'bogus' }),
      (error) => error?.code === 'CONFIRM_REQUIRED'
        && error.message === 'browser_setup action bogus requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.'
        && JSON.stringify(error.details) === JSON.stringify({ confirm_required: true, action: 'bogus' }),
    );
    // Unknown action WITH confirm -> handler-level validation error.
    await assert.rejects(
      () => tools.get('browser_setup').handler({ action: 'bogus', confirm: true }),
      (error) => error?.code === 'VALIDATION_ERROR'
        && error.message === 'browser_setup action must be status, recover_state, or prune_artifact_registry.',
    );
    await tools.dispose('test');
  }

  // Corrupted jobs collection: degraded status, confirmed recovery, and the
  // recovery-latch reflection in browser_status (proves the lazy getRecoveryLatch
  // wiring — a by-value capture would freeze null and never mark consumers).
  {
    const iso = registerIsolation(t, { prefix: 'hermes-main01-statussetup-recover-' });
    const stateDir = iso.stateDir;
    const store = createStateStore({ dir: stateDir, env: iso.env });
    try {
      await store.ready;
      await store.jobs.write([]);
      await store.recordings.write([{
        id: 'rec_1',
        tab_id: 1,
        name: 'synthetic recovery recording',
        steps: [{ action: 'browser_wait', params: { condition: 'load' } }],
        startedAt: 1,
        stoppedAt: 2,
      }]);
    } finally {
      await store.close();
    }
    const original = '{not-json SECRET-CANARY';
    await writeFile(path.join(stateDir, 'jobs.json'), original);

    const broker = fakeBroker();
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
    await tools.ready;

    // Degraded status before recovery.
    const degraded = await tools.get('browser_status').handler({});
    assert.equal(degraded.state.ok, false);
    assert.equal(degraded.state.status, 'degraded');
    assert.equal(degraded.state.corruptions.length, 1);
    assert.equal(degraded.state.corruptions[0].collection, 'jobs');
    assert.equal(degraded.state.corruptions[0].code, 'STATE_MALFORMED_JSON');
    assert.equal(degraded.state.corruptions[0].recoveryRequired, true);
    assert.equal(degraded.consumers.scheduler.ok, false);
    assert.equal(degraded.consumers.scheduler.recovery_required, true);
    assert.equal(degraded.consumers.scheduler.restart_required, true);
    assert.equal(degraded.consumers.scheduler.restore_error.code, 'STATE_MALFORMED_JSON');
    assert.equal(degraded.consumers.recorder.ok, true, 'recordings collection was written valid');
    assert.equal(degraded.consumers.watchers.ok, true);

    // recover_state without confirm -> wrapper gate.
    await assert.rejects(
      () => tools.get('browser_setup').handler({ action: 'recover_state', collection: 'jobs' }),
      (error) => error?.code === 'CONFIRM_REQUIRED'
        && error.message === 'browser_setup action recover_state requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.'
        && JSON.stringify(error.details) === JSON.stringify({ confirm_required: true, action: 'recover_state' }),
    );
    // Bad collection with confirm -> handler-level validation.
    await assert.rejects(
      () => tools.get('browser_setup').handler({ action: 'recover_state', collection: 'bogus', confirm: true }),
      (error) => error?.code === 'VALIDATION_ERROR'
        && error.message === 'browser_setup recover_state requires collection: jobs, recordings, watchers, or artifacts.',
    );
    // Confirmed recovery.
    const recovered = await tools.get('browser_setup').handler({ action: 'recover_state', collection: 'jobs', confirm: true });
    assert.deepEqual(recovered, { recovered: true, collection: 'jobs', restart_required: true });
    assert.ok(!JSON.stringify(recovered).includes('SECRET-CANARY'), 'no canary leaks into the result');
    const names = await readdir(stateDir);
    const backup = names.find((name) => name.startsWith('jobs.json.corrupt-'));
    assert.ok(backup, 'original corrupt collection preserved as a backup');
    assert.equal(await readFile(path.join(stateDir, backup), 'utf8'), original, 'backup holds the original bytes');

    // LATCH REFLECTION: status after recovery, BEFORE dispose. A by-value
    // recoveryLatch capture (frozen null) would leave recorder/watchers ok:true
    // and artifacts.ok:true here — these assertions discriminate the wiring.
    const latched = await tools.get('browser_status').handler({});
    assert.equal(latched.state.ok, true, 'state recovered');
    assert.equal(latched.state.recoveries.length, 1);
    assert.equal(latched.state.recoveries[0].collection, 'jobs');
    assert.equal(latched.state.recoveries[0].acceptedDataLoss, true);
    assert.equal(latched.state.recoveries[0].preservedOriginal, true);
    assert.equal(latched.consumers.scheduler.ok, false);
    assert.equal(latched.consumers.scheduler.restart_required, true);
    assert.equal(latched.consumers.scheduler.disposed, true);
    assert.equal(latched.consumers.recorder.ok, false, 'latch marks recorder not ok');
    assert.equal(latched.consumers.recorder.restart_required, true);
    assert.equal(latched.consumers.recorder.disposed, true);
    assert.equal(latched.consumers.watchers.ok, false, 'latch marks watchers not ok');
    assert.equal(latched.consumers.watchers.restart_required, true);
    assert.equal(latched.consumers.watchers.disposed, true);
    assert.equal(latched.artifacts.ok, false, 'latch marks artifacts not ok');
    assert.equal(latched.artifacts.restart_required, true);

    // Second recovery attempt -> already-latched error.
    await assert.rejects(
      () => tools.get('browser_setup').handler({ action: 'recover_state', collection: 'jobs', confirm: true }),
      (error) => error?.code === 'STATE_STORE_ERROR'
        && error.message === 'State recovery was already requested; restart Hermes/MCP before requesting another recovery.'
        && error.category === 'state',
    );
    // prune without confirm -> wrapper gate.
    await assert.rejects(
      () => tools.get('browser_setup').handler({ action: 'prune_artifact_registry' }),
      (error) => error?.code === 'CONFIRM_REQUIRED'
        && error.message === 'browser_setup action prune_artifact_registry requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.',
    );
    // prune with confirm while latched -> already-latched error.
    await assert.rejects(
      () => tools.get('browser_setup').handler({ action: 'prune_artifact_registry', confirm: true }),
      (error) => error?.code === 'STATE_STORE_ERROR'
        && error.message === 'State recovery was already requested; restart Hermes/MCP before pruning the artifact registry.'
        && error.category === 'state',
    );
    await tools.dispose('test');
  }

  // prune_artifact_registry on a healthy registry (no latch).
  {
    const iso = registerIsolation(t, { prefix: 'hermes-main01-statussetup-prune-' });
    const broker = fakeBroker();
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
    await tools.ready;
    const pruned = await tools.get('browser_setup').handler({ action: 'prune_artifact_registry', confirm: true });
    assert.deepEqual(pruned, { ok: true, pruned: [], remaining: 0, capacityOk: true, boundsLatchEngaged: false });
    await tools.dispose('test');
  }
});
