import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionHandler } from '../extension/sessions.mjs';
import { redactUrl } from '../extension/helpers.mjs';
import { redactTitleText } from '../extension/metadata-policy.mjs';
import { EXTENSION_ALLOWLIST } from '../scripts/release-allowlists.mjs';
import { loadBackground } from './extension-background-harness.mjs';

const rawUrl = 'https://app.example.test/page?token=secret-token-1234&safe=1';
const rawTitle = 'Secret tab secret-token-1234';

function directFixture() {
  const calls = [];
  const fixture = { calls, closed: [], restoreResult: null, handler: null };
  const sessions = {
    async getRecentlyClosed(params) {
      calls.push({ method: 'getRecentlyClosed', params });
      return fixture.closed;
    },
    async restore(sessionId) {
      calls.push({ method: 'restore', sessionId });
      return fixture.restoreResult ?? { tab: { id: 100, sessionId } };
    },
  };
  fixture.handler = createSessionHandler({ sessions });
  return fixture;
}

test('MAIN-01 sessions MV3 factory requires the Chrome sessions surface', () => {
  assert.throws(() => createSessionHandler({}), TypeError);
  assert.throws(() => createSessionHandler({ sessions: {} }), /sessions\.getRecentlyClosed is required/);
});

test('MAIN-01 sessions MV3 list preserves max_results clamping, entry mapping, redaction, and bounds', async () => {
  const f = directFixture();
  await f.handler.list({});
  assert.deepEqual(f.calls[0], { method: 'getRecentlyClosed', params: { maxResults: 10 } }, 'default is 10');
  await f.handler.list({ max_results: 100 });
  assert.deepEqual(f.calls[1].params, { maxResults: 25 }, 'clamped to 25');
  await f.handler.list({ max_results: 0 });
  assert.deepEqual(f.calls[2].params, { maxResults: 10 }, 'zero falls back to 10');
  await f.handler.list({ max_results: -5 });
  assert.deepEqual(f.calls[3].params, { maxResults: 1 }, 'negative clamps to 1');
  await f.handler.list({ max_results: 3 });
  assert.deepEqual(f.calls[4].params, { maxResults: 3 });
  await f.handler.list({ max_results: 'abc' });
  assert.deepEqual(f.calls[5].params, { maxResults: 10 }, 'NaN falls back to 10');

  const longUrl = `https://example.com/${'a'.repeat(2500)}?token=secret-token-1234`;
  f.closed = [
    { tab: { sessionId: 'tab-session-1', title: rawTitle, url: rawUrl, windowId: 3 } },
    { tab: { sessionId: 'tab-session-2', title: 'No window id', url: 'https://example.com/plain' } },
    { tab: { sessionId: 'tab-session-3', title: 'Long', url: longUrl, windowId: 1.5 } },
    { window: { sessionId: 'win-session-1', tabs: new Array(60).fill(null).map((_, index) => ({ title: `T${index}`, url: `https://example.com/${index}` })) } },
    { neither: true },
    { tab: { sessionId: 'tab-session-4', title: 'T'.repeat(400), url: 'https://example.com/t4', windowId: 2 } },
  ];
  const listed = await f.handler.list({ action: 'list' });
  assert.deepEqual(listed, {
    sessions: [
      { kind: 'tab', session_id: 'tab-session-1', title: redactTitleText(rawTitle, 300), url: redactUrl(rawUrl).slice(0, 2000), window_id: 3 },
      { kind: 'tab', session_id: 'tab-session-2', title: 'No window id', url: 'https://example.com/plain', window_id: null },
      { kind: 'tab', session_id: 'tab-session-3', title: 'Long', url: redactUrl(longUrl).slice(0, 2000), window_id: null },
      {
        kind: 'window',
        session_id: 'win-session-1',
        tabs: new Array(50).fill(null).map((_, index) => ({ title: `T${index}`, url: `https://example.com/${index}` })),
      },
      { kind: 'tab', session_id: 'tab-session-4', title: redactTitleText('T'.repeat(400), 300), url: 'https://example.com/t4', window_id: 2 },
    ],
  }, 'non-integer windowId maps to null, window tabs slice to 50, entries with neither tab nor window are skipped');
  assert.equal(JSON.stringify(listed).includes('secret-token-1234'), false, 'raw secrets never leave the handler');
  assert.equal(listed.sessions[2].url.length <= 2000, true, 'URLs are sliced to 2000 characters');
  assert.equal(listed.sessions[4].title.length, 300, 'titles are hard-capped at 300 characters');
});

