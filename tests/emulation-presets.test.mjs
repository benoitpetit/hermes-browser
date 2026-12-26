import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

function fakeBroker() {
  return {
    agentTabIds: new Set(),
    calls: [],
    status: () => ({ connected: false, attachedTabs: [] }),
    request(method, params) {
      this.calls.push({ method, params });
      return Promise.resolve({ emulated: params });
    },
  };
}

test('browser_emulate presets expand and explicit options override them', async (t) => {
  const iso = registerIsolation(t);
  const broker = fakeBroker();
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  const schema = tools.get('browser_emulate').inputSchema;
  assert.equal(schema.safeParse({}).success, false);
  assert.equal(schema.safeParse({ preset: 'unknown' }).success, false);
  assert.equal(schema.safeParse({ preset: 'iphone_13' }).success, true);

  await tools.get('browser_emulate').handler({ preset: 'iphone_13' });
  const iphone = broker.calls.at(-1).params;
  assert.equal(iphone.width, 390);
  assert.equal(iphone.height, 844);
  assert.equal(iphone.device_scale_factor, 3);
  assert.equal(iphone.mobile, true);
  assert.equal(iphone.touch, true);
  assert.equal(iphone.platform, 'iPhone');
  assert.match(iphone.user_agent, /iPhone/);
  assert.equal('preset' in iphone, false);

  await tools.get('browser_emulate').handler({ preset: 'pixel_7', height: 800, locale: 'fr-FR' });
  const pixel = broker.calls.at(-1).params;
  assert.equal(pixel.width, 412);
  assert.equal(pixel.height, 800);
  assert.equal(pixel.locale, 'fr-FR');
  assert.match(pixel.user_agent, /Pixel 7/);

  await tools.get('browser_emulate').handler({ preset: 'desktop_1080p', touch: true });
  const desktop = broker.calls.at(-1).params;
  assert.equal(desktop.width, 1920);
  assert.equal(desktop.height, 1080);
  assert.equal(desktop.touch, true);
});
