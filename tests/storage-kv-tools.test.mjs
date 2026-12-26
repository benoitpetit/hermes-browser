import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

test('browser_storage KV forwards keys/get and enforces confirm for writes', async (t) => {
  const iso = registerIsolation(t);
  const calls = [];
  const broker = {
    status: () => ({ connected: false, attachedTabs: [] }),
    request: async (method, params) => {
      calls.push([method, params]);
      if (method === 'browser.tabs') {
        // SEC-09 inventory fixture: tab 7 is attached on an http(s) origin.
        return [{ id: 7, attached: true, selected: true, url: 'https://example.test/', title: 'Example', target_id: 'TARGET-7' }];
      }
      return { tab_id: params.tab_id, origin: 'https://example.test', found: true, value: 'ok', redacted: false };
    },
  };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  const kvCalls = () => calls.filter(([method]) => method === 'browser.storage_kv');

  const got = await tools.get('browser_storage').handler({
    tab_id: 7,
    action: 'get',
    storage: 'local_storage',
    key: 'plain',
    redact: false,
  });
  assert.equal(got.value, 'ok');
  assert.equal(kvCalls().at(-1)[0], 'browser.storage_kv');
  assert.equal(kvCalls().at(-1)[1].action, 'get');
  assert.equal(kvCalls().at(-1)[1].storage, 'local_storage');
  assert.equal(kvCalls().at(-1)[1].key, 'plain');
  assert.equal(kvCalls().at(-1)[1].redact, false);

  const listed = await tools.get('browser_storage').handler({ tab_id: 7, action: 'keys', storage: 'session_storage' });
  assert.equal(listed.found, true);
  assert.equal(kvCalls().at(-1)[0], 'browser.storage_kv');
  assert.equal(kvCalls().at(-1)[1].redact, true);
  assert.equal(kvCalls().at(-1)[1].storage, 'session_storage');

  const beforeRejected = kvCalls().length;
  await assert.rejects(
    tools.get('browser_storage').handler({ tab_id: 7, action: 'set', storage: 'local_storage', key: 'x', value: 'y' }),
    /requires confirm: true/,
  );
  assert.equal(kvCalls().length, beforeRejected, 'unconfirmed writes never reach the broker');

  await tools.get('browser_storage').handler({
    tab_id: 7,
    action: 'delete',
    storage: 'local_storage',
    key: 'x',
    confirm: true,
  });
  assert.equal(kvCalls().at(-1)[1].confirm, true);
  assert.equal(kvCalls().at(-1)[1].action, 'delete');

  await assert.rejects(
    tools.get('browser_storage').handler({ action: 'get', storage: 'local_storage', key: 'x' }),
    /require tab_id/,
  );
});
