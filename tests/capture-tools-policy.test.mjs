import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { createBrowserTools } from '../src/browser-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

const DISABLED_SECTIONS = {
  include_network: false,
  include_console: false,
  include_dom: false,
  include_frames: false,
  include_scripts: false,
  include_screenshots: false,
};

test('REL-12 browser_capture_case does not mutate the signal-facade broker or recurse', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-capture-signal-facade-' });
  const controller = new AbortController();
  const calls = [];
  let requestWrites = 0;
  const originalRequest = async (method, params, timeoutMs, options) => {
    calls.push({ method, params, timeoutMs, options });
    if (method === 'browser.network.list') return [];
    throw new Error(`Unexpected broker method: ${method}`);
  };
  const broker = {
    status: () => ({ connected: true, attachedTabs: [{ id: 1 }] }),
    get request() { return originalRequest; },
    set request(_value) {
      requestWrites += 1;
      throw new Error('broker.request must not be mutated by capture signal scoping');
    },
  };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));

  const result = await tools.get('browser_capture_case').handler({
    tab_id: 1,
    output_dir: path.join(iso.root, 'capture'),
    ...DISABLED_SECTIONS,
    include_network: true,
    confirm: true,
  }, { signal: controller.signal });

  assert.equal(result.status, 'complete');
  assert.equal(result.counts.network, 0);
  assert.equal(requestWrites, 0, 'capture scoping must not write through the broker Proxy');
  assert.equal(calls.length, 1, 'the capture must make exactly one network-list request, not recurse');
  assert.equal(calls[0].method, 'browser.network.list');
  assert.equal(calls[0].options?.signal, controller.signal);
});

test('REL-02 browser_capture_case wires the explicit allow_refetch opt-in', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-capture-tool-policy-' });
  const root = iso.root;
  const broker = {
    status: () => ({ connected: true, attachedTabs: [{ id: 1 }] }),
    request: async () => { throw new Error('No browser request was expected for an empty capture.'); },
  };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
  const capture = tools.get('browser_capture_case');
  const parsed = capture.inputSchema.safeParse({
    tab_id: 1,
    output_dir: path.join(root, 'capture'),
    ...DISABLED_SECTIONS,
    allow_refetch: true,
  });
  assert.equal(parsed.success, true);
  const result = await capture.handler({
    tab_id: 1,
    output_dir: path.join(root, 'capture'),
    ...DISABLED_SECTIONS,
    allow_refetch: true,
    confirm: true,
  });
  assert.equal(result.manifest.options.allowRefetch, true);
  assert.ok(result.warnings.some((warning) => /credentials|cookies|network side effects/i.test(warning)));
});
