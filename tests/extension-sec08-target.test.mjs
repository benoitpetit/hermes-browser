import test from 'node:test';
import assert from 'node:assert/strict';
import { loadBackground } from './extension-background-harness.mjs';

// SEC-08 adversarial-review: stable target identity must be resolved via the
// SESSION-SCOPED Target.getTargetInfo, never the browser-wide Target.getTargets
// first-page pick and never URL/title. Missing/ambiguous/non-page/stale current
// targets fail closed. The harness now returns ALL pages from Target.getTargets
// (so a first-page pick is observably wrong) and only the session's target from
// Target.getTargetInfo, so it cannot mask browser-wide vs session-scoped behavior.

test('SEC-08 multiple pages: attaching tab 2 resolves tab 2 target, not the first page', async () => {
  const env = await loadBackground({
    tabs: [{ id: 1, url: 'https://a.test/', active: true }, { id: 2, url: 'https://b.test/' }],
  });
  await env.request('browser.select', { tab_id: 2, confirm: true });
  const tabs = await env.request('browser.tabs', {});
  const tab2 = tabs.find((t) => t.id === 2);
  // Browser-wide Target.getTargets returns [TARGET_1, TARGET_2]; a first-page pick
  // would wrongly assign TARGET_1 to tab 2. Session-scoped getTargetInfo gives TARGET_2.
  assert.equal(tab2.target_id, 'TARGET_2', 'tab 2 must get its own target id, not the first page');
  // Prove the session-scoped mechanism was used for resolution.
  const infoCalls = env.commands.filter((c) => c.method === 'Target.getTargetInfo' && c.tabId === 2);
  assert.ok(infoCalls.length > 0, 'Target.getTargetInfo must be used for the attached tab');
});

test('SEC-08 missing current target fails closed (attach refused, nothing attached)', async () => {
  const env = await loadBackground({ tabs: [{ id: 1, url: 'https://a.test/', active: true }] });
  env.state.targetInfoBehavior = { mode: 'missing' };
  await assert.rejects(env.request('browser.select', { tab_id: 1, confirm: true }), /target id|missing|ambiguous|refusing/i);
  assert.equal(env.state.attached.has(1), false, 'failed target resolution must not leave an attached session');
});

test('SEC-08 ambiguous current target (empty targetId) fails closed', async () => {
  const env = await loadBackground({ tabs: [{ id: 1, url: 'https://a.test/', active: true }] });
  env.state.targetInfoBehavior = { mode: 'ambiguous' };
  await assert.rejects(env.request('browser.select', { tab_id: 1, confirm: true }), /target id|ambiguous|refusing/i);
  assert.equal(env.state.attached.has(1), false);
});

test('SEC-08 non-page current target fails closed', async () => {
  const env = await loadBackground({ tabs: [{ id: 1, url: 'https://a.test/', active: true }] });
  env.state.targetInfoBehavior = { mode: 'notpage' };
  await assert.rejects(env.request('browser.select', { tab_id: 1, confirm: true }), /not a page|non-page/i);
  assert.equal(env.state.attached.has(1), false);
});

test('SEC-08 stale current target (session gone) fails closed', async () => {
  const env = await loadBackground({ tabs: [{ id: 1, url: 'https://a.test/', active: true }] });
  env.state.targetInfoBehavior = { mode: 'stale' };
  await assert.rejects(env.request('browser.select', { tab_id: 1, confirm: true }), /stale|target|session/i);
  assert.equal(env.state.attached.has(1), false);
});

test('SEC-08 target_id metadata stays correct across two attached tabs', async () => {
  const env = await loadBackground({
    tabs: [{ id: 1, url: 'https://a.test/', active: true }, { id: 2, url: 'https://b.test/' }],
  });
  await env.request('browser.select', { tab_id: 1, confirm: true });
  await env.request('browser.select', { tab_id: 2, confirm: true });
  const tabs = await env.request('browser.tabs', {});
  assert.equal(tabs.find((t) => t.id === 1).target_id, 'TARGET_1');
  assert.equal(tabs.find((t) => t.id === 2).target_id, 'TARGET_2');
});

test('SEC-08 MV3 worker restart rebuilds each attached tab exact target_id', async () => {
  const beforeRestart = await loadBackground({
    tabs: [{ id: 1, url: 'https://a.test/', active: true }, { id: 2, url: 'https://b.test/' }],
  });
  await beforeRestart.request('browser.select', { tab_id: 1, confirm: true });
  await beforeRestart.request('browser.select', { tab_id: 2, confirm: true });
  const commandCount = beforeRestart.commands.length;

  // Chrome keeps the debugger sessions and storage.session alive while the
  // service worker's in-memory attachedTabs/attachedTargets maps are destroyed.
  const afterRestart = await loadBackground({ state: beforeRestart.state });
  const tabs = await afterRestart.request('browser.tabs', {});
  assert.equal(tabs.find((tab) => tab.id === 1)?.attached, true);
  assert.equal(tabs.find((tab) => tab.id === 2)?.attached, true);
  assert.equal(tabs.find((tab) => tab.id === 1)?.target_id, 'TARGET_1');
  assert.equal(tabs.find((tab) => tab.id === 2)?.target_id, 'TARGET_2');

  const recoveryInfoCalls = afterRestart.commands.slice(commandCount).filter(
    (command) => command.method === 'Target.getTargetInfo',
  );
  assert.deepEqual(new Set(recoveryInfoCalls.map((command) => command.tabId)), new Set([1, 2]));
});

test('SEC-08 worker recovery fails closed when a stable target id cannot be resolved', async () => {
  const beforeRestart = await loadBackground({ tabs: [{ id: 1, url: 'https://a.test/', active: true }] });
  await beforeRestart.request('browser.select', { tab_id: 1, confirm: true });
  beforeRestart.state.targetInfoBehavior = { mode: 'missing' };

  const afterRestart = await loadBackground({ state: beforeRestart.state });
  const tabs = await afterRestart.request('browser.tabs', {});
  assert.equal(tabs.find((tab) => tab.id === 1)?.attached, false);
  assert.equal(Object.hasOwn(tabs.find((tab) => tab.id === 1) ?? {}, 'target_id'), false);
  assert.equal(afterRestart.state.attached.has(1), false, 'unverifiable recovered session must be detached');
});
