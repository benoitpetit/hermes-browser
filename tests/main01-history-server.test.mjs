import assert from 'node:assert/strict';
import test from 'node:test';
import { createHistoryToolDefinitions } from '../src/history-tools.mjs';
import { httpOnlyUrl } from '../src/http-only-url.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const destructiveAction = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

function fakeBroker() {
  return {
    agentTabIds: new Set(),
    calls: [],
    status: () => ({ connected: false, attachedTabs: [] }),
    async request(method, params, timeoutMs, options) {
      this.calls.push({ method, params, timeoutMs, options });
      if (method === 'browser.tabs') return [];
      if (method === 'browser.history_list') return { history: [] };
      return { method, params, deleted: true };
    },
  };
}

test('MAIN-01 history server slice preserves shared URL policy, schemas, order, and forwarding', async () => {
  const urlSchema = httpOnlyUrl('browser_history_delete url');
  for (const value of ['http://example.com', 'https://example.com/path', 'https:///missing-host']) {
    assert.equal(urlSchema.safeParse(value).success, true, `${value} follows the existing normalizer`);
  }
  for (const value of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,hello',
    'chrome://settings',
    'https://user:pass@example.com/',
    'https://',
    `https://example.com/${'x'.repeat(4000)}`,
  ]) assert.equal(urlSchema.safeParse(value).success, false, value);

  const broker = fakeBroker();
  const definitions = createHistoryToolDefinitions({ readOnly, destructiveAction, broker });
  const [list, remove] = definitions;
  assert.deepEqual(definitions.map(([name]) => name), ['browser_history_list', 'browser_history_delete']);
  assert.deepEqual(definitions.map(([name]) => name), expectedTools.slice(85, 87));
  assert.equal(expectedTools.indexOf('browser_history_list'), 85);
  assert.equal(expectedTools.indexOf('browser_history_delete'), 86);
  assert.equal(list[1].annotations, readOnly);
  assert.equal(remove[1].annotations, destructiveAction);

  const listSchema = list[1].inputSchema;
  const defaults = listSchema.parse({});
  assert.equal(defaults.maxResults, 100);
  assert.equal(defaults.redact, true);
  assert.equal(listSchema.safeParse({ query: 'x'.repeat(500) }).success, true);
  assert.equal(listSchema.safeParse({ query: 'x'.repeat(501) }).success, false);
  for (const maxResults of [1, 1000]) assert.equal(listSchema.safeParse({ maxResults }).success, true);
  for (const maxResults of [0, 1001, 1.5]) assert.equal(listSchema.safeParse({ maxResults }).success, false);
  assert.equal(listSchema.safeParse({ startTime: 1.5 }).success, false);

  const deleteSchema = remove[1].inputSchema;
  assert.equal(deleteSchema.parse({ url: 'https://example.com/old' }).dry_run, false);
  assert.equal(deleteSchema.safeParse({ url: 'https://example.com/old' }).success, true);
  assert.equal(deleteSchema.safeParse({ startTime: 1, endTime: 2 }).success, true);
  assert.equal(deleteSchema.safeParse({}).success, false);
  assert.equal(deleteSchema.safeParse({ startTime: 1 }).success, false);
  assert.equal(deleteSchema.safeParse({ endTime: 2 }).success, false);
  assert.equal(deleteSchema.safeParse({ url: 'file:///etc/passwd' }).success, false);
  assert.equal(deleteSchema.safeParse({ url: 'javascript:alert(1)' }).success, false);

  const listArgs = { query: 'docs', startTime: 0, endTime: 20, maxResults: 500 };
  const listed = await list[1].handler(listArgs);
  assert.deepEqual(broker.calls.at(-1), {
    method: 'browser.history_list',
    params: { ...listArgs, redact: true },
    timeoutMs: undefined,
    options: undefined,
  });
  assert.deepEqual(listed, { history: [] });
  await list[1].handler({ redact: false });
  assert.equal(broker.calls.at(-1).params.redact, false);

  const rangeArgs = { startTime: 1, endTime: 2, dry_run: false };
  await remove[1].handler(rangeArgs);
  assert.deepEqual(broker.calls.at(-1), {
    method: 'browser.history_delete',
    params: rangeArgs,
    timeoutMs: undefined,
    options: undefined,
  });
});

test('MAIN-01 history composition preserves 107 slots, SEC-13 gates, and exact signals', async (t) => {
  const broker = fakeBroker();
  const iso = registerIsolation(t, { prefix: 'hermes-main01-history-server-' });
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
  await tools.ready;
  assert.equal(tools.size, 107);
  assert.deepEqual([...tools.keys()], expectedTools);
  assert.deepEqual([...tools.keys()].slice(85, 87), ['browser_history_list', 'browser_history_delete']);

  const controller = new AbortController();
  await tools.get('browser_history_list').handler({ maxResults: 5 }, { signal: controller.signal });
  const listCall = broker.calls.find((call) => call.method === 'browser.history_list');
  assert.equal(listCall.params.maxResults, 5);
  assert.equal(listCall.params.redact, true);
  assert.equal(listCall.options?.signal, controller.signal);
  await tools.get('browser_history_list').handler({ redact: false }, { signal: controller.signal });
  assert.equal(broker.calls.filter((call) => call.method === 'browser.history_list').at(-1).params.redact, false);

  const deleteArgs = { url: 'https://example.test/old' };
  const beforeDenial = broker.calls.length;
  await assert.rejects(
    tools.get('browser_history_delete').handler(deleteArgs),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  assert.equal(broker.calls.length, beforeDenial);
  const plan = await tools.get('browser_history_delete').handler({ ...deleteArgs, dry_run: true });
  assert.equal(plan.dry_run, true);
  assert.equal(plan.confirm_required, true);
  assert.equal(broker.calls.length, beforeDenial);

  await tools.get('browser_history_delete').handler(
    { ...deleteArgs, confirm: true },
    { signal: controller.signal },
  );
  const deleteCall = broker.calls.find((call) => call.method === 'browser.history_delete');
  assert.ok(deleteCall, 'confirmed history deletion reached the synthetic broker');
  assert.equal(deleteCall.options?.signal, controller.signal);
});
