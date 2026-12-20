import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { configuredOutputRoots, resolveOutputPath } from '../src/path-policy.mjs';

async function fixture() {
  const base = await mkdtemp(path.join(tmpdir(), 'hermes-path-policy-'));
  const root = path.join(base, 'root');
  const outside = path.join(base, 'outside');
  await mkdir(root);
  await mkdir(outside);
  return { base, root, outside, cleanup: () => rm(base, { recursive: true, force: true }) };
}

test('path policy allows the current directory and temp directory by default', async () => {
  const { base, cleanup } = await fixture();
  try {
    const roots = configuredOutputRoots({ env: {}, cwd: base });
    const insideCwd = await resolveOutputPath(path.join(base, 'out'), { roots, cwd: base });
    assert.equal(insideCwd.realPath, path.join(base, 'out'));
    const insideTmp = await resolveOutputPath(path.join(tmpdir(), 'hermes-outside-test'), { roots });
    assert.equal(insideTmp.realPath, path.join(tmpdir(), 'hermes-outside-test'));
  } finally {
    await cleanup();
  }
});

test('path policy rejects paths outside the allowed roots', async () => {
  const { root, outside, cleanup } = await fixture();
  try {
    await assert.rejects(
      resolveOutputPath(path.join(outside, 'file.txt'), { roots: [root] }),
      /outside the allowed output roots/,
    );
  } finally {
    await cleanup();
  }
});

test('path policy resolves symlinked parents and blocks symlink escapes', async (t) => {
  if (process.platform === 'win32') return t.skip('symlinks are not portable on Windows');
  const { root, outside, cleanup } = await fixture();
  try {
    await symlink(outside, path.join(root, 'link'));
    await assert.rejects(
      resolveOutputPath(path.join(root, 'link', 'file.txt'), { roots: [root] }),
      /outside the allowed output roots/,
    );
  } finally {
    await cleanup();
  }
});

test('path policy includes HERMES_BROWSER_OUTPUT_ROOT', () => {
  const roots = configuredOutputRoots({
    env: { HERMES_BROWSER_OUTPUT_ROOT: '/one:/two' },
    cwd: '/current',
  });
  assert.deepEqual(roots, ['/current', tmpdir(), '/one', '/two']);
});

test('path policy refuses existing files unless overwrite is allowed', async () => {
  const { root, cleanup } = await fixture();
  try {
    const file = path.join(root, 'existing.txt');
    await writeFile(file, 'x');
    await assert.rejects(
      resolveOutputPath(file, { roots: [root] }),
      /already exists as a file/,
    );
    const allowed = await resolveOutputPath(file, { roots: [root], overwrite: true });
    assert.equal(allowed.realPath, file);
  } finally {
    await cleanup();
  }
});

test('path policy controls existing directories', async () => {
  const { root, cleanup } = await fixture();
  try {
    await assert.rejects(
      resolveOutputPath(root, { roots: [root], allowDirectory: false }),
      /already exists/,
    );
    const allowed = await resolveOutputPath(root, { roots: [root], allowDirectory: true });
    assert.equal(allowed.realPath, root);
    assert.equal(allowed.isDirectory, true);
  } finally {
    await cleanup();
  }
});

test('path policy rejects empty input', async () => {
  await assert.rejects(resolveOutputPath('   ', { roots: [process.cwd()] }), /is required/);
});