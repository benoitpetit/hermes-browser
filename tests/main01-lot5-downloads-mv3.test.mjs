import assert from 'node:assert/strict';
import test from 'node:test';
import { createDownloadHandler } from '../extension/downloads.mjs';
import { redactUrl } from '../extension/helpers.mjs';
import { sanitizeErrorText } from '../extension/metadata-policy.mjs';
import { loadBackground } from './extension-background-harness.mjs';

// Lot 5 slice 5.1 — complete the MV3 downloads domain: the inline
// browser.downloads / browser.downloads.file / browser.downloads_pause|resume
// branches of extension/background.js move into createDownloadHandler
// (extension/downloads.mjs) as list/file/pauseResume, composed back as thin
// delegations. The factory tests are RED before the extraction (the methods do
// not exist yet); the loadBackground dispatch tests are characterization tests
// that must stay green before and after (behavior preservation through the
// real handleRequest path).

function directFixture({ rows = [], pauseError = null } = {}) {
  const calls = [];
  const downloads = {
    async search(query) { calls.push({ method: 'search', query }); return rows; },
    async cancel(id) { calls.push({ method: 'cancel', id }); return true; },
    async show(id) { calls.push({ method: 'show', id }); },
    async erase(query) { calls.push({ method: 'erase', query }); return []; },
    async pause(id) { calls.push({ method: 'pause', id }); if (pauseError) throw pauseError; },
    async resume(id) { calls.push({ method: 'resume', id }); if (pauseError) throw pauseError; },
  };
  return { calls, handler: createDownloadHandler({ downloads }) };
}

const ROW = {
  id: 7,
  state: 'complete',
  mime: 'application/pdf',
  startTime: 1700000000000,
  endTime: 1700000001000,
  totalBytes: 12345,
  bytesReceived: 12345,
  paused: false,
  danger: 'SAFE',
  interruptReason: null,
  finalUrl: 'https://example.test/file.pdf',
  filename: 'file.pdf',
};

const MAPPED_ROW = {
  id: 7,
  state: 'complete',
  mime: 'application/pdf',
  start_time: 1700000000000,
  end_time: 1700000001000,
  total_bytes: 12345,
  received_bytes: 12345,
  paused: false,
  danger: 'SAFE',
  interrupt_reason: null,
  url: redactUrl('https://example.test/file.pdf').slice(0, 2000),
};

test('L5S1 factory exposes list/file/pauseResume (RED before extraction)', () => {
  const f = directFixture();
  assert.equal(typeof f.handler.list, 'function', 'list method exists on the factory result');
  assert.equal(typeof f.handler.file, 'function', 'file method exists on the factory result');
  assert.equal(typeof f.handler.pauseResume, 'function', 'pauseResume method exists on the factory result');
});

test('L5S1 list computes the search query and maps rows verbatim', async () => {
  const f = directFixture({ rows: [ROW] });
  const rows = await f.handler.list({});
  assert.deepEqual(f.calls[0], { method: 'search', query: { orderBy: ['-startTime'], limit: 20 } }, 'default limit 20');
  assert.deepEqual(rows, [MAPPED_ROW]);

  // limit clamping: Number(params.limit) || 20, then min(100, max(1, ...)).
  const clampHigh = directFixture({ rows: [] });
  await clampHigh.handler.list({ limit: 500 });
  assert.deepEqual(clampHigh.calls[0].query, { orderBy: ['-startTime'], limit: 100 });
  const clampLow = directFixture({ rows: [] });
  await clampLow.handler.list({ limit: -5 });
  assert.deepEqual(clampLow.calls[0].query, { orderBy: ['-startTime'], limit: 1 });
  const clampNaN = directFixture({ rows: [] });
  await clampNaN.handler.list({ limit: 'abc' });
  assert.deepEqual(clampNaN.calls[0].query, { orderBy: ['-startTime'], limit: 20 });

  // Field guards: non-finite bytes -> null, strict paused, slicing bounds.
  const guards = directFixture({
    rows: [{
      id: 1,
      state: 'in_progress',
      mime: 'x'.repeat(200),
      totalBytes: undefined,
      bytesReceived: 'not-a-number',
      paused: 1,
      danger: 'd'.repeat(100),
      interruptReason: 'r'.repeat(300),
      url: `https://example.test/${'u'.repeat(3000)}`,
    }],
  });
  const [g] = await guards.handler.list({});
  assert.equal(g.total_bytes, null, 'non-finite totalBytes maps to null');
  assert.equal(g.received_bytes, null, 'non-finite bytesReceived maps to null');
  assert.equal(g.paused, false, 'paused is strict === true');
  assert.equal(g.mime.length, 160);
  assert.equal(g.danger.length, 80);
  assert.equal(g.interrupt_reason.length, 200);
  assert.equal(g.url.length, 2000);
  assert.equal(g.start_time, null);
  assert.equal(g.end_time, null);
});

