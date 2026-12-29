import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { configuredOutputRoots, resolveOutputPath } from '../src/path-policy.mjs';
import { linkDirectory } from './fake-bin.mjs';

function danglingLinkPolicy(link) {
  return {
    lstat: async (current) => current === link
      ? { isSymbolicLink: () => true }
      : lstat(current),
    realpath: async (current) => {
      if (current === link || current.startsWith(`${link}${path.sep}`)) {
        const error = new Error(`synthetic dangling link: ${current}`);
        error.code = 'ENOENT';
        throw error;
      }
      return realpath(current);
    },
  };
}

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
    assert.equal(insideCwd.realPath, path.join(await realpath(base), 'out'));
    const insideTmp = await resolveOutputPath(path.join(tmpdir(), 'hermes-outside-test'), { roots });
    assert.equal(insideTmp.realPath, path.join(await realpath(tmpdir()), 'hermes-outside-test'));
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
  const { root, outside, cleanup } = await fixture();
  try {
    await linkDirectory(outside, path.join(root, 'link'));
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

test('SEC-05 preserves the order of nested missing path segments', async () => {
  const { root, cleanup } = await fixture();
  try {
    const requested = path.join(root, 'a', 'b', 'file.txt');
    const resolved = await resolveOutputPath(requested, { roots: [root] });
    assert.equal(resolved.realPath, requested);
    assert.equal(resolved.exists, false);
  } finally {
    await cleanup();
  }
});

test('SEC-05 preserves missing segments below an internal symlinked parent', async (t) => {
  const { root, cleanup } = await fixture();
  try {
    const realParent = path.join(root, 'real');
    await mkdir(realParent);
    await linkDirectory(realParent, path.join(root, 'link'));
    const resolved = await resolveOutputPath(path.join(root, 'link', 'a', 'b', 'file.txt'), { roots: [root] });
    assert.equal(resolved.realPath, path.join(realParent, 'a', 'b', 'file.txt'));
  } finally {
    await cleanup();
  }
});

test('SEC-05 rejects a dangling symlink in an intermediate component', async (t) => {
  const { root, cleanup } = await fixture();
  try {
    const dangling = path.join(root, 'dangling');
    await assert.rejects(
      resolveOutputPath(path.join(dangling, 'file.txt'), {
        roots: [root], ...danglingLinkPolicy(dangling),
      }),
      /dangling symlink/i,
    );
  } finally {
    await cleanup();
  }
});

test('SEC-05 rejects a final dangling symlink before an outside write', async (t) => {
  const { root, outside, cleanup } = await fixture();
  try {
    const escaped = path.join(outside, 'escaped.txt');
    const dangling = path.join(root, 'dangling');

    await assert.rejects(async () => {
      const resolved = await resolveOutputPath(dangling, {
        roots: [root], overwrite: true, ...danglingLinkPolicy(dangling),
      });
      await writeFile(resolved.realPath, 'escaped');
    }, /dangling symlink/i);
    await assert.rejects(stat(escaped), { code: 'ENOENT' });
  } finally {
    await cleanup();
  }
});