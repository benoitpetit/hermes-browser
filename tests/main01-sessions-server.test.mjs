import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionToolDefinitions } from '../src/session-tools.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

const browserAction = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

function fakeBroker() {
  return {
    agentTabIds: new Set(),
    calls: [],
    status: () => ({ connected: false, attachedTabs: [] }),
    async request(method, params, timeoutMs, options) {
      this.calls.push({ method, params, timeoutMs, options });
      if (method === 'browser.tabs') return [];
      return { method, params };
    },
  };
}

test('MAIN-01 session server slice preserves the ordered schema and forwarding', async () => {
  const broker = fakeBroker();
  const definitions = createSessionToolDefinitions({ browserAction, broker });
  assert.deepEqual(definitions.map(([name]) => name), ['browser_sessions']);
  assert.deepEqual(definitions.map(([name]) => name), expectedTools.slice(87, 88));
  assert.deepEqual(['browser_sessions'].map((name) => expectedTools.indexOf(name)), [87]);
  const byName = new Map(definitions);
  assert.equal(byName.get('browser_sessions').annotations, browserAction);

  const schema = byName.get('browser_sessions').inputSchema;
  assert.equal(schema.safeParse({}).success, true, 'default action is list');
  assert.equal(schema.safeParse({ action: 'list', max_results: 25 }).success, true);
  assert.equal(schema.safeParse({ action: 'restore', session_id: 'abc' }).success, true);
  assert.equal(schema.safeParse({ action: 'restore' }).success, false, 'restore requires session_id');
  assert.equal(schema.safeParse({ action: 'unknown' }).success, false);
  assert.equal(schema.safeParse({ session_id: '' }).success, false);
  assert.equal(schema.safeParse({ session_id: 'x'.repeat(201) }).success, false);
  assert.equal(schema.safeParse({ max_results: 0 }).success, false);
  assert.equal(schema.safeParse({ max_results: 26 }).success, false);
  assert.equal(schema.safeParse({ max_results: 1.5 }).success, false);

  const listArgs = { action: 'list', max_results: 5 };
  await byName.get('browser_sessions').handler(listArgs);
  assert.equal(broker.calls.at(-1).method, 'browser.sessions');
  assert.equal(broker.calls.at(-1).params, listArgs, 'sessions forwards the exact args object');
  const restoreArgs = { action: 'restore', session_id: 'abc' };
  await byName.get('browser_sessions').handler(restoreArgs);
  assert.equal(broker.calls.at(-1).params, restoreArgs);
});

test('MAIN-01 session composition preserves 107 slots, SEC-13 action gates, and exact signals', async (t) => {
  const broker = fakeBroker();
  const iso = registerIsolation(t, { prefix: 'hermes-main01-sessions-server-' });
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
  await tools.ready;
  assert.equal(tools.size, 107);
  assert.deepEqual([...tools.keys()], expectedTools);
  assert.deepEqual([...tools.keys()].slice(87, 88), ['browser_sessions']);

  const before = broker.calls.length;
  await assert.rejects(
    tools.get('browser_sessions').handler({ action: 'restore', session_id: 'abc' }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  assert.equal(broker.calls.length, before, 'ungated restore never reaches the broker');
  const plan = await tools.get('browser_sessions').handler({ action: 'restore', session_id: 'abc', dry_run: true });
  assert.equal(plan.dry_run, true);
  assert.equal(plan.confirm_required, true);
  assert.equal(broker.calls.length, before, 'dry-run never reaches the broker');

  const controller = new AbortController();
  await tools.get('browser_sessions').handler({ action: 'list' }, { signal: controller.signal });
  await tools.get('browser_sessions').handler({ action: 'restore', session_id: 'abc', confirm: true }, { signal: controller.signal });

  const listCall = broker.calls.find((entry) => entry.params?.action === 'list');
  const restoreCall = broker.calls.find((entry) => entry.params?.action === 'restore');
  assert.ok(listCall, 'list reached the synthetic broker without confirmation');
  assert.ok(restoreCall, 'confirmed restore reached the synthetic broker');
  assert.equal(listCall.options?.signal, controller.signal, 'list receives the exact caller signal');
  assert.equal(restoreCall.options?.signal, controller.signal, 'restore receives the exact caller signal');
});
