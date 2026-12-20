import { rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const targets = ['dist', 'hermes-browser-extension', 'coverage'];
const removed = [];
for (const target of targets) {
  const full = path.resolve(root, target);
  if (!full.startsWith(root + path.sep)) throw new Error('Refusing to clean outside the repository.');
  await rm(full, { recursive: true, force: true });
  removed.push(target);
}
console.log(`Cleaned ignored artifacts: ${removed.join(', ')}`);
