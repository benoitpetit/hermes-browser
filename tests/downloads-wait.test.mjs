import test from 'node:test';
import assert from 'node:assert/strict';

import { chmod, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { z } from 'zod';

import { createBrowserTools } from '../src/browser-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';
import { testPosix } from './platform-boundary.mjs';

const MIB = 1024 * 1024;
const DEFAULT_CAP_BYTES = 100 * MIB;

async function isolatedTools(broker, t) {
  // Keep this file hermetic: createBrowserTools eagerly opens the state
  // store, so every call gets an isolated synthetic root whose tools are
  // disposed (releasing the state writer lock/worker) before the root is
  // removed. This avoids contending for the default dir and avoids the
  // ENOTEMPTY/STATE_LOCKED race from removing a live state dir.
  const iso = registerIsolation(t, { prefix: 'hermes-dl-state-' });
  return iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
}

function completedFileBroker(file, size, row = {}) {
  return {
    requests: [],
    status: () => ({ connected: true, attachedTabs: [{ id: 1 }] }),
    request(method, params) {
      this.requests.push({ method, params });
      if (method === 'browser.downloads') {
        return Promise.resolve([{ id: 'd1', state: 'completed', received_bytes: size, total_bytes: size, paused: false, danger: '', url: 'https://example.test/a.bin', ...row }]);
      }
      if (method === 'browser.downloads.file') return Promise.resolve({ download_id: 'd1', filename: file, state: 'complete' });
      return Promise.resolve({ method, params });
    },
  };
}

async function expectedSha256ForZeros(size) {
  // Independent streaming reference hash; never derived from the handler.
  const hash = createHash('sha256');
  const block = Buffer.alloc(MIB);
  let remaining = size;
  while (remaining > 0) {
    const slice = Math.min(remaining, block.length);
    hash.update(block.subarray(0, slice));
    remaining -= slice;
  }
  return hash.digest('hex');
}

async function createSparseFile(file, size) {
  // truncate(2) needs an existing file; extending with zeros keeps the
  // fixture sparse on filesystems that support it.
  await writeFile(file, '');
  await truncate(file, size);
}

function assertNoLocalPathLeak(result, file) {
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes(file), `leaked absolute path: ${serialized}`);
  assert.ok(!serialized.includes(path.basename(file)), `leaked file name: ${serialized}`);
  assert.ok(!serialized.includes(path.basename(path.dirname(file))), `leaked directory name: ${serialized}`);
  assert.equal('filename' in result, false, 'result must not carry a filename field');
}

function brokerFor(rowsSequence) {
  let index = 0;
  return {
    requests: [],
    status: () => ({ connected: true, attachedTabs: [{ id: 1 }] }),
    request(method, params) {
      this.requests.push({ method, params });
      if (method !== 'browser.downloads') return Promise.resolve({ method, params });
      const rows = rowsSequence[Math.min(index, rowsSequence.length - 1)] ?? [];
      index += 1;
      return Promise.resolve(rows);
    },
  };
}

test('browser_downloads_wait polls to completed and verifies the size', async (t) => {
  const broker = brokerFor([
    [{ id: 'd1', state: 'in_progress', received_bytes: 5, total_bytes: 10, paused: false, danger: '', url: 'https://example.test/a.bin' }],
    [{ id: 'd1', state: 'completed', received_bytes: 10, total_bytes: 10, paused: false, danger: '', url: 'https://example.test/a.bin' }],
  ]);
  const tool = (await isolatedTools(broker, t)).get('browser_downloads_wait');
  const result = await tool.handler({ download_id: 'd1', timeout_ms: 1000, interval_ms: 5, expect_bytes: 10 });
  assert.equal(result.state, 'completed');
  assert.equal(result.verified, true);
  assert.equal(result.outcome, 'completed');
  assert.equal(result.size_ok, true);
  assert.equal(result.total_ok, true);
  assert.ok(result.elapsed_ms >= 5);
});

