import test from 'node:test';
import assert from 'node:assert/strict';

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';

import { createBrowserTools } from '../src/browser-tools.mjs';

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

test('browser_downloads_wait polls to completed and verifies the size', async () => {
  const broker = brokerFor([
    [{ id: 'd1', state: 'in_progress', received_bytes: 5, total_bytes: 10, paused: false, danger: '', url: 'https://example.test/a.bin' }],
    [{ id: 'd1', state: 'completed', received_bytes: 10, total_bytes: 10, paused: false, danger: '', url: 'https://example.test/a.bin' }],
  ]);
  const tool = createBrowserTools(broker).get('browser_downloads_wait');
  const result = await tool.handler({ download_id: 'd1', timeout_ms: 1000, interval_ms: 5, expect_bytes: 10 });
  assert.equal(result.state, 'completed');
  assert.equal(result.verified, true);
  assert.equal(result.outcome, 'completed');
  assert.equal(result.size_ok, true);
  assert.equal(result.total_ok, true);
  assert.ok(result.elapsed_ms >= 5);
});

test('browser_downloads_wait reports an interrupted download as failed without leaking content', async () => {
  const broker = brokerFor([[
    { id: 'd1', state: 'interrupted', received_bytes: 3, total_bytes: 10, paused: false, danger: '', url: 'https://example.test/secret.bin', interrupt_reason: 'NETWORK' },
  ]]);
  const tool = createBrowserTools(broker).get('browser_downloads_wait');
  const result = await tool.handler({ download_id: 'd1', timeout_ms: 1000, interval_ms: 5, expect_bytes: 10 });
  assert.equal(result.state, 'interrupted');
  assert.equal(result.verified, false);
  assert.equal(result.outcome, 'failed');
  assert.equal(result.interrupt_reason, 'NETWORK');
  assert.equal(result.received_bytes, 3);
  assert.ok(!JSON.stringify(result).includes('secret.bin'));
});

test('browser_downloads_wait times out for an unknown id and reports an active download on timeout', async () => {
  const missing = await createBrowserTools(brokerFor([[]])).get('browser_downloads_wait').handler({ download_id: 'nope', timeout_ms: 200, interval_ms: 50 });
  assert.equal(missing.found, false);
  assert.equal(missing.timed_out, true);
  const active = await createBrowserTools(brokerFor([[{ id: 'd1', state: 'in_progress', received_bytes: 1, total_bytes: 2 }]])).get('browser_downloads_wait').handler({ download_id: 'd1', timeout_ms: 150, interval_ms: 50 });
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
  const tool = createBrowserTools(broker).get('browser_downloads_wait');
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
