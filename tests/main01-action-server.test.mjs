import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { createActionToolDefinitions } from '../src/action-tools.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

const browserAction = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const destructiveAction = { ...browserAction, destructiveHint: true };

const ACTION_NAMES = [
  'browser_accessibility_audit', 'browser_click', 'browser_hover', 'browser_drag', 'browser_fill',
  'browser_fill_form', 'browser_upload', 'browser_select', 'browser_check', 'browser_type',
  'browser_press', 'browser_scroll', 'browser_scroll_to', 'browser_wait', 'browser_screenshot',
];

function fakeBroker(tabs = null) {
  return {
    agentTabIds: new Set(),
    calls: [],
    status: () => ({ connected: false, attachedTabs: [] }),
    request(method, params, timeoutMs) {
      this.calls.push({ method, params, timeoutMs });
      if (method === 'browser.tabs') {
        return Promise.resolve(tabs ?? [
          { id: 7, attached: true, selected: true, url: 'https://example.test/', title: 'Example', target_id: 'TARGET-7' },
        ]);
      }
      if (method === 'browser.upload') return Promise.resolve({ files: [{ name: 'a.txt', size: 5 }] });
      return Promise.resolve({ method, params });
    },
  };
}

const attachedTabs = [
  { id: 7, attached: true, selected: true, url: 'https://app.example.test/', title: 'App', target_id: 'TARGET-7' },
];

function actionFixture(overrides = {}) {
  const calls = [];
  const depCalls = { fetchTabInventory: 0, resolveAttachedOperationTab: [], requireTargetId: [], resolveRemoteOrThrow: [], openSession: [], checkWait: [] };
  const broker = overrides.broker ?? {
    async request(method, params, timeoutMs) {
      calls.push({ method, params, timeoutMs });
      if (method === 'browser.upload') return { files: [{ name: 'a.txt', size: 5 }] };
      return { ok: true, echo: method };
    },
  };
  const base = overrides.base ?? {
    tab_id: z.number().int().positive().optional(),
    foreground: z.boolean().optional().default(false),
  };
  const ref = overrides.ref ?? z.string().min(1).max(40).describe('Element reference from the latest browser_snapshot.');
  const formField = overrides.formField ?? z.discriminatedUnion('type', [
    z.object({ ref, type: z.literal('text'), value: z.string().max(20000) }),
  ]);
  const definitions = createActionToolDefinitions({
    base,
    browserAction,
    readOnly,
    destructiveAction,
    ref,
    formField,
    UPLOAD_MAX_BATCH_BYTES: overrides.UPLOAD_MAX_BATCH_BYTES ?? 200 * 1024 * 1024,
    checkWait: overrides.checkWait ?? ((params) => { depCalls.checkWait.push(params); return { normalized: true, params }; }),
    axeCorePath: overrides.axeCorePath ?? '/tmp/hermes-action-fixture/axe.js',
    fetchTabInventory: overrides.fetchTabInventory ?? (async () => { depCalls.fetchTabInventory += 1; return [{ id: 7, attached: true, target_id: 'TARGET-7' }]; }),
    resolveAttachedOperationTab: overrides.resolveAttachedOperationTab ?? (async (method, params) => { depCalls.resolveAttachedOperationTab.push({ method, params }); return { tab: { id: 7 } }; }),
    requireTargetId: overrides.requireTargetId ?? ((tab, method) => { depCalls.requireTargetId.push({ tab, method }); return 'TARGET-7'; }),
    resolveRemoteOrThrow: overrides.resolveRemoteOrThrow ?? (async (signal) => { depCalls.resolveRemoteOrThrow.push({ signal }); return { endpoint: 'http://127.0.0.1:4001' }; }),
    openSession: overrides.openSession ?? (async (options) => { depCalls.openSession.push(options); return overrides.session ?? { close() {} }; }),
    settings: overrides.settings ?? { env: {}, homeDirectory: '/tmp/hermes-action-fixture' },
    broker,
  });
  const byName = new Map(definitions);
  return { calls, depCalls, broker, base, ref, formField, definitions, byName };
}

