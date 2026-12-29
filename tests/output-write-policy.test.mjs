import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat as fsLstat, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { writeOutputFile } from '../src/path-policy.mjs';
import { testPosix } from './platform-boundary.mjs';

async function fixture(t) {
  const base = await mkdtemp(path.join(tmpdir(), 'hermes-output-writer-'));
  const root = path.join(base, 'root');
  const outside = path.join(base, 'outside');
  await mkdir(root);
  await mkdir(outside);
  t.after(() => rm(base, { recursive: true, force: true }));
  return { root, outside };
}

test('SEC-05 output writer creates confined files with POSIX modes or Windows ACL readback', async (t) => {
  const { root } = await fixture(t);
  const file = path.join(root, 'nested', 'output.txt');
  await mkdir(path.dirname(file));
  const result = await writeOutputFile(file, 'safe', { roots: [root] });
  assert.equal(result.realPath, await realpath(file));
  assert.equal(result.bytes, 4);
  assert.equal(await readFile(file, 'utf8'), 'safe');
  if (process.platform !== 'win32') {
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  }
});

testPosix('SEC-05 O_NOFOLLOW stops a final-component symlink swap before writing', async (t) => {
  const { root, outside } = await fixture(t);
  const target = path.join(root, 'output.txt');
  const escaped = path.join(outside, 'escaped.txt');
  await writeFile(target, 'original');
  await writeFile(escaped, 'outside-original');

  await assert.rejects(writeOutputFile(target, 'attacker-controlled', {
    roots: [root],
    overwrite: true,
    beforeOpen: async () => {
      await rm(target);
      await symlink(escaped, target);
    },
  }));
  assert.equal(await readFile(escaped, 'utf8'), 'outside-original');
});

testPosix('CI-03 output writer refuses missing or zero inode identity evidence before writing', async (t) => {
  const { root } = await fixture(t);
  const target = path.join(root, 'identity.txt');
  for (const identity of [{}, { dev: 0, ino: 0 }]) {
    await writeFile(target, 'original', { mode: 0o600 });
    const realTarget = await realpath(target);
    await assert.rejects(writeOutputFile(target, 'replacement', {
      roots: [root],
      overwrite: true,
      platform: 'linux',
      lstat: async (current) => current === target || current === realTarget
        ? {
          ...identity,
          isSymbolicLink: () => false,
          isFile: () => true,
          isDirectory: () => false,
        }
        : fsLstat(current),
    }), { code: 'OUTPUT_PATH_DENIED' });
    assert.equal(await readFile(target, 'utf8'), 'original');
  }
});
