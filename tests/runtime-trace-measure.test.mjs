import test from 'node:test';
import assert from 'node:assert/strict';
import { measureRuntimeTrace } from '../src/runtime-trace-measure.mjs';
import { createRuntimeToolDefinitions } from '../src/runtime-tools.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

test('MAIN-01 measure adapter prefers the canonical tracer.measure method', async () => {
  const calls = [];
  const tracer = {
    async measure(args) { calls.push({ method: 'measure', args }); return { active: false, mode: args.mode }; },
    async start() { throw new Error('start must not be called'); },
    async stop() { throw new Error('stop must not be called'); },
  };
  const controller = new AbortController();
  const result = await measureRuntimeTrace(tracer, { tab_id: 1, mode: 'cpu', durationMs: 100, signal: controller.signal });
  assert.deepEqual(result, { active: false, mode: 'cpu' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args.durationMs, 100);
  assert.equal(calls[0].args.signal, controller.signal);
});

test('MAIN-01 browser_performance delegates profile/trace orchestration to tracer.measure', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-main01-measure-wrapper-' });
  const calls = [];
  const tracer = {
    async measure(args) {
      calls.push(args);
      return { tab_id: args.tab_id, mode: args.mode, active: false, duration_ms: args.durationMs, samples_count: 3, top_functions: [] };
    },
    async start() { throw new Error('inline start must not be called'); },
    async stop() { throw new Error('inline stop must not be called'); },
    async status() { return { active: false }; },
    async dispose() {},
  };
  const broker = {
    agentTabIds: new Set([1]),
    status: () => ({ connected: true, attachedTabs: [{ id: 1 }] }),
    async request(method) {
      if (method === 'browser.tabs') return [{ id: 1, attached: true, selected: true, url: 'https://example.test/', title: 'Synthetic', target_id: 'TARGET-1' }];
      throw new Error(`unexpected ${method}`);
    },
  };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({
    audit: false,
    tracer,
    remoteConfig: { endpoint: 'http://127.0.0.1:1', credential: 'ab'.repeat(32) },
  })));
  const controller = new AbortController();
  const result = await tools.get('browser_performance').handler(
    { tab_id: 1, action: 'profile', duration_ms: 100 },
    { signal: controller.signal },
  );
  assert.equal(result.action, 'profile');
  assert.equal(result.mode, 'cpu');
  assert.equal(result.samples_count, 3);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].durationMs, 100);
  assert.equal(calls[0].targetId, 'TARGET-1');
  assert.equal(calls[0].signal, controller.signal);
});

test('MAIN-01 runtime domain exposes explicit ordered tool definitions', () => {
  const definitions = createRuntimeToolDefinitions({
    base: {},
    browserAction: { readOnlyHint: false },
    readOnly: { readOnlyHint: true },
    broker: {},
    tracer: {},
    fetchTabInventory: async () => [],
    resolveAttachedOperationTab: async () => ({}),
    requireTargetId: () => 'TARGET-1',
    resolveRemoteOrThrow: async () => ({}),
  });
  assert.deepEqual(definitions.map(([name]) => name), ['browser_trace', 'browser_performance']);
  assert.equal(definitions[0][1].annotations.readOnlyHint, false);
  assert.equal(definitions[1][1].annotations.readOnlyHint, true);
  assert.equal(typeof definitions[0][1].handler, 'function');
  assert.equal(typeof definitions[1][1].handler, 'function');
});
