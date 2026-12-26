import assert from 'node:assert/strict';
import test from 'node:test';
import { createWindowToolDefinitions } from '../src/window-tools.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const browserAction = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const destructiveAction = { ...browserAction, destructiveHint: true };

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

test('MAIN-01 window server slice preserves ordered schemas and forwarding', async () => {
  const broker = fakeBroker();
  const definitions = createWindowToolDefinitions({ readOnly, browserAction, destructiveAction, broker });
  const names = ['browser_windows_list', 'browser_windows_open', 'browser_windows_focus', 'browser_windows_close', 'browser_windows_set_bounds'];
  assert.deepEqual(definitions.map(([name]) => name), names);
  assert.deepEqual(definitions.map(([name]) => name), expectedTools.slice(77, 82));
  assert.deepEqual(names.map((name) => expectedTools.indexOf(name)), [77, 78, 79, 80, 81]);
  const byName = new Map(definitions);
  assert.equal(byName.get('browser_windows_list').annotations, readOnly);
  assert.equal(byName.get('browser_windows_open').annotations, browserAction);
  assert.equal(byName.get('browser_windows_focus').annotations, browserAction);
  assert.equal(byName.get('browser_windows_close').annotations, destructiveAction);
  assert.equal(byName.get('browser_windows_set_bounds').annotations, browserAction);

  const openSchema = byName.get('browser_windows_open').inputSchema;
  assert.equal(openSchema.safeParse({ url: 'https://example.com', width: 1, height: 10000, left: 0, top: 10000, state: 'fullscreen' }).success, true);
  assert.equal(openSchema.safeParse({ url: 'file:///etc/passwd' }).success, false);
  assert.equal(openSchema.safeParse({ url: 'javascript:alert(1)' }).success, false);
  assert.equal(openSchema.safeParse({ width: 0 }).success, false);
  assert.equal(openSchema.safeParse({ height: 10001 }).success, false);
  assert.equal(openSchema.safeParse({ left: -1 }).success, false);
  assert.equal(openSchema.safeParse({ state: 'unknown' }).success, false);

  for (const name of ['browser_windows_focus', 'browser_windows_close']) {
    const schema = byName.get(name).inputSchema;
    assert.equal(schema.safeParse({ window_id: 1 }).success, true);
    assert.equal(schema.safeParse({ window_id: 0 }).success, false);
    assert.equal(schema.safeParse({ window_id: 1.5 }).success, false);
  }
  const boundsSchema = byName.get('browser_windows_set_bounds').inputSchema;
  assert.equal(boundsSchema.safeParse({ window_id: 1 }).success, false);
  assert.equal(boundsSchema.safeParse({ window_id: 1, width: 800 }).success, true);
  assert.equal(boundsSchema.safeParse({ window_id: 1, state: 'minimized' }).success, true);
  assert.equal(boundsSchema.safeParse({ window_id: 1, top: 10001 }).success, false);

  await byName.get('browser_windows_list').handler({ ignored: true });
  assert.deepEqual(broker.calls.at(-1), { method: 'browser.windows_list', params: {}, timeoutMs: undefined, options: undefined });
  const openArgs = { url: 'https://example.com', incognito: true, width: 800 };
  await byName.get('browser_windows_open').handler(openArgs);
  assert.equal(broker.calls.at(-1).method, 'browser.windows_open');
  assert.equal(broker.calls.at(-1).params, openArgs);
  await byName.get('browser_windows_focus').handler({ window_id: 2, ignored: true });
  assert.deepEqual(broker.calls.at(-1).params, { window_id: 2 });
  await byName.get('browser_windows_close').handler({ window_id: 2, ignored: true });
  assert.deepEqual(broker.calls.at(-1).params, { window_id: 2 });
  const boundsArgs = { window_id: 2, width: 800, state: 'maximized' };
  await byName.get('browser_windows_set_bounds').handler(boundsArgs);
  assert.equal(broker.calls.at(-1).method, 'browser.windows_set_bounds');
  assert.equal(broker.calls.at(-1).params, boundsArgs);
});

test('MAIN-01 window composition preserves 107 slots, SEC-13 close gate, and exact signals', async (t) => {
  const broker = fakeBroker();
  const iso = registerIsolation(t, { prefix: 'hermes-main01-windows-server-' });
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
  await tools.ready;
  assert.equal(tools.size, 107);
  assert.deepEqual([...tools.keys()], expectedTools);
  assert.deepEqual([...tools.keys()].slice(77, 82), ['browser_windows_list', 'browser_windows_open', 'browser_windows_focus', 'browser_windows_close', 'browser_windows_set_bounds']);

  const controller = new AbortController();
  const beforeClose = broker.calls.length;
  await assert.rejects(
    tools.get('browser_windows_close').handler({ window_id: 1 }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  assert.equal(broker.calls.length, beforeClose);
  const plan = await tools.get('browser_windows_close').handler({ window_id: 1, dry_run: true });
  assert.equal(plan.dry_run, true);
  assert.equal(plan.confirm_required, true);
  assert.equal(broker.calls.length, beforeClose);

  await tools.get('browser_windows_list').handler({}, { signal: controller.signal });
  await tools.get('browser_windows_open').handler({ url: 'https://example.com' }, { signal: controller.signal });
  await tools.get('browser_windows_focus').handler({ window_id: 1 }, { signal: controller.signal });
  await tools.get('browser_windows_set_bounds').handler({ window_id: 1, width: 800 }, { signal: controller.signal });
  await tools.get('browser_windows_close').handler({ window_id: 1, confirm: true }, { signal: controller.signal });

  for (const method of ['browser.windows_list', 'browser.windows_open', 'browser.windows_focus', 'browser.windows_set_bounds', 'browser.windows_close']) {
    const call = broker.calls.find((entry) => entry.method === method);
    assert.ok(call, `${method} reached the synthetic broker`);
    assert.equal(call.options?.signal, controller.signal, `${method} receives the exact caller signal`);
  }
});
