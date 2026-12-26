import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  configuredInputRoots,
  resolveInputPath,
} from '../src/path-policy.mjs';

async function fixture(t) {
  const base = await mkdtemp(path.join(tmpdir(), 'hermes-input-policy-'));
  const root = path.join(base, 'root');
  const outside = path.join(base, 'outside');
  await mkdir(root);
  await mkdir(outside);
  t.after(() => rm(base, { recursive: true, force: true }));
  return { base, root, outside };
}

test('SEC-01 input roots are explicit and never inherit output roots', () => {
  assert.deepEqual(configuredInputRoots({ env: {}, cwd: '/current' }), []);
  assert.deepEqual(
    configuredInputRoots({ env: { HERMES_BROWSER_INPUT_ROOT: '/one:/two' }, cwd: '/current' }),
    ['/one', '/two'],
  );
});

test('SEC-01 input policy requires confirmation and an explicit root', async (t) => {
  const { root } = await fixture(t);
  const file = path.join(root, 'fixture.txt');
  await writeFile(file, 'fixture');

  await assert.rejects(resolveInputPath(file, { roots: [root], confirm: false }), /confirmation/i);
  await assert.rejects(resolveInputPath(file, { roots: [], confirm: true }), /HERMES_BROWSER_INPUT_ROOT/);
});

test('SEC-01 input policy rejects outside roots and final symlinks', async (t) => {
  const { root, outside } = await fixture(t);
  const outsideFile = path.join(outside, 'outside.txt');
  await writeFile(outsideFile, 'outside');
  await assert.rejects(resolveInputPath(outsideFile, { roots: [root], confirm: true }), /outside the allowed input roots/i);

  const link = path.join(root, 'link.txt');
  let linkInspected = false;
  await assert.rejects(resolveInputPath(link, {
    roots: [root],
    confirm: true,
    lstat: async (target) => {
      if (target !== link) return lstat(target);
      linkInspected = true;
      return { isSymbolicLink: () => true, isFile: () => false };
    },
  }), /symbolic link/i);
  assert.equal(linkInspected, true);
});

test('SEC-01 input policy rejects synthetic sensitive locations', async (t) => {
  const { root } = await fixture(t);
  const sshDir = path.join(root, '.ssh');
  await mkdir(sshDir);
  const syntheticKey = path.join(sshDir, 'id_rsa');
  await writeFile(syntheticKey, 'synthetic-test-value-not-a-real-key');

  await assert.rejects(
    resolveInputPath(syntheticKey, { roots: [root], confirm: true }),
    /sensitive location/i,
  );
});

test('SEC-04 input policy enforces byte limits before reading and allows valid fixtures', async (t) => {
  const { root } = await fixture(t);
  const file = path.join(root, 'fixture.pdf');
  await writeFile(file, Buffer.alloc(64, 1));

  const allowed = await resolveInputPath(file, { roots: [root], confirm: true, maxBytes: 64, label: 'PDF input' });
  assert.equal(allowed.realPath, file);
  assert.equal(allowed.size, 64);
  assert.equal(allowed.isDirectory, false);
  await assert.rejects(
    resolveInputPath(file, { roots: [root], confirm: true, maxBytes: 63, label: 'PDF input' }),
    /64 bytes|exceeds.*63/i,
  );
});
