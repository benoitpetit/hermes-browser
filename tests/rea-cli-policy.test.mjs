import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { linkDirectory, writeFakeExecutable } from './fake-bin.mjs';
import { registerIsolation } from './test-isolation.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function fixture(t) {
  const iso = registerIsolation(t, { prefix: 'hermes-rea-cli-policy-' });
  const input = path.join(iso.root, 'input');
  const output = path.join(iso.root, 'output');
  const cwd = path.join(iso.root, 'cwd');
  const tmp = path.join(iso.root, 'tmp');
  const outside = path.join(iso.root, 'outside');
  const capture = path.join(input, 'capture');
  const reaDir = path.join(input, 'rea');
  const outsideCapture = path.join(outside, 'capture');
  const outsideRea = path.join(outside, 'rea');
  const trapBin = path.join(iso.root, 'trap-bin');
  const marker = path.join(iso.root, 'npx-was-executed');
  await Promise.all([
    mkdir(path.join(capture, 'scripts'), { recursive: true }),
    mkdir(reaDir, { recursive: true }),
    mkdir(path.join(outsideCapture, 'scripts'), { recursive: true }),
    mkdir(outsideRea, { recursive: true }),
    mkdir(output, { recursive: true }),
    mkdir(cwd, { recursive: true }),
    mkdir(tmp, { recursive: true }),
    mkdir(trapBin, { recursive: true }),
  ]);
  for (const directory of [capture, outsideCapture]) {
    await writeFile(path.join(directory, 'manifest.json'), '{"caseId":"synthetic","status":"complete"}\n');
    await writeFile(path.join(directory, 'scripts/manifest.json'), '{"scripts":[]}\n');
  }
  for (const directory of [reaDir, outsideRea]) {
    await writeFile(path.join(directory, 'summary.json'), '{"status":"complete","capture":null,"artifacts":{}}\n');
  }
  await writeFakeExecutable(trapBin, 'npx', `
require('node:fs').appendFileSync(process.env.REA_FORBIDDEN_MARKER, 'npx\\n');
process.exit(97);
`);
  const env = iso.spawnEnv({
    HERMES_BROWSER_INPUT_ROOT: input,
    HERMES_BROWSER_OUTPUT_ROOT: output,
    TMPDIR: tmp,
    PATH: trapBin,
    REA_FORBIDDEN_MARKER: marker,
    npm_config_offline: 'true',
  });
  return { iso, input, output, cwd, outside, capture, reaDir, outsideCapture, outsideRea, marker, env };
}

function runCli(f, script, args) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: f.cwd,
    env: f.env,
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(result.error, undefined);
  assert.equal(existsSync(f.marker), false, 'runtime npx trap was executed');
  return result;
}

const cases = [
  {
    name: 'capture-rea',
    script: path.join(root, 'scripts/capture-rea.mjs'),
    kind: 'capture',
    inputArgs: (f, value) => [value, '--out', path.join(f.output, 'index.json')],
    outputArgs: (f, value) => [f.capture, '--out', value],
    outputName: 'index.json',
  },
  {
    name: 'capture-rea-run',
    script: path.join(root, 'scripts/capture-rea-run.mjs'),
    kind: 'capture',
    inputArgs: (f, value) => [value, '--out-dir', path.join(f.output, 'plan'), '--json'],
    outputArgs: (f, value) => [f.capture, '--out-dir', value, '--json'],
    outputName: 'run',
  },
  {
    name: 'capture-rea-report',
    script: path.join(root, 'scripts/capture-rea-report.mjs'),
    kind: 'rea',
    inputArgs: (f, value) => [value, '--out', path.join(f.output, 'report.json'), '--json'],
    outputArgs: (f, value) => [f.reaDir, '--out', value, '--json'],
    outputName: 'report.json',
  },
];

for (const entry of cases) {
  test(`${entry.name} allows an explicitly rooted synthetic control`, async (t) => {
    const f = await fixture(t);
    const args = entry.outputArgs(f, path.join(f.output, entry.outputName));
    const result = runCli(f, entry.script, args);
    assert.equal(result.status, 0, result.stderr);
  });

  test(`${entry.name} rejects an input outside HERMES_BROWSER_INPUT_ROOT`, async (t) => {
    const f = await fixture(t);
    const value = entry.kind === 'capture' ? f.outsideCapture : f.outsideRea;
    const result = runCli(f, entry.script, entry.inputArgs(f, value));
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /outside the allowed input roots/i);
  });

  test(`${entry.name} rejects lexical .. in an input even when it normalizes inside`, async (t) => {
    const f = await fixture(t);
    const base = entry.kind === 'capture' ? f.capture : f.reaDir;
    const value = `${base}${path.sep}..${path.sep}${path.basename(base)}`;
    const result = runCli(f, entry.script, entry.inputArgs(f, value));
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /\.\.|traversal/i);
  });

  test(`${entry.name} rejects a symlinked input directory`, async (t) => {
    const f = await fixture(t);
    const target = entry.kind === 'capture' ? f.capture : f.reaDir;
    const link = path.join(f.input, `linked-${entry.kind}`);
    await linkDirectory(target, link);
    const result = runCli(f, entry.script, entry.inputArgs(f, link));
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /symbolic link|symlink/i);
  });

  test(`${entry.name} rejects a dangling input symlink`, async (t) => {
    const f = await fixture(t);
    const link = path.join(f.input, `dangling-${entry.kind}`);
    await linkDirectory(path.join(f.outside, 'missing-target'), link);
    const result = runCli(f, entry.script, entry.inputArgs(f, link));
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /dangling|symbolic link|symlink/i);
  });

  test(`${entry.name} rejects an output outside the configured output roots`, async (t) => {
    const f = await fixture(t);
    const value = path.join(f.outside, entry.outputName);
    const result = runCli(f, entry.script, entry.outputArgs(f, value));
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /outside the allowed output roots/i);
  });

  test(`${entry.name} rejects lexical .. in an output`, async (t) => {
    const f = await fixture(t);
    const value = `${f.output}${path.sep}nested${path.sep}..${path.sep}${entry.outputName}`;
    const result = runCli(f, entry.script, entry.outputArgs(f, value));
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /\.\.|traversal/i);
  });

  test(`${entry.name} rejects a symlinked output parent`, async (t) => {
    const f = await fixture(t);
    const link = path.join(f.output, 'linked-output');
    await linkDirectory(f.outside, link);
    const value = path.join(link, entry.outputName);
    const result = runCli(f, entry.script, entry.outputArgs(f, value));
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /symbolic link|symlink/i);
  });

  test(`${entry.name} rejects a dangling output symlink`, async (t) => {
    const f = await fixture(t);
    const link = path.join(f.output, 'dangling-output');
    await linkDirectory(path.join(f.outside, 'missing-target'), link);
    const value = path.join(link, entry.outputName);
    const result = runCli(f, entry.script, entry.outputArgs(f, value));
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /dangling|symbolic link|symlink/i);
  });
}
