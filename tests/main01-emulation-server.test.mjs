import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { createEmulationToolDefinitions } from '../src/emulation-tools.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

const base = {
  tab_id: z.number().int().positive().optional(),
  foreground: z.boolean().optional().default(false),
};
const browserAction = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

function fakeBroker(tabs = []) {
  return {
    agentTabIds: new Set(),
    calls: [],
    status: () => ({ connected: false, attachedTabs: [] }),
    async request(method, params, timeoutMs, options) {
      this.calls.push({ method, params, timeoutMs, options });
      if (method === 'browser.tabs') return tabs;
      return { method, params, emulated: params };
    },
  };
}

test('MAIN-01 emulation server slice preserves ordered schemas, presets, and forwarding', async () => {
  const broker = fakeBroker();
  const definitions = createEmulationToolDefinitions({ base, browserAction, broker });
  const [emulate, clear] = definitions;
  assert.deepEqual(definitions.map(([name]) => name), ['browser_emulate', 'browser_clear_emulation']);
  assert.deepEqual(definitions.map(([name]) => name), expectedTools.slice(66, 68));
  assert.equal(expectedTools.indexOf('browser_emulate'), 66);
  assert.equal(expectedTools.indexOf('browser_clear_emulation'), 67);
  assert.equal(emulate[1].annotations, browserAction);
  assert.equal(clear[1].annotations, browserAction);

  const schema = emulate[1].inputSchema;
  assert.equal(schema.safeParse({}).success, false);
  assert.equal(schema.safeParse({ preset: 'unknown' }).success, false);
  for (const preset of ['iphone_13', 'pixel_7', 'ipad_mini', 'desktop_1080p']) {
    assert.equal(schema.safeParse({ preset }).success, true, preset);
  }
  assert.equal(schema.safeParse({ touch: false }).success, true, 'the original refine accepts an explicit false touch value');
  assert.equal(schema.safeParse({ position: { x: 1, y: 2 } }).success, false, 'position alone does not satisfy the original refine');
  assert.equal(schema.safeParse({ max_touch_points: 5 }).success, false, 'max_touch_points alone does not satisfy the original refine');
  assert.equal(schema.safeParse({ width: 100, position: { x: 1, y: 2 } }).success, true);
  assert.equal(schema.safeParse({ touch: true, max_touch_points: 5 }).success, true);
  for (const width of [1, 10000]) assert.equal(schema.safeParse({ width }).success, true);
  for (const width of [0, 10001]) assert.equal(schema.safeParse({ width }).success, false);
  for (const device_scale_factor of [0.1, 8]) assert.equal(schema.safeParse({ device_scale_factor }).success, true);
  for (const device_scale_factor of [0.09, 8.01]) assert.equal(schema.safeParse({ device_scale_factor }).success, false);
  assert.equal(schema.safeParse({ touch: true, max_touch_points: 20 }).success, true);
  assert.equal(schema.safeParse({ touch: true, max_touch_points: 21 }).success, false);
  assert.equal(schema.safeParse({ user_agent: 'x'.repeat(512) }).success, true);
  assert.equal(schema.safeParse({ user_agent: 'x'.repeat(513) }).success, false);
  assert.equal(schema.safeParse({ geolocation: { latitude: 1, longitude: 2, accuracy: 100000 } }).success, true);
  assert.equal(schema.safeParse({ geolocation: { latitude: 1, longitude: 2, accuracy: 100001 } }).success, false);
  const clearSchema = z.object(clear[1].inputSchema);
  assert.equal(clearSchema.safeParse({ tab_id: 7 }).success, true);
  assert.equal(clearSchema.safeParse({ tab_id: 0 }).success, false);

  const result = await emulate[1].handler({ preset: 'pixel_7', height: 800, locale: 'fr-FR' });
  const forwarded = broker.calls.at(-1);
  assert.equal(forwarded.method, 'browser.emulate');
  assert.equal(forwarded.params.width, 412);
  assert.equal(forwarded.params.height, 800);
  assert.equal(forwarded.params.locale, 'fr-FR');
  assert.match(forwarded.params.user_agent, /Pixel 7/);
  assert.equal('preset' in forwarded.params, false);
  assert.deepEqual(result, { method: 'browser.emulate', params: forwarded.params, emulated: forwarded.params });

  await emulate[1].handler({ preset: 'desktop_1080p', touch: true, height: undefined });
  const desktop = broker.calls.at(-1).params;
  assert.equal(desktop.width, 1920);
  assert.equal(desktop.height, 1080, 'undefined explicit values do not override preset values');
  assert.equal(desktop.touch, true);

  const clearArgs = { tab_id: 7, foreground: true };
  await clear[1].handler(clearArgs);
  assert.deepEqual(broker.calls.at(-1), {
    method: 'browser.clear_emulation',
    params: clearArgs,
    timeoutMs: undefined,
    options: undefined,
  });
});

test('MAIN-01 emulation composition preserves 107 slots, SEC-09 attach, and exact signals', async (t) => {
  const tabs = [
    { id: 7, attached: true, selected: true, url: 'https://app.example.test/', title: 'App', target_id: 'TARGET-7' },
    { id: 9, attached: false, selected: false, url: 'https://other.example.test/', title: 'Other', target_id: 'TARGET-9' },
  ];
  const broker = fakeBroker(tabs);
  const iso = registerIsolation(t, { prefix: 'hermes-main01-emulation-server-' });
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
  await tools.ready;
  assert.equal(tools.size, 107);
  assert.deepEqual([...tools.keys()], expectedTools);
  assert.deepEqual([...tools.keys()].slice(66, 68), ['browser_emulate', 'browser_clear_emulation']);

  const controller = new AbortController();
  await tools.get('browser_emulate').handler(
    { tab_id: 7, preset: 'pixel_7', height: 800 },
    { signal: controller.signal },
  );
  await tools.get('browser_clear_emulation').handler({ tab_id: 7 }, { signal: controller.signal });
  for (const method of ['browser.emulate', 'browser.clear_emulation']) {
    const call = broker.calls.find((entry) => entry.method === method);
    assert.ok(call, `${method} reached the synthetic broker without confirmation`);
    assert.equal(call.options?.signal, controller.signal, `${method} receives the exact caller signal`);
  }
  assert.equal(broker.calls.find((entry) => entry.method === 'browser.emulate').params.height, 800);
  assert.equal('preset' in broker.calls.find((entry) => entry.method === 'browser.emulate').params, false);
  assert.ok(broker.calls.filter((entry) => entry.method === 'browser.tabs')
    .every((entry) => entry.options?.signal === controller.signal), 'inventory preflights carry the same signal');

  const operationCount = () => broker.calls.filter((entry) => entry.method === 'browser.emulate').length;
  const before = operationCount();
  await assert.rejects(
    tools.get('browser_emulate').handler({ tab_id: 9, width: 400 }, { signal: controller.signal }),
    (error) => error?.code === 'TAB_ATTACH_REQUIRED' && error?.details?.method === 'browser.emulate',
  );
  assert.equal(operationCount(), before, 'an unattached emulation operation must not reach the broker');
});
