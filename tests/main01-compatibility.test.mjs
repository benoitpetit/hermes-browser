import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { createRuntimeTracer } from '../src/runtime-trace.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';
import { toJsonSchema } from '../scripts/export-schemas.mjs';
import { registerIsolation } from './test-isolation.mjs';
import { loadBackground } from './extension-background-harness.mjs';

const baseline = JSON.parse(await readFile(new URL('./fixtures/main01-contract-baseline.json', import.meta.url), 'utf8'));

function fakeBroker(tabs = []) {
  return {
    agentTabIds: new Set(),
    calls: [],
    status: () => ({ connected: false, attachedTabs: [] }),
    async request(method, params) {
      this.calls.push({ method, params });
      if (method === 'browser.tabs') return tabs;
      return { method, params };
    },
  };
}

function fixture(t, broker = fakeBroker()) {
  const iso = registerIsolation(t, { prefix: 'hermes-main01-compatibility-' });
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
  return { iso, broker, tools };
}

function contractCore(tools) {
  return expectedTools.map((name) => {
    const tool = tools.get(name);
    assert.ok(tool, `missing registered tool ${name}`);
    return {
      name,
      annotations: tool.annotations ?? {},
      inputSchema: toJsonSchema(tool.inputSchema),
    };
  });
}

test('MAIN-01 S0 preserves all 107 post-wrapper contracts and declares every description change', async (t) => {
  const { tools } = fixture(t);
  await tools.ready;
  assert.equal(baseline.schema, 'hermes-browser-main01-contract/1');
  assert.equal(baseline.toolCount, 107);
  assert.equal(expectedTools.length, 107);
  assert.deepEqual([...tools.keys()], expectedTools);
  assert.deepEqual([...tools.keys()], baseline.toolOrder);
  const core = contractCore(tools);
  const coreSha256 = createHash('sha256').update(JSON.stringify(core)).digest('hex');
  assert.equal(coreSha256, baseline.coreSha256, 'tool order, annotations, and post-wrapper JSON schemas must remain byte-equivalent');
  const changedDescriptions = expectedTools.filter((name) => tools.get(name).description !== baseline.descriptions[name]);
  assert.deepEqual(changedDescriptions, baseline.allowedDescriptionChanges, 'every description change must be explicit and additive');
});

test('MAIN-01 S0 preserves the tracer API except explicitly declared additive methods', () => {
  const current = Object.keys(createRuntimeTracer()).sort();
  const expected = [...baseline.tracerApiBefore, ...baseline.allowedTracerApiAdditions].sort();
  assert.deepEqual(current, expected);
  for (const method of baseline.tracerApiBefore) assert.equal(typeof createRuntimeTracer()[method], 'function');
});

test('MAIN-01 S0 characterizes representative schema, attach, dry-run, and tracer errors', async (t) => {
  const broker = fakeBroker([
    { id: 7, attached: true, selected: true, url: 'https://app.example.test/', title: 'App', target_id: 'TARGET-7' },
    { id: 9, attached: false, selected: false, url: 'https://other.example.test/', title: 'Other', target_id: 'TARGET-9' },
  ]);
  const { tools } = fixture(t, broker);
  await tools.ready;
  const performanceSchema = tools.get('browser_performance').inputSchema;
  const parsePerformance = (value) => (typeof performanceSchema?.safeParse === 'function' ? performanceSchema : z.object(performanceSchema)).safeParse(value);
  assert.equal(parsePerformance({ tab_id: 7, duration_ms: 99 }).success, false);
  assert.equal(parsePerformance({ tab_id: 7, duration_ms: 100 }).success, true);
  assert.equal(parsePerformance({ tab_id: 7, duration_ms: 10000 }).success, true);
  assert.equal(parsePerformance({ tab_id: 7, duration_ms: 10001 }).success, false);
  assert.equal(parsePerformance({ tab_id: 7, format: 'xml' }).success, false);

  await assert.rejects(
    tools.get('browser_click').handler({ tab_id: 9, ref: 'e1' }),
    (error) => error?.code === 'TAB_ATTACH_REQUIRED' && error?.details?.method === 'browser.click',
  );
  assert.equal(broker.calls.some((call) => call.method === 'browser.click'), false);

  const closePlan = await tools.get('browser_tabs_close').handler({ tab_id: 7, dry_run: true });
  assert.equal(closePlan.confirm_required, true);
  assert.equal(broker.calls.some((call) => call.method === 'browser.tabs.close'), false);

  await assert.rejects(
    tools.get('browser_trace').handler({ tab_id: 7, action: 'stop' }),
    /No active trace for this tab\. Start one with browser_trace action start\./,
  );
});

test('MAIN-01 S0 characterizes the real extension browser.trace compatibility surface', async () => {
  const env = await loadBackground({ tabs: [{ id: 1, url: 'https://app.example.test/', title: 'Synthetic' }] });
  await env.request('browser.select', { tab_id: 1, confirm: true });
  const initial = await env.request('browser.trace', { tab_id: 1, action: 'status' });
  assert.equal(initial.tab_id, 1);
  assert.equal(initial.active, false);

  const started = await env.request('browser.trace', { tab_id: 1, action: 'start', mode: 'cpu' });
  assert.equal(started.tab_id, 1);
  assert.equal(started.active, true);
  assert.equal(started.mode, 'cpu');
  assert.equal(Number.isFinite(started.started_at), true);
  await assert.rejects(
    env.request('browser.trace', { tab_id: 1, action: 'start', mode: 'cpu' }),
    /A trace is already active for this tab\. Stop it before starting another\./,
  );

  const active = await env.request('browser.trace', { tab_id: 1, action: 'status' });
  assert.equal(active.active, true);
  assert.equal(active.mode, 'cpu');
  const stopped = await env.request('browser.trace', { tab_id: 1, action: 'stop' });
  assert.equal(stopped.tab_id, 1);
  assert.equal(stopped.active, false);
  assert.equal(stopped.mode, 'cpu');
  assert.equal(stopped.samples_count, 0);
  assert.equal(stopped.node_count, 0);
  assert.deepEqual(stopped.top_functions, []);
  await assert.rejects(
    env.request('browser.trace', { tab_id: 1, action: 'stop' }),
    /No active trace for this tab\. Start one with browser_trace action start\./,
  );
  await assert.rejects(
    env.request('browser.trace', { tab_id: 1, action: 'invalid' }),
    /browser_trace action must be start, stop, or status\./,
  );
});
