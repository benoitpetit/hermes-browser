import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('tool coverage gate passes with explicit OS GUI exception only', async () => {
  const { stdout } = await execFileAsync(process.execPath, [path.join(root, 'scripts/check-tool-coverage.mjs'), '--json']);
  const result = JSON.parse(stdout);

  assert.equal(result.ok, true);
  assert.equal(result.uncovered.length, 0);
  assert.deepEqual(result.exceptions, ['browser_downloads_show']);
  assert.equal(result.exceptionCount, 1);
  assert.deepEqual(result.missingRegistry, []);
  assert.deepEqual(result.missingContract, []);
  assert.deepEqual(result.extraTools, []);
  assert.equal(result.covered, result.tools - 1);
});

test('tool documentation gate passes for README and docs/tools.md', async () => {
  const { stdout } = await execFileAsync(process.execPath, [path.join(root, 'scripts/check-tool-docs.mjs'), '--json']);
  const result = JSON.parse(stdout);

  assert.equal(result.ok, true);
  assert.deepEqual(result.missingReadme, []);
  assert.deepEqual(result.missingToolsDoc, []);
});