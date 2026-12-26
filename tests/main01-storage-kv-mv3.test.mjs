import assert from 'node:assert/strict';
import test from 'node:test';
import { createStorageKvHandler } from '../extension/storage-kv-handler.mjs';
import { EXTENSION_ALLOWLIST } from '../scripts/release-allowlists.mjs';
import { loadBackground } from './extension-background-harness.mjs';

const TAB_URL = 'https://app.example.test/';

function directFixture(overrides = {}) {
  const calls = { getTab: [], sendCommand: [], isolatedContext: [] };
  const tab = overrides.tab ?? { id: 1, url: TAB_URL };
  const handler = createStorageKvHandler({
    getTab: async (tabId) => {
      calls.getTab.push(tabId);
      return tab;
    },
    sendCommand: async (tabId, method, params) => {
      calls.sendCommand.push({ tabId, method, params });
      return overrides.sendCommandResult ?? { result: { value: { ok: true, found: true, value: 'REAL' } } };
    },
    isolatedContext: async (tabId) => {
      calls.isolatedContext.push(tabId);
      return 42;
    },
  });
  return { calls, handler };
}

test('MAIN-01 storage_kv MV3 factory requires its Chrome and isolated-world surfaces', () => {
  assert.throws(() => createStorageKvHandler({}), TypeError);
  assert.throws(() => createStorageKvHandler({ getTab: async () => ({}) }), /sendCommand is required/);
  assert.throws(
    () => createStorageKvHandler({ getTab: async () => ({}), sendCommand: async () => ({}) }),
    /isolatedContext is required/,
  );
});

