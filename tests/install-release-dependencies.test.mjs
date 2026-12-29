import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  copyFile,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as installer from '../scripts/install-release.mjs';
import { linkDirectory, writeFakeExecutable } from './fake-bin.mjs';
import { registerIsolation } from './test-isolation.mjs';
import {
  SEC13_VERSION,
  writeReleaseFixture,
} from './sec13-synthetic.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const installerPath = path.join(root, 'scripts/install-release.mjs');
const EXPECTED_NPM_ARGS = ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'];

async function exists(file) {
  return existsSync(file);
}

async function readJsonLines(file) {
  if (!await exists(file)) return [];
  return (await readFile(file, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function fixture(t, prefix = 'hermes-install-dependencies-') {
  const iso = registerIsolation(t, { prefix });
  const bin = path.join(iso.root, 'bin');
  const releaseDir = path.join(iso.root, 'release');
  const extensionDir = path.join(iso.root, 'extensions');
  const pluginRoot = path.join(iso.homeDirectory, '.hermes/plugins/hermes-browser');
  const commandLog = path.join(iso.root, 'commands.jsonl');
  const npmLog = path.join(iso.root, 'npm.jsonl');
  const forbiddenMarker = path.join(iso.root, 'forbidden-execution');
  await mkdir(bin, { recursive: true });
  await mkdir(pluginRoot, { recursive: true });
  await writeReleaseFixture(releaseDir);
  await Promise.all([
    copyFile(path.join(root, 'package.json'), path.join(pluginRoot, 'package.json')),
    copyFile(path.join(root, 'package-lock.json'), path.join(pluginRoot, 'package-lock.json')),
  ]);

  await writeFakeExecutable(bin, 'hermes', `
const fs = require('node:fs');
const argv = process.argv.slice(2);
const entry = { command: 'hermes', argv, cwd: process.cwd() };
fs.appendFileSync(process.env.FAKE_COMMAND_LOG, JSON.stringify(entry) + '\\n');
if (argv.slice(0, 2).join(' ') === 'plugins show') process.stdout.write('${SEC13_VERSION}\\n');
`);
  await writeFakeExecutable(bin, 'npm', `
const fs = require('node:fs');
const entry = { command: 'npm', argv: process.argv.slice(2), cwd: process.cwd() };
fs.appendFileSync(process.env.FAKE_NPM_LOG, JSON.stringify(entry) + '\\n');
fs.appendFileSync(process.env.FAKE_COMMAND_LOG, JSON.stringify(entry) + '\\n');
process.exit(Number(process.env.FAKE_NPM_STATUS || 0));
`);
  await writeFakeExecutable(bin, 'npx', `
require('node:fs').appendFileSync(process.env.FAKE_FORBIDDEN_MARKER, 'npx');
process.exit(97);
`);

  const run = (args, options = {}) => {
    const result = spawnSync(process.execPath, [installerPath, ...args], {
      cwd: root,
      env: iso.spawnEnv({
        PATH: bin,
        FAKE_COMMAND_LOG: commandLog,
        FAKE_NPM_LOG: npmLog,
        FAKE_FORBIDDEN_MARKER: forbiddenMarker,
        ...options.env,
      }),
      encoding: 'utf8',
      timeout: 30000,
    });
    return {
      status: result.status ?? 1,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? (result.error ? String(result.error) : ''),
    };
  };
  const output = (result) => `${result.stdout}\n${result.stderr}`;
  const baseArgs = [
    '--release-dir', releaseDir,
    '--extension-dir', extensionDir,
    '--plugin-root', pluginRoot,
  ];
  const applyArgs = [
    ...baseArgs,
    '--apply',
    '--skip-skills',
    '--skip-extension',
  ];
  return {
    iso, bin, releaseDir, extensionDir, pluginRoot, commandLog, npmLog,
    forbiddenMarker, run, output, baseArgs, applyArgs,
  };
}

test('REA distribution dependency runner uses an argv array, validated cwd, and shell:false', async () => {
  assert.equal(typeof installer.runLockedDependencyInstall, 'function');
  const calls = [];
  const cwd = path.join(path.sep, 'tmp', 'synthetic plugin with spaces');
  const result = installer.runLockedDependencyInstall(cwd, {
    spawn(file, args, options) {
      calls.push({ file, args, options });
      return { status: 0 };
    },
  });
  assert.equal(result.status, 0);
  assert.equal(calls.length, 1);
  assert.equal(path.basename(calls[0].file), process.platform === 'win32' ? 'npm.cmd' : 'npm');
  assert.ok(Array.isArray(calls[0].args));
  assert.deepEqual(calls[0].args, EXPECTED_NPM_ARGS);
  assert.equal(calls[0].options.cwd, cwd);
  assert.equal(calls[0].options.shell, false);
  assert.equal(calls[0].options.stdio, 'inherit');
});

test('REA distribution apply validates plugin identity then runs fake npm with exact argv and cwd', async (t) => {
  const f = await fixture(t, 'hermes-install-dependencies-apply-');
  const result = f.run(f.applyArgs);
  assert.equal(result.status, 0, f.output(result));
  const npmCalls = await readJsonLines(f.npmLog);
  assert.deepEqual(npmCalls, [{ command: 'npm', argv: EXPECTED_NPM_ARGS, cwd: await realpath(f.pluginRoot) }]);
  const commands = await readJsonLines(f.commandLog);
  const installIndex = commands.findIndex((entry) => entry.command === 'hermes' && entry.argv.join(' ').startsWith('plugins install '));
  const showIndex = commands.findIndex((entry) => entry.command === 'hermes' && entry.argv.join(' ').startsWith('plugins show '));
  const npmIndex = commands.findIndex((entry) => entry.command === 'npm');
  assert.ok(installIndex >= 0 && showIndex > installIndex && npmIndex > showIndex, JSON.stringify(commands));
  assert.equal(await exists(f.forbiddenMarker), false, 'npx was invoked');
  assert.match(result.stdout, /dependencies/i);
});

test('REA distribution dry-run prints the exact dependency step and performs no install or network', async (t) => {
  const f = await fixture(t, 'hermes-install-dependencies-dry-run-');
  await rm(f.pluginRoot, { recursive: true, force: true });
  const networkMarker = path.join(f.iso.root, 'network-called');
  const trap = path.join(f.iso.root, 'network-trap.cjs');
  await writeFile(trap, `const fs = require('node:fs');
const net = require('node:net');
const http = require('node:http');
const https = require('node:https');
function trap() { fs.writeFileSync(process.env.FAKE_NETWORK_MARKER, 'network'); throw new Error('network trap'); }
globalThis.fetch = trap;
net.connect = trap;
net.createConnection = trap;
net.Socket.prototype.connect = trap;
http.request = trap;
https.request = trap;
`);
  const result = f.run(f.baseArgs, {
    env: {
      NODE_OPTIONS: `--require=${trap}`,
      FAKE_NETWORK_MARKER: networkMarker,
      HTTP_PROXY: 'http://127.0.0.1:9',
      HTTPS_PROXY: 'http://127.0.0.1:9',
      ALL_PROXY: 'http://127.0.0.1:9',
    },
  });
  assert.equal(result.status, 0, f.output(result));
  assert.match(result.stdout, /Dry run/);
  assert.ok(result.stdout.includes(`npm ${EXPECTED_NPM_ARGS.join(' ')}`), result.stdout);
  assert.ok(result.stdout.includes(f.pluginRoot), result.stdout);
  assert.match(result.stdout, /shell:\s*false/i);
  assert.equal(await exists(f.commandLog), false, 'an install command executed during dry-run');
  assert.equal(await exists(f.npmLog), false, 'npm executed during dry-run');
  assert.equal(await exists(f.forbiddenMarker), false, 'npx executed during dry-run');
  assert.equal(await exists(networkMarker), false, 'network was used during local dry-run');
});

test('REA distribution --skip-dependencies is a core-only apply with no root or npm requirement', async (t) => {
  const f = await fixture(t, 'hermes-install-dependencies-skip-');
  await rm(f.pluginRoot, { recursive: true, force: true });
  const result = f.run([
    ...f.applyArgs,
    '--skip-plugin',
    '--skip-dependencies',
  ]);
  assert.equal(result.status, 0, f.output(result));
  assert.match(f.output(result), /core-only|skipped.*dependenc|dependenc.*skipped/i);
  assert.equal(await exists(f.commandLog), false);
  assert.equal(await exists(f.npmLog), false);
  assert.equal(await exists(f.forbiddenMarker), false);
});

for (const testCase of [
  {
    name: 'package version identity',
    expected: /version|identity/i,
    async mutate(f) {
      const file = path.join(f.pluginRoot, 'package.json');
      const pkg = JSON.parse(await readFile(file, 'utf8'));
      pkg.version = '0.2.14';
      await writeFile(file, `${JSON.stringify(pkg, null, 2)}\n`);
    },
  },
  {
    name: 'lockfile REA integrity',
    expected: /integrity|lock/i,
    async mutate(f) {
      const file = path.join(f.pluginRoot, 'package-lock.json');
      const lock = JSON.parse(await readFile(file, 'utf8'));
      lock.packages['node_modules/rea-agents'].integrity = `sha512-${'A'.repeat(88)}`;
      await writeFile(file, `${JSON.stringify(lock, null, 2)}\n`);
    },
  },
  {
    name: 'symlinked plugin root',
    expected: /symlink|realpath|real directory/i,
    async mutate(f) {
      const actual = path.join(f.iso.root, 'actual-plugin');
      await rename(f.pluginRoot, actual);
      await linkDirectory(actual, f.pluginRoot);
    },
  },
]) {
  test(`REA distribution refuses invalid ${testCase.name} before npm`, async (t) => {
    const f = await fixture(t, `hermes-install-dependencies-invalid-`);
    await testCase.mutate(f);
    const result = f.run([...f.applyArgs, '--skip-plugin']);
    assert.equal(result.status, 1, f.output(result));
    assert.match(f.output(result), testCase.expected);
    assert.equal(await exists(f.npmLog), false, 'npm ran before root/lock validation');
    assert.equal(await exists(f.forbiddenMarker), false);
  });
}

test('REA distribution refuses overlapping extension deletion and dependency install roots before npm', async (t) => {
  const f = await fixture(t, 'hermes-install-dependencies-overlap-');
  const overlappingExtension = path.join(f.pluginRoot, 'extensions');
  const result = f.run([
    '--release-dir', f.releaseDir,
    '--extension-dir', overlappingExtension,
    '--plugin-root', f.pluginRoot,
    '--apply',
    '--skip-plugin',
    '--skip-skills',
  ]);
  assert.equal(result.status, 1, f.output(result));
  assert.match(f.output(result), /disjoint|overlap/i);
  assert.equal(await exists(f.npmLog), false);
});
