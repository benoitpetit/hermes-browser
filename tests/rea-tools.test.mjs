import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createReaTools } from '../src/rea.mjs';
import { registerIsolation } from './test-isolation.mjs';

async function fixture(t) {
  const iso = registerIsolation(t, { prefix: 'hermes-rea-tools-' });
  const directory = path.join(iso.root, 'input');
  const capture = path.join(directory, 'capture');
  const reaDir = path.join(directory, 'rea');
  await mkdir(capture, { recursive: true });
  await mkdir(reaDir, { recursive: true });
  await writeFile(path.join(capture, 'manifest.json'), '{"status":"complete"}\n');
  await writeFile(path.join(reaDir, 'summary.json'), '{"status":"complete","artifacts":{}}\n');
  const env = iso.spawnEnv({
    HERMES_BROWSER_INPUT_ROOT: directory,
    HERMES_BROWSER_OUTPUT_ROOT: directory,
    REA_CLI: '/synthetic/ambient/rea-must-not-be-used',
  });
  return {
    iso,
    directory,
    capture,
    reaDir,
    env,
    missingRoot: path.join(iso.root, 'no-scripts-here'),
  };
}

test('browser_rea run wrapper requires confirm:true and passes it to the CLI', async (t) => {
  const f = await fixture(t);
  const calls = [];
  const tools = createReaTools({
    root: f.missingRoot,
    env: f.env,
    cwd: f.directory,
    scriptRunner: async (script, args, options) => {
      calls.push({ script, args, options });
      return { stdout: '{"schema":"hermes-browser-rea-run/1","status":"complete","commands":[]}\n', stderr: '' };
    },
  });

  await assert.rejects(tools.run({ capture_dir: f.capture }), /confirm:i|confirm: true|confirmation/i);
  assert.equal(calls.length, 0);
  const result = await tools.run({ capture_dir: f.capture, confirm: true });
  assert.equal(result.status, 'complete');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].script, 'capture-rea-run.mjs');
  assert.ok(calls[0].args.includes('--run'));
  assert.ok(calls[0].args.includes('--confirm'));
  assert.equal(calls[0].options.env.REA_CLI, undefined);
  assert.equal(calls[0].options.env.HERMES_BROWSER_INPUT_ROOT, f.directory);
});

test('browser_rea wrappers require an explicit input root before invoking a script', async (t) => {
  const f = await fixture(t);
  let calls = 0;
  const tools = createReaTools({
    root: f.missingRoot,
    env: f.iso.spawnEnv({
      HERMES_BROWSER_INPUT_ROOT: undefined,
      HERMES_BROWSER_OUTPUT_ROOT: f.directory,
    }),
    cwd: f.directory,
    scriptRunner: async () => {
      calls += 1;
      return { stdout: '{}\n', stderr: '' };
    },
  });

  await assert.rejects(tools.index({ capture_dir: f.capture }), /HERMES_BROWSER_INPUT_ROOT/);
  await assert.rejects(tools.plan({ capture_dir: f.capture }), /HERMES_BROWSER_INPUT_ROOT/);
  await assert.rejects(tools.run({ capture_dir: f.capture, confirm: true }), /HERMES_BROWSER_INPUT_ROOT/);
  await assert.rejects(tools.report({ rea_dir: f.reaDir }), /HERMES_BROWSER_INPUT_ROOT/);
  assert.equal(calls, 0);
});

test('browser_rea wrappers preserve structured REA_NODE_UNSUPPORTED child errors', async (t) => {
  const f = await fixture(t);
  const tools = createReaTools({
    root: f.missingRoot,
    env: f.env,
    cwd: f.directory,
    scriptRunner: async () => {
      const error = new Error('child exited 2');
      error.code = 2;
      error.stderr = `${JSON.stringify({ error: {
        code: 'REA_NODE_UNSUPPORTED',
        message: 'Unsupported Node.js runtime',
        nodeVersion: 'v20.19.0',
        requiredNode: '^22.23.4 || ^24.22.1 || >=26.12.1',
        reaVersion: '7.2.0',
      } })}\n`;
      throw error;
    },
  });
  await assert.rejects(tools.run({ capture_dir: f.capture, confirm: true }), (error) => {
    assert.equal(error.code, 'REA_NODE_UNSUPPORTED');
    assert.equal(error.nodeVersion, 'v20.19.0');
    assert.equal(error.requiredNode, '^22.23.4 || ^24.22.1 || >=26.12.1');
    assert.equal(error.reaVersion, '7.2.0');
    return true;
  });
});

test('browser_rea wrappers preserve path-safe structured REA_DEPENDENCIES_MISSING child errors', async (t) => {
  const f = await fixture(t);
  const childError = {
    code: 'REA_DEPENDENCIES_MISSING',
    message: 'Local REA dependencies are missing or invalid.',
    reason: 'lock-integrity-mismatch',
    packageName: 'rea-agents',
    packageVersion: '7.2.0',
    reaVersion: '7.2.0',
    remediation: 'Run the reviewed installer, then restart Hermes.',
    localPath: '/synthetic/private/must-not-leak',
  };
  const tools = createReaTools({
    root: f.missingRoot,
    env: f.env,
    cwd: f.directory,
    scriptRunner: async () => {
      const error = new Error('child exited 2');
      error.code = 2;
      error.stderr = `${JSON.stringify({ error: childError })}\n`;
      throw error;
    },
  });
  await assert.rejects(tools.run({ capture_dir: f.capture, confirm: true }), (error) => {
    assert.equal(error.code, 'REA_DEPENDENCIES_MISSING');
    assert.equal(error.reason, 'lock-integrity-mismatch');
    assert.equal(error.packageName, 'rea-agents');
    assert.equal(error.packageVersion, '7.2.0');
    assert.equal(error.reaVersion, '7.2.0');
    assert.equal(error.remediation, 'Run the reviewed installer, then restart Hermes.');
    assert.deepEqual(error.reaError, {
      code: 'REA_DEPENDENCIES_MISSING',
      message: 'Local REA dependencies are missing or invalid.',
      reason: 'lock-integrity-mismatch',
      packageName: 'rea-agents',
      packageVersion: '7.2.0',
      reaVersion: '7.2.0',
      remediation: 'Run the reviewed installer, then restart Hermes.',
    });
    assert.equal(JSON.stringify({ message: error.message, reaError: error.reaError }).includes('/synthetic/private'), false);
    return true;
  });
});
