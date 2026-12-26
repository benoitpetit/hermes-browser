import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { registerIsolation } from './test-isolation.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function assertInside(rootDirectory, value) {
  const relative = path.relative(rootDirectory, value);
  assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative), `${value} escapes ${rootDirectory}`);
}

test('CI-03 isolation roots contain POSIX and Windows home/temp variables', (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-ci03-isolation-env-' });
  assert.equal(iso.env.HOME, iso.homeDirectory);
  assert.equal(iso.env.USERPROFILE, iso.homeDirectory);
  assert.equal(iso.env.XDG_CONFIG_HOME, path.join(iso.homeDirectory, '.config'));
  for (const key of ['TMPDIR', 'TEMP', 'TMP']) {
    assert.equal(typeof iso.env[key], 'string', key);
    assertInside(iso.root, iso.env[key]);
  }
});

test('CI-03 nested unit runner replaces every home/temp variable with synthetic paths', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-ci03-runner-env-' });
  const output = path.join(iso.root, 'observed.json');
  const fixture = path.join(iso.root, 'env.test.mjs');
  await writeFile(fixture, `
import test from 'node:test';
import { writeFileSync } from 'node:fs';
test('observes nested environment', () => {
  writeFileSync(${JSON.stringify(output)}, JSON.stringify(Object.fromEntries(
    ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'TMPDIR', 'TEMP', 'TMP'].map((key) => [key, process.env[key] ?? null]),
  )));
});
`);
  const result = spawnSync(process.execPath, [path.join(root, 'scripts/run-unit-tests.mjs'), fixture], {
    cwd: root,
    env: {
      ...process.env,
      HOME: iso.homeDirectory,
      USERPROFILE: iso.homeDirectory,
      XDG_CONFIG_HOME: path.join(iso.homeDirectory, '.config'),
      TMPDIR: iso.root,
      TEMP: iso.root,
      TMP: iso.root,
    },
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const observed = JSON.parse(await readFile(output, 'utf8'));
  for (const [key, value] of Object.entries(observed)) {
    assert.equal(typeof value, 'string', key);
    assert.match(value, /hermes-unit-test-home-/, key);
    assert.notEqual(value, iso.root, key);
    assert.notEqual(value, iso.homeDirectory, `${key} must be replaced, not inherited`);
  }
});
