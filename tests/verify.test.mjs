import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runVerify, VERIFY_STEPS } from '../scripts/verify.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const silent = { log() {}, error() {} };

test('CI-02 verify orders freshness, static gates, manifest, audit, unit, then live', async () => {
  const calls = [];
  const status = runVerify({
    npm: 'npm-test',
    platform: 'linux',
    env: { SYNTHETIC: '1' },
    logger: silent,
    runImpl: (file, args, options) => {
      calls.push({ file, args, options });
      return Buffer.from('');
    },
  });
  assert.equal(status, 0);
  assert.deepEqual(calls.map((call) => call.args), VERIFY_STEPS.map((step) => step.args));
  assert.deepEqual(VERIFY_STEPS.map((step) => step.args), [
    ['run', 'check:bundle'],
    ['run', 'check'],
    ['run', 'validate:manifest'],
    ['audit', '--audit-level=high'],
    ['run', 'test'],
    ['run', 'test:live:headless'],
  ]);
  assert.ok(calls.every((call) => call.file === 'npm-test' && call.options.env.SYNTHETIC === '1'));
});

test('CI-02 verify stops at the first failed gate and preserves its status', () => {
  const calls = [];
  const status = runVerify({
    logger: silent,
    platform: 'linux',
    runImpl: (_file, args) => {
      calls.push(args);
      if (args[0] === 'audit') {
        const error = new Error('synthetic audit failure');
        error.status = 17;
        throw error;
      }
      return Buffer.from('');
    },
  });
  assert.equal(status, 17);
  assert.deepEqual(calls, [
    ['run', 'check:bundle'],
    ['run', 'check'],
    ['run', 'validate:manifest'],
    ['audit', '--audit-level=high'],
  ]);
});

test('CI-02 package test and live scripts check freshness before any build', async () => {
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  for (const name of ['test', 'test:live', 'test:live:headless']) {
    const script = pkg.scripts[name];
    const freshness = script.indexOf('npm run check:bundle');
    const build = script.indexOf('npm run build');
    assert.ok(freshness >= 0 && build >= 0 && freshness < build, `${name} must check freshness before build: ${script}`);
  }
});
