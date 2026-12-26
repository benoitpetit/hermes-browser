import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  ZIP_LIMITS,
  createZipFromDirectory,
  validateZipEntries,
} from '../scripts/zip.mjs';
import { parseZipArchive } from '../scripts/install-release.mjs';
import { registerIsolation } from './test-isolation.mjs';

function centralMode(zip, expectedName) {
  const signature = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
  let offset = 0;
  while (offset < zip.length) {
    const found = zip.indexOf(signature, offset);
    if (found === -1) return null;
    const nameLength = zip.readUInt16LE(found + 28);
    const extraLength = zip.readUInt16LE(found + 30);
    const commentLength = zip.readUInt16LE(found + 32);
    const name = zip.subarray(found + 46, found + 46 + nameLength).toString('utf8');
    if (name === expectedName) return (zip.readUInt32LE(found + 38) >>> 16) & 0o777;
    offset = found + 46 + nameLength + extraLength + commentLength;
  }
  return null;
}

test('CI-03 directory ZIP round-trips through the real installer with injected deterministic mode evidence', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-ci03-zip-roundtrip-' });
  const source = path.join(iso.root, 'extension');
  await mkdir(path.join(source, 'icons'), { recursive: true });
  await writeFile(path.join(source, 'manifest.json'), '{"manifest_version":3,"name":"synthetic","version":"0.2.15"}\n');
  const optionsFile = path.join(source, 'options.js');
  await writeFile(optionsFile, '// synthetic\n');
  await writeFile(path.join(source, 'icons', 'icon16.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const lstatImpl = async (file) => {
    const stats = await lstat(file);
    return file === optionsFile ? { ...stats, mode: 0o100755 } : stats;
  };

  const first = await createZipFromDirectory(source, { lstatImpl });
  const second = await createZipFromDirectory(source, { lstatImpl });
  assert.equal(first.equals(second), true, 'identical inputs must produce identical ZIP bytes');
  const entries = parseZipArchive(first);
  assert.deepEqual(entries.map((entry) => `${entry.name}${entry.directory ? '/' : ''}`), [
    'icons/',
    'icons/icon16.png',
    'manifest.json',
    'options.js',
  ]);
  assert.equal(entries.find((entry) => entry.name === 'options.js').data.toString(), '// synthetic\n');
  assert.equal(centralMode(first, 'options.js'), 0o755);
});

test('CI-03 ZIP entry validation rejects traversal, links, collisions, and ratified overflows', () => {
  const file = (name, extra = {}) => ({ name, data: Buffer.alloc(0), mode: 0o100644, ...extra });
  for (const entries of [
    [file('../escape')],
    [file('/absolute')],
    [file('link', { mode: 0o120777 })],
    [file('device', { mode: 0o020000 })],
    [file('Readme'), file('readme')],
    [file('large', { size: ZIP_LIMITS.entryBytes + 1 })],
    [file('total-a', { size: ZIP_LIMITS.totalEntryBytes }), file('total-b', { size: 1 })],
    Array.from({ length: ZIP_LIMITS.entries + 1 }, (_, index) => file(`file-${index}`)),
  ]) {
    assert.throws(() => validateZipEntries(entries), /archive|entry|traversal|absolute|symlink|special|collision|limit|entries/i);
  }
});

test('CI-03 directory writer refuses a symlink even when Dirent looks regular', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-ci03-zip-symlink-' });
  const source = path.join(iso.root, 'extension');
  await mkdir(source, { recursive: true });
  await writeFile(path.join(source, 'manifest.json'), '{}\n');
  const link = path.join(source, 'linked.js');
  await writeFile(link, '// synthetic\n');
  await assert.rejects(
    createZipFromDirectory(source, {
      lstatImpl: async (file) => file === link ? { mode: 0o120777 } : lstat(file),
    }),
    /symlink|symbolic|special/i,
  );
});

test('CI-03 directory writer enforces the final archive byte ceiling', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-ci03-zip-ceiling-' });
  const source = path.join(iso.root, 'extension');
  await mkdir(source, { recursive: true });
  await writeFile(path.join(source, 'manifest.json'), '{}\n');
  await assert.rejects(
    createZipFromDirectory(source, { makeZipImpl: () => Buffer.alloc(ZIP_LIMITS.archiveBytes + 1) }),
    /archive|oversized|limit/i,
  );
});
