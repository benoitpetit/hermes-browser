import assert from 'node:assert/strict';
import test from 'node:test';
import { createWindowHandler } from '../extension/windows.mjs';
import { redactWindowRecord } from '../extension/metadata-policy.mjs';
import { assertOptionalHttpOnlyUrl } from '../extension/url-policy.mjs';
import { EXTENSION_ALLOWLIST } from '../scripts/release-allowlists.mjs';
import { loadBackground } from './extension-background-harness.mjs';

const rawUrl = 'https://app.example.test/window?token=secret-token-1234&safe=1';

function directFixture() {
  const calls = [];
  const fixture = {
    calls,
    all: [],
    createResult: null,
    updateResult: null,
    handler: null,
  };
  const windows = {
    async getAll(params) {
      calls.push({ method: 'getAll', params });
      return fixture.all;
    },
    async create(props) {
      calls.push({ method: 'create', props });
      return fixture.createResult ?? { id: 42, ...props, tabs: [] };
    },
    async update(id, props) {
      calls.push({ method: 'update', id, props });
      return fixture.updateResult ?? { id, ...props };
    },
    async remove(id) {
      calls.push({ method: 'remove', id });
    },
  };
  fixture.handler = createWindowHandler({ windows });
  return fixture;
}

test('MAIN-01 windows MV3 factory requires the Chrome windows surface', () => {
  assert.throws(() => createWindowHandler({}), TypeError);
  assert.throws(() => createWindowHandler({ windows: {} }), /windows\.getAll is required/);
});

test('MAIN-01 windows MV3 list preserves getAll arguments, mapping, and defaults', async () => {
  const f = directFixture();
  f.all = [
    { id: 1, focused: true, incognito: false, state: 'maximized', type: 'normal', left: 10, top: 20, width: 800, height: 600, extra: 'dropped' },
    { id: 2 },
  ];
  const result = await f.handler.list({ ignored: true });
  assert.deepEqual(f.calls[0], { method: 'getAll', params: { populate: false } });
  assert.deepEqual(result, {
    windows: [
      { window_id: 1, focused: true, incognito: false, state: 'maximized', type: 'normal', left: 10, top: 20, width: 800, height: 600 },
      { window_id: 2, focused: false, incognito: false, state: 'normal', type: 'normal', left: null, top: null, width: null, height: null },
    ],
  });
});

test('MAIN-01 windows MV3 open preserves URL policy, about:blank default, geometry clamps, and redaction', async () => {
  const f = directFixture();
  const blank = await f.handler.open({});
  assert.deepEqual(f.calls[0], { method: 'create', props: { url: 'about:blank', incognito: false } });
  assert.equal(blank.window_id, 42);

  f.createResult = {
    id: 7,
    url: rawUrl,
    incognito: true,
    width: 1,
    height: 10000,
    left: 0,
    top: 10000,
    state: 'fullscreen',
    tabs: [{ id: 5, url: rawUrl, title: 'tab secret-token-1234' }],
  };
  const opened = await f.handler.open({ url: rawUrl, incognito: true, width: 0.4, height: 10001, left: -5, top: 10001.6, state: 'fullscreen' });
  const normalized = assertOptionalHttpOnlyUrl(rawUrl, { surface: 'browser.windows_open' });
  assert.deepEqual(f.calls[1], {
    method: 'create',
    props: { url: normalized, incognito: true, width: 1, height: 10000, left: 0, top: 10000, state: 'fullscreen' },
  });
  assert.equal(opened.window_id, 7);
  assert.deepEqual(opened.window, redactWindowRecord(f.createResult));
  assert.equal(JSON.stringify(opened).includes('secret-token-1234'), false, 'raw secrets never leave the handler');

  for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,hi']) {
    await assert.rejects(f.handler.open({ url: bad }), /http and https/i);
  }
  assert.equal(f.calls.length, 2, 'invalid open URLs never reach chrome.windows.create');
});

