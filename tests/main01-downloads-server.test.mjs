import assert from 'node:assert/strict';
import test from 'node:test';
import { createDownloadToolDefinitions } from '../src/download-tools.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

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

test('MAIN-01 downloads server slice preserves ordered schemas, annotations, and forwarding', async () => {
  const broker = fakeBroker();
  const definitions = createDownloadToolDefinitions({ browserAction, destructiveAction, broker });
  const names = ['browser_downloads_cancel', 'browser_downloads_show', 'browser_downloads_clear'];
  assert.deepEqual(definitions.map(([name]) => name), names);
  assert.deepEqual(definitions.map(([name]) => name), expectedTools.slice(97, 100));
  assert.deepEqual(names.map((name) => expectedTools.indexOf(name)), [97, 98, 99]);
  const byName = new Map(definitions);
  assert.equal(byName.get('browser_downloads_cancel').annotations, browserAction);
  assert.equal(byName.get('browser_downloads_show').annotations, browserAction);
  assert.equal(byName.get('browser_downloads_clear').annotations, destructiveAction);

  for (const name of ['browser_downloads_cancel', 'browser_downloads_show']) {
    const schema = byName.get(name).inputSchema;
    assert.equal(schema.safeParse({ download_id: 'd1' }).success, true);
    assert.equal(schema.safeParse({}).success, false, `${name} requires download_id`);
    assert.equal(schema.safeParse({ download_id: '' }).success, false);
    assert.equal(schema.safeParse({ download_id: 'x'.repeat(256) }).success, false);
  }
  const clearSchema = byName.get('browser_downloads_clear').inputSchema;
  assert.equal(clearSchema.safeParse({ all: true }).success, true);
  assert.equal(clearSchema.safeParse({}).success, false, 'all: true is required by the schema');
  assert.equal(clearSchema.safeParse({ all: false }).success, false);

  await byName.get('browser_downloads_cancel').handler({ download_id: 'd1' });
  assert.deepEqual(broker.calls.at(-1), { method: 'browser.downloads_cancel', params: { download_id: 'd1' }, timeoutMs: undefined, options: undefined });
  await byName.get('browser_downloads_show').handler({ download_id: 'd2' });
  assert.deepEqual(broker.calls.at(-1).params, { download_id: 'd2' });
  await byName.get('browser_downloads_clear').handler({ all: true });
  assert.deepEqual(broker.calls.at(-1).params, { all: true });
  await assert.rejects(
    () => byName.get('browser_downloads_clear').handler({ all: false }),
    /browser_downloads_clear requires all: true\./,
    'the handler-level all guard fires on direct calls',
  );
  assert.equal(broker.calls.length, 3, 'the rejected clear never reaches the broker');
});

test('MAIN-01 downloads composition preserves 107 slots, SEC-13 gates, and exact signals', async (t) => {
  const broker = fakeBroker();
  const iso = registerIsolation(t, { prefix: 'hermes-main01-downloads-server-' });
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
  await tools.ready;
  assert.equal(tools.size, 107);
  assert.deepEqual([...tools.keys()], expectedTools);
  assert.deepEqual([...tools.keys()].slice(97, 100), ['browser_downloads_cancel', 'browser_downloads_show', 'browser_downloads_clear']);

  const cases = [
    ['browser_downloads_cancel', { download_id: 'd1' }],
    ['browser_downloads_show', { download_id: 'd1' }],
    ['browser_downloads_clear', { all: true }],
  ];
  const before = broker.calls.length;
  for (const [name, args] of cases) {
    await assert.rejects(tools.get(name).handler(args), (error) => error?.code === 'CONFIRM_REQUIRED', `${name} requires confirmation`);
  }
  assert.equal(broker.calls.length, before, 'ungated calls never reach the broker');
  const plan = await tools.get('browser_downloads_clear').handler({ all: true, dry_run: true });
  assert.equal(plan.dry_run, true);
  assert.equal(plan.confirm_required, true);
  assert.equal(broker.calls.length, before, 'dry-run never reaches the broker');

  const controller = new AbortController();
  for (const [name, args] of cases) {
    await tools.get(name).handler({ ...args, confirm: true }, { signal: controller.signal });
  }
  for (const method of ['browser.downloads_cancel', 'browser.downloads_show', 'browser.downloads_clear']) {
    const call = broker.calls.find((entry) => entry.method === method);
    assert.ok(call, `${method} reached the synthetic broker`);
    assert.equal(call.options?.signal, controller.signal, `${method} receives the exact caller signal`);
  }
});
