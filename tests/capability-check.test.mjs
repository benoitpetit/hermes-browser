import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERIFY_STEPS } from '../scripts/verify.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('CI-01 runtime coverage is consumed only by the live wrapper after all unit gates', async () => {
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.test.includes('run-live-e2e'), false, 'npm test must not consume runtime coverage');
  assert.equal(pkg.scripts.test.includes('test:live'), false, 'npm test must not recurse into live E2E');
  assert.match(pkg.scripts['test:live'], /node scripts\/run-live-e2e\.mjs/);
  assert.match(pkg.scripts['test:live:headless'], /node scripts\/run-live-e2e\.mjs --headless/);
  assert.deepEqual(VERIFY_STEPS.at(-1).args, ['run', 'test:live:headless']);
  assert.equal(VERIFY_STEPS.findIndex((step) => step.args.join(' ') === 'run test'), VERIFY_STEPS.length - 2);
});

test('CI-01 unit-test coverage gate is explicitly registry-only', async () => {
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  assert.match(pkg.scripts.test, /npm run check:coverage/);
  assert.equal(pkg.scripts['check:coverage'], 'node scripts/check-tool-coverage.mjs');
  assert.equal(pkg.scripts['check:coverage'].includes('--report'), false);
});
