import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, rm, stat, symlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from '../scripts/capture-rea-report.mjs';
import { registerIsolation } from './test-isolation.mjs';
import { testPosix } from './platform-boundary.mjs';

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

async function fixture(t) {
  const iso = registerIsolation(t, { prefix: 'hermes-rea-report-' });
  const directory = path.join(iso.root, 'input');
  const reaDir = path.join(directory, 'rea');
  const outside = path.join(iso.root, 'outside');
  await mkdir(reaDir, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(reaDir, 'summary.json'), `${JSON.stringify({
    schema: 'hermes-browser-rea-run/1',
    status: 'complete',
    capture: { caseId: 'case-report', status: 'complete' },
    artifacts: {
      appEvidence: { file: 'app-evidence.json' },
      networkEvidence: { file: 'network-evidence.json' },
    },
  }, null, 2)}\n`);
  await writeFile(path.join(reaDir, 'app-evidence.json'), `${JSON.stringify({ evidence_id: 'ev_app', marker: 'app', normalized_result: {} })}\n`);
  await writeFile(path.join(reaDir, 'network-evidence.json'), `${JSON.stringify({ evidence_id: 'ev_network', marker: 'network', normalized_result: {} })}\n`);
  const fake = path.join(iso.root, 'fake-view.cjs');
  await writeFile(fake, `const fs = require('node:fs');
const workflow = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('inspect-analysis-view') + 1], 'utf8'));
const marker = workflow.source.evidence.marker;
if (process.env.FAIL_MARKER === marker) process.exit(1);
process.stdout.write(JSON.stringify({ evidence_id: 'ev_view_' + marker, normalized_result: { summary: { marker } }, limitations: [], unknowns: [] }) + '\\n');
`);
  const env = iso.spawnEnv({
    HERMES_BROWSER_INPUT_ROOT: directory,
    HERMES_BROWSER_OUTPUT_ROOT: directory,
  });
  return { iso, directory, reaDir, outside, fake, env };
}

test('capture-rea-report builds summary views for app and network evidence with an explicit fake CLI', async (t) => {
  const { directory, reaDir, fake, env } = await fixture(t);
  const reportPath = path.join(directory, 'report.json');
  const stdout = stream();
  const stderr = stream();
  const code = await main([reaDir, '--out', reportPath], {
    env,
    cwd: directory,
    reaCli: { command: process.execPath, args: [fake] },
    stdout,
    stderr,
  });
  assert.equal(code, 0, stderr.read());
  const result = JSON.parse(await readFile(reportPath, 'utf8'));
  assert.equal(result.schema, 'hermes-browser-rea-report/1');
  assert.equal(result.status, 'complete');
  assert.equal(result.analyses.app.summary.normalized_result.summary.marker, 'app');
  assert.equal(result.analyses.network.summary.normalized_result.summary.marker, 'network');
  assert.equal(result.analyses.app.summaryFile, 'app-summary.json');
  assert.ok(await exists(path.join(reaDir, 'app-summary.json')));
  assert.ok(await exists(path.join(reaDir, 'network-summary.json')));
});

test('capture-rea-report marks partial when a summary view fails', async (t) => {
  const { iso, directory, reaDir, fake, env } = await fixture(t);
  const reportPath = path.join(directory, 'report.json');
  const stdout = stream();
  const stderr = stream();
  const code = await main([reaDir, '--out', reportPath], {
    env: iso.spawnEnv({
      HERMES_BROWSER_INPUT_ROOT: env.HERMES_BROWSER_INPUT_ROOT,
      HERMES_BROWSER_OUTPUT_ROOT: env.HERMES_BROWSER_OUTPUT_ROOT,
      FAIL_MARKER: 'network',
    }),
    cwd: directory,
    reaCli: { command: process.execPath, args: [fake] },
    stdout,
    stderr,
  });
  assert.equal(code, 1, stderr.read());
  const result = JSON.parse(await readFile(reportPath, 'utf8'));
  assert.equal(result.status, 'partial');
  assert.ok(result.warnings.some((warning) => warning.includes('network')), 'Partial report missed the network failure.');
  assert.ok(result.analyses.network.error);
});

test('capture-rea-report rejects traversal in runner-summary evidence paths', async (t) => {
  const { directory, reaDir, fake, env } = await fixture(t);
  const summaryPath = path.join(reaDir, 'summary.json');
  const summary = JSON.parse(await readFile(summaryPath, 'utf8'));
  summary.artifacts.appEvidence.file = '../outside-evidence.json';
  await writeFile(summaryPath, JSON.stringify(summary));
  const stderr = stream();
  const code = await main([reaDir, '--out', path.join(directory, 'report.json')], {
    env,
    cwd: directory,
    reaCli: { command: process.execPath, args: [fake] },
    stdout: stream(),
    stderr,
  });
  assert.equal(code, 2);
  assert.match(stderr.read(), /\.\.|traversal/i);
});

testPosix('capture-rea-report rejects symlinked evidence instead of reading its target', async (t) => {
  const { directory, reaDir, outside, fake, env } = await fixture(t);
  const target = path.join(outside, 'evidence.json');
  await writeFile(target, '{"marker":"outside"}\n');
  await rm(path.join(reaDir, 'app-evidence.json'));
  await symlink(target, path.join(reaDir, 'app-evidence.json'));
  const stderr = stream();
  const code = await main([reaDir, '--out', path.join(directory, 'report.json')], {
    env,
    cwd: directory,
    reaCli: { command: process.execPath, args: [fake] },
    stdout: stream(),
    stderr,
  });
  assert.equal(code, 2);
  assert.match(stderr.read(), /symbolic link|symlink/i);
});

test('capture-rea-report rejects unsupported Node with structured REA_NODE_UNSUPPORTED before writing or execution', async (t) => {
  const { iso, directory, reaDir, fake, env } = await fixture(t);
  const reportPath = path.join(directory, 'report.json');
  const marker = path.join(iso.root, 'unsupported-report-executed');
  await writeFile(fake, `const { writeFileSync } = require('node:fs');\nwriteFileSync(${JSON.stringify(marker)}, 'executed');\n`);
  const stdout = stream();
  const stderr = stream();
  const code = await main([reaDir, '--out', reportPath, '--json'], {
    env,
    cwd: directory,
    nodeVersion: 'v20.19.0',
    reaCli: { command: process.execPath, args: [fake] },
    stdout,
    stderr,
  });
  assert.equal(code, 2, stderr.read());
  const payload = JSON.parse(stderr.read());
  assert.equal(payload.error.code, 'REA_NODE_UNSUPPORTED');
  assert.equal(payload.error.nodeVersion, 'v20.19.0');
  assert.equal(payload.error.requiredNode, '^22.23.4 || ^24.22.1 || >=26.12.1');
  assert.equal(payload.error.reaVersion, '7.2.0');
  assert.equal(await exists(reportPath), false);
  assert.equal(await exists(marker), false);
});
