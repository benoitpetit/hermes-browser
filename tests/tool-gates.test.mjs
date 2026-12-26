import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('tool coverage gate proves registry and contracts without claiming runtime coverage', async () => {
  const { stdout } = await execFileAsync(process.execPath, [path.join(root, 'scripts/check-tool-coverage.mjs'), '--json']);
  const result = JSON.parse(stdout);

  assert.equal(result.ok, true);
  assert.equal(result.mode, 'registry-contract-only');
  assert.equal(result.tools, 107);
  assert.equal(result.registered, 107);
  assert.deepEqual(result.osGuiExceptionTools, ['browser_downloads_show']);
  assert.deepEqual(result.missingRegistry, []);
  assert.deepEqual(result.missingContract, []);
  assert.deepEqual(result.extraTools, []);
  assert.equal('covered' in result, false);
  assert.equal('uncovered' in result, false);
  assert.match(result.runtimeCoverage, /run-live-e2e-after-cleanup/);
});

test('tool documentation gate proves structured rows, registry/schema agreement, and links', async () => {
  const { stdout } = await execFileAsync(process.execPath, [path.join(root, 'scripts/check-tool-docs.mjs'), '--json']);
  const result = JSON.parse(stdout);

  assert.equal(result.ok, true, result.failures.join('\n'));
  assert.equal(result.tools, 107);
  assert.equal(result.documentedRows, 107);
  assert.deepEqual(result.missingReadme, []);
  assert.deepEqual(result.missingToolsDoc, []);
  assert.deepEqual(result.contractMismatches, []);
  assert.deepEqual(result.linkProblems, []);
});
