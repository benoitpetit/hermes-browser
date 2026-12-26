import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TAB_OPERATION_MATRIX,
  ENFORCEMENT_ATTACHED,
  ENFORCEMENT_CONSENT,
  ENFORCEMENT_BROWSER,
  ENFORCEMENT_DETACH,
  operationEnforcement,
  assertUniqueTabIds,
  resolveOperationTab,
  createAttachedTabGuard,
  withTargetId,
} from '../extension/tab-policy.mjs';

test('SEC-09 matrix names enforcement, point, confirmation, and test for every row', () => {
  for (const [method, row] of Object.entries(TAB_OPERATION_MATRIX)) {
    assert.ok(row.enforcement, `${method} has an enforcement kind`);
    assert.ok(row.point, `${method} names an enforcement point`);
    assert.ok(typeof row.confirmation === 'string', `${method} names a required confirmation`);
    assert.ok(row.test, `${method} names a regression test`);
  }
});

test('SEC-09 only the narrow select/attach paths are consent; arbitrary ops require attached', () => {
  assert.equal(operationEnforcement('browser.select', { tab_id: 1 }), ENFORCEMENT_CONSENT);
  assert.equal(operationEnforcement('browser.tabs.open', {}), ENFORCEMENT_CONSENT);
  for (const method of ['browser.navigate', 'browser.evaluate', 'browser.tabs.close', 'browser.tabs.close_many', 'browser.tabs.group', 'browser.tabs.ungroup', 'browser.upload', 'browser.cookies_set', 'browser.cookies_clear', 'browser.storage_kv', 'browser.trace', 'browser.screenshot', 'browser.click']) {
    assert.equal(operationEnforcement(method, {}), ENFORCEMENT_ATTACHED, `${method} must require an attached tab`);
  }
});

test('SEC-09 browser.select with a ref is a select-control op that requires attached', () => {
  assert.equal(operationEnforcement('browser.select', { ref: 'e3' }), ENFORCEMENT_ATTACHED);
  assert.equal(operationEnforcement('browser.select', { tab_id: 4 }), ENFORCEMENT_CONSENT);
});

test('SEC-09 browser-level operations need no tab attach', () => {
  for (const method of ['browser.tabs', 'browser.windows_list', 'browser.bookmarks_list', 'browser.history_list', 'browser.downloads', 'browser.sessions', 'browser.extension']) {
    assert.equal(operationEnforcement(method, {}), ENFORCEMENT_BROWSER, `${method} is browser-level`);
  }
  assert.equal(operationEnforcement('browser.detach', { tab_id: 1 }), ENFORCEMENT_DETACH);
});

test('SEC-09 restore resolves a detached discarded tab without attaching it', () => {
  const attached = new Set();
  const resolved = resolveOperationTab({
    method: 'browser.tabs.restore',
    params: { tab_id: 9 },
    attachedTabIds: attached,
    selectedTabId: null,
    tabs: [{ id: 9, attached: false, discarded: true }],
  });
  assert.deepEqual(resolved, { enforcement: ENFORCEMENT_BROWSER, tabId: 9 });
  assert.equal(attached.size, 0, 'restore must not attach the discarded tab');
});

test('SEC-09 unknown methods fail closed to attached', () => {
  assert.equal(operationEnforcement('browser.some_new_tab_op', {}), ENFORCEMENT_ATTACHED);
});

test('SEC-09 resolveOperationTab rejects an unattached requested tab', () => {
  const attached = new Set([1]);
  assert.throws(
    () => resolveOperationTab({ method: 'browser.evaluate', params: { tab_id: 2 }, attachedTabIds: attached, selectedTabId: 1, tabs: [{ id: 1 }, { id: 2 }] }),
    /not attached/i,
  );
});

test('SEC-09 resolveOperationTab rejects an ambiguous no-selection multi-attach state', () => {
  const attached = new Set([1, 2]);
  assert.throws(
    () => resolveOperationTab({ method: 'browser.navigate', params: {}, attachedTabIds: attached, selectedTabId: null, tabs: [{ id: 1 }, { id: 2 }] }),
    /multiple tabs|none is selected/i,
  );
});

test('SEC-09 resolveOperationTab rejects when no tab is attached', () => {
  assert.throws(
    () => resolveOperationTab({ method: 'browser.evaluate', params: {}, attachedTabIds: new Set(), selectedTabId: null, tabs: [{ id: 1 }] }),
    /no attached tabs/i,
  );
});

test('SEC-09 resolveOperationTab rejects duplicate tab IDs instead of URL/title heuristics', () => {
  const attached = new Set([1]);
  assert.throws(
    () => resolveOperationTab({ method: 'browser.evaluate', params: { tab_id: 1 }, attachedTabIds: attached, selectedTabId: 1, tabs: [{ id: 1, url: 'https://a.test/' }, { id: 1, url: 'https://b.test/' }] }),
    /duplicate tab id/i,
  );
});

test('SEC-09 resolveOperationTab resolves an attached tab and never attaches', () => {
  const attached = new Set([1, 2]);
  const resolved = resolveOperationTab({ method: 'browser.evaluate', params: { tab_id: 2 }, attachedTabIds: attached, selectedTabId: 1, tabs: [{ id: 1 }, { id: 2 }] });
  assert.deepEqual(resolved, { enforcement: ENFORCEMENT_ATTACHED, tabId: 2 });
  // Resolution must not mutate the attached set (no attach-on-demand).
  assert.deepEqual([...attached].sort(), [1, 2]);
});

test('SEC-09 resolveOperationTab falls back to the selected attached tab', () => {
  const attached = new Set([1, 2]);
  const resolved = resolveOperationTab({ method: 'browser.snapshot', params: {}, attachedTabIds: attached, selectedTabId: 2, tabs: [{ id: 1 }, { id: 2 }] });
  assert.equal(resolved.tabId, 2);
});

test('SEC-09 browser-level resolution performs no attach and returns null tabId', () => {
  const attached = new Set();
  const resolved = resolveOperationTab({ method: 'browser.windows_list', params: {}, attachedTabIds: attached, selectedTabId: null, tabs: [] });
  assert.deepEqual(resolved, { enforcement: ENFORCEMENT_BROWSER, tabId: null });
  assert.equal(attached.size, 0);
});

test('SEC-09 detach-during-action guard fails the operation closed', () => {
  const attached = new Set([1]);
  const guard = createAttachedTabGuard({ method: 'browser.batch', tabId: 1, attachedTabIds: attached });
  assert.equal(guard.assertActive(), 1);
  // Simulate a detach landing mid-action.
  attached.delete(1);
  assert.throws(() => guard.assertActive(), /detached during/i);
});

test('SEC-09 detach-during-action guard rejects an already-detached tab at creation', () => {
  assert.throws(
    () => createAttachedTabGuard({ method: 'browser.evaluate', tabId: 9, attachedTabIds: new Set([1]) }),
    /detached during/i,
  );
});

test('SEC-08 target_id is added additively to tab metadata', () => {
  const base = { id: 1, title: 'A', url: 'https://a.test/', attached: true };
  const withId = withTargetId(base, 'TARGET_1');
  assert.equal(withId.target_id, 'TARGET_1');
  assert.equal(withId.id, 1);
  // Original object is not mutated and prior fields are preserved.
  assert.equal(base.target_id, undefined);
  assert.equal(withId.url, base.url);
  // No target id -> metadata unchanged (additive only).
  assert.equal(withTargetId(base, null), base);
  assert.equal(withTargetId(base, ''), base);
});
