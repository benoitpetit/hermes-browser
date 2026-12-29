#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const home = mkdtempSync(path.join(tmpdir(), 'hermes-unit-test-home-'));
const temp = path.join(home, 'tmp');
mkdirSync(temp, { recursive: true, mode: 0o700 });
process.on('exit', () => {
  try { rmSync(home, { recursive: true, force: true }); } catch {}
});

// Test files must still declare their own fixtures and cleanup. This ambient
// boundary is defense in depth: an omitted option can never select the real
// Hermes home, credentials, state, audit log, or browser profile.
const env = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  XDG_CONFIG_HOME: path.join(home, '.config'),
  TMPDIR: temp,
  TEMP: temp,
  TMP: temp,
};
for (const key of Object.keys(env)) {
  // Nested node --test markers can make a child skip every file while exiting
  // 0. Strip the whole namespace so the requested files always really execute.
  if (key.startsWith('HERMES_BROWSER_') || key.startsWith('NODE_TEST_')) delete env[key];
}

const requested = process.argv.slice(2).map((entry) => path.resolve(root, entry));
const files = requested.length > 0 ? requested : readdirSync(path.join(root, 'tests'))
  .filter((entry) => entry.endsWith('.test.mjs'))
  .sort()
  .map((entry) => path.join(root, 'tests', entry));
if (files.length === 0) throw new Error('No unit test files were found.');

// Node 20 predates --test-isolation; keep files isolated where supported.
const testIsolation = Number(process.versions.node.split('.')[0]) >= 22
  ? ['--test-isolation=process']
  : [];
const child = spawn(
  process.execPath,
  ['--test', ...testIsolation, '--test-concurrency=1', ...files],
  {
    cwd: root,
    env,
    stdio: 'inherit',
  },
);
const result = await new Promise((resolve, reject) => {
  child.once('error', reject);
  child.once('exit', (code, signal) => resolve({ code, signal }));
});
if (result.signal) {
  console.error(`Unit test process terminated by ${result.signal}.`);
  process.exitCode = 1;
} else {
  process.exitCode = result.code ?? 1;
}
