import assert from 'node:assert/strict';
import test from 'node:test';
import { loadBackground } from './extension-background-harness.mjs';

// Lot 5 slice 5.4 — dispatch characterization for the action domain
// (click/hover/drag/fill/type/upload/fill_form/check/press/scroll/scroll_to).
// These tests deliberately do NOT import extension/actions.mjs: they must stay
// GREEN before the extraction (inline baseline in background.js) and after it
// (thin delegations), proving behavior preservation through the real
// handleRequest path. The module-level tests live in
// tests/main01-lot5-actions-mv3.test.mjs (RED before extraction).
//
// NOTE: loadBackground reinstalls the global `chrome` on every call, so each
// test owns exactly one environment and never interleaves two.

async function actionEnv(controlDefinitions) {
  const env = await loadBackground({
    tabs: [{ id: 1, url: 'https://app.example.test/', title: 'Synthetic page', active: true }],
    controls: { 1: controlDefinitions },
  });
  await env.request('browser.select', { tab_id: 1, confirm: true });
  const snapshot = await env.request('browser.snapshot', { tab_id: 1 });
  return { env, snapshot, refs: snapshot.elements.map((element) => element.ref) };
}

test('L5S4 dispatch characterization: click on a button dispatches mouse events through clickAt', async () => {
  const { env, refs } = await actionEnv([{ tagName: 'BUTTON', label: 'Click me' }]);
  assert.deepEqual(refs, ['e1']);
  env.commands.length = 0;
  const result = await env.request('browser.click', { tab_id: 1, ref: 'e1' });
  assert.deepEqual(result, { tab_id: 1, clicked: 'e1', activated: false });
  const mouse = env.commands.filter((call) => call.method === 'Input.dispatchMouseEvent');
  assert.equal(mouse.some((call) => call.params.type === 'mousePressed'), true, 'mousePressed dispatched');
  assert.equal(mouse.some((call) => call.params.type === 'mouseReleased'), true, 'mouseReleased dispatched');
});

test('L5S4 dispatch characterization: click on a plain link takes the default-action path (no mouse events)', async () => {
  const { env } = await actionEnv([{ tagName: 'A', attributes: { href: 'https://example.test/' }, label: 'Link' }]);
  env.commands.length = 0;
  const result = await env.request('browser.click', { tab_id: 1, ref: 'e1' });
  assert.deepEqual(result, { tab_id: 1, clicked: 'e1', activated: false });
  assert.equal(
    env.commands.some((call) => call.method === 'Input.dispatchMouseEvent' && call.params.type === 'mousePressed'),
    false,
    'the default-action path activates through el.click() instead of Input.dispatchMouseEvent',
  );
  assert.equal(env.pageShared(1).controls[0].events.includes('click'), true, 'the synthetic link received the click event');
});

test('L5S4 dispatch characterization: hover moves the mouse to the control center', async () => {
  const { env } = await actionEnv([{ tagName: 'BUTTON', label: 'Hover me' }]);
  env.commands.length = 0;
  const result = await env.request('browser.hover', { tab_id: 1, ref: 'e1' });
  assert.deepEqual(result, { tab_id: 1, hovered: 'e1', activated: false });
  // Synthetic rect { x: 10, y: 10, width: 200, height: 24 } → center (110, 22).
  const moved = env.commands.filter((call) => call.method === 'Input.dispatchMouseEvent' && call.params.type === 'mouseMoved');
  assert.equal(moved.some((call) => call.params.x === 110 && call.params.y === 22), true, 'mouseMoved targets the rect center');
});

test('L5S4 dispatch characterization: drag runs a stepped mouse drag between two controls', async () => {
  const { env } = await actionEnv([{ tagName: 'BUTTON', label: 'From' }, { tagName: 'BUTTON', label: 'To' }]);
  env.commands.length = 0;
  const result = await env.request('browser.drag', { tab_id: 1, from_ref: 'e1', to_ref: 'e2' });
  assert.deepEqual(result, { tab_id: 1, dragged: true, from_ref: 'e1', to_ref: 'e2', activated: false });
  const mouse = env.commands.filter((call) => call.method === 'Input.dispatchMouseEvent');
  assert.equal(mouse.some((call) => call.params.type === 'mousePressed'), true);
  assert.equal(mouse.some((call) => call.params.type === 'mouseReleased'), true);
  assert.equal(mouse.filter((call) => call.params.type === 'mouseMoved').length > 2, true, 'stepped drag moves in multiple steps');
});

