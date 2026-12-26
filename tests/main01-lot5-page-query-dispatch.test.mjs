import assert from 'node:assert/strict';
import test from 'node:test';
import { loadBackground } from './extension-background-harness.mjs';
import { redactUrl } from '../extension/helpers.mjs';

// Lot 5 slice 5.2 — dispatch characterization for the inspection-query domain.
// These tests deliberately do NOT import extension/page-query.mjs: they must
// stay GREEN before the extraction (inline baseline in background.js) and after
// it (thin delegations), proving behavior preservation through the real
// handleRequest path. The module-level tests live in
// tests/main01-lot5-page-query-mv3.test.mjs (RED before extraction).
//
// NOTE: loadBackground reinstalls the global `chrome` on every call, so each
// test owns exactly one environment and never interleaves two.

test('L5S2 dispatch characterization: snapshot/frames/find/accessibility_snapshot on a populated page', async () => {
  const env = await loadBackground({
    tabs: [{ id: 1, url: 'https://app.example.test/', title: 'Synthetic page', active: true }],
    controls: { 1: [{ tagName: 'INPUT', attributes: { type: 'text', name: 'q' }, label: 'Hello world' }] },
  });
  await env.request('browser.select', { tab_id: 1, confirm: true });

  const snapshot = await env.request('browser.snapshot', { tab_id: 1 });
  assert.equal(snapshot.tab_id, 1);
  assert.equal(snapshot.title, 'Synthetic page');
  assert.equal(snapshot.url, redactUrl('https://app.example.test/').slice(0, 2000));
  assert.equal(typeof snapshot.frame_id, 'string');
  assert.equal(typeof snapshot.text, 'string');
  assert.equal(Array.isArray(snapshot.elements), true);
  assert.equal(snapshot.elements.length >= 1, true, 'the synthetic control produces at least one element');
  assert.equal(typeof snapshot.elements[0].ref, 'string');

  const frames = await env.request('browser.frames', { tab_id: 1 });
  assert.equal(Array.isArray(frames), true);
  assert.equal(frames.length >= 1, true);
  assert.equal(frames[0].id, 'MAIN');
  assert.equal(frames[0].parent_id, null);
  assert.equal(frames[0].url, redactUrl('https://app.example.test/').slice(0, 2000));

  const found = await env.request('browser.find', { tab_id: 1, query: 'hello' });
  assert.equal(found.query, 'hello');
  assert.equal(Array.isArray(found.matches), true);
  assert.equal(typeof found.total_text_chars, 'number');

  const ax = await env.request('browser.accessibility_snapshot', { tab_id: 1 });
  assert.deepEqual(ax, [], 'the harness AX mock returns an empty node list');
});

test('L5S2 dispatch characterization: all four methods are SEC-13 read-only (no confirmation)', async () => {
  const env = await loadBackground({
    tabs: [{ id: 1, url: 'https://app.example.test/', title: 'Synthetic page', active: true }],
    controls: { 1: [{ tagName: 'INPUT', attributes: { type: 'text', name: 'q' }, label: 'Hello world' }] },
  });
  await env.request('browser.select', { tab_id: 1, confirm: true });
  for (const [method, params] of [
    ['browser.snapshot', { tab_id: 1 }],
    ['browser.frames', { tab_id: 1 }],
    ['browser.find', { tab_id: 1, query: 'x' }],
    ['browser.accessibility_snapshot', { tab_id: 1 }],
  ]) {
    const result = await env.request(method, params);
    assert.ok(result !== undefined, `${method} executes without confirmation (read-only)`);
  }
});

test('L5S2 fix (turn 45): sendCommand wrapper preserves the omitted optional CDP params argument', async () => {
  const env = await loadBackground({
    tabs: [{ id: 1, url: 'https://app.example.test/', title: 'Synthetic page', active: true }],
    controls: { 1: [{ tagName: 'INPUT', attributes: { type: 'text', name: 'q' }, label: 'Hello world' }] },
  });
  await env.request('browser.select', { tab_id: 1, confirm: true });

  // Instrument the real Chrome boundary exactly like the emulation adapter
  // contract test: record arguments.length at chrome.debugger.sendCommand.
  const original = env.chrome.debugger.sendCommand;
  const calls = [];
  env.chrome.debugger.sendCommand = function (...args) {
    calls.push({ method: args[1], argc: args.length, params: args[2] });
    return original.apply(this, args);
  };

  await env.request('browser.frames', { tab_id: 1 });
  await env.request('browser.accessibility_snapshot', { tab_id: 1 });

  const framed = calls.filter((c) => c.method === 'Page.getFrameTree');
  const ax = calls.filter((c) => c.method === 'Accessibility.getFullAXTree');
  assert.equal(framed.length, 1);
  assert.equal(ax.length, 1);
  assert.equal(framed[0].argc, 2, 'Page.getFrameTree keeps the omitted optional params argument (arity 2, inline baseline)');
  assert.equal(ax[0].argc, 2, 'Accessibility.getFullAXTree keeps the omitted optional params argument (arity 2, inline baseline)');
  assert.equal(framed[0].params, undefined);
  assert.equal(ax[0].params, undefined);
});
