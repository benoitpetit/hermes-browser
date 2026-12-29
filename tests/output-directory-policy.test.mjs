import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { linkDirectory } from './fake-bin.mjs';
import { testPosix } from './platform-boundary.mjs';

const policy = await import('../src/path-policy.mjs');

async function fixture(t) {
  const base = await mkdtemp(path.join(tmpdir(), 'hermes-output-directory-'));
  const root = path.join(base, 'root');
  const outside = path.join(base, 'outside');
  await mkdir(root);
  await mkdir(outside);
  t.after(() => rm(base, { recursive: true, force: true }));
  return { root, outside };
}

testPosix('PRIV-04 private directory creation is independent of umask and preserves existing parents', async (t) => {
  const { root } = await fixture(t);
  await chmod(root, 0o755);
  const previous = process.umask(0o777);
  t.after(() => process.umask(previous));
  const target = path.join(root, 'new-parent', 'capture');
  const pathChmodCalls = [];
  assert.equal(typeof policy.ensurePrivateDirectory, 'function');
  const result = await policy.ensurePrivateDirectory(target, {
    roots: [root],
    label: 'test capture',
    chmod: async () => { pathChmodCalls.push('chmod'); },
  });
  assert.equal(result.realPath, path.join(await realpath(root), 'new-parent', 'capture'));
  assert.deepEqual(pathChmodCalls, [], 'new directories must be created 0700 without a path-based chmod');
  assert.equal((await stat(root)).mode & 0o777, 0o755);
  assert.equal((await stat(path.join(root, 'new-parent'))).mode & 0o777, 0o700);
  assert.equal((await stat(target)).mode & 0o777, 0o700);

  await chmod(target, 0o755);
  await policy.ensurePrivateDirectory(target, { roots: [root], label: 'test capture' });
  assert.equal((await stat(target)).mode & 0o777, 0o700, 'overwrite must restore private mode');
});

test('PRIV-04 private directory creation rejects symlink escapes without chmod or ACL commands', async (t) => {
  const { root, outside } = await fixture(t);
  const link = path.join(root, 'linked');
  await linkDirectory(outside, link);
  const changes = [];
  await assert.rejects(policy.ensurePrivateDirectory(link, {
    roots: [root],
    label: 'test capture',
    chmod: async () => { changes.push('chmod'); },
    execFile: async () => { changes.push('acl'); },
  }), { code: 'OUTPUT_PATH_DENIED' });
  assert.deepEqual(changes, []);
  assert.equal((await stat(outside)).isDirectory(), true);
});