test('browser_downloads_wait reports an interrupted download as failed without leaking content', async (t) => {
  const broker = brokerFor([[
    { id: 'd1', state: 'interrupted', received_bytes: 3, total_bytes: 10, paused: false, danger: '', url: 'https://example.test/secret.bin', interrupt_reason: 'NETWORK' },
  ]]);
  const tool = (await isolatedTools(broker, t)).get('browser_downloads_wait');
  const result = await tool.handler({ download_id: 'd1', timeout_ms: 1000, interval_ms: 5, expect_bytes: 10 });
  assert.equal(result.state, 'interrupted');
  assert.equal(result.verified, false);
  assert.equal(result.outcome, 'failed');
  assert.equal(result.interrupt_reason, 'NETWORK');
  assert.equal(result.received_bytes, 3);
  assert.ok(!JSON.stringify(result).includes('secret.bin'));
});

test('browser_downloads_wait times out for an unknown id and reports an active download on timeout', async (t) => {
  const missing = await (await isolatedTools(brokerFor([[]]), t)).get('browser_downloads_wait').handler({ download_id: 'nope', timeout_ms: 200, interval_ms: 50 });
  assert.equal(missing.found, false);
  assert.equal(missing.timed_out, true);
  const active = await (await isolatedTools(brokerFor([[{ id: 'd1', state: 'in_progress', received_bytes: 1, total_bytes: 2 }]]), t)).get('browser_downloads_wait').handler({ download_id: 'd1', timeout_ms: 150, interval_ms: 50 });
  assert.equal(active.found, true);
  assert.equal(active.timed_out, true);
  assert.equal(active.state, 'in_progress');
});

test('browser_downloads_wait verifies SHA-256 without exposing the local path', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hermes-dl-hash-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'payload.bin');
  const content = Buffer.from('download body\n');
  await writeFile(file, content);
  const expected = createHash('sha256').update(content).digest('hex');
  const broker = {
    requests: [],
    status: () => ({ connected: true, attachedTabs: [{ id: 1 }] }),
    request(method, params) {
      this.requests.push({ method, params });
      if (method === 'browser.downloads') {
        return Promise.resolve([{ id: 'd1', state: 'completed', received_bytes: content.length, total_bytes: content.length, paused: false, danger: '', url: 'https://example.test/a.bin' }]);
      }
      if (method === 'browser.downloads.file') return Promise.resolve({ download_id: 'd1', filename: file, state: 'complete' });
      return Promise.resolve({ method, params });
    },
  };
  const tool = (await isolatedTools(broker, t)).get('browser_downloads_wait');
  const ok = await tool.handler({ download_id: 'd1', timeout_ms: 1000, interval_ms: 5, expect_bytes: content.length, expect_sha256: expected });
  assert.equal(ok.sha256, expected);
  assert.equal(ok.hash_ok, true);
  assert.equal(ok.verified, true);
  assert.equal(ok.outcome, 'completed');
  assert.ok(!JSON.stringify(ok).includes(file), 'wait result leaked the local file path');
  const bad = await tool.handler({ download_id: 'd1', timeout_ms: 1000, interval_ms: 5, expect_sha256: createHash('sha256').update('other').digest('hex') });
  assert.equal(bad.hash_ok, false);
  assert.equal(bad.verified, false);
  assert.equal(bad.outcome, 'failed');
  assert.equal(z.object(tool.inputSchema).safeParse({ download_id: 'd1', expect_sha256: 'not-a-hash' }).success, false);
});

test('browser_downloads_wait validates max_bytes within the ratified 1..100 MiB range', async (t) => {
  const tool = (await isolatedTools(brokerFor([[]]), t)).get('browser_downloads_wait');
  const schema = z.object(tool.inputSchema);
  assert.equal(schema.safeParse({ download_id: 'd1' }).success, true);
  assert.equal(schema.safeParse({ download_id: 'd1', max_bytes: 1 }).success, true);
  assert.equal(schema.safeParse({ download_id: 'd1', max_bytes: DEFAULT_CAP_BYTES }).success, true);
  assert.equal(schema.safeParse({ download_id: 'd1', max_bytes: 0 }).success, false);
  assert.equal(schema.safeParse({ download_id: 'd1', max_bytes: -5 }).success, false);
  assert.equal(schema.safeParse({ download_id: 'd1', max_bytes: DEFAULT_CAP_BYTES + 1 }).success, false);
  assert.equal(schema.safeParse({ download_id: 'd1', max_bytes: 1.5 }).success, false);
});

