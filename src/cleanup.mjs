import { readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const TEMP_PREFIXES = [
  'hermes-live-e2e-',
  'hermes-full-checkup-',
  'hermes-rea-report-',
  'hermes-browser-capture-',
  'hermes-browser-',
];

export async function cleanupOldTempDirs({
  roots = [tmpdir()],
  prefixes = TEMP_PREFIXES,
  maxAgeMs = 24 * 60 * 60 * 1000,
  now = Date.now(),
} = {}) {
  const removed = [];
  let scanned = 0;
  for (const root of roots) {
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !prefixes.some((prefix) => entry.name.startsWith(prefix))) continue;
      scanned += 1;
      const fullPath = path.join(root, entry.name);
      let info;
      try {
        info = await stat(fullPath);
      } catch {
        continue;
      }
      if (now - info.mtimeMs < maxAgeMs) continue;
      try {
        await rm(fullPath, { recursive: true, force: true });
        removed.push(fullPath);
      } catch {
        // Another process may have removed or be using it; leave it for the next pass.
      }
    }
  }
  return { scanned, removed };
}