test('MAIN-01 action slice preserves factory validation, schemas, annotations, and handler branches', async (t) => {
  // Factory validation.
  {
    const f = actionFixture();
    const valid = {
      base: f.base, browserAction, readOnly, destructiveAction, ref: f.ref, formField: f.formField,
      UPLOAD_MAX_BATCH_BYTES: 1024, checkWait: () => ({}), axeCorePath: '/tmp/axe.js',
      fetchTabInventory: async () => [], resolveAttachedOperationTab: async () => ({}),
      requireTargetId: () => 't', resolveRemoteOrThrow: async () => ({}), openSession: async () => ({}),
      settings: { env: {} }, broker: { async request() {} },
    };
    assert.throws(() => createActionToolDefinitions({}), /base is required/);
    assert.throws(() => createActionToolDefinitions({ base: valid.base }), /browserAction is required/);
    assert.throws(() => createActionToolDefinitions({ base: valid.base, browserAction }), /readOnly is required/);
    assert.throws(() => createActionToolDefinitions({ base: valid.base, browserAction, readOnly }), /destructiveAction is required/);
    assert.throws(() => createActionToolDefinitions({ base: valid.base, browserAction, readOnly, destructiveAction }), /ref is required/);
    assert.throws(() => createActionToolDefinitions({ base: valid.base, browserAction, readOnly, destructiveAction, ref: valid.ref }), /formField is required/);
    assert.throws(() => createActionToolDefinitions({ ...valid, formField: undefined, UPLOAD_MAX_BATCH_BYTES: undefined }), /formField is required/);
    assert.throws(() => createActionToolDefinitions({ ...valid, UPLOAD_MAX_BATCH_BYTES: undefined }), /UPLOAD_MAX_BATCH_BYTES is required/);
    assert.throws(() => createActionToolDefinitions({ ...valid, checkWait: undefined }), /checkWait is required/);
    assert.throws(() => createActionToolDefinitions({ ...valid, axeCorePath: undefined }), /axeCorePath is required/);
    assert.throws(() => createActionToolDefinitions({ ...valid, fetchTabInventory: undefined }), /fetchTabInventory is required/);
    assert.throws(() => createActionToolDefinitions({ ...valid, resolveAttachedOperationTab: undefined }), /resolveAttachedOperationTab is required/);
    assert.throws(() => createActionToolDefinitions({ ...valid, requireTargetId: undefined }), /requireTargetId is required/);
    assert.throws(() => createActionToolDefinitions({ ...valid, resolveRemoteOrThrow: undefined }), /resolveRemoteOrThrow is required/);
    assert.throws(() => createActionToolDefinitions({ ...valid, openSession: undefined }), /openSession is required/);
    assert.throws(() => createActionToolDefinitions({ ...valid, settings: undefined }), /settings is required/);
    assert.throws(() => createActionToolDefinitions({ ...valid, broker: undefined }), /broker is required/);
    assert.throws(() => createActionToolDefinitions({ ...valid, broker: {} }), /broker\.request is required/);
  }

  const { byName, definitions, base: fixtureBase, ref: fixtureRef, formField: fixtureFormField } = actionFixture();
  assert.deepEqual(definitions.map(([name]) => name), ACTION_NAMES);
  ACTION_NAMES.forEach((name, i) => assert.equal(expectedTools.indexOf(name), 31 + i, `${name} at index ${31 + i}`));
  // Annotations.
  assert.equal(byName.get('browser_accessibility_audit').annotations, readOnly);
  for (const name of ['browser_click', 'browser_hover', 'browser_drag', 'browser_fill', 'browser_fill_form', 'browser_select', 'browser_check', 'browser_type', 'browser_press', 'browser_scroll', 'browser_scroll_to']) {
    assert.equal(byName.get(name).annotations, browserAction, `${name} annotations identity`);
  }
  assert.equal(byName.get('browser_upload').annotations, destructiveAction);
  assert.deepEqual(byName.get('browser_wait').annotations, { ...browserAction, idempotentHint: true });
  assert.equal(byName.get('browser_screenshot').annotations, readOnly);

  // Schemas (spot checks + dep identities).
  const a11ySchema = byName.get('browser_accessibility_audit').inputSchema;
  assert.equal(a11ySchema.tab_id, fixtureBase.tab_id, 'a11y base spread identity');
  assert.equal(a11ySchema.rules.safeParse([]).success, true);
  assert.equal(a11ySchema.rules.safeParse(new Array(101).fill('r')).success, false, 'rules max 100');
  assert.equal(a11ySchema.max_nodes.safeParse(undefined).data, 100);
  assert.equal(a11ySchema.max_nodes.safeParse(501).success, false);
  assert.equal(a11ySchema.format.safeParse(undefined).data, 'summary');
  const clickSchema = byName.get('browser_click').inputSchema;
  assert.equal(clickSchema.ref, fixtureRef, 'click uses the ref dep by identity');
  assert.equal(clickSchema.button.safeParse(undefined).data, 'left');
  assert.equal(clickSchema.count.safeParse(undefined).data, 1);
  assert.equal(clickSchema.count.safeParse(3).success, false, 'count max 2');
  assert.equal(clickSchema.modifiers.safeParse(undefined).data.length, 0);
  const fillFormSchema = byName.get('browser_fill_form').inputSchema;
  assert.equal(fillFormSchema.fields.element, fixtureFormField, 'fill_form uses the formField dep by identity');
  assert.equal(fillFormSchema.fields.safeParse([]).success, false, 'fields min 1');
  assert.equal(fillFormSchema.fields.safeParse(new Array(51).fill({ type: 'text', ref: 'e1', value: 'v' })).success, false, 'fields max 50');
  const uploadSchema = byName.get('browser_upload').inputSchema;
  assert.equal(uploadSchema.ref, fixtureRef);
  assert.equal(uploadSchema.files.safeParse([]).success, false, 'files min 1');
  assert.equal(uploadSchema.files.safeParse(new Array(21).fill('/tmp/a.txt')).success, false, 'files max 20');
  assert.equal(uploadSchema.confirm.safeParse(undefined).success, false, 'upload confirm is REQUIRED literal(true)');
  assert.equal(uploadSchema.confirm.safeParse(true).success, true);
  assert.equal(uploadSchema.confirm.safeParse(false).success, false);
  const waitSchema = byName.get('browser_wait').inputSchema;
  assert.equal(waitSchema.condition.safeParse('bogus').success, false);
  for (const c of ['load', 'text', 'textGone', 'element', 'elementGone', 'url', 'delay']) assert.equal(waitSchema.condition.safeParse(c).success, true);
  assert.equal(waitSchema.delay_ms.safeParse(30001).success, false);
  const shotSchema = byName.get('browser_screenshot').inputSchema;
  assert.equal(shotSchema.tab_id, fixtureBase.tab_id, 'screenshot base spread identity');
  assert.equal(shotSchema.format.safeParse(undefined).data, 'png');
  assert.equal(shotSchema.quality.safeParse(undefined).data, 85);
  assert.equal(shotSchema.quality.safeParse(101).success, false);
  assert.equal(shotSchema.max_width.safeParse(99).success, false);

  // --- Simple action handlers (raw args, recording broker) ---
  {
    const { byName: b, calls } = actionFixture();
    await b.get('browser_click').handler({ tab_id: 7, ref: 'e5' });
    assert.deepEqual(calls[0], {
      method: 'browser.click',
      params: { tab_id: 7, ref: 'e5', button: 'left', count: 1, modifiers: [], foreground: false },
      timeoutMs: undefined,
    });
    await b.get('browser_press').handler({ tab_id: 7, key: 'Enter' });
    assert.deepEqual(calls[1].params, { tab_id: 7, key: 'Enter', modifiers: [], foreground: false });
    await b.get('browser_scroll').handler({ tab_id: 7, direction: 'down' });
    assert.deepEqual(calls[2].params, { tab_id: 7, direction: 'down', amount: 800, foreground: false });
    await b.get('browser_fill_form').handler({ tab_id: 7, fields: [{ type: 'text', ref: 'e1', value: 'v' }] });
    assert.deepEqual(calls[3].params, { tab_id: 7, fields: [{ type: 'text', ref: 'e1', value: 'v' }], foreground: false });
    await b.get('browser_hover').handler({ tab_id: 7, ref: 'e9' });
    assert.deepEqual(calls[4].params, { tab_id: 7, ref: 'e9', foreground: false });
  }
  // wait: checkWait dep receives the raw params by identity; broker receives its return.
  {
    const { byName: b, calls, depCalls } = actionFixture();
    const rawParams = { condition: 'delay', delay_ms: 100 };
    await b.get('browser_wait').handler(rawParams);
    assert.equal(depCalls.checkWait.length, 1);
    assert.equal(depCalls.checkWait[0], rawParams, 'checkWait receives the identical params object');
    assert.deepEqual(calls[0], { method: 'browser.wait', params: { normalized: true, params: rawParams }, timeoutMs: undefined });
  }
  // screenshot: third-arg timeout + undefined keys preserved.
  {
    const { byName: b, calls } = actionFixture();
    await b.get('browser_screenshot').handler({ tab_id: 7 });
    assert.deepEqual(calls[0], {
      method: 'browser.screenshot',
      params: { tab_id: 7, ref: undefined, full_page: false, format: 'png', quality: 85, max_width: undefined, include_overlay: false },
      timeoutMs: 15000,
    });
    await b.get('browser_screenshot').handler({ tab_id: 7, full_page: true });
    assert.equal(calls[1].timeoutMs, 30000);
    assert.equal(calls[1].params.full_page, true);
  }

  // --- upload handler (real path-policy imports, synthetic input root) ---
  {
    const iso = registerIsolation(t, { prefix: 'hermes-main01-actions-upload-' });
    const inputRoot = path.join(iso.root, 'inputs');
    mkdirSync(inputRoot, { recursive: true });
    writeFileSync(path.join(inputRoot, 'a.txt'), 'hello');
    writeFileSync(path.join(inputRoot, 'b.txt'), 'world!');
    writeFileSync(path.join(iso.root, 'outside.txt'), 'outside');
    const { byName: b, calls, depCalls } = actionFixture({
      settings: { env: { HERMES_BROWSER_INPUT_ROOT: inputRoot }, homeDirectory: iso.homeDirectory },
    });
    const upload = b.get('browser_upload').handler;
    // Handler-level validation (direct call: no SEC-13 wrapper).
    await assert.rejects(
      () => upload({ tab_id: 7, ref: 'e1', files: [], confirm: true }),
      (error) => error?.name === 'InputPathError' && error.message === 'browser_upload requires between 1 and 20 files.',
    );
    assert.equal(calls.length, 0);
    // Nonexistent file.
    await assert.rejects(
      () => upload({ tab_id: 7, ref: 'e1', files: [path.join(inputRoot, 'nope.txt')], confirm: true }),
      (error) => error?.code === 'INPUT_PATH_DENIED' && error.message === 'upload file does not exist.',
    );
    // No input root granted at all: the roots check precedes the existence check.
    const noRoot = actionFixture({ settings: { env: {}, homeDirectory: iso.homeDirectory } });
    await assert.rejects(
      () => noRoot.byName.get('browser_upload').handler({ tab_id: 7, ref: 'e1', files: [path.join(inputRoot, 'a.txt')], confirm: true }),
      (error) => error?.code === 'INPUT_PATH_DENIED'
        && error.message === 'upload file is not allowed until HERMES_BROWSER_INPUT_ROOT explicitly grants an input root.',
    );
    assert.equal(noRoot.calls.length, 0, 'no-root rejection makes zero broker calls');
    assert.equal(noRoot.depCalls.resolveAttachedOperationTab.length, 0, 'attach check runs only after path validation');
    // Existing file outside the input root.
    await assert.rejects(
      () => upload({ tab_id: 7, ref: 'e1', files: [path.join(iso.root, 'outside.txt')], confirm: true }),
      (error) => error?.code === 'INPUT_PATH_DENIED'
        && error.message === 'upload file is outside the allowed input roots. Update HERMES_BROWSER_INPUT_ROOT to grant access explicitly.',
    );
    assert.equal(calls.length, 0, 'rejected uploads make zero broker calls');
    assert.equal(depCalls.resolveAttachedOperationTab.length, 0, 'attach check runs only after path validation');
    // Success: resolved paths, input_roots, confirm:true hardcoded by the handler.
    const result = await upload({ tab_id: 7, ref: 'e1', files: [path.join(inputRoot, 'a.txt')], confirm: true, foreground: true });
    assert.deepEqual(result, { tab_id: 7, ref: 'e1', uploaded: 1, files: [{ name: 'a.txt', size: 5 }] });
    assert.equal(depCalls.resolveAttachedOperationTab.length, 1);
    assert.deepEqual(depCalls.resolveAttachedOperationTab[0], { method: 'browser.upload', params: { tab_id: 7 } });
    assert.deepEqual(calls[0], {
      method: 'browser.upload',
      params: {
        tab_id: 7,
        ref: 'e1',
        files: [path.join(inputRoot, 'a.txt')],
        input_roots: [inputRoot],
        confirm: true,
        foreground: true,
      },
      timeoutMs: undefined,
    });
    // Batch cap: small fixture cap + two files exceeding it.
    const small = actionFixture({
      settings: { env: { HERMES_BROWSER_INPUT_ROOT: inputRoot }, homeDirectory: iso.homeDirectory },
      UPLOAD_MAX_BATCH_BYTES: 8,
    });
    await assert.rejects(
      () => small.byName.get('browser_upload').handler({
        tab_id: 7, ref: 'e1', files: [path.join(inputRoot, 'a.txt'), path.join(inputRoot, 'b.txt')], confirm: true,
      }),
      (error) => error?.name === 'InputPathError' && error.message === 'Upload batch exceeds the 200 MiB (8-byte) limit.',
    );
    assert.equal(small.calls.length, 0);
  }

  // --- a11y_audit handler (stubbed before-array deps, real runtime-trace imports) ---
  {
    const iso = registerIsolation(t, { prefix: 'hermes-main01-actions-a11y-' });
    const axePath = path.join(iso.root, 'axe.js');
    writeFileSync(axePath, '// synthetic axe source');
    const evaluateCalls = [];
    let closed = 0;
    const session = {
      async send(method, params) {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'FRAME-1' } } };
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 77 };
        if (method === 'Runtime.evaluate') {
          evaluateCalls.push(params);
          return { result: { value: { violations: [{ id: 'image-alt', impact: 'critical', help: 'Alt help', nodes: [{ target: ['img'] }] }], passes: [], incomplete: [], inapplicable: [] } } };
        }
        return {};
      },
      close() { closed += 1; },
    };
    const { byName: b, depCalls } = actionFixture({ axeCorePath: axePath, session });
    const result = await b.get('browser_accessibility_audit').handler({ tab_id: 7, rules: ['image-alt'], max_nodes: 5 }, { signal: null });
    assert.equal(result.tab_id, 7);
    assert.equal(result.summary.violations, 1);
    assert.deepEqual(result.summary.rules, [{ id: 'image-alt', impact: 'critical' }]);
    assert.deepEqual(result.violations, [{ id: 'image-alt', impact: 'critical', help: 'Alt help', node_count: 1 }]);
    assert.equal(depCalls.fetchTabInventory, 1);
    assert.deepEqual(depCalls.resolveAttachedOperationTab[0], { method: 'browser.accessibility_audit', params: { tab_id: 7 } });
    assert.deepEqual(depCalls.requireTargetId[0], { tab: { id: 7 }, method: 'browser_accessibility_audit' });
    assert.deepEqual(depCalls.resolveRemoteOrThrow[0], { signal: null });
    assert.equal(depCalls.openSession.length, 1);
    assert.equal(depCalls.openSession[0].targetId, 'TARGET-7');
    assert.deepEqual(depCalls.openSession[0].config, { endpoint: 'http://127.0.0.1:4001' });
    assert.equal(evaluateCalls.length, 3, 'inject + run + cleanup');
    for (const call of evaluateCalls) assert.equal(call.contextId, 77, 'every evaluation carries the isolated-world contextId');
    assert.match(evaluateCalls[2].expression, /delete window\.axe/, 'cleanup runs in the same isolated world');
    assert.equal(closed, 1, 'session closed exactly once (finally)');
  }
  // a11y_audit: axe-core missing (raw path at direct level).
  {
    const { byName: b } = actionFixture({ axeCorePath: '/tmp/definitely-missing-axe.js' });
    await assert.rejects(
      () => b.get('browser_accessibility_audit').handler({ tab_id: 7 }),
      (error) => error.message === 'axe-core not found at /tmp/definitely-missing-axe.js. Run npm install && vendor axe-core.',
    );
  }
  // a11y_audit: tab not found (real axe file so the flow reaches the tab check).
  {
    const iso = registerIsolation(t, { prefix: 'hermes-main01-actions-a11y-notab-' });
    const axePath = path.join(iso.root, 'axe.js');
    writeFileSync(axePath, '// synthetic axe source');
    const { byName: b } = actionFixture({ axeCorePath: axePath, resolveAttachedOperationTab: async () => ({ tab: null }) });
    await assert.rejects(
      () => b.get('browser_accessibility_audit').handler({ tab_id: 7 }),
      /Tab not found\. Call browser_tabs and choose a current tab_id\./,
    );
  }
});