test('browser_downloads_wait preserves canceled download behavior and fields', async (t) => {
  const broker = brokerFor([[{ id: 'd1', state: 'canceled', received_bytes: 4, total_bytes: 10, paused: false, danger: '', url: 'https://example.test/a.bin' }]]);
  const tool = (await isolatedTools(broker, t)).get('browser_downloads_wait');
  const result = await tool.handler({ download_id: 'd1', timeout_ms: 1000, interval_ms: 5 });
  assert.equal(result.found, true);
  assert.equal(result.state, 'canceled');
  assert.equal(result.outcome, 'failed');
  assert.equal(result.received_bytes, 4);
  assert.equal(result.total_bytes, 10);
  assert.equal(result.timed_out, undefined);
});

test('browser_downloads_wait rejects a download one byte over the 100 MiB cap without leaking the path', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hermes-secret-dl-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'secret-oversized.bin');
  await createSparseFile(file, DEFAULT_CAP_BYTES + 1);
  const tool = (await isolatedTools(completedFileBroker(file, DEFAULT_CAP_BYTES + 1), t)).get('browser_downloads_wait');
  const result = await tool.handler({ download_id: 'd1', timeout_ms: 1000, interval_ms: 5, expect_sha256: '0'.repeat(64) });
  assert.equal(result.state, 'completed');
  assert.equal(result.hash_ok, false);
  assert.equal(result.hash_error_code, 'DOWNLOAD_TOO_LARGE');
  assert.equal(typeof result.hash_error, 'string');
  assert.equal(result.verified, false);
  assert.equal(result.outcome, 'failed');
  assertNoLocalPathLeak(result, file);
});

test('browser_downloads_wait enforces a lower per-call max_bytes at the exact boundary', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hermes-dl-max-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'bounded.bin');
  const content = Buffer.alloc(2048, 3);
  await writeFile(file, content);
  const tool = (await isolatedTools(completedFileBroker(file, content.length), t)).get('browser_downloads_wait');
  const limited = await tool.handler({ download_id: 'd1', timeout_ms: 1000, interval_ms: 5, expect_sha256: '0'.repeat(64), max_bytes: 1024 });
  assert.equal(limited.hash_ok, false);
  assert.equal(limited.hash_error_code, 'DOWNLOAD_TOO_LARGE');
  assert.equal(limited.outcome, 'failed');
  const ok = await tool.handler({ download_id: 'd1', timeout_ms: 1000, interval_ms: 5, expect_sha256: createHash('sha256').update(content).digest('hex'), max_bytes: 2048 });
  assert.equal(ok.hash_ok, true);
  assert.equal(ok.verified, true);
  assert.equal(ok.outcome, 'completed');
});

test('browser_downloads_wait verifies a sparse download exactly at the 100 MiB cap', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hermes-dl-cap-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'at-cap.bin');
  await createSparseFile(file, DEFAULT_CAP_BYTES);
  const expected = await expectedSha256ForZeros(DEFAULT_CAP_BYTES);
  const tool = (await isolatedTools(completedFileBroker(file, DEFAULT_CAP_BYTES), t)).get('browser_downloads_wait');
  const result = await tool.handler({ download_id: 'd1', timeout_ms: 1000, interval_ms: 5, expect_bytes: DEFAULT_CAP_BYTES, expect_sha256: expected });
  assert.equal(result.sha256, expected);
  assert.equal(result.hash_ok, true);
  assert.equal(result.size_ok, true);
  assert.equal(result.verified, true);
  assert.equal(result.outcome, 'completed');
  assertNoLocalPathLeak(result, file);
});