test('MAIN-01 windows MV3 focus/close/setBounds preserve API calls, fallbacks, and result shapes', async () => {
  const f = directFixture();
  const focused = await f.handler.focus({ window_id: 3 });
  assert.deepEqual(f.calls[0], { method: 'update', id: 3, props: { focused: true } });
  assert.deepEqual(focused, { window_id: 3, focused: true });

  f.updateResult = {};
  const focusedFallback = await f.handler.focus({ window_id: 9 });
  assert.deepEqual(focusedFallback, { window_id: 9, focused: true }, 'missing update id falls back to params.window_id');

  const closed = await f.handler.close({ window_id: 3 });
  assert.deepEqual(f.calls[2], { method: 'remove', id: 3 });
  assert.deepEqual(closed, { window_id: 3, closed: true });

  f.updateResult = null;
  const bounded = await f.handler.setBounds({ window_id: 4, width: 800.6, height: 0, left: -1, top: 99999, state: 'minimized' });
  assert.deepEqual(f.calls[3], {
    method: 'update',
    id: 4,
    props: { width: 801, height: 1, left: 0, top: 10000, state: 'minimized' },
  });
  assert.equal(bounded.window_id, 4);
  assert.deepEqual(bounded.window, redactWindowRecord({ id: 4, width: 801, height: 1, left: 0, top: 10000, state: 'minimized' }));

  f.updateResult = { id: 4 };
  const stateFallback = await f.handler.setBounds({ window_id: 4, state: 'maximized' });
  assert.equal(stateFallback.window.state, 'maximized', 'missing window state falls back to params.state');
  const normalFallback = await f.handler.setBounds({ window_id: 4, width: 100 });
  assert.equal(normalFallback.window.state, 'normal', 'missing state everywhere defaults to normal');

  await f.handler.setBounds({ window_id: 4 });
  assert.deepEqual(f.calls.at(-1), { method: 'update', id: 4, props: {} }, 'omitted geometry stays omitted');
});

test('MAIN-01 real extension dispatch preserves windows tools, SEC-13 close gate, and release input', async () => {
  assert.equal(EXTENSION_ALLOWLIST.includes('windows.mjs'), true);
  const env = await loadBackground({
    windows: [{ id: 1, focused: true, incognito: false, state: 'normal', type: 'normal', left: 0, top: 0, width: 800, height: 600 }],
  });

  const listed = await env.request('browser.windows_list', {});
  assert.deepEqual(listed, {
    windows: [{ window_id: 1, focused: true, incognito: false, state: 'normal', type: 'normal', left: 0, top: 0, width: 800, height: 600 }],
  });

  await assert.rejects(
    env.request('browser.windows_close', { window_id: 1 }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  assert.equal(env.state.windows.length, 1);
  const plan = await env.request('browser.windows_close', { window_id: 1, dry_run: true });
  assert.equal(plan.dry_run, true);
  assert.equal(plan.confirm_required, true);
  assert.equal(env.state.windows.length, 1);

  const opened = await env.request('browser.windows_open', { url: rawUrl, confirm: true });
  const normalized = assertOptionalHttpOnlyUrl(rawUrl, { surface: 'browser.windows_open' });
  assert.equal(opened.window_id, 2);
  assert.deepEqual(opened.window, redactWindowRecord({
    id: 2, focused: true, incognito: false, state: 'normal', type: 'normal', url: normalized, tabs: [],
  }));
  assert.equal(env.state.windows.length, 2);

  await assert.rejects(
    env.request('browser.windows_open', { url: 'file:///etc/passwd', confirm: true }),
    /http and https/i,
  );
  assert.equal(env.state.windows.length, 2, 'invalid open URL never creates a window');

  const focused = await env.request('browser.windows_focus', { window_id: 2, confirm: true });
  assert.deepEqual(focused, { window_id: 2, focused: true });

  const bounded = await env.request('browser.windows_set_bounds', { window_id: 2, width: 1024, state: 'maximized', confirm: true });
  assert.equal(bounded.window_id, 2);
  assert.deepEqual(bounded.window, redactWindowRecord({ ...env.state.windows.find((win) => win.id === 2) }));
  assert.equal(bounded.window.state, 'maximized');
  assert.equal(bounded.window.width, 1024);

  const closed = await env.request('browser.windows_close', { window_id: 2, confirm: true });
  assert.deepEqual(closed, { window_id: 2, closed: true });
  assert.equal(env.state.windows.some((win) => win.id === 2), false);
});

test('MAIN-01 windows production adapter preserves Chrome API receivers', async () => {
  const env = await loadBackground({
    windows: [{ id: 1, focused: true, incognito: false, state: 'normal', type: 'normal' }],
  });
  const calls = [];
  for (const method of ['getAll', 'create', 'update', 'remove']) {
    const original = env.chrome.windows[method];
    env.chrome.windows[method] = function (...args) {
      calls.push({ method, receiver: this, args });
      return original.apply(this, args);
    };
  }

  await env.request('browser.windows_list', {});
  await env.request('browser.windows_open', { url: 'https://example.com/new', confirm: true });
  await env.request('browser.windows_focus', { window_id: 1, confirm: true });
  await env.request('browser.windows_set_bounds', { window_id: 1, width: 800, confirm: true });
  await env.request('browser.windows_close', { window_id: 1, confirm: true });

  assert.deepEqual(calls.map((call) => call.method), ['getAll', 'create', 'update', 'update', 'remove']);
  for (const call of calls) {
    assert.equal(call.receiver, env.chrome.windows, `${call.method} must retain the chrome.windows receiver`);
  }
});