test('L5S1 file validates download_id, searches by id, and preserves the result shape', async () => {
  for (const bad of [0, -1, 1.5, 'abc', undefined]) {
    const f = directFixture({ rows: [ROW] });
    await assert.rejects(() => f.handler.file({ download_id: bad }), /Provide a positive download_id\./);
    assert.equal(f.calls.length, 0, 'an invalid id never reaches downloads.search');
  }
  const missing = directFixture({ rows: [] });
  await assert.rejects(
    () => missing.handler.file({ download_id: '7' }),
    /Download not found\. Call browser_downloads for a current download id\./,
  );
  assert.deepEqual(missing.calls[0], { method: 'search', query: { id: 7 } });

  const found = directFixture({ rows: [ROW] });
  const result = await found.handler.file({ download_id: '7' });
  assert.deepEqual(found.calls[0], { method: 'search', query: { id: 7 } });
  assert.deepEqual(result, { download_id: '7', filename: 'file.pdf', state: 'complete' });
});

test('L5S1 pauseResume preserves pause/resume paths and the PRIV-02 sanitized error shape', async () => {
  const paused = directFixture({ rows: [ROW] });
  const p = await paused.handler.pauseResume('browser.downloads_pause', { download_id: '7' });
  assert.deepEqual(paused.calls.map((c) => c.method), ['pause', 'search']);
  assert.deepEqual(paused.calls[0], { method: 'pause', id: 7 });
  assert.deepEqual(p, { download_id: '7', paused: false, state: 'complete' });

  const resumed = directFixture({ rows: [] });
  const r = await resumed.handler.pauseResume('browser.downloads_resume', { download_id: '9' });
  assert.deepEqual(resumed.calls.map((c) => c.method), ['resume', 'search']);
  assert.deepEqual(r, { download_id: '9', paused: false, state: null }, 'a missing row maps to paused:false/state:null');

  for (const bad of [0, -2, 'abc']) {
    const f = directFixture({ rows: [ROW] });
    await assert.rejects(() => f.handler.pauseResume('browser.downloads_pause', { download_id: bad }), /Provide a positive download_id\./);
    assert.equal(f.calls.length, 0);
  }

  // PRIV-02: a Chrome error embedding a local path is sanitized, never leaked.
  const rawMessage = `Download failed for file:///home/ben/secret/downloads/file.pdf: ${'x'.repeat(300)}`;
  const failing = directFixture({ rows: [ROW], pauseError: new Error(rawMessage) });
  const err = await failing.handler.pauseResume('browser.downloads_pause', { download_id: '7' });
  assert.deepEqual(failing.calls.map((c) => c.method), ['pause', 'search'], 'the catch re-searches once (the try-block search never ran)');
  assert.equal(err.download_id, '7');
  assert.equal(err.paused, false);
  assert.equal(err.state, 'complete');
  assert.equal(err.error, sanitizeErrorText(rawMessage, 200));
  assert.equal(err.error.includes('file:///home/ben'), false, 'the raw local path never leaks');
  assert.ok(err.error.length <= 200);
});

