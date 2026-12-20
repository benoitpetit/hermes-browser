import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));

test('check-version covers the server bundle and the skill', async () => {
  const { stdout } = await execFileAsync(process.execPath, [path.join(root, 'scripts/check-version.mjs')]);
  assert.match(stdout, new RegExp(`Versions OK: ${pkg.version}`));
  assert.match(stdout, /server\/server\.mjs/);
  assert.match(stdout, /server\/standalone\.cjs/);
  assert.match(stdout, /skill/);
});