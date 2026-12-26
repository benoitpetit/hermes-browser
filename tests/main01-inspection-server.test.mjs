import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { createInspectionToolDefinitions } from '../src/inspection-tools.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

const browserAction = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

// 1x1 transparent PNG (valid signature + IHDR + IDAT + IEND), characterized by probe.
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

function inspectionFixture(overrides = {}) {
  const calls = [];
  const registryCalls = [];
  const broker = overrides.broker ?? {
    async request(method, params) { calls.push({ method, params }); return { ok: true, echo: method }; },
  };
  const base = overrides.base ?? {
    tab_id: z.number().int().positive().optional(),
    foreground: z.boolean().optional().default(false),
  };
  const tabId = overrides.tabId ?? z.number().int().positive().optional().describe('ID of an open Chrome tab. Omit only when a tab is selected.');
  const artifactRegistry = overrides.artifactRegistry ?? {
    async preflightRegistration() { registryCalls.push({ m: 'preflight' }); return null; },
    async registerCapture(args) { registryCalls.push({ m: 'register', args }); return { ok: true }; },
  };
  const settings = overrides.settings ?? { env: {}, homeDirectory: '/tmp/hermes-inspection-fixture' };
  const resolveAttachedOperationTab = overrides.resolveAttachedOperationTab ?? (async () => ({ enforcement: 'browser', tabId: null, tab: null }));
  const definitions = createInspectionToolDefinitions({
    base, browserAction, readOnly, tabId, settings, broker, resolveAttachedOperationTab, artifactRegistry,
  });
  const byName = new Map(definitions);
  return { calls, registryCalls, broker, base, tabId, artifactRegistry, settings, definitions, byName };
}

