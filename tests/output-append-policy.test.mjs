import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { appendOutputFile } from '../src/path-policy.mjs';
import { testPosix } from './platform-boundary.mjs';

async function fixture(t) {
  const base = await mkdtemp(path.join(tmpdir(), 'hermes-output-append-'));
  const root = path.join(base, 'root');
  const outside = path.join(base, 'outside');
  await mkdir(root);
  await mkdir(outside);
  t.after(() => rm(base, { recursive: true, force: true }));
  return { root, outside };
}

test('SEC-05 appendOutputFile appends with POSIX modes or Windows ACL readback', async (t) => {
  const { root } = await fixture(t);
  const file = path.join(root, 'watch.jsonl');
  await appendOutputFile(file, 'one\n', { roots: [root] });
  await appendOutputFile(file, 'two\n', { roots: [root] });
  assert.equal(await readFile(file, 'utf8'), 'one\ntwo\n');
  if (process.platform !== 'win32') {
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  }
});

testPosix('SEC-05 appendOutputFile blocks a final symlink swap', async (t) => {
  const { root, outside } = await fixture(t);
  const target = path.join(root, 'watch.jsonl');
  const escaped = path.join(outside, 'escaped.jsonl');
  await writeFile(target, 'original\n');
  await writeFile(escaped, 'outside-original\n');

  await assert.rejects(appendOutputFile(target, 'attacker\n', {
    roots: [root],
    beforeOpen: async () => {
      await rm(target);
      await symlink(escaped, target);
    },
  }));
  assert.equal(await readFile(escaped, 'utf8'), 'outside-original\n');
});
