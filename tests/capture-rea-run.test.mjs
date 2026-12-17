import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const runner = path.join(root, 'scripts/capture-rea-run.mjs');

async function exists(file) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), 'hermes-rea-run-'));
  const capture = path.join(directory, 'capture');
  await mkdir(path.join(capture, 'scripts/sourcemaps'), { recursive: true });
  await mkdir(path.join(capture, 'dom'), { recursive: true });
  await writeFile(path.join(capture, 'manifest.json'), `${JSON.stringify({
    schema: 'hermes-browser-capture/1',
    caseId: 'case-run',
    createdAt: '2026-12-17T00:00:00.000Z',
    status: 'complete',
  }, null, 2)}\n`);
  await writeFile(path.join(capture, 'network.har'), `${JSON.stringify({ log: { entries: [{}, {}] } })}\n`);
  await writeFile(path.join(capture, 'console.json'), `${JSON.stringify({ rows: [{}] })}\n`);
  await writeFile(path.join(capture, 'dom/controls.json'), `${JSON.stringify({ elements: [{}] })}\n`);
  await writeFile(path.join(capture, 'scripts/manifest.json'), `${JSON.stringify({
    count: 1,
    scripts: [{ index: 0, file: 'scripts/app.js', sourceMapFile: 'scripts/sourcemaps/app.map' }],
  }, null, 2)}\n`);
  await writeFile(path.join(capture, 'scripts/app.js'), 'window.app = 1;\n');
  await writeFile(path.join(capture, 'scripts/sourcemaps/app.map'), '{"version":3,"sources":["app.js"],"sourcesContent":["window.app = 1;\\n"]}\n');
  const fake = path.join(directory, 'fake-rea.mjs');
  await writeFile(fake, `#!/usr/bin/env node
const command = process.argv[2];
process.stdout.write(command === 'analyze-javascript-application' ? '{"kind":"javascript"}\\n' : '{"kind":"network"}\\n');
`);
  await chmod(fake, 0o755);
  return { directory, capture, fake };
}

test('capture-rea-run dry-run plans both REA commands without writing', async () => {
  const { directory, capture } = await fixture();
  const out = path.join(directory, 'out');
  try {
    const stdout = execFileSync(process.execPath, [runner, capture, '--out-dir', out, '--json'], { encoding: 'utf8' });
    const plan = JSON.parse(stdout);
    assert.equal(plan.schema, 'hermes-browser-rea-run-plan/1');
    assert.equal(plan.commands.length, 2);
    assert.equal(plan.commands[0].name, 'analyze-javascript-application');
    assert.equal(plan.commands[1].name, 'inspect-web-network-capture');
    assert.equal(await exists(out), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('capture-rea-run creates index, evidence, and summary with a fake REA CLI', async () => {
  const { directory, capture, fake } = await fixture();
  const out = path.join(directory, 'out');
  try {
    const stdout = execFileSync(process.execPath, [runner, capture, '--out-dir', out, '--run', '--json'], {
      encoding: 'utf8',
      env: { ...process.env, REA_CLI: `${process.execPath} ${fake}` },
    });
    const summary = JSON.parse(stdout);
    assert.equal(summary.schema, 'hermes-browser-rea-run/1');
    assert.equal(summary.status, 'complete');
    assert.equal(summary.commands.length, 2);
    assert.ok(summary.artifacts.appEvidence.bytes > 0);
    assert.ok(summary.artifacts.networkEvidence.bytes > 0);
    assert.ok(summary.artifacts.handoffIndex.bytes > 0);
    assert.equal(JSON.parse(await readFile(path.join(out, 'summary.json'), 'utf8')).status, 'complete');
    assert.ok(await exists(path.join(out, 'index.json')));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});