test('L5S4 dispatch characterization: fill sets and verifies the field value in the background', async () => {
  const { env } = await actionEnv([{ tagName: 'INPUT', type: 'text', name: 'q', label: 'Query' }]);
  const result = await env.request('browser.fill', { tab_id: 1, ref: 'e1', text: 'hello' });
  assert.deepEqual(result, { tab_id: 1, ref: 'e1', filled: true, verified: true, activated: false });
  const control = env.pageShared(1).controls[0];
  assert.equal(control.value, 'hello');
  assert.equal(control.events.includes('input'), true);
  assert.equal(control.events.includes('change'), true);
});

test('L5S4 dispatch characterization: type honors clear:false', async () => {
  const { env } = await actionEnv([{ tagName: 'INPUT', type: 'text', name: 'q', label: 'Query' }]);
  const result = await env.request('browser.type', { tab_id: 1, ref: 'e1', text: 'abc', clear: false });
  assert.deepEqual(result, { tab_id: 1, ref: 'e1', filled: true, verified: true, activated: false });
  assert.equal(env.pageShared(1).controls[0].value, 'abc');
});

test('L5S4 dispatch characterization: check drives a checkbox to the requested state', async () => {
  const { env } = await actionEnv([{ tagName: 'INPUT', type: 'checkbox', label: 'Agree', checked: false }]);
  const result = await env.request('browser.check', { tab_id: 1, ref: 'e1', checked: true });
  assert.deepEqual(result, { tab_id: 1, ref: 'e1', checked: true, activated: false });
  assert.equal(env.pageShared(1).controls[0].checked, true);
});

test('L5S4 dispatch characterization: press dispatches keyDown/keyUp for the chord', async () => {
  const { env } = await actionEnv([{ tagName: 'INPUT', type: 'text', name: 'q', label: 'Query' }]);
  env.commands.length = 0;
  const result = await env.request('browser.press', { tab_id: 1, key: 'Enter' });
  assert.deepEqual(result, { tab_id: 1, pressed: 'Enter', key: 'Enter', modifiers: [], activated: false });
  const keys = env.commands.filter((call) => call.method === 'Input.dispatchKeyEvent');
  assert.equal(keys.some((call) => call.params.type === 'keyDown' && call.params.key === 'Enter'), true);
  assert.equal(keys.some((call) => call.params.type === 'keyUp' && call.params.key === 'Enter'), true);
});

test('L5S4 dispatch characterization: scroll evaluates window.scrollBy and clamps amount', async () => {
  const { env } = await actionEnv([{ tagName: 'BUTTON', label: 'Anchor' }]);
  const result = await env.request('browser.scroll', { tab_id: 1, direction: 'down', amount: 500 });
  assert.deepEqual(result, { tab_id: 1, scrolled: 'down', amount: 500, activated: false });
  assert.equal(env.evaluateCalls.some((call) => call.expression.includes('window.scrollBy(0, 500)')), true);

  const clampedLow = await env.request('browser.scroll', { tab_id: 1, direction: 'up', amount: 50 });
  assert.equal(clampedLow.amount, 100, 'amount clamps to the 100 minimum');
  assert.equal(env.evaluateCalls.some((call) => call.expression.includes('window.scrollBy(0, -100)')), true);

  const clampedHigh = await env.request('browser.scroll', { tab_id: 1, direction: 'down', amount: 999999 });
  assert.equal(clampedHigh.amount, 10000, 'amount clamps to the 10000 maximum');

  const defaulted = await env.request('browser.scroll', { tab_id: 1, direction: 'down' });
  assert.equal(defaulted.amount, 800, 'amount defaults to 800');
});

test('L5S4 dispatch characterization: scroll_to scrolls the control into view', async () => {
  const { env } = await actionEnv([{ tagName: 'BUTTON', label: 'Target' }]);
  const result = await env.request('browser.scroll_to', { tab_id: 1, ref: 'e1' });
  assert.deepEqual(result, { tab_id: 1, scrolled_to: 'e1', activated: false });
  assert.equal(env.pageShared(1).controls[0].scrollCalls > 0, true, 'scrollIntoView ran on the synthetic control');
});