test('MAIN-01 sessions MV3 restore preserves session_id validation, API args, and result shapes', async () => {
  const f = directFixture();
  await assert.rejects(() => f.handler.restore({}), /Provide session_id from browser_sessions list\./);
  await assert.rejects(() => f.handler.restore({ session_id: '' }), /Provide session_id from browser_sessions list\./);
  assert.equal(f.calls.length, 0, 'missing session_id never reaches chrome.sessions.restore');

  const tabRestored = await f.handler.restore({ session_id: 'tab-session-1' });
  assert.deepEqual(f.calls[0], { method: 'restore', sessionId: 'tab-session-1' });
  assert.deepEqual(tabRestored, { session_id: 'tab-session-1', restored: true, tab_id: 100, window_id: null, opened: 1 });

  f.restoreResult = { window: { id: 5, tabs: [{}, {}] } };
  const windowRestored = await f.handler.restore({ session_id: 'win-session-1' });
  assert.deepEqual(windowRestored, { session_id: 'win-session-1', restored: true, tab_id: null, window_id: 5, opened: 2 });

  f.restoreResult = {};
  const emptyRestored = await f.handler.restore({ session_id: 'gone' });
  assert.deepEqual(emptyRestored, { session_id: 'gone', restored: true, tab_id: null, window_id: null, opened: 0 });
});

test('MAIN-01 sessions MV3 run dispatches list/restore and rejects unknown actions', async () => {
  const f = directFixture();
  await f.handler.run({});
  assert.deepEqual(f.calls[0].method, 'getRecentlyClosed', 'omitted action defaults to list');
  await f.handler.run({ action: 'restore', session_id: 'tab-session-1' });
  assert.deepEqual(f.calls[1], { method: 'restore', sessionId: 'tab-session-1' });
  await assert.rejects(() => f.handler.run({ action: 'unknown' }), /browser_sessions action must be list or restore\./);
  assert.equal(f.calls.length, 2, 'unknown actions never reach chrome.sessions');
});

test('MAIN-01 real extension dispatch preserves sessions tools, SEC-13 restore gate, and release input', async () => {
  assert.equal(EXTENSION_ALLOWLIST.includes('sessions.mjs'), true);
  const env = await loadBackground({
    sessions: [
      { tab: { sessionId: 'tab-session-1', title: rawTitle, url: rawUrl, windowId: 3 } },
      { window: { sessionId: 'win-session-1', tabs: [{ title: 'T1', url: 'https://example.com/1' }] } },
    ],
  });

  const listed = await env.request('browser.sessions', { action: 'list' });
  assert.deepEqual(listed, {
    sessions: [
      { kind: 'tab', session_id: 'tab-session-1', title: redactTitleText(rawTitle, 300), url: redactUrl(rawUrl).slice(0, 2000), window_id: 3 },
      { kind: 'window', session_id: 'win-session-1', tabs: [{ title: 'T1', url: 'https://example.com/1' }] },
    ],
  });
  const defaulted = await env.request('browser.sessions', {});
  assert.deepEqual(defaulted, listed, 'omitted action defaults to list without confirmation');

  await assert.rejects(
    env.request('browser.sessions', { action: 'restore', session_id: 'tab-session-1' }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  const plan = await env.request('browser.sessions', { action: 'restore', session_id: 'tab-session-1', dry_run: true });
  assert.equal(plan.dry_run, true);
  assert.equal(plan.confirm_required, true);

  const restored = await env.request('browser.sessions', { action: 'restore', session_id: 'tab-session-1', confirm: true });
  assert.deepEqual(restored, { session_id: 'tab-session-1', restored: true, tab_id: 100, window_id: null, opened: 1 });

  await assert.rejects(
    env.request('browser.sessions', { action: 'restore', confirm: true }),
    /Provide session_id from browser_sessions list\./,
  );
  await assert.rejects(
    env.request('browser.sessions', { action: 'unknown', confirm: true }),
    /browser_sessions action must be list or restore\./,
  );
});

test('MAIN-01 sessions production adapter preserves Chrome API receivers', async () => {
  const env = await loadBackground({ sessions: [] });
  const calls = [];
  for (const method of ['getRecentlyClosed', 'restore']) {
    const original = env.chrome.sessions[method];
    env.chrome.sessions[method] = function (...args) {
      calls.push({ method, receiver: this, args });
      return original.apply(this, args);
    };
  }

  await env.request('browser.sessions', { action: 'list' });
  await env.request('browser.sessions', { action: 'restore', session_id: 'tab-session-1', confirm: true });

  assert.deepEqual(calls.map((call) => call.method), ['getRecentlyClosed', 'restore']);
  for (const call of calls) {
    assert.equal(call.receiver, env.chrome.sessions, `${call.method} must retain the chrome.sessions receiver`);
  }
});
