import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { createDownloadsQueryToolDefinitions } from '../src/downloads-query-tools.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { DOWNLOAD_LIMITS, isAbortError } from '../src/download-policy.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

const browserAction = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

function downloadsFixture(overrides = {}) {
  const calls = [];
  let rows = overrides.rows ?? [];
  let fileInfo = overrides.fileInfo ?? null;
  const broker = overrides.broker ?? {
    async request(method, params) {
      calls.push({ method, params });
      if (method === 'browser.downloads') return rows;
      if (method === 'browser.downloads.file') return fileInfo;
      return { ok: true, echo: method };
    },
  };
  const definitions = createDownloadsQueryToolDefinitions({
    readOnly,
    browserAction,
    broker,
  });
  const byName = new Map(definitions);
  return {
    calls, byName, definitions, broker,
    setRows(next) { rows = next; },
    setFileInfo(next) { fileInfo = next; },
  };
}

test('MAIN-01 downloads-query slice preserves factory validation, schemas, and handler branches', async (t) => {
  const broker = { async request() { return {}; } };
  assert.throws(() => createDownloadsQueryToolDefinitions({}), /readOnly is required/);
  assert.throws(() => createDownloadsQueryToolDefinitions({ readOnly }), /browserAction is required/);
  assert.throws(() => createDownloadsQueryToolDefinitions({ readOnly, browserAction }), /broker is required/);
  assert.throws(() => createDownloadsQueryToolDefinitions({ readOnly, browserAction, broker: {} }), /broker\.request is required/);

  const { byName, definitions } = downloadsFixture();
  assert.deepEqual(
    definitions.map(([name]) => name),
    ['browser_downloads', 'browser_downloads_wait', 'browser_downloads_pause', 'browser_downloads_resume'],
  );
  assert.equal(expectedTools.indexOf('browser_downloads'), 54);
  assert.equal(expectedTools.indexOf('browser_downloads_wait'), 55);
  assert.equal(expectedTools.indexOf('browser_downloads_pause'), 56);
  assert.equal(expectedTools.indexOf('browser_downloads_resume'), 57);
  assert.equal(byName.get('browser_downloads').annotations, readOnly);
  assert.equal(byName.get('browser_downloads_wait').annotations, readOnly);
  assert.equal(byName.get('browser_downloads_pause').annotations, browserAction);
  assert.equal(byName.get('browser_downloads_resume').annotations, browserAction);

  // Schemas.
  const listSchema = byName.get('browser_downloads').inputSchema;
  assert.equal(listSchema.limit.safeParse(undefined).data, 20, 'limit default 20');
  assert.equal(listSchema.limit.safeParse(0).success, false, 'limit min 1');
  assert.equal(listSchema.limit.safeParse(101).success, false, 'limit max 100');
  const waitSchema = byName.get('browser_downloads_wait').inputSchema;
  assert.equal(waitSchema.download_id.safeParse('').success, false, 'download_id min 1');
  assert.equal(waitSchema.download_id.safeParse('x'.repeat(256)).success, false, 'download_id max 255');
  assert.equal(waitSchema.timeout_ms.safeParse(undefined).data, 30000, 'timeout_ms default 30000');
  assert.equal(waitSchema.timeout_ms.safeParse(999).success, false, 'timeout_ms min 1000');
  assert.equal(waitSchema.timeout_ms.safeParse(600001).success, false, 'timeout_ms max 600000');
  assert.equal(waitSchema.interval_ms.safeParse(undefined).data, 250, 'interval_ms default 250');
  assert.equal(waitSchema.interval_ms.safeParse(99).success, false, 'interval_ms min 100');
  assert.equal(waitSchema.interval_ms.safeParse(10001).success, false, 'interval_ms max 10000');
  assert.equal(waitSchema.expect_bytes.safeParse(-1).success, false, 'expect_bytes min 0');
  assert.equal(waitSchema.expect_state.safeParse('bogus').success, false, 'expect_state enum');
  for (const state of ['completed', 'interrupted', 'canceled']) {
    assert.equal(waitSchema.expect_state.safeParse(state).success, true, `expect_state ${state}`);
  }
  assert.equal(waitSchema.expect_sha256.safeParse('xyz').success, false, 'expect_sha256 hex regex');
  assert.equal(waitSchema.expect_sha256.safeParse('a'.repeat(64)).success, true);
  assert.equal(waitSchema.max_bytes.safeParse(0).success, false, 'max_bytes min 1');
  assert.equal(waitSchema.max_bytes.safeParse(DOWNLOAD_LIMITS.maxBytes + 1).success, false, 'max_bytes cap');
  assert.equal(waitSchema.max_bytes.safeParse(DOWNLOAD_LIMITS.maxBytes).success, true);
  for (const name of ['browser_downloads_pause', 'browser_downloads_resume']) {
    const schema = byName.get(name).inputSchema;
    assert.equal(schema.download_id.safeParse('').success, false, `${name} download_id min 1`);
    assert.equal(schema.download_id.safeParse('x'.repeat(256)).success, false, `${name} download_id max 255`);
  }

  // list handler: raw destructuring default 20, no-args call allowed.
  {
    const { byName: b, calls } = downloadsFixture();
    await b.get('browser_downloads').handler({});
    await b.get('browser_downloads').handler({ limit: 5 });
    await b.get('browser_downloads').handler();
    assert.deepEqual(calls, [
      { method: 'browser.downloads', params: { limit: 20 } },
      { method: 'browser.downloads', params: { limit: 5 } },
      { method: 'browser.downloads', params: { limit: 20 } },
    ]);
  }

  // wait handler: terminal row on the first poll — exact result shape.
  {
    const { byName: b, calls, setRows } = downloadsFixture();
    setRows([{ id: 'dl1', state: 'complete', received_bytes: 100, total_bytes: 100, paused: false, danger: null, interrupt_reason: null }]);
    const result = await b.get('browser_downloads_wait').handler({ download_id: 'dl1', timeout_ms: 5000, interval_ms: 100 });
    assert.deepEqual(result, {
      download_id: 'dl1', found: true, state: 'completed', elapsed_ms: 0, received_bytes: 100, total_bytes: 100,
      paused: false, danger: null, interrupt_reason: null, size_ok: true, total_ok: true, state_ok: true,
      verified: true, outcome: 'completed',
    });
    assert.deepEqual(calls, [{ method: 'browser.downloads', params: { limit: 100 } }]);
  }
  // wait: expect_bytes mismatch reports failed without throwing.
  {
    const { byName: b, setRows } = downloadsFixture();
    setRows([{ id: 'dl1', state: 'complete', received_bytes: 100, total_bytes: 100 }]);
    const result = await b.get('browser_downloads_wait').handler({ download_id: 'dl1', expect_bytes: 999, timeout_ms: 5000, interval_ms: 100 });
    assert.equal(result.size_ok, false);
    assert.equal(result.verified, false);
    assert.equal(result.outcome, 'failed');
  }
  // wait: expect_state mismatch.
  {
    const { byName: b, setRows } = downloadsFixture();
    setRows([{ id: 'dl1', state: 'interrupted', received_bytes: 10, total_bytes: 100, interrupt_reason: 'network' }]);
    const result = await b.get('browser_downloads_wait').handler({ download_id: 'dl1', expect_state: 'completed', timeout_ms: 5000, interval_ms: 100 });
    assert.equal(result.state, 'interrupted');
    assert.equal(result.state_ok, false);
    assert.equal(result.outcome, 'failed');
    assert.equal(result.interrupt_reason, 'network');
  }
  // wait: timeout path reports the last state. elapsed_ms counts COMPLETED
  // sleep intervals, not wall-clock time, so under an event-loop stall fewer
  // intervals complete before the deadline — assert shape, not exact counts
  // (review-27 closure: timing robustness).
  {
    const { byName: b, setRows } = downloadsFixture();
    setRows([{ id: 'dl2', state: 'in_progress', received_bytes: 10, total_bytes: 100 }]);
    const result = await b.get('browser_downloads_wait').handler({ download_id: 'dl2', timeout_ms: 1000, interval_ms: 250 });
    assert.equal(result.timed_out, true);
    assert.equal(result.found, true);
    assert.equal(result.state, 'in_progress');
    assert.equal(typeof result.elapsed_ms, 'number');
  }
  // wait: unknown id times out with found:false and null fields.
  {
    const { byName: b } = downloadsFixture();
    const result = await b.get('browser_downloads_wait').handler({ download_id: 'nope', timeout_ms: 1000, interval_ms: 250 });
    assert.equal(result.download_id, 'nope');
    assert.equal(result.found, false);
    assert.equal(result.timed_out, true);
    assert.equal(result.state, null);
    assert.equal(result.received_bytes, null);
    assert.equal(result.total_bytes, null);
    assert.equal(typeof result.elapsed_ms, 'number');
  }
  // wait: aborted signal throws an AbortError before any broker call.
  {
    const { byName: b, calls } = downloadsFixture();
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () => b.get('browser_downloads_wait').handler({ download_id: 'dl1', timeout_ms: 5000, interval_ms: 100 }, { signal: controller.signal }),
      (error) => isAbortError(error),
    );
    assert.equal(calls.length, 0, 'aborted wait makes zero broker calls');
  }
  // wait: real SHA-256 hashing of a synthetic file (match, mismatch, missing
  // filename) — the DownloadPolicyError is caught and reported, not thrown.
  {
    const iso = registerIsolation(t, { prefix: 'hermes-main01-dlquery-sha-' });
    const filePath = path.join(iso.root, 'download.bin');
    const content = Buffer.from('hermes-download-probe-content');
    writeFileSync(filePath, content);
    const expectedSha = createHash('sha256').update(content).digest('hex');
    const { byName: b, calls, setRows, setFileInfo } = downloadsFixture();
    setRows([{ id: 'dl3', state: 'complete', received_bytes: content.length, total_bytes: content.length }]);
    setFileInfo({ filename: filePath });
    const match = await b.get('browser_downloads_wait').handler({ download_id: 'dl3', expect_sha256: expectedSha, timeout_ms: 5000, interval_ms: 100 });
    assert.equal(match.sha256, expectedSha);
    assert.equal(match.hash_ok, true);
    assert.equal(match.verified, true);
    assert.equal(match.outcome, 'completed');
    assert.deepEqual(calls.map((c) => c.method), ['browser.downloads', 'browser.downloads.file']);
    const mismatch = await b.get('browser_downloads_wait').handler({ download_id: 'dl3', expect_sha256: '0'.repeat(64), timeout_ms: 5000, interval_ms: 100 });
    assert.equal(mismatch.sha256, expectedSha, 'sha256 is still reported on mismatch (review-27 closure)');
    assert.equal(mismatch.hash_ok, false);
    assert.equal(mismatch.verified, false);
    assert.equal(mismatch.outcome, 'failed');
    setFileInfo({});
    const noFile = await b.get('browser_downloads_wait').handler({ download_id: 'dl3', expect_sha256: expectedSha, timeout_ms: 5000, interval_ms: 100 });
    assert.equal(noFile.sha256, null);
    assert.equal(noFile.hash_ok, false);
    assert.equal(noFile.hash_error, 'Downloaded file location is unavailable.');
    assert.equal(noFile.hash_error_code, 'DOWNLOAD_FILE_LOOKUP_FAILED');
    assert.equal(noFile.outcome, 'failed');
  }

  // pause/resume handlers: raw passthrough — even with confirm:true in the
  // args, the handler forwards ONLY download_id (review-27 closure: a
  // defective handler forwarding the entire args object would fail here;
  // the composed-level confirm injection comes from the signal facade).
  {
    const { byName: b, calls } = downloadsFixture();
    const paused = await b.get('browser_downloads_pause').handler({ download_id: 'dl1', confirm: true });
    assert.deepEqual(paused, { ok: true, echo: 'browser.downloads_pause' });
    const resumed = await b.get('browser_downloads_resume').handler({ download_id: 'dl1', confirm: true });
    assert.deepEqual(resumed, { ok: true, echo: 'browser.downloads_resume' });
    assert.deepEqual(calls, [
      { method: 'browser.downloads_pause', params: { download_id: 'dl1' } },
      { method: 'browser.downloads_resume', params: { download_id: 'dl1' } },
    ]);
  }
});