test('MAIN-01 inspection slice preserves factory validation, schemas, annotations, and handler branches', async (t) => {
  const base = { tab_id: z.number().int().positive().optional() };
  const tabId = z.number().int().positive().optional();
  const broker = { async request() { return {}; } };
  const resolveAttachedOperationTab = async () => ({});
  const artifactRegistry = { async preflightRegistration() { return null; }, async registerCapture() { return { ok: true }; } };
  const settings = { env: {}, homeDirectory: '/tmp/x' };
  const valid = { base, browserAction, readOnly, tabId, settings, broker, resolveAttachedOperationTab, artifactRegistry };
  assert.throws(() => createInspectionToolDefinitions({}), /base is required/);
  assert.throws(() => createInspectionToolDefinitions({ base }), /browserAction is required/);
  assert.throws(() => createInspectionToolDefinitions({ base, browserAction }), /readOnly is required/);
  assert.throws(() => createInspectionToolDefinitions({ base, browserAction, readOnly }), /tabId is required/);
  assert.throws(() => createInspectionToolDefinitions({ base, browserAction, readOnly, tabId }), /settings is required/);
  assert.throws(() => createInspectionToolDefinitions({ base, browserAction, readOnly, tabId, settings }), /broker is required/);
  assert.throws(() => createInspectionToolDefinitions({ ...valid, broker: {} }), /broker\.request is required/);
  assert.throws(() => createInspectionToolDefinitions({ ...valid, broker: undefined, resolveAttachedOperationTab: undefined }), /broker is required/);
  assert.throws(() => createInspectionToolDefinitions({ ...valid, resolveAttachedOperationTab: undefined }), /resolveAttachedOperationTab is required/);
  assert.throws(() => createInspectionToolDefinitions({ ...valid, resolveAttachedOperationTab: undefined, artifactRegistry: undefined }), /resolveAttachedOperationTab is required/);
  assert.throws(() => createInspectionToolDefinitions({ ...valid, artifactRegistry: undefined }), /artifactRegistry is required/);

  const { byName, definitions, base: fixtureBase, tabId: fixtureTabId } = inspectionFixture();
  assert.deepEqual(
    definitions.map(([name]) => name),
    ['browser_visual_diff', 'browser_dialog', 'browser_requests', 'browser_network_list', 'browser_network_get', 'browser_clear_requests', 'browser_console', 'browser_capture_case'],
  );
  for (const [index, name] of ['browser_visual_diff', 'browser_dialog', 'browser_requests', 'browser_network_list', 'browser_network_get', 'browser_clear_requests', 'browser_console', 'browser_capture_case'].entries()) {
    assert.equal(expectedTools.indexOf(name), 46 + index, `${name} at index ${46 + index}`);
  }
  // Annotations: shared consts by identity where the source uses them; inline
  // objects kept verbatim where the source inlines them.
  assert.deepEqual(byName.get('browser_visual_diff').annotations, { ...browserAction, idempotentHint: true });
  assert.equal(byName.get('browser_dialog').annotations, browserAction);
  assert.equal(byName.get('browser_requests').annotations, readOnly);
  assert.equal(byName.get('browser_network_list').annotations, readOnly);
  assert.equal(byName.get('browser_network_get').annotations, readOnly);
  assert.deepEqual(byName.get('browser_clear_requests').annotations, { ...browserAction, destructiveHint: true });
  assert.equal(byName.get('browser_console').annotations, readOnly);
  assert.deepEqual(byName.get('browser_capture_case').annotations, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });

  // Schemas. visual_diff/dialog/requests/network_*/clear_requests/console are
  // shape objects spreading base; capture_case is a z.object using the tabId dep.
  const vdSchema = byName.get('browser_visual_diff').inputSchema;
  assert.equal(vdSchema.tab_id, fixtureBase.tab_id, 'visual_diff base spread identity');
  assert.equal(vdSchema.baseline_path.safeParse('').success, false);
  assert.equal(vdSchema.baseline_path.safeParse('x'.repeat(1001)).success, false);
  assert.equal(vdSchema.tolerance.safeParse(undefined).data, 0.01, 'tolerance default 0.01');
  assert.equal(vdSchema.tolerance.safeParse(1.5).success, false, 'tolerance max 1');
  assert.equal(vdSchema.update_baseline.safeParse(undefined).data, false);
  assert.equal(vdSchema.annotations.safeParse(undefined).data, false);
  assert.equal(vdSchema.confirm.safeParse(undefined).data, false, 'confirm is z.boolean (not literal)');
  assert.equal(vdSchema.confirm.safeParse(true).success, true);
  assert.equal(vdSchema.format.safeParse(undefined).data, 'summary');
  assert.equal(vdSchema.format.safeParse('bogus').success, false);
  const dlgSchema = byName.get('browser_dialog').inputSchema;
  assert.equal(dlgSchema.tab_id, fixtureBase.tab_id, 'dialog base spread identity');
  assert.equal(dlgSchema.action.safeParse(undefined).success, false, 'dialog action required (no default)');
  assert.equal(dlgSchema.action.safeParse('bogus').success, false);
  for (const action of ['get', 'accept', 'dismiss']) assert.equal(dlgSchema.action.safeParse(action).success, true);
  assert.equal(dlgSchema.prompt_text.safeParse('x'.repeat(2001)).success, false);
  const reqSchema = byName.get('browser_requests').inputSchema;
  assert.equal(reqSchema.limit.safeParse(undefined).data, 50);
  assert.equal(reqSchema.limit.safeParse(0).success, false);
  assert.equal(reqSchema.limit.safeParse(501).success, false);
  const nlSchema = byName.get('browser_network_list').inputSchema;
  assert.equal(nlSchema.limit.safeParse(undefined).data, 50);
  assert.equal(nlSchema.url_contains.safeParse('x'.repeat(1001)).success, false);
  assert.equal(nlSchema.resource_type.safeParse('x'.repeat(41)).success, false);
  const ngSchema = byName.get('browser_network_get').inputSchema;
  assert.equal(ngSchema.request_id.safeParse(undefined).success, false, 'request_id required');
  assert.equal(ngSchema.request_id.safeParse('x'.repeat(121)).success, false);
  assert.equal(ngSchema.include_body.safeParse(undefined).data, false);
  assert.equal(ngSchema.include_request_body.safeParse(undefined).data, false);
  assert.equal(ngSchema.max_body_chars.safeParse(undefined).data, 20000);
  assert.equal(ngSchema.max_body_chars.safeParse(99).success, false);
  assert.equal(ngSchema.max_body_chars.safeParse(20001).success, false);
  const crSchema = byName.get('browser_clear_requests').inputSchema;
  assert.equal(crSchema.tab_id, fixtureBase.tab_id, 'clear_requests is base-only');
  assert.equal(Object.keys(crSchema).length, 2, 'clear_requests schema has only the two base keys');
  const consSchema = byName.get('browser_console').inputSchema;
  assert.equal(consSchema.level.safeParse(undefined).data, 'debug');
  assert.equal(consSchema.level.safeParse('bogus').success, false);
  assert.equal(consSchema.limit.safeParse(undefined).data, 100);
  const ccSchema = byName.get('browser_capture_case').inputSchema;
  assert.equal(typeof ccSchema.safeParse, 'function', 'capture_case schema is a z.object');
  assert.equal(ccSchema.shape.tab_id, fixtureTabId, 'capture_case uses the tabId dep by identity');
  assert.equal(ccSchema.shape.output_dir.safeParse('').success, false);
  assert.equal(ccSchema.shape.output_dir.safeParse('x'.repeat(4001)).success, false);
  assert.equal(ccSchema.shape.include_network.safeParse(undefined).data, true);
  assert.equal(ccSchema.shape.include_bodies.safeParse(undefined).data, false);
  assert.equal(ccSchema.shape.allow_refetch.safeParse(undefined).data, false);
  assert.equal(ccSchema.shape.max_source_maps.safeParse(undefined).data, 20);
  assert.equal(ccSchema.shape.max_source_maps.safeParse(101).success, false);
  assert.equal(ccSchema.shape.network_limit.safeParse(undefined).data, 200);
  assert.equal(ccSchema.shape.max_dom_chars.safeParse(undefined).data, 30000);

  // --- Simple broker-forwarding handlers (raw args, no facade) ---
  {
    const { byName: b, calls } = inspectionFixture();
    await b.get('browser_dialog').handler({ tab_id: 1, action: 'get' });
    assert.deepEqual(calls[0], { method: 'browser.dialog', params: { tab_id: 1, action: 'get', prompt_text: undefined } }, 'raw destructure keeps the undefined prompt_text key');
  }
  {
    const { byName: b, calls } = inspectionFixture();
    const requests = b.get('browser_requests').handler;
    await requests({ tab_id: 1 });
    await requests({ tab_id: 1, limit: 0 });
    await requests({ tab_id: 1, limit: 9999 });
    await requests({ tab_id: 1, limit: 'abc' });
    await requests({ tab_id: 1, limit: 5 });
    await requests();
    assert.deepEqual(calls.map((c) => c.params), [
      { tab_id: 1, limit: 50 },
      { tab_id: 1, limit: 50 },   // Number(0) || 50
      { tab_id: 1, limit: 500 },  // clamped to max 500
      { tab_id: 1, limit: 50 },   // NaN || 50
      { tab_id: 1, limit: 5 },
      { tab_id: undefined, limit: 50 }, // no-args call allowed (= {} default)
    ]);
  }
  {
    const { byName: b, calls } = inspectionFixture();
    await b.get('browser_network_list').handler({ tab_id: 1 });
    assert.deepEqual(calls[0], { method: 'browser.network.list', params: { tab_id: 1, url_contains: undefined, resource_type: undefined, limit: 50 } });
    await b.get('browser_network_get').handler({ tab_id: 1, request_id: 'r1' });
    assert.deepEqual(calls[1], { method: 'browser.network.get', params: { tab_id: 1, request_id: 'r1', include_body: false, include_request_body: false, max_body_chars: 20000 } });
    await b.get('browser_clear_requests').handler();
    assert.deepEqual(calls[2], { method: 'browser.clear_requests', params: { tab_id: undefined } });
    // Review-29 closure: even with confirm:true in the args, the handler
    // forwards ONLY tab_id (the composed-level confirm comes from the facade;
    // a handler forwarding entire args would fail here).
    await b.get('browser_clear_requests').handler({ tab_id: 7, confirm: true });
    assert.deepEqual(calls[3], { method: 'browser.clear_requests', params: { tab_id: 7 } });
    await b.get('browser_console').handler({ tab_id: 1 });
    assert.deepEqual(calls[4], { method: 'browser.console', params: { tab_id: 1, level: 'debug', limit: 100 } });
  }

  // --- visual_diff handler (real policy imports, synthetic output root) ---
  {
    const iso = registerIsolation(t, { prefix: 'hermes-main01-inspect-vd-' });
    const outRoot = path.join(iso.root, 'out');
    mkdirSync(outRoot, { recursive: true });
    const baselinePath = path.join(outRoot, 'baseline.png');
    const currentPath = path.join(outRoot, 'current.png');
    writeFileSync(currentPath, PNG_1X1, { mode: 0o600 });
    const { byName: b, calls } = inspectionFixture({
      settings: { env: { HERMES_BROWSER_OUTPUT_ROOT: iso.root }, homeDirectory: iso.homeDirectory },
    });
    const vd = b.get('browser_visual_diff').handler;
    // Own handler gate (direct call: no SEC-13 wrapper): baseline missing + no confirm.
    await assert.rejects(
      () => vd({ baseline_path: baselinePath, current_path: currentPath }),
      (error) => error?.message === 'browser_visual_diff requires confirm:true before creating/updating a baseline or writing annotations.' && error?.code === undefined,
    );
    assert.equal(calls.length, 0);
    // Confirmed new baseline: copies current into baseline.
    const created = await vd({ baseline_path: baselinePath, current_path: currentPath, confirm: true, tolerance: 0.01 });
    assert.deepEqual(created, {
      status: 'new-baseline',
      baseline_path: baselinePath,
      dimensions: { width: 1, height: 1 },
      summary: { baseline_created: true, tolerance: 0.01 },
    });
    assert.equal(existsSync(baselinePath), true);
    assert.equal(calls.length, 0, 'current_path flow makes zero broker calls');
    // Compare identical files with explicit tolerance → identical (summary format
    // omits current_path; json format includes it).
    const compared = await vd({ baseline_path: baselinePath, current_path: currentPath, tolerance: 0.01 });
    assert.deepEqual(compared, {
      status: 'identical',
      severity: 'none',
      tolerance: 0.01,
      changed_pixels: 0,
      changed_ratio: 0,
      dimensions: { width: 1, height: 1 },
      baseline_path: baselinePath,
      annotation_path: null,
    });
    const comparedJson = await vd({ baseline_path: baselinePath, current_path: currentPath, tolerance: 0.01, format: 'json' });
    assert.equal(comparedJson.status, 'identical');
    assert.equal(comparedJson.current_path, currentPath);
    // Annotations write without confirm → own gate.
    await assert.rejects(
      () => vd({ baseline_path: baselinePath, current_path: currentPath, annotations: true }),
      /browser_visual_diff requires confirm:true before creating\/updating a baseline or writing annotations\./,
    );
    // Output root escape → OUTPUT_PATH_DENIED. At the DIRECT factory level the
    // raw OutputPathError propagates with the RAW path (review-29 closure: the
    // assertion requires the raw path and rejects the [LOCAL_PATH] redaction,
    // which only the outermost wrapper applies — locked on the composed side
    // below).
    const escapePath = path.join('/tmp', 'escape-baseline.png');
    await assert.rejects(
      () => vd({ baseline_path: escapePath, current_path: currentPath, confirm: true }),
      (error) => error?.code === 'OUTPUT_PATH_DENIED'
        && error.message.includes(escapePath)
        && !error.message.includes('[LOCAL_PATH]'),
    );
  }

  // --- capture_case handler (real captureCase, stub registry) ---
  {
    const iso = registerIsolation(t, { prefix: 'hermes-main01-inspect-cc-' });
    const capDir = path.join(iso.root, 'capture1');
    const { byName: b, calls, registryCalls } = inspectionFixture({
      settings: { env: { HERMES_BROWSER_OUTPUT_ROOT: iso.root }, homeDirectory: iso.homeDirectory },
    });
    const result = await b.get('browser_capture_case').handler({
      tab_id: 1, output_dir: capDir,
      include_network: false, include_console: false, include_dom: false,
      include_frames: false, include_scripts: false, include_screenshots: false,
    }, { signal: null });
    assert.equal(typeof result.caseId, 'string');
    assert.equal(result.caseDir, capDir);
    assert.equal(result.status, 'complete');
    assert.equal(result.tabId, 1);
    assert.deepEqual(result.counts, { network: 0, console: 0, frames: 0, scripts: 0, sourceMaps: 0, files: 0 });
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(result.errors, []);
    assert.equal(result.retention_registered, true, 'stub registerCapture returns {ok:true}');
    assert.equal(existsSync(capDir), true);
    assert.equal(calls.length, 0, 'empty capture keeps the zero-broker-call contract');
    assert.deepEqual(registryCalls.map((c) => c.m), ['preflight', 'register']);
    const registerArgs = registryCalls[1].args;
    assert.equal(typeof registerArgs.id, 'string');
    assert.equal(registerArgs.root.path, capDir);
    assert.equal(typeof registerArgs.root.dev, 'number', 'root.dev recorded (review-29 closure)');
    assert.equal(typeof registerArgs.root.ino, 'number', 'root.ino recorded (review-29 closure)');
    assert.ok(Array.isArray(registerArgs.files));
    assert.ok(registerArgs.files.length >= 1, 'committed files inventory is non-empty (manifest at minimum)');
    assert.equal(typeof registerArgs.committedAt, 'string');
  }
});

