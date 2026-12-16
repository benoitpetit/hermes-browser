import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('standalone bundle check rejects an artifact that differs from a fresh build', async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'hermes-browser-bundle-'));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const currentBundle = await readFile(path.join(root, 'server/standalone.cjs'));
  const alteredPath = path.join(tempDir, 'altered-standalone.cjs');
  await writeFile(alteredPath, Buffer.concat([currentBundle, Buffer.from('\n/* deliberate test drift */\n')]));

  const result = spawnSync(process.execPath, ['scripts/check-standalone-bundle.mjs', alteredPath], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
  assert.match(`${result.stdout}\n${result.stderr}`, /standalone\.cjs is stale/i);
});
