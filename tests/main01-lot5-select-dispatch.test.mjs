import assert from 'node:assert/strict';
import test from 'node:test';
import { loadBackground } from './extension-background-harness.mjs';

// Lot 5 slice 5.8 — dispatch characterization for browser.select (both
// branches: the form-control ref branch and the tab_id consent/attach
// branch). The select block moves into extension/tabs.mjs as
// tabsTools.select(); browser.detach stays inline as kernel plumbing. These
// tests deliberately do NOT import extension/tabs.mjs: they must stay GREEN
// before the extraction (inline baseline in background.js) and after it
// (thin delegation). Module-level tests live in
// tests/main01-lot5-tabs-mv3.test.mjs (L5S8 tests, RED before extraction).
//
// SEC-13 mapping exercised below: the tab_id branch maps to browser_select_tab
// (managed: confirm required, enforced by the pre-switch gate before the
// block's own confirm check); the ref branch maps to browser_select (form
// action, transient: no confirm).
//
// NOTE: loadBackground reinstalls the global `chrome` on every call, so each
// test owns exactly one environment and never interleaves two.

const SELECT_CONTROL = {
  tagName: 'SELECT',
  id: 'sel',
  label: 'Pick',
  options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B', selected: true }],
};

test('L5S8 dispatch characterization: select tab_id is confirm-gated and validates its target', async () => {
  const env = await loadBackground({
    tabs: [
      { id: 1, url: 'https://a.test/', title: 'Alpha', active: true },
      { id: 2, url: 'chrome://extensions', title: 'Ext', active: false },
    ],
  });
  await assert.rejects(
    env.request('browser.select', { tab_id: 1 }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
    'the SEC-13 gate rejects before the block runs',
  );
  await assert.rejects(env.request('browser.select', { tab_id: 'x', confirm: true }), /Provide tab_id from browser_tabs/);
  await assert.rejects(env.request('browser.select', { tab_id: 99, confirm: true }), /No tab with id: 99/);
  await assert.rejects(
    env.request('browser.select', { tab_id: 2, confirm: true }),
    /cannot be selected for control/,
    'chrome:// pages are refused by the normalizeBrowserUrl check',
  );
});

test('L5S8 dispatch characterization: select tab_id attaches, selects, and returns the target id', async () => {
  const env = await loadBackground({ tabs: [{ id: 1, url: 'https://a.test/', title: 'Alpha', active: true }] });
  const selected = await env.request('browser.select', { tab_id: 1, confirm: true });
  assert.deepEqual(selected, { tab_id: 1, selected: true, target_id: 'TARGET_1' });
  // The consent path attached the tab: a transient attach-enforced op now works.
  const pinned = await env.request('browser.tabs.pin', { tab_id: 1 });
  assert.deepEqual(pinned, { tab_id: 1, pinned: true });
  const rows = await env.request('browser.tabs', {});
  assert.equal(rows[0].selected, true);
  assert.equal(rows[0].attached, true);
});

test('L5S8 dispatch characterization: select ref validates values and the control type', async () => {
  const env = await loadBackground({
    tabs: [{ id: 1, url: 'https://a.test/', title: 'Alpha', active: true }],
    controls: { 1: [{ tagName: 'INPUT', type: 'text', name: 'q', label: 'Query' }] },
  });
  await env.request('browser.select', { tab_id: 1, confirm: true });
  await assert.rejects(env.request('browser.select', { ref: 'e1', values: 'nope' }), /values is required and must be an array/);
  await assert.rejects(env.request('browser.select', { ref: 'e1', values: ['a'] }), /Reference is missing or expired/);
  await env.request('browser.snapshot', { tab_id: 1 });
  await assert.rejects(env.request('browser.select', { ref: 'e1', values: ['a'] }), /does not identify a select control/);
});

test('L5S8 dispatch characterization: select ref selects options on a select control without confirm', async () => {
  const env = await loadBackground({
    tabs: [{ id: 1, url: 'https://a.test/', title: 'Alpha', active: true }],
    controls: { 1: [SELECT_CONTROL] },
  });
  await env.request('browser.select', { tab_id: 1, confirm: true });
  await env.request('browser.snapshot', { tab_id: 1 });
  const result = await env.request('browser.select', { ref: 'e1', values: ['a'] });
  assert.deepEqual(result, { tab_id: 1, ref: 'e1', selected: [{ value: 'a', label: 'A' }] });
  const options = env.pageShared(1).controls[0].options;
  assert.deepEqual(options.map((option) => option.selected), [true, false], 'the wanted option is selected, the other cleared');
});