// NOTE: loadBackground reinstalls the global `chrome` on every call, so each
// dispatch test owns exactly one environment and never interleaves two.
test('L5S1 real dispatch preserves downloads list/file/pause/resume (populated state) and SEC-13 gates', async () => {
  const env = await loadBackground({ downloads: [ROW] });

  // list is read-only (browser_downloads): no confirmation required.
  const listed = await env.request('browser.downloads', {});
  assert.equal(Array.isArray(listed), true);
  assert.deepEqual(listed[0], MAPPED_ROW);

  // file is read-only (browser_downloads_wait): validation error surfaces.
  await assert.rejects(env.request('browser.downloads.file', { download_id: 'abc' }), /Provide a positive download_id\./);
  const found = await env.request('browser.downloads.file', { download_id: '7' });
  assert.deepEqual(found, { download_id: '7', filename: 'file.pdf', state: 'complete' });

  // pause/resume are managed: CONFIRM_REQUIRED without confirm, executed with confirm:true.
  await assert.rejects(env.request('browser.downloads_pause', { download_id: '7' }), (error) => error?.code === 'CONFIRM_REQUIRED');
  await assert.rejects(env.request('browser.downloads_resume', { download_id: '7' }), (error) => error?.code === 'CONFIRM_REQUIRED');
  const paused = await env.request('browser.downloads_pause', { download_id: '7', confirm: true });
  assert.deepEqual(paused, { download_id: '7', paused: false, state: 'complete' });
  const resumed = await env.request('browser.downloads_resume', { download_id: '7', confirm: true });
  assert.deepEqual(resumed, { download_id: '7', paused: false, state: 'complete' });
});

test('L5S1 real dispatch preserves downloads empty-state behavior (not-found, null row)', async () => {
  const envEmpty = await loadBackground({ downloads: [] });
  await assert.rejects(
    envEmpty.request('browser.downloads.file', { download_id: '7' }),
    /Download not found\. Call browser_downloads for a current download id\./,
  );
  const resumed = await envEmpty.request('browser.downloads_resume', { download_id: '9', confirm: true });
  assert.deepEqual(resumed, { download_id: '9', paused: false, state: null });
  const listed = await envEmpty.request('browser.downloads', {});
  assert.deepEqual(listed, []);
});

test('L5S1 hygiene: production adapter preserves Chrome receivers and args for search/pause/resume', async () => {
  const env = await loadBackground({ downloads: [ROW] });
  const calls = [];
  for (const method of ['search', 'pause', 'resume']) {
    const original = env.chrome.downloads[method];
    env.chrome.downloads[method] = function (...args) {
      calls.push({ method, receiver: this, args });
      return original.apply(this, args);
    };
  }

  await env.request('browser.downloads', {});
  await env.request('browser.downloads.file', { download_id: '7' });
  await env.request('browser.downloads_pause', { download_id: '7', confirm: true });
  await env.request('browser.downloads_resume', { download_id: '7', confirm: true });

  assert.deepEqual(calls.map((c) => c.method), ['search', 'search', 'pause', 'search', 'resume', 'search']);
  for (const call of calls) {
    assert.equal(call.receiver, env.chrome.downloads, `${call.method} must retain the chrome.downloads receiver through the module`);
  }
  assert.deepEqual(calls[0].args, [{ orderBy: ['-startTime'], limit: 20 }], 'list search query');
  assert.deepEqual(calls[1].args, [{ id: 7 }], 'file search query');
  assert.deepEqual(calls[2].args, [7], 'pause receives Number(download_id)');
  assert.deepEqual(calls[3].args, [{ id: 7 }], 'pause-path search query');
  assert.deepEqual(calls[4].args, [7], 'resume receives Number(download_id)');
  assert.deepEqual(calls[5].args, [{ id: 7 }], 'resume-path search query');
});

test('L5S1 hygiene: list redacts credential and secret-query URLs with literal expectations', async () => {
  // Literal expectations (not computed via redactUrl) lock the redaction
  // behavior against future regressions.
  const credentialed = directFixture({ rows: [{ ...ROW, finalUrl: 'https://user:pass@example.test/path?token=secret123&ok=1' }] });
  const [a] = await credentialed.handler.list({});
  assert.equal(a.url, 'https://%5BREDACTED%5D:%5BREDACTED%5D@example.test/path?token=%5BREDACTED%5D&ok=1');

  const secretQuery = directFixture({ rows: [{ ...ROW, finalUrl: 'https://example.test/path?token=secret123' }] });
  const [b] = await secretQuery.handler.list({});
  assert.equal(b.url, 'https://example.test/path?token=%5BREDACTED%5D');
});
