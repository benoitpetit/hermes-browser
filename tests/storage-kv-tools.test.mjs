import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserTools } from '../src/browser-tools.mjs';

test('browser_storage KV forwards keys/get and enforces confirm for writes', async () => {
  const calls = [];
  const broker = {
    status: () => ({ connected: false, attachedTabs: [] }),
    request: async (method, params) => {
      calls.push([method, params]);
      return { tab_id: params.tab_id, origin: 'https://example.test', found: true, value: 'ok', redacted: false };
    },
  };
  const tools = createBrowserTools(broker);

  const got = await tools.get('browser_storage').handler({
    tab_id: 7,
    action: 'get',
    storage: 'local_storage',
    key: 'plain',
    redact: false,
  });
  assert.equal(got.value, 'ok');
  assert.equal(calls.at(-1)[0], 'browser.storage_kv');
  assert.equal(calls.at(-1)[1].action, 'get');
  assert.equal(calls.at(-1)[1].storage, 'local_storage');
  assert.equal(calls.at(-1)[1].key, 'plain');
  assert.equal(calls.at(-1)[1].redact, false);

  const listed = await tools.get('browser_storage').handler({ tab_id: 7, action: 'keys', storage: 'session_storage' });
  assert.equal(listed.found, true);
  assert.equal(calls.at(-1)[0], 'browser.storage_kv');
  assert.equal(calls.at(-1)[1].redact, true);
  assert.equal(calls.at(-1)[1].storage, 'session_storage');

  await assert.rejects(
    tools.get('browser_storage').handler({ tab_id: 7, action: 'set', storage: 'local_storage', key: 'x', value: 'y' }),
    /requires confirm: true/,
  );
  assert.equal(calls.length, 2);

  await tools.get('browser_storage').handler({
    tab_id: 7,
    action: 'delete',
    storage: 'local_storage',
    key: 'x',
    confirm: true,
  });
  assert.equal(calls.at(-1)[1].confirm, true);
  assert.equal(calls.at(-1)[1].action, 'delete');

  await assert.rejects(
    tools.get('browser_storage').handler({ action: 'get', storage: 'local_storage', key: 'x' }),
    /require tab_id/,
  );
});