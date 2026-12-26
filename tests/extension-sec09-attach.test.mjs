import test from 'node:test';
import assert from 'node:assert/strict';
import { loadBackground } from './extension-background-harness.mjs';

// SEC-09 behavioral attach-matrix tests. These drive the real
// extension/background.js handleRequest through a synthetic Chrome + bridge.
// Each cell of the correction-plan matrix (attached, unattached, ambiguous,
// detach-during-action, duplicate-ID) is exercised against arbitrary tab
// operations, and the narrow select/attach consent path is guarded.

test('SEC-09 unattached: arbitrary evaluate rejects and does NOT auto-attach', async () => {
  const env = await loadBackground({
    tabs: [
      { id: 1, url: 'https://a.test/', active: true },
      { id: 2, url: 'https://b.test/' },
    ],
  });
  await assert.rejects(
    env.request('browser.evaluate', { tab_id: 2, script: '1+1' }),
    /not attached|select_tab|attach/i,
  );
  assert.equal(env.state.attached.has(2), false, 'unattached tab must not be auto-attached');
});

test('SEC-09 unattached: navigate/close/cookies/storage reject without attach', async () => {
  const env = await loadBackground({ tabs: [{ id: 1, url: 'https://a.test/', active: true }, { id: 2, url: 'https://b.test/' }] });
  for (const [method, params] of [
    ['browser.navigate', { tab_id: 2, url: 'https://c.test/' }],
    ['browser.tabs.close', { tab_id: 2, confirm: true }],
    ['browser.cookies_list', { tab_id: 2 }],
    ['browser.storage_kv', { tab_id: 2, action: 'keys', storage: 'local_storage' }],
    ['browser.screenshot', { tab_id: 2 }],
  ]) {
    await assert.rejects(env.request(method, params), /not attached|select_tab|attach/i, `${method} must reject an unattached tab`);
    assert.equal(env.state.attached.has(2), false, `${method} must not auto-attach`);
  }
});

test('SEC-09 no tab_id and nothing attached rejects instead of attaching the active tab', async () => {
  const env = await loadBackground({ tabs: [{ id: 1, url: 'https://a.test/', active: true }] });
  await assert.rejects(env.request('browser.evaluate', { script: '1+1' }), /no attached tabs|select_tab|attach/i);
  assert.equal(env.state.attached.size, 0, 'nothing may be auto-attached');
});

test('SEC-09 attached: an attached tab operates normally', async () => {
  const env = await loadBackground({ tabs: [{ id: 1, url: 'https://a.test/', active: true }] });
  await env.request('browser.select', { tab_id: 1, confirm: true });
  const result = await env.request('browser.evaluate', { tab_id: 1, script: '1+1' });
  assert.equal(result.tab_id, 1);
  assert.equal(result.result, 2);
});

test('SEC-09 consent path: browser.select attaches an unattached tab on demand', async () => {
  const env = await loadBackground({ tabs: [{ id: 1, url: 'https://a.test/', active: true }, { id: 2, url: 'https://b.test/' }] });
  assert.equal(env.state.attached.has(2), false);
  const selected = await env.request('browser.select', { tab_id: 2, confirm: true });
  assert.equal(selected.selected, true);
  assert.equal(env.state.attached.has(2), true, 'select is the consent attach path');
});

test('SEC-09 ambiguous: multiple attached with none selected rejects a no-tab_id op', async () => {
  const env = await loadBackground({
    tabs: [
      { id: 1, url: 'https://a.test/' },
      { id: 2, url: 'https://b.test/' },
      { id: 3, url: 'https://c.test/' },
    ],
  });
  await env.request('browser.select', { tab_id: 1, confirm: true });
  await env.request('browser.select', { tab_id: 2, confirm: true });
  await env.request('browser.select', { tab_id: 3, confirm: true });
  // Detach the selected tab so selection reconciles to null while two remain.
  await env.request('browser.detach', { tab_id: 3, confirm: true });
  assert.equal(env.state.attached.has(1), true);
  assert.equal(env.state.attached.has(2), true);
  // Post-fix the resolver only considers attached tabs and reports the ambiguous
  // no-selection state explicitly; pre-fix it guessed from all open tabs.
  await assert.rejects(env.request('browser.evaluate', { script: '1+1' }), /none is selected/i);
});

test('SEC-09 duplicate IDs fail closed instead of URL/title resolution', async () => {
  const env = await loadBackground({ tabs: [{ id: 1, url: 'https://a.test/', active: true }] });
  await env.request('browser.select', { tab_id: 1, confirm: true });
  env.state.injectDuplicateTabId = 1;
  await assert.rejects(env.request('browser.evaluate', { tab_id: 1, script: '1+1' }), /duplicate tab id/i);
});

test('SEC-09 detach-during-action: a mid-batch detach fails the operation closed', async () => {
  const env = await loadBackground({ tabs: [{ id: 1, url: 'https://a.test/', active: true }] });
  await env.request('browser.select', { tab_id: 1, confirm: true });
  // Detach the tab once the batch is underway (during the first step's page
  // evaluation), simulating a user toolbar detach mid-action. We then yield so
  // the asynchronous detach cleanup (removeAttachedTab) settles before the
  // next step re-validates attachment.
  let detached = false;
  env.state.commandHook = async ({ tabId, method }) => {
    if (!detached && tabId === 1 && method === 'Runtime.evaluate') {
      detached = true;
      env.simulateDetach(1);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const result = await env.request('browser.batch', {
    tab_id: 1,
    steps: [
      { action: 'scroll', direction: 'down', amount: 200 },
      { action: 'scroll', direction: 'down', amount: 200 },
      { action: 'scroll', direction: 'down', amount: 200 },
    ],
  }).catch((error) => ({ failed: { error: error.message } }));
  const completedAll = result.completed === 3 && !result.failed;
  assert.equal(completedAll, false, 'a detach mid-action must fail the operation closed');
  assert.equal(env.state.attached.has(1), false);
});

test('SEC-09 browser-level operations need no attach and attach nothing', async () => {
  const env = await loadBackground({ tabs: [{ id: 1, url: 'https://a.test/', active: true }] });
  const windows = await env.request('browser.windows_list', {});
  assert.ok(Array.isArray(windows.windows));
  const bookmarks = await env.request('browser.bookmarks_list', {});
  assert.ok(Array.isArray(bookmarks.bookmarks));
  assert.equal(env.state.attached.size, 0, 'browser-level ops must not auto-attach a tab');
});

test('SEC-08 target_id is added additively to attached tab metadata', async () => {
  const env = await loadBackground({ tabs: [{ id: 1, url: 'https://a.test/', active: true }, { id: 2, url: 'https://b.test/' }] });
  await env.request('browser.select', { tab_id: 1, confirm: true });
  const tabs = await env.request('browser.tabs', {});
  const attached = tabs.find((tab) => tab.id === 1);
  const unattached = tabs.find((tab) => tab.id === 2);
  assert.equal(attached.target_id, 'TARGET_1', 'attached tab exposes its stable target_id');
  assert.equal(attached.attached, true);
  assert.equal(unattached.target_id, undefined, 'target_id is additive and only present when known');
  // Pre-existing fields are preserved.
  assert.equal(attached.url, 'https://a.test/');
  assert.equal(typeof attached.title, 'string');
});