// ---------------------------------------------------------------------------
// Composition through createBrowserTools (SEC-09 mirror + facade + SEC-13
// wrapper included; all stay in browser-tools.mjs)
// ---------------------------------------------------------------------------

test('MAIN-01 action composition preserves 107 slots, positions, gates, attach matrix, and real flows', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-main01-actions-composed-' });

  // a11y_audit full flow (pattern mirrors tests/browser-tools.test.mjs SEC-12).
  {
    const broker = fakeBroker(attachedTabs);
    const sessions = [];
    const evaluateCalls = [];
    let closed = 0;
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({
      audit: false,
      remoteConfig: { endpoint: 'http://127.0.0.1:4001', credential: 'ab'.repeat(32), tokenFile: null },
      openPageSession: async (options) => {
        sessions.push(options);
        return {
          async send(method, params) {
            if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'FRAME-1' } } };
            if (method === 'Page.createIsolatedWorld') return { executionContextId: 77 };
            if (method === 'Runtime.evaluate') {
              evaluateCalls.push(params);
              return { result: { value: { violations: [], passes: [], incomplete: [], inapplicable: [] } } };
            }
            return {};
          },
          close() { closed += 1; },
        };
      },
    })));
    await tools.ready;
    assert.equal(tools.size, 107);
    assert.deepEqual([...tools.keys()], expectedTools);
    assert.deepEqual([...tools.keys()].slice(31, 46), ACTION_NAMES);
    const result = await tools.get('browser_accessibility_audit').handler({ tab_id: 7 });
    assert.equal(result.tab_id, 7);
    assert.equal(result.summary.violations, 0);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].targetId, 'TARGET-7', 'exact stable target_id passed');
    assert.equal(sessions[0].config.endpoint, 'http://127.0.0.1:4001');
    assert.equal(evaluateCalls.length, 3);
    for (const call of evaluateCalls) assert.equal(call.contextId, 77);
    assert.equal(closed, 1);
    assert.deepEqual(broker.calls.map((c) => c.method), ['browser.tabs'], 'only the inventory fetch hits the broker');
  }

  // a11y_audit fails closed without a stable target_id.
  {
    const broker = fakeBroker([{ id: 7, attached: true, selected: true, url: 'https://x.test/', title: 'X' }]);
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({
      audit: false,
      remoteConfig: { endpoint: 'http://127.0.0.1:4001', credential: 'ab'.repeat(32), tokenFile: null },
    })));
    await tools.ready;
    await assert.rejects(
      tools.get('browser_accessibility_audit').handler({ tab_id: 7 }),
      (error) => error?.code === 'TARGET_ID_REQUIRED'
        && error.message === "browser_accessibility_audit requires the tab's exact stable target_id. Re-list tabs with browser_tabs and retry with a current tab; URL/title selection is not used.",
    );
  }

  // a11y_audit axe-core missing → path redacted by the outermost wrapper.
  {
    const broker = fakeBroker(attachedTabs);
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({
      audit: false,
      axeCorePath: path.join(iso.root, 'no-such-axe.js'),
      remoteConfig: { endpoint: 'http://127.0.0.1:4001', credential: 'ab'.repeat(32), tokenFile: null },
    })));
    await tools.ready;
    await assert.rejects(
      tools.get('browser_accessibility_audit').handler({ tab_id: 7 }),
      (error) => error.message === 'axe-core not found at [LOCAL_PATH]. Run npm install && vendor axe-core.',
    );
  }

  // SEC-09 attach matrix: unattached tab fails closed with structured error.
  {
    const broker = fakeBroker(attachedTabs);
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
    await tools.ready;
    await assert.rejects(
      tools.get('browser_click').handler({ tab_id: 1, ref: 'e5' }),
      (error) => error?.code === 'TAB_ATTACH_REQUIRED'
        && JSON.stringify(error.details) === JSON.stringify({ method: 'browser.click', tab_id: 1 }),
    );
    assert.deepEqual(broker.calls.map((c) => c.method), ['browser.tabs'], 'attach failure happens after the inventory fetch, before the action');
  }

  // Attached-tab action flows: preflight then the action with raw defaults.
  {
    const broker = fakeBroker(attachedTabs);
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
    await tools.ready;
    await tools.get('browser_click').handler({ tab_id: 7, ref: 'e5' });
    assert.deepEqual(broker.calls, [
      { method: 'browser.tabs', params: {}, timeoutMs: undefined },
      { method: 'browser.click', params: { tab_id: 7, ref: 'e5', button: 'left', count: 1, modifiers: [], foreground: false }, timeoutMs: undefined },
    ]);
    broker.calls.length = 0;
    await tools.get('browser_wait').handler({ condition: 'delay', delay_ms: 100 });
    assert.deepEqual(broker.calls, [
      { method: 'browser.tabs', params: {}, timeoutMs: undefined },
      { method: 'browser.wait', params: { condition: 'delay', delay_ms: 100 }, timeoutMs: undefined },
    ]);
    broker.calls.length = 0;
    await tools.get('browser_screenshot').handler({ tab_id: 7 });
    assert.deepEqual(broker.calls, [
      { method: 'browser.tabs', params: {}, timeoutMs: undefined },
      {
        method: 'browser.screenshot',
        params: { tab_id: 7, ref: undefined, full_page: false, format: 'png', quality: 85, max_width: undefined, include_overlay: false },
        timeoutMs: 15000,
      },
    ]);
    broker.calls.length = 0;
    await tools.get('browser_screenshot').handler({ tab_id: 7, full_page: true });
    assert.equal(broker.calls[1].timeoutMs, 30000);
  }

  // upload: wrapper gate fires before handler validation; confirmed flows.
  {
    const inputRoot = path.join(iso.root, 'inputs');
    mkdirSync(inputRoot, { recursive: true });
    writeFileSync(path.join(inputRoot, 'a.txt'), 'hello');
    writeFileSync(path.join(iso.root, 'outside.txt'), 'outside');
    const broker = fakeBroker(attachedTabs);
    const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({
      audit: false,
      env: { HERMES_BROWSER_INPUT_ROOT: inputRoot },
    })));
    await tools.ready;
    const upload = tools.get('browser_upload').handler;
    await assert.rejects(
      upload({ tab_id: 7, ref: 'e1', files: [] }),
      (error) => error?.code === 'CONFIRM_REQUIRED'
        && error.message === 'browser_upload requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.',
      'wrapper gate fires before the handler file-count validation',
    );
    await assert.rejects(
      upload({ tab_id: 7, ref: 'e1', files: [], confirm: true }),
      (error) => error.message === 'browser_upload requires between 1 and 20 files.',
    );
    assert.deepEqual(broker.calls.map((c) => c.method), [], 'no broker calls for rejected uploads');
    const result = await upload({ tab_id: 7, ref: 'e1', files: [path.join(inputRoot, 'a.txt')], confirm: true });
    assert.deepEqual(result, { tab_id: 7, ref: 'e1', uploaded: 1, files: [{ name: 'a.txt', size: 5 }] });
    assert.deepEqual(broker.calls, [
      { method: 'browser.tabs', params: {}, timeoutMs: undefined },
      {
        method: 'browser.upload',
        params: {
          tab_id: 7,
          ref: 'e1',
          files: [path.join(inputRoot, 'a.txt')],
          input_roots: [inputRoot],
          confirm: true,
          foreground: false,
        },
        timeoutMs: undefined,
      },
    ]);
    broker.calls.length = 0;
    await assert.rejects(
      upload({ tab_id: 7, ref: 'e1', files: [path.join(iso.root, 'outside.txt')], confirm: true }),
      (error) => error?.code === 'INPUT_PATH_DENIED'
        && error.message === 'upload file is outside the allowed input roots. Update HERMES_BROWSER_INPUT_ROOT to grant access explicitly.',
    );
    assert.equal(broker.calls.length, 0, 'composed outside-root rejection makes zero broker calls after reset');
  }
});
