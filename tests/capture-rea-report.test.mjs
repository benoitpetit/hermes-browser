import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const report = path.join(root, 'scripts/capture-rea-report.mjs');

async function exists(file) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), 'hermes-rea-report-'));
  const reaDir = path.join(directory, 'rea');
  await mkdir(reaDir, { recursive: true });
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
  const fake = path.join(directory, 'fake-view.cjs');
  await writeFile(fake, `const fs = require('node:fs');
const workflow = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('inspect-analysis-view') + 1], 'utf8'));
const marker = workflow.source.evidence.marker;
if (process.env.FAIL_MARKER === marker) process.exit(1);
process.stdout.write(JSON.stringify({ evidence_id: 'ev_view_' + marker, normalized_result: { summary: { marker } }, limitations: [], unknowns: [] }) + '\\n');
`);
  return { directory, reaDir, fake };
}

test('capture-rea-report builds summary views for app and network evidence', async () => {
  const { directory, reaDir, fake } = await fixture();
  const reportPath = path.join(directory, 'report.json');
  try {
    execFileSync(process.execPath, [report, reaDir, '--out', reportPath], {
      encoding: 'utf8',
      env: { ...process.env, REA_CLI: `${process.execPath} ${fake}` },
    });
    const result = JSON.parse(await readFile(reportPath, 'utf8'));
    assert.equal(result.schema, 'hermes-browser-rea-report/1');
    assert.equal(result.status, 'complete');
    assert.equal(result.analyses.app.summary.normalized_result.summary.marker, 'app');
    assert.equal(result.analyses.network.summary.normalized_result.summary.marker, 'network');
    assert.equal(result.analyses.app.summaryFile, 'app-summary.json');
    assert.ok(await exists(path.join(reaDir, 'app-summary.json')));
    assert.ok(await exists(path.join(reaDir, 'network-summary.json')));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('capture-rea-report marks partial when a summary view fails', async () => {
  const { directory, reaDir, fake } = await fixture();
  const reportPath = path.join(directory, 'report.json');
  try {
    let error;
    try {
      execFileSync(process.execPath, [report, reaDir, '--out', reportPath], {
        encoding: 'utf8',
        env: { ...process.env, REA_CLI: `${process.execPath} ${fake}`, FAIL_MARKER: 'network' },
      });
    } catch (caught) {
      error = caught;
    }
    assert.equal(error?.status, 1);
    const result = JSON.parse(await readFile(reportPath, 'utf8'));
    assert.equal(result.status, 'partial');
    assert.ok(result.warnings.some((warning) => warning.includes('network')), 'Partial report missed the network failure.');
    assert.ok(result.analyses.network.error);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});