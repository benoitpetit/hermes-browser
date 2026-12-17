import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'scripts/capture-rea.mjs');

async function fixture(status = 'complete') {
  const directory = await mkdtemp(path.join(tmpdir(), 'hermes-rea-'));
  const capture = path.join(directory, 'capture');
  await mkdir(path.join(capture, 'scripts/sourcemaps'), { recursive: true });
  await mkdir(path.join(capture, 'dom'), { recursive: true });
  await writeFile(path.join(capture, 'manifest.json'), `${JSON.stringify({
    schema: 'hermes-browser-capture/1',
    caseId: 'case-1',
    createdAt: '2026-12-17T00:00:00.000Z',
    status,
  }, null, 2)}\n`);
  await writeFile(path.join(capture, 'network.har'), `${JSON.stringify({ log: { entries: [{}, {}] } })}\n`);
  await writeFile(path.join(capture, 'console.json'), `${JSON.stringify({ rows: [{}, {}] })}\n`);
  await writeFile(path.join(capture, 'dom/controls.json'), `${JSON.stringify({ elements: [{}] })}\n`);
  await writeFile(path.join(capture, 'scripts/manifest.json'), `${JSON.stringify({
    count: 2,
    scripts: [
      { index: 0, file: 'scripts/external-aaaa.js', sourceMap: 'https://cdn.example/app.js.map', sourceMapFile: 'scripts/sourcemaps/bbbb.map' },
      { index: 1, file: 'scripts/inline-000.js' },
    ],
  }, null, 2)}\n`);
  await writeFile(path.join(capture, 'scripts/external-aaaa.js'), 'window.app = 1;\n');
  await writeFile(path.join(capture, 'scripts/inline-000.js'), 'console.log(1);\n');
  await writeFile(path.join(capture, 'scripts/sourcemaps/bbbb.map'), '{"version":3,"sources":["app.js"],"sourcesContent":["window.app = 1;\\n"]}\n');
  return { directory, capture };
}

test('capture-rea writes an index for scripts, source maps, network, console, and DOM', async () => {
  const { directory, capture } = await fixture();
  const output = path.join(directory, 'rea-index.json');
  try {
    execFileSync(process.execPath, [cli, capture, '--out', output]);
    const index = JSON.parse(await readFile(output, 'utf8'));
    assert.equal(index.schema, 'hermes-browser-rea-handoff/1');
    assert.equal(index.capture.status, 'complete');
    assert.equal(index.application.scripts.length, 2);
    assert.equal(index.application.sourceMaps.length, 1);
    assert.equal(index.network.entries, 2);
    assert.equal(index.console.entries, 2);
    assert.equal(index.dom.elements, 1);
    assert.equal(index.rea.analyzeJavaScriptApplication, 'scripts');
    assert.equal(index.rea.inspectWebNetworkCapture, 'network.har');
    assert.equal(index.rea.sourceMaps, 'scripts/sourcemaps');
    assert.equal(index.application.scripts[0].sourceMapFile, 'scripts/sourcemaps/bbbb.map');
    assert.match(index.application.scripts[0].sourceMapSha256, /^[a-f0-9]{64}$/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('capture-rea reports a missing manifest as a failure', async () => {
  const { directory, capture } = await fixture();
  try {
    await rm(path.join(capture, 'manifest.json'));
    let error;
    try {
      execFileSync(process.execPath, [cli, capture, '--out', path.join(directory, 'index.json')]);
    } catch (caught) {
      error = caught;
    }
    assert.equal(error?.status, 2);
    assert.match(String(error?.stderr ?? ''), /cannot read manifest/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});