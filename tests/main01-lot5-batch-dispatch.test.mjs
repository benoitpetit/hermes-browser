import assert from 'node:assert/strict';
import test from 'node:test';
import { loadBackground } from './extension-background-harness.mjs';

// Lot 5 slice 5.6 — dispatch characterization for the batch domain
// (browser.batch). These tests deliberately do NOT import extension/batch.mjs:
// they must stay GREEN before the extraction (inline baseline in
// background.js) and after it (thin delegation), proving behavior preservation
// through the real handleRequest path. The module-level tests live in
// tests/main01-lot5-batch-mv3.test.mjs (RED before extraction).
//
// browser_batch is a SEC-13 automation exception: no confirmation is required,
// which every test below exercises implicitly by never passing confirm.
//
// NOTE: loadBackground reinstalls the global `chrome` on every call, so each
// test owns exactly one environment and never interleaves two.

async function attachedEnv(controlDefinitions = []) {
  const env = await loadBackground({
    tabs: [{ id: 1, url: 'https://app.example.test/', title: 'Synthetic page', active: true }],
    controls: controlDefinitions.length ? { 1: controlDefinitions } : {},
  });
  await env.request('browser.select', { tab_id: 1, confirm: true });
  return env;
}

test('L5S6 dispatch characterization: batch navigates and reloads, reporting per-step results', async () => {
  const env = await attachedEnv();
  const result = await env.request('browser.batch', {
    tab_id: 1,
    steps: [{ action: 'navigate', url: 'example.com' }, { action: 'reload' }],
  });
  assert.equal(result.tab_id, 1);
  assert.equal(result.completed, 2);
  assert.deepEqual(result.results, [
    { index: 0, action: 'navigate', ok: true, result: { navigated: true, url: 'https://example.com/' } },
    { index: 1, action: 'reload', ok: true, result: { reloaded: true } },
  ]);
  assert.equal('failed' in result, false);
});

test('L5S6 dispatch characterization: batch clicks, fills, and presses through the action helpers', async () => {
  const env = await attachedEnv([
    { tagName: 'BUTTON', label: 'Button' },
    { tagName: 'INPUT', type: 'text', name: 'q', label: 'Query' },
  ]);
  await env.request('browser.snapshot', { tab_id: 1 });
  const result = await env.request('browser.batch', {
    tab_id: 1,
    steps: [
      { action: 'click', ref: 'e1' },
      { action: 'fill', ref: 'e2', text: 'hi' },
      { action: 'press', key: 'Enter' },
    ],
  });
  assert.equal(result.completed, 3);
  assert.deepEqual(result.results[0], { index: 0, action: 'click', ok: true, result: { clicked: 'e1', activated: false } });
  assert.deepEqual(result.results[1], { index: 1, action: 'fill', ok: true, result: { ref: 'e2', filled: true, verified: true, activated: false } });
  assert.deepEqual(result.results[2], { index: 2, action: 'press', ok: true, result: { pressed: 'Enter', key: 'Enter', modifiers: [], activated: false } });
  assert.equal(env.pageShared(1).controls[1].value, 'hi');
});

test('L5S6 dispatch characterization: batch scroll dispatches a mouseWheel at the viewport center', async () => {
  const env = await attachedEnv();
  env.commands.length = 0;
  const result = await env.request('browser.batch', {
    tab_id: 1,
    steps: [{ action: 'scroll', direction: 'down', amount: 300 }],
  });
  assert.deepEqual(result.results[0], { index: 0, action: 'scroll', ok: true, result: { scrolled: 'down', amount: 300, activated: false } });
  const wheel = env.commands.filter((call) => call.method === 'Input.dispatchMouseEvent' && call.params.type === 'mouseWheel');
  assert.equal(wheel.length, 1);
  // Synthetic viewport is 1024x768 → center (512, 384).
  assert.deepEqual(wheel[0].params, { type: 'mouseWheel', x: 512, y: 384, deltaX: 0, deltaY: 300 });
});

test('L5S6 dispatch characterization: batch back/forward walk the history entries', async () => {
  const env = await attachedEnv();
  env.state.navigationHistory = {
    entries: [{ id: 1, url: 'https://a.example.test/' }, { id: 2, url: 'https://b.example.test/' }],
    currentIndex: 1,
  };
  const back = await env.request('browser.batch', { tab_id: 1, steps: [{ action: 'back' }] });
  assert.deepEqual(back.results[0], { index: 0, action: 'back', ok: true, result: { navigated: true, url: 'https://a.example.test/' } });

  env.state.navigationHistory = {
    entries: [{ id: 1, url: 'https://a.example.test/' }, { id: 2, url: 'https://b.example.test/' }],
    currentIndex: 0,
  };
  const forward = await env.request('browser.batch', { tab_id: 1, steps: [{ action: 'forward' }] });
  assert.deepEqual(forward.results[0], { index: 0, action: 'forward', ok: true, result: { navigated: true, url: 'https://b.example.test/' } });
});

