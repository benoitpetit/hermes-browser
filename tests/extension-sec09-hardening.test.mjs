import test from 'node:test';
import assert from 'node:assert/strict';
import { loadBackground } from './extension-background-harness.mjs';

// Adversarial-review hardening: input validation fail-closed, consent on the
// narrow select/attach path, and tab_groups/download data-exposure fixes.
// All drive the real extension/background.js through the synthetic harness.

async function attachedEnv(options = {}) {
  const env = await loadBackground({
    tabs: [{ id: 1, url: 'https://a.test/', active: true }, { id: 2, url: 'https://b.test/' }],
    ...options,
  });
  await env.request('browser.select', { tab_id: 1, confirm: true });
  return env;
}

test('select/attach consent path requires confirm: true', async () => {
  const env = await loadBackground({ tabs: [{ id: 1, url: 'https://a.test/', active: true }, { id: 2, url: 'https://b.test/' }] });
  await assert.rejects(env.request('browser.select', { tab_id: 2 }), /confirm: true/i);
  assert.equal(env.state.attached.has(2), false, 'select without confirm must not attach');
  const ok = await env.request('browser.select', { tab_id: 2, confirm: true });
  assert.equal(ok.selected, true);
  assert.equal(env.state.attached.has(2), true);
});

test('malformed tab_id fails closed instead of falling back to the selected tab', async () => {
  const env = await attachedEnv();
  await env.request('browser.select', { tab_id: 2, confirm: true });
  await env.request('browser.select', { tab_id: 1, confirm: true }); // selected = 1
  // Realistic JSON-malformed tab_id values. (NaN is not representable over the
  // JSON bridge — it serializes to null, which legitimately means "not provided".)
  for (const bad of ['2', 2.5, true, -3, 0, {}, []]) {
    await assert.rejects(
      env.request('browser.evaluate', { tab_id: bad, script: '1+1' }),
      /tab_id|positive integer|invalid/i,
      `malformed tab_id ${JSON.stringify(bad)} must be rejected`,
    );
  }
});

test('partial tab_ids are rejected, not silently filtered', async () => {
  const env = await attachedEnv();
  await env.request('browser.select', { tab_id: 2, confirm: true });
  await assert.rejects(
    env.request('browser.tabs.close_many', { tab_ids: [1, 'bad', 2], confirm: true }),
    /positive integer|invalid|tab_ids/i,
  );
  assert.equal(env.state.tabs.has(1), true, 'tab 1 must not be closed when the list is malformed');
  assert.equal(env.state.tabs.has(2), true, 'tab 2 must not be closed when the list is malformed');
});

test('tabs.close rejects a duplicate/ambiguous tab id', async () => {
  const env = await attachedEnv();
  env.state.injectDuplicateTabId = 1;
  await assert.rejects(env.request('browser.tabs.close', { tab_id: 1, confirm: true }), /duplicate tab id/i);
  assert.equal(env.state.tabs.has(1), true, 'tab must not be closed when its id is duplicated');
});

test('cookies_list rejects a falsy tab.url before any CDP call', async () => {
  const env = await attachedEnv();
  env.state.tabs.get(1).url = '';
  env.commands.length = 0;
  await assert.rejects(env.request('browser.cookies_list', { tab_id: 1 }), /url|origin|http/i);
  const cdpCalls = env.commands.filter((c) => c.method === 'Network.getCookies' || c.method === 'Runtime.evaluate');
  assert.equal(cdpCalls.length, 0, 'no CDP call may be made for a tab without a URL');
});

test('tab_groups save with group_id cannot bypass consent', async () => {
  const env = await loadBackground({
    tabs: [{ id: 1, url: 'https://a.test/', active: true, groupId: 5 }],
    storageLocal: {},
  });
  // No attach, no confirm: saving a group by id reads+persists tab URLs and must be gated.
  await assert.rejects(env.request('browser.tab_groups', { action: 'save', group_id: 5 }), /confirm: true|attach|select/i);
});

test('tab_groups reorder must not inject arbitrary URLs into a saved group', async () => {
  const env = await loadBackground({
    tabs: [{ id: 1, url: 'https://a.test/', active: true }],
    storageLocal: {
      savedTabGroups: [{ id: 'g1', name: 'G', color: 'blue', tabs: [{ url: 'https://a.test/', title: 'A' }], createdAt: 1 }],
    },
  });
  await assert.rejects(
    env.request('browser.tab_groups', { action: 'reorder', saved_id: 'g1', tab_order: ['https://a.test/', 'https://evil.test/'], confirm: true }),
    /not part of|unknown|saved group/i,
  );
});
