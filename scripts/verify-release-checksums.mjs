#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyChecksums } from './install-release.mjs';

export async function verifyReleaseChecksumsDirectory(directory, {
  readFileImpl = readFile,
  verifyImpl = verifyChecksums,
} = {}) {
  if (typeof directory !== 'string' || !directory) throw new TypeError('A release asset directory is required.');
  const resolved = path.resolve(directory);
  const manifest = JSON.parse(await readFileImpl(path.join(resolved, 'release.json'), 'utf8'));
  await verifyImpl(resolved, manifest);
  return { ok: true, directory: resolved, assets: manifest.assets.length + 1 };
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invokedPath && invokedPath === fileURLToPath(import.meta.url)) {
  const directory = process.argv[2];
  if (!directory) {
    console.error('Usage: node scripts/verify-release-checksums.mjs <asset-dir>');
    process.exitCode = 1;
  } else {
    try {
      const result = await verifyReleaseChecksumsDirectory(directory);
      console.log(`Checksums OK: ${result.assets} entries verified in ${result.directory}`);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }
}