test('L5S4 dispatch characterization: fill_form completes text and check fields in order', async () => {
  const { env } = await actionEnv([
    { tagName: 'INPUT', type: 'text', name: 'q', label: 'Query' },
    { tagName: 'INPUT', type: 'checkbox', label: 'Agree', checked: false },
  ]);
  const result = await env.request('browser.fill_form', {
    tab_id: 1,
    fields: [
      { type: 'text', ref: 'e1', value: 'hello' },
      { type: 'check', ref: 'e2', checked: true },
    ],
  });
  assert.equal(result.tab_id, 1);
  assert.equal(result.filled, 2);
  assert.deepEqual(result.results[0], { ref: 'e1', filled: true, verified: true, activated: false });
  assert.deepEqual(result.results[1], { ref: 'e2', checked: true, activated: false });
  assert.equal(env.pageShared(1).controls[0].value, 'hello');
  assert.equal(env.pageShared(1).controls[1].checked, true);
});

test('L5S4 dispatch characterization: upload is SEC-13 gated (confirm required)', async () => {
  const { env } = await actionEnv([{ tagName: 'INPUT', type: 'file', label: 'Upload' }]);
  await assert.rejects(
    env.request('browser.upload', { tab_id: 1, ref: 'e1', files: ['/tmp/root/a.txt'], input_roots: ['/tmp/root'] }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
});

test('L5S4 dispatch characterization: action methods are SEC-13 transient (no confirmation)', async () => {
  const { env } = await actionEnv([
    { tagName: 'BUTTON', label: 'Button' },
    { tagName: 'INPUT', type: 'text', name: 'q', label: 'Query' },
    { tagName: 'INPUT', type: 'checkbox', label: 'Agree', checked: false },
  ]);
  for (const [method, params] of [
    ['browser.click', { tab_id: 1, ref: 'e1' }],
    ['browser.hover', { tab_id: 1, ref: 'e1' }],
    ['browser.drag', { tab_id: 1, from_ref: 'e1', to_ref: 'e3' }],
    ['browser.fill', { tab_id: 1, ref: 'e2', text: 'x' }],
    ['browser.type', { tab_id: 1, ref: 'e2', text: 'y' }],
    ['browser.check', { tab_id: 1, ref: 'e3', checked: true }],
    ['browser.press', { tab_id: 1, key: 'Enter' }],
    ['browser.scroll', { tab_id: 1, direction: 'down', amount: 200 }],
    ['browser.scroll_to', { tab_id: 1, ref: 'e1' }],
    ['browser.fill_form', { tab_id: 1, fields: [{ type: 'text', ref: 'e2', value: 'z' }] }],
  ]) {
    const result = await env.request(method, params);
    assert.ok(result !== undefined, `${method} executes without confirmation (transient)`);
  }
});

test('L5S4 dispatch characterization: action CDP calls keep their params argument (arity 3)', async () => {
  const { env } = await actionEnv([{ tagName: 'BUTTON', label: 'Button' }, { tagName: 'INPUT', type: 'text', name: 'q', label: 'Query' }]);

  // Instrument the real Chrome boundary exactly like the navigation adapter
  // contract test: record arguments.length at chrome.debugger.sendCommand.
  const original = env.chrome.debugger.sendCommand;
  const calls = [];
  env.chrome.debugger.sendCommand = function (...args) {
    calls.push({ method: args[1], argc: args.length, params: args[2] });
    return original.apply(this, args);
  };

  await env.request('browser.hover', { tab_id: 1, ref: 'e1' });
  await env.request('browser.press', { tab_id: 1, key: 'Enter' });
  await env.request('browser.click', { tab_id: 1, ref: 'e1' });

  const input = calls.filter((call) => call.method.startsWith('Input.'));
  assert.equal(input.length > 0, true, 'action methods reach the Input domain');
  for (const call of input) {
    assert.equal(call.argc, 3, `${call.method} keeps its params argument (arity 3, inline baseline)`);
    assert.notEqual(call.params, undefined, `${call.method} params are defined`);
  }
});
