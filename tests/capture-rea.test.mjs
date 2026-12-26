import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerIsolation } from './test-isolation.mjs';
import { testPosix } from './platform-boundary.mjs';
import { main as indexMain } from '../scripts/capture-rea.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'scripts/capture-rea.mjs');

function stream() {
  let value = '';
  return {
    write(chunk) { value += String(chunk); return true; },
    read() { return value; },
  };
}

async function fixture(t) {
  const iso = registerIsolation(t, { prefix: 'hermes-rea-' });
  const directory = path.join(iso.root, 'input');
  const capture = path.join(directory, 'capture');
  const outside = path.join(iso.root, 'outside');
  await mkdir(path.join(capture, 'scripts/sourcemaps'), { recursive: true });
  await mkdir(path.join(capture, 'dom'), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(capture, 'manifest.json'), `${JSON.stringify({
    schema: 'hermes-browser-capture/1',
    caseId: 'case-1',
    createdAt: '2026-12-17T00:00:00.000Z',
    status: 'complete',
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
  await writeFile(path.join(capture, 'scripts/sourcemaps/bbbb.map'), '{"version":3,"sources":["app.js"],"sourcesContent":["window.app = 1;\\\\n"]}\n');
  const env = iso.spawnEnv({
    HERMES_BROWSER_INPUT_ROOT: directory,
    HERMES_BROWSER_OUTPUT_ROOT: directory,
  });
  return { iso, directory, capture, outside, env };
}

function run(capture, output, env, cwd) {
  return execFileSync(process.execPath, [cli, capture, '--out', output], {
    encoding: 'utf8',
    env,
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

test('capture-rea writes an index for scripts, source maps, network, console, and DOM', async (t) => {
  const { directory, capture, env } = await fixture(t);
  const output = path.join(directory, 'rea-index.json');
  run(capture, output, env, directory);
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
});

test('capture-rea reports a missing manifest as a failure', async (t) => {
  const { directory, capture, env } = await fixture(t);
  await rm(path.join(capture, 'manifest.json'));
  let error;
  try {
    run(capture, path.join(directory, 'index.json'), env, directory);
  } catch (caught) {
    error = caught;
  }
  assert.equal(error?.status, 2);
  assert.match(String(error?.stderr ?? ''), /cannot read manifest/);
});

test('capture-rea requires HERMES_BROWSER_INPUT_ROOT before reading a capture', async (t) => {
  const { iso, directory, capture, env } = await fixture(t);
  let error;
  try {
    run(capture, path.join(directory, 'index.json'), iso.spawnEnv({
      HERMES_BROWSER_INPUT_ROOT: undefined,
      HERMES_BROWSER_OUTPUT_ROOT: env.HERMES_BROWSER_OUTPUT_ROOT,
    }), directory);
  } catch (caught) {
    error = caught;
  }
  assert.equal(error?.status, 2);
  assert.match(String(error?.stderr ?? ''), /HERMES_BROWSER_INPUT_ROOT/);
});

test('capture-rea rejects parent traversal in manifest script paths', async (t) => {
  const { directory, capture, env } = await fixture(t);
  await writeFile(path.join(directory, 'outside.js'), 'synthetic outside script\n');
  await writeFile(path.join(capture, 'scripts/manifest.json'), JSON.stringify({
    scripts: [{ file: '../outside.js' }],
  }));
  let error;
  try {
    run(capture, path.join(directory, 'index.json'), env, directory);
  } catch (caught) {
    error = caught;
  }
  assert.equal(error?.status, 2);
  assert.match(String(error?.stderr ?? ''), /\.\.|traversal/i);
});

testPosix('capture-rea rejects symlinks in required and optional capture files', async (t) => {
  const { directory, capture, outside, env } = await fixture(t);
  const outsideFile = path.join(outside, 'outside.js');
  await writeFile(outsideFile, 'synthetic outside script\n');
  await rm(path.join(capture, 'scripts/external-aaaa.js'));
  await symlink(outsideFile, path.join(capture, 'scripts/external-aaaa.js'));
  let error;
  try {
    run(capture, path.join(directory, 'index.json'), env, directory);
  } catch (caught) {
    error = caught;
  }
  assert.equal(error?.status, 2);
  assert.match(String(error?.stderr ?? ''), /symbolic link|symlink/i);

  await rm(path.join(capture, 'scripts/external-aaaa.js'));
  await writeFile(path.join(capture, 'scripts/external-aaaa.js'), 'window.app = 1;\n');
  await rm(path.join(capture, 'network.har'));
  await symlink(outsideFile, path.join(capture, 'network.har'));
  error = undefined;
  try {
    run(capture, path.join(directory, 'index.json'), env, directory);
  } catch (caught) {
    error = caught;
  }
  assert.equal(error?.status, 2);
  assert.match(String(error?.stderr ?? ''), /symbolic link|symlink/i);
});

test('capture-rea native index remains available on unsupported Node', async (t) => {
  const { directory, capture, env } = await fixture(t);
  const output = path.join(directory, 'unsupported-node-index.json');
  const stdout = stream();
  const stderr = stream();
  const code = await indexMain([capture, '--out', output], {
    env,
    cwd: directory,
    nodeVersion: 'v20.19.0',
    stdout,
    stderr,
  });
  assert.equal(code, 0, stderr.read());
  const index = JSON.parse(await readFile(output, 'utf8'));
  assert.equal(index.schema, 'hermes-browser-rea-handoff/1');
});