test('browser_downloads_wait sanitizes hash errors for a missing file', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hermes-secret-dl-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'secret-missing.bin');
  const tool = (await isolatedTools(completedFileBroker(file, 14), t)).get('browser_downloads_wait');
  const result = await tool.handler({ download_id: 'd1', timeout_ms: 1000, interval_ms: 5, expect_sha256: '0'.repeat(64) });
  assert.equal(result.hash_ok, false);
  assert.equal(result.hash_error_code, 'DOWNLOAD_NOT_FOUND');
  assert.equal(typeof result.hash_error, 'string');
  assert.equal(result.verified, false);
  assert.equal(result.outcome, 'failed');
  assertNoLocalPathLeak(result, file);
});

testPosix('browser_downloads_wait sanitizes hash errors for an unreadable file', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hermes-secret-dl-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'secret-unreadable.bin');
  await writeFile(file, Buffer.from('classified'));
  await chmod(file, 0o000);
  t.after(() => chmod(file, 0o600).catch(() => {}));
  const tool = (await isolatedTools(completedFileBroker(file, 10), t)).get('browser_downloads_wait');
  const result = await tool.handler({ download_id: 'd1', timeout_ms: 1000, interval_ms: 5, expect_sha256: '0'.repeat(64) });
  assert.equal(result.hash_ok, false);
  assert.equal(result.hash_error_code, 'DOWNLOAD_UNREADABLE');
  assert.equal(typeof result.hash_error, 'string');
  assert.equal(result.verified, false);
  assert.equal(result.outcome, 'failed');
  assertNoLocalPathLeak(result, file);
});

test('browser_downloads_wait sanitizes hash errors when the broker file lookup fails', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hermes-secret-dl-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'secret-lookup.bin');
  const broker = completedFileBroker(file, 14);
  const originalRequest = broker.request.bind(broker);
  broker.request = (method, params) => {
    if (method === 'browser.downloads.file') {
      return Promise.reject(new Error(`broker failure while resolving ${file}`));
    }
    return originalRequest(method, params);
  };
  const tool = (await isolatedTools(broker, t)).get('browser_downloads_wait');
  const result = await tool.handler({ download_id: 'd1', timeout_ms: 1000, interval_ms: 5, expect_sha256: '0'.repeat(64) });
  assert.equal(result.hash_ok, false);
  assert.equal(typeof result.hash_error, 'string');
  assert.equal(result.outcome, 'failed');
  assertNoLocalPathLeak(result, file);
});

test('browser_downloads_wait aborts polling when the MCP signal fires', async (t) => {
  const broker = brokerFor([[{ id: 'd1', state: 'in_progress', received_bytes: 1, total_bytes: 2 }]]);
  const tool = (await isolatedTools(broker, t)).get('browser_downloads_wait');
  const controller = new AbortController();
  const pending = tool.handler({ download_id: 'd1', timeout_ms: 5000, interval_ms: 50 }, { signal: controller.signal });
  setTimeout(() => controller.abort(), 60);
  const outcome = await Promise.race([
    pending.then((value) => ({ resolved: value }), (error) => ({ rejected: error })),
    new Promise((resolve) => setTimeout(() => resolve({ tooSlow: true }), 2500)),
  ]);
  assert.ok(outcome.rejected, `expected the wait to reject on abort, got ${JSON.stringify(outcome)}`);
  assert.equal(outcome.rejected.name, 'AbortError');
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0, 'abort listeners must be cleaned up after polling stops');
});

test('browser_downloads_wait propagates abort during hashing as an honest AbortError', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hermes-dl-abort-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'payload.bin');
  await writeFile(file, Buffer.from('download body\n'));
  const controller = new AbortController();
  const broker = completedFileBroker(file, 14);
  const originalRequest = broker.request.bind(broker);
  broker.request = (method, params) => {
    if (method === 'browser.downloads.file') {
      // Fire the abort synchronously with the lookup so the signal has already
      // aborted by the time hashing starts.
      const result = originalRequest(method, params);
      controller.abort();
      return result;
    }
    return originalRequest(method, params);
  };
  const tool = (await isolatedTools(broker, t)).get('browser_downloads_wait');
  await assert.rejects(
    tool.handler({ download_id: 'd1', timeout_ms: 1000, interval_ms: 5, expect_sha256: '0'.repeat(64) }, { signal: controller.signal }),
    (error) => error?.name === 'AbortError',
  );
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0, 'abort listeners must be cleaned up after hashing stops');
});
