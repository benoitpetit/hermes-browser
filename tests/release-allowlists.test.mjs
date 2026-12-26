import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EXTENSION_ALLOWLIST,
  SKILL_ALLOWLIST,
  preflightAllowlist,
  preflightReleaseAllowlists,
} from '../scripts/release-allowlists.mjs';
import { createZipFromFiles } from '../scripts/zip.mjs';
import { parseZipArchive } from '../scripts/install-release.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'hermes-release-allowlist-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('CI-04 allowlist ZIP reads only listed files and remains deterministic', async (t) => {
  const source = await fixture(t);
  await mkdir(path.join(source, 'icons'), { recursive: true });
  await writeFile(path.join(source, 'manifest.json'), '{"manifest_version":3}\n');
  await writeFile(path.join(source, 'options.js'), '// listed\n');
  await writeFile(path.join(source, 'icons', 'icon16.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await writeFile(path.join(source, 'unlisted-secret.txt'), 'MUST-NOT-BE-READ-OR-PACKAGED\n');
  const reads = [];
  const options = {
    readFileImpl: async (file) => {
      reads.push(path.relative(source, file));
      return readFile(file);
    },
  };
  const files = ['options.js', 'manifest.json', 'icons/icon16.png'];
  const first = await createZipFromFiles(source, files, options);
  const second = await createZipFromFiles(source, files, options);
  assert.equal(first.equals(second), true);
  assert.deepEqual(parseZipArchive(first).map((entry) => `${entry.name}${entry.directory ? '/' : ''}`), [
    'icons/',
    'icons/icon16.png',
    'manifest.json',
    'options.js',
  ]);
  assert.deepEqual(reads.slice(0, 3).sort(), ['icons/icon16.png', 'manifest.json', 'options.js']);
  assert.equal(reads.includes('unlisted-secret.txt'), false, 'an unlisted file must not be read');
  assert.equal(first.includes(Buffer.from('MUST-NOT-BE-READ-OR-PACKAGED')), false);
});

test('CI-04 allowlist preflight refuses missing, linked, traversing, and case-colliding inputs before reads', async (t) => {
  const source = await fixture(t);
  await writeFile(path.join(source, 'listed.js'), '// synthetic\n');
  await assert.rejects(preflightAllowlist(source, ['missing.js']), /missing|ENOENT|allowlist/i);
  await assert.rejects(preflightAllowlist(source, ['../outside.js']), /traversal|absolute|allowlist/i);
  await assert.rejects(preflightAllowlist(source, ['listed.js', 'LISTED.js']), /duplicate|case|allowlist/i);

  let readCalled = false;
  await assert.rejects(createZipFromFiles(source, ['listed.js'], {
    lstatImpl: async (file) => {
      const stats = await lstat(file);
      return file === path.join(source, 'listed.js') ? { ...stats, mode: 0o120777 } : stats;
    },
    readFileImpl: async () => {
      readCalled = true;
      throw new Error('a linked input must not be read');
    },
  }), /symlink|symbolic|special|allowlist/i);
  assert.equal(readCalled, false);
});

test('CI-04 repository extension and skill allowlists preflight real required inputs', async () => {
  const result = await preflightReleaseAllowlists(root);
  assert.deepEqual(result.skillDirs, ['hermes-browser', 'hermes-browser-setup']);
  assert.equal(EXTENSION_ALLOWLIST.includes('manifest.json'), true);
  assert.equal(EXTENSION_ALLOWLIST.includes('background.js'), true);
  assert.equal(SKILL_ALLOWLIST.includes('hermes-browser/SKILL.md'), true);
  assert.equal(SKILL_ALLOWLIST.includes('hermes-browser-setup/SKILL.md'), true);
  for (const files of [EXTENSION_ALLOWLIST, SKILL_ALLOWLIST]) {
    assert.deepEqual([...files].sort(), [...files]);
    assert.equal(new Set(files.map((file) => file.toLowerCase())).size, files.length);
  }
  assert.equal(result.extension.length, EXTENSION_ALLOWLIST.length);
  assert.equal(result.skills.length, SKILL_ALLOWLIST.length);
});
