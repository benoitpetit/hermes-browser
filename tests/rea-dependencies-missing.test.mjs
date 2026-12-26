import test from 'node:test';
import assert from 'node:assert/strict';
import {
  copyFile,
  mkdir,
  readFile,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  formatReaError,
  resolveReaExecution,
} from '../src/rea-execution-policy.mjs';
import { main as runMain } from '../scripts/capture-rea-run.mjs';
import { main as reportMain } from '../scripts/capture-rea-report.mjs';
import { writeFakeExecutable } from './fake-bin.mjs';
import { registerIsolation } from './test-isolation.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function stream() {
  let value = '';
  return {
    write(chunk) { value += String(chunk); return true; },
    read() { return value; },
  };
}

async function exists(file) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

async function coreOnlyRoot(iso) {
  const coreRoot = path.join(iso.root, 'core-only-plugin');
  await mkdir(coreRoot, { recursive: true });
  await Promise.all([
    copyFile(path.join(root, 'package.json'), path.join(coreRoot, 'package.json')),
    copyFile(path.join(root, 'package-lock.json'), path.join(coreRoot, 'package-lock.json')),
  ]);
  return coreRoot;
}

async function forbiddenNode(iso) {
  const marker = path.join(iso.root, 'forbidden-rea-execution');
  const wrappers = await writeFakeExecutable(iso.root, 'forbidden-node', `
require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'executed');
process.exit(97);
`);
  return { executable: process.platform === 'win32' ? wrappers.windows : wrappers.posix, marker };
}

function assertMissingPayload(payload, iso) {
  assert.equal(payload.error.code, 'REA_DEPENDENCIES_MISSING');
  assert.equal(payload.error.reaVersion, '7.2.0');
  assert.match(payload.error.message, /--apply/);
  assert.match(payload.error.message, /--skip-dependencies/);
  assert.match(payload.error.remediation, /--apply/);
  assert.doesNotMatch(payload.error.remediation, /npx\s+-y|npm\s+install\s+rea-agents/i);
  assert.equal(JSON.stringify(payload).includes(iso.root), false, 'structured error leaked a local path');
}

test('REA distribution resolver returns a structured path-safe REA_DEPENDENCIES_MISSING error', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rea-missing-resolver-' });
  const coreRoot = await coreOnlyRoot(iso);
  await assert.rejects(
    resolveReaExecution({ root: coreRoot }),
    (error) => {
      assert.equal(error.code, 'REA_DEPENDENCIES_MISSING');
      assert.equal(error.exitCode, 2);
      assert.equal(error.reaVersion, '7.2.0');
      assert.match(error.message, /--apply/);
      assert.match(error.message, /--skip-dependencies/);
      assert.equal(error.message.includes(iso.root), false);
      const formatted = formatReaError(error);
      assert.equal(typeof formatted, 'string');
      assertMissingPayload(JSON.parse(formatted), iso);
      return true;
    },
  );
});

test('REA distribution core-only run fails before output or execution with structured remediation', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rea-missing-run-' });
  const coreRoot = await coreOnlyRoot(iso);
  const { executable, marker } = await forbiddenNode(iso);
  const directory = path.join(iso.root, 'input');
  const capture = path.join(directory, 'capture');
  const out = path.join(directory, 'out');
  await mkdir(path.join(capture, 'scripts'), { recursive: true });
  await writeFile(path.join(capture, 'manifest.json'), `${JSON.stringify({
    schema: 'hermes-browser-capture/1',
    caseId: 'core-only-run',
    status: 'complete',
  })}\n`);
  await writeFile(path.join(capture, 'scripts/manifest.json'), `${JSON.stringify({
    count: 1,
    scripts: [{ index: 0, file: 'scripts/app.js' }],
  })}\n`);
  await writeFile(path.join(capture, 'scripts/app.js'), 'window.coreOnly = true;\n');
  const stdout = stream();
  const stderr = stream();
  const env = iso.spawnEnv({
    HERMES_BROWSER_INPUT_ROOT: directory,
    HERMES_BROWSER_OUTPUT_ROOT: directory,
  });
  const code = await runMain([capture, '--run', '--confirm', '--json', '--out-dir', out], {
    root: coreRoot,
    nodePath: executable,
    env,
    cwd: directory,
    inputRoots: [directory],
    outputRoots: [directory],
    stdout,
    stderr,
  });
  assert.equal(code, 2, stderr.read());
  assertMissingPayload(JSON.parse(stderr.read()), iso);
  assert.equal(await exists(out), false, 'run created output before dependency validation');
  assert.equal(await exists(marker), false, 'run executed a binary before dependency validation');
});

test('REA distribution core-only report fails before writing or execution with structured remediation', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rea-missing-report-' });
  const coreRoot = await coreOnlyRoot(iso);
  const { executable, marker } = await forbiddenNode(iso);
  const directory = path.join(iso.root, 'input');
  const reaDir = path.join(directory, 'rea');
  const report = path.join(directory, 'report.json');
  await mkdir(reaDir, { recursive: true });
  await writeFile(path.join(reaDir, 'summary.json'), `${JSON.stringify({
    schema: 'hermes-browser-rea-run/1',
    status: 'complete',
    capture: { caseId: 'core-only-report', status: 'complete' },
    artifacts: {},
  })}\n`);
  const stdout = stream();
  const stderr = stream();
  const env = iso.spawnEnv({
    HERMES_BROWSER_INPUT_ROOT: directory,
    HERMES_BROWSER_OUTPUT_ROOT: directory,
  });
  const code = await reportMain([reaDir, '--out', report, '--json'], {
    root: coreRoot,
    nodePath: executable,
    env,
    cwd: directory,
    inputRoots: [directory],
    outputRoots: [directory],
    stdout,
    stderr,
  });
  assert.equal(code, 2, stderr.read());
  assertMissingPayload(JSON.parse(stderr.read()), iso);
  assert.equal(await exists(report), false, 'report was written before dependency validation');
  assert.equal(await exists(marker), false, 'report executed a binary before dependency validation');
  assert.equal((await readFile(path.join(coreRoot, 'package.json'), 'utf8')).includes('7.2.0'), true);
});