test('MAIN-01 storage_kv MV3 run preserves gate order, expression building, and error paths', async () => {
  // Confirm gate fires BEFORE any tab lookup or CDP call (direct call: the
  // policy module message; through real dispatch the SEC-13 gate fires first).
  {
    const f = directFixture();
    await assert.rejects(
      () => f.handler.run(1, { action: 'set', storage: 'local_storage', key: 'x', value: 'y' }),
      /browser_storage action set requires confirm: true\./,
    );
    await assert.rejects(
      () => f.handler.run(1, { action: 'delete', storage: 'local_storage', key: 'x' }),
      /browser_storage action delete requires confirm: true\./,
    );
    assert.equal(f.calls.getTab.length, 0, 'the confirm gate precedes the tab lookup');
    assert.equal(f.calls.sendCommand.length, 0);
  }
  // Reads need no confirm.
  {
    const f = directFixture();
    const got = await f.handler.run(1, { action: 'get', storage: 'local_storage', key: 'k' });
    assert.deepEqual(got, { tab_id: 1, origin: 'https://app.example.test', ok: true, found: true, value: 'REAL' });
  }
  // Origin scope: cross-origin rejected before any isolated-world or CDP call.
  {
    const f = directFixture();
    await assert.rejects(
      () => f.handler.run(1, { action: 'get', storage: 'local_storage', key: 'k', origin: 'https://evil.test' }),
      /browser\.storage_kv origin https:\/\/evil\.test does not match the attached tab origin https:\/\/app\.example\.test\./,
    );
    assert.equal(f.calls.isolatedContext.length, 0);
    assert.equal(f.calls.sendCommand.length, 0);
  }
  // Non-http(s) tab origin rejected by the scope policy.
  {
    const f = directFixture({ tab: { id: 1, url: 'about:blank' } });
    await assert.rejects(
      () => f.handler.run(1, { action: 'get', storage: 'local_storage', key: 'k' }),
      /browser\.storage_kv requires an attached tab on an http\(s\) origin\./,
    );
    assert.equal(f.calls.sendCommand.length, 0);
  }
  // Expression building: defaults and explicit overrides reach the CDP call,
  // with the isolated-world contextId and the exact evaluate flags.
  {
    const f = directFixture();
    await f.handler.run(1, { action: 'get', key: 'k' });
    assert.deepEqual(f.calls.isolatedContext, [1]);
    assert.equal(f.calls.sendCommand.length, 1);
    const call = f.calls.sendCommand[0];
    assert.equal(call.tabId, 1);
    assert.equal(call.method, 'Runtime.evaluate');
    assert.equal(call.params.contextId, 42);
    assert.equal(call.params.awaitPromise, true);
    assert.equal(call.params.returnByValue, true);
    assert.equal(call.params.userGesture, true);
    const expression = String(call.params.expression);
    assert.match(expression, /^\(async function storageKv\(params\) \{/);
    // Defaults: storage local_storage, limit 100, maxChars 20000, redact true;
    // undefined store/value are dropped by JSON.stringify.
    assert.ok(expression.includes('"storage":"local_storage"'), 'default storage');
    assert.ok(expression.includes('"limit":100'), 'default limit');
    assert.ok(expression.includes('"maxChars":20000'), 'default maxChars');
    assert.ok(expression.includes('"redact":true'), 'default redact');
    assert.ok(!expression.includes('"store"'), 'undefined store dropped');
    assert.ok(!expression.includes('"value"'), 'undefined value dropped');
  }
  {
    const f = directFixture();
    await f.handler.run(1, {
      action: 'set', storage: 'session_storage', store: 's', key: 'k', value: 'v',
      limit: 5, max_chars: 100, redact: false, confirm: true,
    });
    const expression = String(f.calls.sendCommand[0].params.expression);
    assert.ok(expression.includes('"storage":"session_storage"'));
    assert.ok(expression.includes('"store":"s"'));
    assert.ok(expression.includes('"value":"v"'));
    assert.ok(expression.includes('"limit":5'));
    assert.ok(expression.includes('"maxChars":100'));
    assert.ok(expression.includes('"redact":false'));
  }
  // exceptionDetails error paths.
  {
    const f = directFixture({ sendCommandResult: { exceptionDetails: { exception: { description: 'boom' } } } });
    await assert.rejects(() => f.handler.run(1, { action: 'get', key: 'k' }), /^Error: boom$/);
  }
  {
    const f = directFixture({ sendCommandResult: { exceptionDetails: { text: 'plain fail' } } });
    await assert.rejects(() => f.handler.run(1, { action: 'get', key: 'k' }), /^Error: plain fail$/);
  }
  {
    const f = directFixture({ sendCommandResult: { exceptionDetails: {} } });
    await assert.rejects(() => f.handler.run(1, { action: 'get', key: 'k' }), /storage KV evaluation failed\./);
  }
  // In-page value.ok === false error paths.
  {
    const f = directFixture({ sendCommandResult: { result: { value: { ok: false, error: 'kv broken' } } } });
    await assert.rejects(() => f.handler.run(1, { action: 'get', key: 'k' }), /^Error: kv broken$/);
  }
  {
    const f = directFixture({ sendCommandResult: { result: { value: { ok: false } } } });
    await assert.rejects(() => f.handler.run(1, { action: 'get', key: 'k' }), /storage KV failed\./);
  }
  // A missing value spreads nothing into the result.
  {
    const f = directFixture({ sendCommandResult: { result: {} } });
    const got = await f.handler.run(1, { action: 'get', key: 'k' });
    assert.deepEqual(got, { tab_id: 1, origin: 'https://app.example.test' });
  }
  // The ...value spread comes LAST: conflicting value keys override the
  // handler-computed tab_id/origin (pins the spread order).
  {
    const f = directFixture({
      sendCommandResult: { result: { value: { ok: true, tab_id: 999, origin: 'https://override.test' } } },
    });
    const got = await f.handler.run(1, { action: 'get', key: 'k' });
    assert.deepEqual(got, { tab_id: 999, origin: 'https://override.test', ok: true });
  }
});

test('MAIN-01 real extension dispatch preserves storage_kv gates, results, and release input', async () => {
  assert.equal(EXTENSION_ALLOWLIST.includes('storage-kv-handler.mjs'), true);
  const env = await loadBackground({
    tabs: [{ id: 1, url: TAB_URL, active: true }],
    seedLocalStorage: { k: 'REAL', token: 'sekret' },
  });
  await env.request('browser.select', { tab_id: 1, confirm: true });

  // Reads: full result shape, sensitive-key redaction by default.
  const got = await env.request('browser.storage_kv', { tab_id: 1, action: 'get', storage: 'local_storage', key: 'k', redact: false });
  assert.deepEqual(got, {
    tab_id: 1, origin: 'https://app.example.test', storage: 'local_storage', action: 'get', key: 'k',
    found: true, value: 'REAL', redacted: false, reason: null, truncated: false, chars: 4,
  });
  const sensitive = await env.request('browser.storage_kv', { tab_id: 1, action: 'get', storage: 'local_storage', key: 'token' });
  assert.equal(sensitive.value, '[REDACTED]');
  assert.equal(sensitive.redacted, true);
  assert.equal(sensitive.reason, 'sensitive_key');

  // The evaluate runs inside the isolated world with a contextId (SEC-12).
  const cookieCalls = env.evaluateCalls.filter((call) => String(call.expression).includes('storageKv'));
  assert.ok(cookieCalls.length > 0, 'the storageKv expression ran');
  for (const call of cookieCalls) {
    assert.notEqual(call.contextId, null, 'storage KV must pass an isolated-world contextId');
    assert.equal(call.world, 'isolated');
  }

  // Writes: SEC-13 gate fires before the handler; no evaluate call is made.
  env.commands.length = 0;
  await assert.rejects(
    env.request('browser.storage_kv', { tab_id: 1, action: 'set', storage: 'local_storage', key: 'x', value: 'y' }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  await assert.rejects(
    env.request('browser.storage_kv', { tab_id: 1, action: 'delete', storage: 'local_storage', key: 'k' }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  assert.equal(env.commands.filter((c) => c.method === 'Runtime.evaluate').length, 0, 'unconfirmed writes never reach CDP');

  // Confirmed writes round-trip.
  const set = await env.request('browser.storage_kv', { tab_id: 1, action: 'set', storage: 'local_storage', key: 'x', value: 'y', confirm: true });
  assert.equal(set.written, true);
  const after = await env.request('browser.storage_kv', { tab_id: 1, action: 'get', storage: 'local_storage', key: 'x', redact: false });
  assert.equal(after.value, 'y');
  const deleted = await env.request('browser.storage_kv', { tab_id: 1, action: 'delete', storage: 'local_storage', key: 'x', confirm: true });
  assert.deepEqual({ existed: deleted.existed, deleted: deleted.deleted }, { existed: true, deleted: true });

  // Cross-origin origin is rejected by the scope policy.
  await assert.rejects(
    env.request('browser.storage_kv', { tab_id: 1, action: 'get', storage: 'local_storage', key: 'k', origin: 'https://evil.test' }),
    /does not match the attached tab origin/,
  );

  // Non-http(s) tab origin.
  const env2 = await loadBackground({ tabs: [{ id: 1, url: 'about:blank', active: true }] });
  await env2.request('browser.select', { tab_id: 1, confirm: true });
  await assert.rejects(
    env2.request('browser.storage_kv', { tab_id: 1, action: 'get', storage: 'local_storage', key: 'k' }),
    /requires an attached tab on an http\(s\) origin\./,
  );
});
