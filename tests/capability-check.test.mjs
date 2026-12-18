import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(root, 'scripts/capability-check.mjs');

test('capability check exposes a positive coverage gate and documented OS GUI exception', async () => {
  const { stdout } = await execFileAsync(process.execPath, [script, '--json']);
  const result = JSON.parse(stdout);

  assert.equal(result.ok, true);
  assert.equal(result.tools, 85);
  assert.equal(result.e2eReferenced, 84);
  assert.deepEqual(result.e2eUncovered, ['browser_downloads_show']);
  assert.deepEqual(result.osGuiExceptions, ['browser_downloads_show']);
  assert.deepEqual(result.nonGuiUncovered, []);
  assert.equal(result.liveE2eNoGuiSideEffects, true);
  assert.equal(result.tokenRotation.tokenFile, true);

  const checks = result.checks.map((check) => check.name);
  assert.ok(checks.includes('non-GUI tools are live-covered'));
  assert.ok(checks.includes('token rotation uses a token file in live E2E'));
  assert.ok(checks.includes('live E2E avoids OS GUI side effects'));
  assert.deepEqual(result.hardFailures, []);
});