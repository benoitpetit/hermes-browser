#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// On macOS, tmpdir() can be the /var alias while realpath resolves
// /private/var; keeping the synthetic boundary on the canonical spelling
// prevents fixture and runtime paths from disagreeing across Node versions.
const tmpRoot = process.platform === 'darwin' ? realpathSync(tmpdir()) : tmpdir();
const home = mkdtempSync(path.join(tmpRoot, 'hermes-unit-test-home-'));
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
const defaultRun = requested.length === 0;
const allFiles = defaultRun
  ? readdirSync(path.join(root, 'tests'))
    .filter((entry) => entry.endsWith('.test.mjs'))
    .sort()
    .map((entry) => path.join(root, 'tests', entry))
  : requested;

// External REA requires Node >=22. On the default Core-20 job, run the
// non-REA suites; an explicit file request still runs and fails loudly.
const major = Number(process.versions.node.split('.')[0]);
const reaOnly = /rea|capture-rea/i;
const files = defaultRun && major < 22
  ? allFiles.filter((file) => !reaOnly.test(path.basename(file)))
  : allFiles;
if (files.length === 0) throw new Error('No unit test files were found.');

// Run each file in its own process. This keeps cross-file state and
// module mocks from leaking between suites on every supported Node version,
// and avoids relying on --test-isolation (absent on Node 20/22 LTS).
let failedFiles = 0;
for (const file of files) {
  const child = spawn(
    process.execPath,
    ['--test', '--test-concurrency=1', '--test-reporter=spec', file],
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
  if (result.signal || result.code !== 0) {
    failedFiles += 1;
    console.error(`FAIL ${path.relative(root, file)}`);
  }
}
if (failedFiles > 0) {
  console.error(`${failedFiles} test file(s) failed.`);
  process.exitCode = 1;
}