// ---------------------------------------------------------------------------
// Composition through createBrowserTools (SEC-09 preflight + broker signal
// facade + outermost SEC-13 wrapper included; all stay in browser-tools.mjs)
// ---------------------------------------------------------------------------

test('MAIN-01 inspection composition preserves 107 slots, positions, gates, preflights, and real file flows', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-main01-inspect-composed-' });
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
    [...tools.keys()].slice(46, 54),
    ['browser_visual_diff', 'browser_dialog', 'browser_requests', 'browser_network_list', 'browser_network_get', 'browser_clear_requests', 'browser_console', 'browser_capture_case'],
  );
  const drain = () => calls.splice(0, calls.length);

  // Read-only/transient inspection tools are ungated but SEC-09-preflighted:
  // browser.tabs inventory fetch first (non-array synthetic inventory → defer).
  await tools.get('browser_dialog').handler({ tab_id: 1, action: 'get' });
  assert.deepEqual(drain(), [
    { method: 'browser.tabs', params: {} },
    { method: 'browser.dialog', params: { tab_id: 1, action: 'get', prompt_text: undefined } },
  ]);
  await tools.get('browser_requests').handler({ tab_id: 1, limit: 9999 });
  assert.deepEqual(drain(), [
    { method: 'browser.tabs', params: {} },
    { method: 'browser.requests', params: { tab_id: 1, limit: 500 } },
  ]);
  await tools.get('browser_network_list').handler({ tab_id: 1 });
  assert.deepEqual(drain(), [
    { method: 'browser.tabs', params: {} },
    { method: 'browser.network.list', params: { tab_id: 1, url_contains: undefined, resource_type: undefined, limit: 50 } },
  ]);
  await tools.get('browser_network_get').handler({ tab_id: 1, request_id: 'r1' });
  assert.deepEqual(drain(), [
    { method: 'browser.tabs', params: {} },
    { method: 'browser.network.get', params: { tab_id: 1, request_id: 'r1', include_body: false, include_request_body: false, max_body_chars: 20000 } },
  ]);
  await tools.get('browser_console').handler({ tab_id: 1 });
  assert.deepEqual(drain(), [
    { method: 'browser.tabs', params: {} },
    { method: 'browser.console', params: { tab_id: 1, level: 'debug', limit: 100 } },
  ]);

  // clear_requests is SEC-13 managed: gate without confirm; the confirmed call
  // carries the facade-injected confirm:true.
  await assert.rejects(
    tools.get('browser_clear_requests').handler({ tab_id: 1 }),
    (error) => error?.code === 'CONFIRM_REQUIRED'
      && error.message === 'browser_clear_requests requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.',
  );
  assert.deepEqual(drain(), []);
  await tools.get('browser_clear_requests').handler({ tab_id: 1, confirm: true });
  assert.deepEqual(drain(), [
    { method: 'browser.tabs', params: {} },
    { method: 'browser.clear_requests', params: { tab_id: 1, confirm: true } },
  ]);

  // visual_diff: the outermost wrapper gates writes (missing baseline →
  // policy action 'write') before the handler's own gate.
  const outRoot = path.join(iso.root, 'out');
  mkdirSync(outRoot, { recursive: true });
  const baselinePath = path.join(outRoot, 'baseline.png');
  const currentPath = path.join(outRoot, 'current.png');
  writeFileSync(currentPath, PNG_1X1, { mode: 0o600 });
  const vd = tools.get('browser_visual_diff').handler;
  await assert.rejects(
    vd({ baseline_path: baselinePath, current_path: currentPath }),
    (error) => error?.code === 'CONFIRM_REQUIRED'
      && error.message === 'browser_visual_diff action write requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.',
  );
  const created = await vd({ baseline_path: baselinePath, current_path: currentPath, confirm: true, tolerance: 0.01 });
  assert.equal(created.status, 'new-baseline');
  assert.equal(created.baseline_path, baselinePath);
  const compared = await vd({ baseline_path: baselinePath, current_path: currentPath, tolerance: 0.01 });
  assert.equal(compared.status, 'identical');
  assert.equal(compared.severity, 'none');
  await assert.rejects(
    vd({ baseline_path: '/tmp/escape-baseline.png', current_path: currentPath, confirm: true }),
    (error) => error?.code === 'OUTPUT_PATH_DENIED' && /outside the allowed output roots: \[LOCAL_PATH\]/.test(error.message),
  );
  assert.deepEqual(drain(), [], 'current_path flows make zero broker calls');

  // capture_case: wrapper gate without confirm; confirmed minimal capture
  // reaches the real captureCase with zero broker calls (empty capture).
  const cc = tools.get('browser_capture_case').handler;
  await assert.rejects(
    cc({ tab_id: 1, output_dir: path.join(iso.root, 'capture-gated') }),
    (error) => error?.code === 'CONFIRM_REQUIRED'
      && error.message === 'browser_capture_case requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.',
  );
  const capDir = path.join(iso.root, 'capture1');
  const captured = await cc({
    tab_id: 1, output_dir: capDir, confirm: true,
    include_network: false, include_console: false, include_dom: false,
    include_frames: false, include_scripts: false, include_screenshots: false,
  });
  assert.equal(typeof captured.caseId, 'string');
  assert.equal(captured.caseDir, capDir);
  assert.equal(captured.status, 'complete');
  assert.deepEqual(captured.counts, { network: 0, console: 0, frames: 0, scripts: 0, sourceMaps: 0, files: 0 });
  assert.equal(captured.retention_registered, true);
  assert.equal(existsSync(capDir), true);
  assert.deepEqual(drain(), [], 'empty capture makes zero broker calls');
});