test('L5S6 dispatch characterization: batch hover, scroll_to, and check need no confirmation', async () => {
  const env = await attachedEnv([
    { tagName: 'BUTTON', label: 'Button' },
    { tagName: 'INPUT', type: 'checkbox', label: 'Agree', checked: false },
  ]);
  await env.request('browser.snapshot', { tab_id: 1 });
  const result = await env.request('browser.batch', {
    tab_id: 1,
    steps: [
      { action: 'hover', ref: 'e1' },
      { action: 'scroll_to', ref: 'e1' },
      { action: 'check', ref: 'e2', checked: true },
    ],
  });
  assert.equal(result.completed, 3);
  assert.deepEqual(result.results[0].result, { hovered: 'e1', activated: false });
  assert.deepEqual(result.results[1].result, { scrolled_to: 'e1', activated: false });
  assert.deepEqual(result.results[2].result, { ref: 'e2', checked: true, activated: false });
});

test('L5S6 dispatch characterization: a downloads_clear step requires its own confirm', async () => {
  const env = await attachedEnv();
  // The SEC-13 preflight evaluates each step against its own tool policy
  // (assertSec13BatchConfirmed passes the step as the params), so the confirm
  // must sit on the step object, not only on the batch request.
  await assert.rejects(
    env.request('browser.batch', { tab_id: 1, steps: [{ action: 'downloads_clear', all: true }] }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  await assert.rejects(
    env.request('browser.batch', { tab_id: 1, steps: [{ action: 'downloads_clear', all: true }], confirm: true }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
    'a batch-level confirm does not satisfy the step-level gate',
  );
  const result = await env.request('browser.batch', {
    tab_id: 1,
    steps: [{ action: 'downloads_clear', all: true, confirm: true }],
  });
  assert.deepEqual(result.results[0], { index: 0, action: 'downloads_clear', ok: true, result: { cleared: true, removed: [] } });
});

test('L5S6 dispatch characterization: a failing step returns the failed envelope instead of throwing', async () => {
  const env = await attachedEnv();
  const result = await env.request('browser.batch', {
    tab_id: 1,
    steps: [{ action: 'navigate', url: 'https://example.com/' }, { action: 'click', ref: 'e99' }],
  });
  assert.equal(result.tab_id, 1);
  assert.equal(result.completed, 1, 'only the successful steps count as completed');
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].action, 'navigate');
  assert.deepEqual(result.failed, {
    index: 1,
    action: 'click',
    error: 'Reference is missing or expired. Call browser_snapshot to get current references.',
  });
});

test('L5S6 dispatch characterization: batch rejects unsupported actions during validation', async () => {
  const env = await attachedEnv();
  await assert.rejects(
    env.request('browser.batch', { tab_id: 1, steps: [{ action: 'explode' }] }),
    /Unsupported batch action/,
  );
});

test('L5S6 dispatch characterization: batch CDP calls preserve omitted-params arity', async () => {
  const env = await attachedEnv();
  env.state.navigationHistory = {
    entries: [{ id: 1, url: 'https://a.example.test/' }, { id: 2, url: 'https://b.example.test/' }],
    currentIndex: 1,
  };

  // Instrument the real Chrome boundary exactly like the previous slices.
  const original = env.chrome.debugger.sendCommand;
  const calls = [];
  env.chrome.debugger.sendCommand = function (...args) {
    calls.push({ method: args[1], argc: args.length, params: args[2] });
    return original.apply(this, args);
  };

  await env.request('browser.batch', {
    tab_id: 1,
    steps: [{ action: 'navigate', url: 'https://example.com/' }, { action: 'back' }, { action: 'reload' }],
  });

  const byMethod = (method) => calls.filter((call) => call.method === method);
  assert.equal(byMethod('Page.navigate')[0].argc, 3, 'Page.navigate keeps its params (arity 3)');
  assert.equal(byMethod('Page.getNavigationHistory').length, 1);
  assert.equal(byMethod('Page.getNavigationHistory')[0].argc, 2, 'Page.getNavigationHistory keeps the omitted optional params (arity 2, inline baseline)');
  assert.equal(byMethod('Page.getNavigationHistory')[0].params, undefined);
  assert.equal(byMethod('Page.navigateToHistoryEntry')[0].argc, 3, 'Page.navigateToHistoryEntry keeps its params (arity 3)');
  assert.equal(byMethod('Page.reload')[0].argc, 3, 'Page.reload keeps its params (arity 3)');
  assert.deepEqual(byMethod('Page.reload')[0].params, { ignoreCache: false });
});
