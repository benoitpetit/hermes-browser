import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  configuredReaInputRoots,
  resolveReaCapturePath,
  resolveReaInputPath,
  resolveReaOutputPath,
} from '../src/rea-path-policy.mjs';
import { registerIsolation } from './test-isolation.mjs';
import { linkDirectory } from './fake-bin.mjs';

async function fixture(t) {
  const iso = registerIsolation(t, { prefix: 'hermes-rea-policy-' });
  const root = path.join(iso.realRoot, 'input');
  const output = path.join(iso.realRoot, 'output');
  const outside = path.join(iso.realRoot, 'outside');
  const capture = path.join(root, 'capture');
  await Promise.all([
    mkdir(path.join(capture, 'scripts'), { recursive: true }),
    mkdir(output, { recursive: true }),
    mkdir(outside, { recursive: true }),
  ]);
  await writeFile(path.join(capture, 'manifest.json'), '{"status":"complete"}\n');
  await writeFile(path.join(capture, 'scripts/app.js'), 'window.app = 1;\n');
  await writeFile(path.join(outside, 'secret.txt'), 'synthetic-outside-fixture\n');
  const env = iso.spawnEnv({
    HERMES_BROWSER_INPUT_ROOT: root,
    HERMES_BROWSER_OUTPUT_ROOT: output,
  });
  return { iso, root, output, outside, capture, env };
}

function injectedLinkPolicy(links) {
  return {
    async lstatImpl(current) {
      if (!links.has(current)) return lstat(current);
      return { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false };
    },
    async realpathImpl(current) {
      if (!links.has(current)) return realpath(current);
      const target = links.get(current);
      if (target !== null) return target;
      const error = new Error(`synthetic dangling link: ${current}`);
      error.code = 'ENOENT';
      throw error;
    },
  };
}

test('SEC-10 REA input roots are explicit and allowed input directories resolve', async (t) => {
  const { root, capture, env } = await fixture(t);
  assert.deepEqual(configuredReaInputRoots({ env: {}, cwd: root }), []);
  assert.deepEqual(configuredReaInputRoots({ env, cwd: root }), [root]);
  await assert.rejects(
    resolveReaInputPath(capture, { env: {}, kind: 'directory' }),
    /HERMES_BROWSER_INPUT_ROOT/,
  );
  const allowed = await resolveReaInputPath(capture, { env, kind: 'directory' });
  assert.equal(allowed.realPath, capture);
  assert.equal(allowed.isDirectory, true);
});

test('SEC-10 REA input rejects outside roots and lexical parent traversal', async (t) => {
  const { root, outside, capture, env } = await fixture(t);
  await assert.rejects(
    resolveReaInputPath(outside, { env, kind: 'directory' }),
    /outside the allowed input roots/i,
  );
  await assert.rejects(
    resolveReaInputPath(`${root}${path.sep}capture${path.sep}..${path.sep}capture`, { env, kind: 'directory' }),
    /\.\.|traversal/i,
  );
  await assert.rejects(
    resolveReaCapturePath(capture, '../outside/secret.txt'),
    /\.\.|traversal/i,
  );
  await assert.rejects(
    resolveReaCapturePath(capture, path.join(outside, 'secret.txt')),
    /absolute|outside/i,
  );
});

test('SEC-10 REA input rejects final, intermediate, and dangling symlinks', async (t) => {
  const { root, capture, env } = await fixture(t);
  const finalLink = path.join(root, 'capture-link');
  const intermediateLink = path.join(capture, 'linked-scripts');
  await linkDirectory(capture, finalLink);
  await linkDirectory(path.join(capture, 'scripts'), intermediateLink);

  await assert.rejects(resolveReaInputPath(finalLink, { env, kind: 'directory' }), /symbolic link|symlink/i);
  await assert.rejects(resolveReaCapturePath(capture, 'linked-scripts/app.js'), /symbolic link|symlink/i);

  const dangling = path.join(root, 'dangling-capture');
  const fileLink = path.join(capture, 'manifest-link.json');
  const danglingFile = path.join(capture, 'dangling.json');
  const policy = injectedLinkPolicy(new Map([
    [dangling, null],
    [fileLink, path.join(capture, 'manifest.json')],
    [danglingFile, null],
  ]));
  await assert.rejects(
    resolveReaInputPath(dangling, { env, kind: 'directory', ...policy }),
    /dangling|symbolic link|symlink/i,
  );
  await assert.rejects(
    resolveReaCapturePath(capture, 'manifest-link.json', policy),
    /symbolic link|symlink/i,
  );
  await assert.rejects(
    resolveReaCapturePath(capture, 'dangling.json', policy),
    /dangling|symbolic link|symlink/i,
  );
});

test('SEC-10 REA capture-relative reads allow regular files and reject non-files', async (t) => {
  const { capture } = await fixture(t);
  const allowed = await resolveReaCapturePath(capture, 'scripts/app.js');
  assert.equal(allowed.realPath, path.join(capture, 'scripts/app.js'));
  assert.equal(allowed.isDirectory, false);
  await assert.rejects(resolveReaCapturePath(capture, 'scripts'), /regular file/i);
  await assert.rejects(resolveReaCapturePath(capture, 'missing.json'), /does not exist|missing/i);
});

test('SEC-10 REA outputs allow controlled file and directory creation', async (t) => {
  const { output } = await fixture(t);
  const file = await resolveReaOutputPath(path.join(output, 'nested/report.json'), {
    roots: [output],
    kind: 'file',
  });
  assert.equal(file.realPath, path.join(output, 'nested/report.json'));
  assert.equal(file.exists, false);
  const directory = await resolveReaOutputPath(path.join(output, 'new-run'), {
    roots: [output],
    kind: 'directory',
  });
  assert.equal(directory.realPath, path.join(output, 'new-run'));
  assert.equal(directory.isDirectory, false);
});

test('SEC-10 REA outputs reject outside roots, traversal, symlinks, and dangling links', async (t) => {
  const { output, outside } = await fixture(t);
  await assert.rejects(
    resolveReaOutputPath(path.join(outside, 'report.json'), { roots: [output] }),
    /outside the allowed output roots/i,
  );
  await assert.rejects(
    resolveReaOutputPath(`${output}${path.sep}nested${path.sep}..${path.sep}report.json`, { roots: [output] }),
    /\.\.|traversal/i,
  );

  const linked = path.join(output, 'linked');
  await linkDirectory(outside, linked);
  await assert.rejects(
    resolveReaOutputPath(path.join(linked, 'report.json'), { roots: [output] }),
    /symbolic link|symlink/i,
  );

  const dangling = path.join(output, 'dangling');
  const policy = injectedLinkPolicy(new Map([[dangling, null]]));
  await assert.rejects(
    resolveReaOutputPath(path.join(dangling, 'report.json'), { roots: [output], ...policy }),
    /dangling|symbolic link|symlink/i,
  );
});
