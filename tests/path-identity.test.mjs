import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';

import {
  assertNoSymbolicLinkComponents,
  isPathWithin,
  pathsEqual,
} from '../scripts/path-identity.mjs';

const directory = () => ({ isDirectory: () => true, isSymbolicLink: () => false });
const symlink = () => ({ isDirectory: () => false, isSymbolicLink: () => true });

test('CI-03 path containment respects POSIX boundaries and case', () => {
  assert.equal(isPathWithin('/synthetic/root', '/synthetic/root/child'), true, 'linux');
  assert.equal(isPathWithin('/synthetic/root', '/synthetic/root'), true, 'linux');
  assert.equal(isPathWithin('/synthetic/root', '/synthetic/root-sibling'), false, 'linux');
  assert.equal(isPathWithin('/synthetic/root', '/synthetic/ROOT/child'), false, 'linux');
});

test('CI-03 Windows path identity is case-insensitive without weakening containment', () => {
  assert.equal(pathsEqual('C:\\Work\\Hermes', 'c:\\work\\hermes', { platform: 'win32' }), true, 'win32');
  assert.equal(isPathWithin('C:\\Work\\Hermes', 'c:\\work\\hermes\\child', { platform: 'win32' }), true, 'win32');
  assert.equal(isPathWithin('C:\\Work\\Hermes', 'C:\\Work\\Hermes-sibling', { platform: 'win32' }), false, 'win32');
  assert.equal(isPathWithin('C:\\Work\\Hermes', 'D:\\Work\\Hermes\\child', { platform: 'win32' }), false, 'win32');
});

test('CI-03 every existing path component is checked and symlinks still fail closed', async () => {
  const visited = [];
  const lstatImpl = async (file) => {
    visited.push(file);
    if (file === '/synthetic/root') return symlink();
    return directory();
  };
  await assert.rejects(
    assertNoSymbolicLinkComponents('/synthetic/root/child', { lstatImpl }),
    /symlink|symbolic link/i,
  );
  assert.deepEqual(visited, ['/', '/synthetic', '/synthetic/root']);

  await assert.rejects(
    assertNoSymbolicLinkComponents('/synthetic/root/child', {
      lstatImpl: async (file) => file === '/synthetic/root/child' ? symlink() : directory(),
    }),
    /symlink|symbolic link/i,
  );
});

test('CI-03 Windows case and short-name spelling do not require literal realpath equality', async () => {
  const visited = [];
  const resolved = await assertNoSymbolicLinkComponents('c:\\work\\PROGRA~1\\hermes-browser', {
    platform: 'win32',
    lstatImpl: async (file) => {
      visited.push(file);
      return directory();
    },
  });
  assert.equal(resolved, 'c:\\work\\PROGRA~1\\hermes-browser', 'win32');
  assert.deepEqual(visited, [
    'c:\\',
    'c:\\work',
    'c:\\work\\PROGRA~1',
    'c:\\work\\PROGRA~1\\hermes-browser',
  ], 'win32');
});

test('CI-03 macOS /var and /tmp aliases are allowed but descendants are still checked', async () => {
  const visited = [];
  const lstatImpl = async (file) => {
    visited.push(file);
    if (file === '/var' || file === '/tmp' || file === '/var/link') return symlink();
    if (['/', '/var/folders', '/var/folders/x', '/tmp/cli'].includes(file)) return directory();
    throw new Error(`unexpected lstat: ${file}`);
  };
  const resolved = await assertNoSymbolicLinkComponents('/var/folders/x', {
    platform: 'darwin',
    lstatImpl,
  });
  assert.equal(resolved, '/var/folders/x');
  assert.deepEqual(visited, ['/', '/var', '/var/folders', '/var/folders/x']);
  await assert.rejects(
    assertNoSymbolicLinkComponents('/var/link/x', {
      platform: 'darwin',
      lstatImpl: async (file) => (file === '/var/link' ? symlink() : directory()),
    }),
    /symlink|symbolic link/i,
  );
});

test('CI-03 missing path components remain an error', async () => {
  await assert.rejects(
    assertNoSymbolicLinkComponents(path.join(path.sep, 'synthetic', 'missing'), {
      lstatImpl: async () => { throw new Error('ENOENT synthetic'); },
    }),
    /ENOENT/,
  );
});
