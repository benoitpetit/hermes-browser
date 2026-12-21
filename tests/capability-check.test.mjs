import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expectedTools, coverageSummary } from '../scripts/expected-tools.mjs';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(root, 'scripts/capability-check.mjs');
const liveSource = await readFile(path.join(root, 'scripts/live-e2e.mjs'), 'utf8');
const coverage = coverageSummary(liveSource);

test('live E2E uses a temp-scoped default and supports an explicit capture directory', () => {
  assert.doesNotMatch(liveSource, /\/home\/ben\/\.hermes\/cache\/scratch\/hermes-visual-controlled\.png/);
  assert.match(liveSource, /const visualArtifactDir = process\.env\.HERMES_LIVE_E2E_CAPTURE_DIR/);
  assert.match(liveSource, /\? path\.resolve\(process\.env\.HERMES_LIVE_E2E_CAPTURE_DIR\)\s*: temp/);
  assert.match(liveSource, /if \(visualArtifactDir !== temp\) mkdirSync\(visualArtifactDir, \{ recursive: true \}\)/);
  assert.match(liveSource, /path\.join\(visualArtifactDir, 'hermes-visual-controlled\.png'\)/);
});

test('capability check exposes a positive coverage gate and documented OS GUI exception', async () => {
  const { stdout } = await execFileAsync(process.execPath, [script, '--json']);
  const result = JSON.parse(stdout);

  assert.equal(result.ok, true);
  assert.equal(result.tools, expectedTools.length);
  assert.equal(result.e2eReferenced, coverage.referenced);
  assert.deepEqual(result.e2eUncovered, expectedTools.filter((name) => !coverage.covered.includes(name)));
  assert.deepEqual(result.osGuiExceptions, coverage.exceptions);
  assert.deepEqual(result.nonGuiUncovered, []);
  assert.equal(result.liveE2eNoGuiSideEffects, true);
  assert.equal(result.tokenRotation.tokenFile, true);

  const checks = result.checks.map((check) => check.name);
  assert.ok(checks.includes('non-GUI tools are live-covered'));
  assert.ok(checks.includes('token rotation uses a token file in live E2E'));
  assert.ok(checks.includes('live E2E avoids OS GUI side effects'));
  assert.deepEqual(result.hardFailures, []);
  assert.equal(existsSync(path.join(root, '.tmp-capability-check')), false, 'capability check must not leave temporary state in the repository');
});