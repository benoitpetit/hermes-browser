import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, utimes, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { cleanupOldTempDirs } from '../src/cleanup.mjs';

test('cleanupOldTempDirs removes only stale matching directories', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-cleanup-test-'));
  const oldDir = path.join(root, 'hermes-live-e2e-old');
  const freshDir = path.join(root, 'hermes-live-e2e-fresh');
  const unrelatedDir = path.join(root, 'unrelated');
  const oldFile = path.join(root, 'hermes-live-e2e-file');
  await mkdir(oldDir);
  await mkdir(freshDir);
  await mkdir(unrelatedDir);
  await writeFile(oldFile, 'x');
  const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
  await utimes(oldDir, oldTime, oldTime);
  await utimes(oldFile, oldTime, oldTime);
  await utimes(unrelatedDir, oldTime, oldTime);

  const result = await cleanupOldTempDirs({ roots: [root], maxAgeMs: 24 * 60 * 60 * 1000 });
  assert.equal(result.removed.includes(oldDir), true);
  assert.equal(existsSync(oldDir), false);
  assert.equal(existsSync(freshDir), true);
  assert.equal(existsSync(unrelatedDir), true);
  assert.equal(existsSync(oldFile), true);
});