// ---------------------------------------------------------------------------
// Composition through createBrowserTools (broker signal facade + outermost
// SEC-13 wrapper included; both stay in browser-tools.mjs)
// ---------------------------------------------------------------------------

test('MAIN-01 downloads-query composition preserves 107 slots, positions, gates, and facade confirm injection', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-main01-dlquery-' });
  const calls = [];
  let rows = [];
  const broker = {
    status: () => ({ connected: false, attachedTabs: [] }),
    async request(method, params) {
      calls.push({ method, params });
      if (method === 'browser.downloads') return rows;
      return { ok: true, echo: method };
    },
  };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
  await tools.ready;
  assert.equal(tools.size, 107);
  assert.deepEqual([...tools.keys()], expectedTools);
  assert.deepEqual(
    [...tools.keys()].slice(54, 58),
    ['browser_downloads', 'browser_downloads_wait', 'browser_downloads_pause', 'browser_downloads_resume'],
  );
  const list = tools.get('browser_downloads').handler;
  const wait = tools.get('browser_downloads_wait').handler;
  const pause = tools.get('browser_downloads_pause').handler;
  const resume = tools.get('browser_downloads_resume').handler;
  const drain = () => calls.splice(0, calls.length);

  // list/wait are SEC-13 read-only tools: ungated.
  await list({});
  assert.deepEqual(drain(), [{ method: 'browser.downloads', params: { limit: 20 } }]);
  rows = [{ id: 'dl1', state: 'complete', received_bytes: 100, total_bytes: 100 }];
  const waited = await wait({ download_id: 'dl1', timeout_ms: 5000, interval_ms: 100 });
  assert.equal(waited.outcome, 'completed');
  assert.deepEqual(drain(), [{ method: 'browser.downloads', params: { limit: 100 } }]);

  // pause/resume are SEC-13 managed: wrapper gates without confirm.
  await assert.rejects(
    pause({ download_id: 'dl1' }),
    (error) => error?.code === 'CONFIRM_REQUIRED'
      && error.message === 'browser_downloads_pause requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.'
      && JSON.stringify(error.details) === JSON.stringify({ confirm_required: true }),
  );
  await assert.rejects(
    resume({ download_id: 'dl1' }),
    (error) => error?.code === 'CONFIRM_REQUIRED'
      && error.message === 'browser_downloads_resume requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.'
      && JSON.stringify(error.details) === JSON.stringify({ confirm_required: true }),
  );
  assert.deepEqual(drain(), [], 'gated calls make zero broker calls');

  // Confirmed calls: the broker signal facade injects confirm:true into the
  // forwarded params (characterized) — the handler itself only forwards
  // download_id.
  await pause({ download_id: 'dl1', confirm: true });
  assert.deepEqual(drain(), [{ method: 'browser.downloads_pause', params: { download_id: 'dl1', confirm: true } }]);
  await resume({ download_id: 'dl1', confirm: true });
  assert.deepEqual(drain(), [{ method: 'browser.downloads_resume', params: { download_id: 'dl1', confirm: true } }]);
});
