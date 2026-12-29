import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  copyFile,
  mkdir,
  readFile,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { main as runMain } from '../scripts/capture-rea-run.mjs';
import { main as reportMain } from '../scripts/capture-rea-report.mjs';
import { toolExecutable } from '../scripts/tool-executable.mjs';
import { writeFakeExecutable } from './fake-bin.mjs';
import { registerIsolation } from './test-isolation.mjs';
import {
  SEC13_VERSION,
  writeReleaseFixture,
} from './sec13-synthetic.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const installer = path.join(root, 'scripts/install-release.mjs');

function installedToolDirectory(name) {
  const resolved = toolExecutable(name);
  if (path.isAbsolute(resolved)) return path.dirname(resolved);
  for (const directory of String(process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    if (existsSync(path.join(directory, resolved))) return directory;
  }
  throw new Error(`Unable to locate the real ${name} toolchain directory for the disposable install fixture.`);
}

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

function syntheticNpmEnv(iso, cache) {
  const env = iso.spawnEnv({
    HOME: iso.homeDirectory,
    USERPROFILE: iso.homeDirectory,
    XDG_CONFIG_HOME: path.join(iso.homeDirectory, '.config'),
    NODE_OPTIONS: null,
    REA_CLI: null,
  });
  for (const key of Object.keys(env)) {
    if (key.toLowerCase().startsWith('npm_config_')) delete env[key];
  }
  return {
    ...env,
    HOME: iso.homeDirectory,
    USERPROFILE: iso.homeDirectory,
    npm_config_cache: cache,
    NPM_CONFIG_CACHE: cache,
    npm_config_userconfig: path.join(iso.homeDirectory, '.npmrc'),
    NPM_CONFIG_USERCONFIG: path.join(iso.homeDirectory, '.npmrc'),
    npm_config_prefix: path.join(iso.root, 'npm-prefix'),
    NPM_CONFIG_PREFIX: path.join(iso.root, 'npm-prefix'),
    npm_config_ignore_scripts: 'true',
    NPM_CONFIG_IGNORE_SCRIPTS: 'true',
    npm_config_audit: 'false',
    NPM_CONFIG_AUDIT: 'false',
    npm_config_fund: 'false',
    NPM_CONFIG_FUND: 'false',
    npm_config_update_notifier: 'false',
    NPM_CONFIG_UPDATE_NOTIFIER: 'false',
  };
}

test('REA distribution synthetic apply installs the lock in a disposable root then runs and reports offline', {
  timeout: 240000,
}, async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rea-distribution-apply-' });
  const bin = path.join(iso.root, 'bin');
  const pluginRoot = path.join(iso.homeDirectory, '.hermes/plugins/hermes-browser');
  const releaseDir = path.join(iso.root, 'release');
  const extensionDir = path.join(iso.root, 'extensions');
  const npmCache = path.join(iso.root, 'npm-cache');
  const forbiddenMarker = path.join(iso.root, 'forbidden-install-execution');
  const commandLog = path.join(iso.root, 'install-commands.jsonl');
  await mkdir(bin, { recursive: true });
  await mkdir(pluginRoot, { recursive: true });
  await mkdir(npmCache, { recursive: true });
  await writeFile(path.join(iso.homeDirectory, '.npmrc'), '; synthetic empty npm config\n');
  await writeReleaseFixture(releaseDir);
  await Promise.all([
    copyFile(path.join(root, 'package.json'), path.join(pluginRoot, 'package.json')),
    copyFile(path.join(root, 'package-lock.json'), path.join(pluginRoot, 'package-lock.json')),
  ]);

  await writeFakeExecutable(bin, 'hermes', `
const fs = require('node:fs');
const argv = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_COMMAND_LOG, JSON.stringify({ command: 'hermes', argv, cwd: process.cwd() }) + '\\n');
if (argv.slice(0, 2).join(' ') === 'plugins show') process.stdout.write('${SEC13_VERSION}\\n');
`);
  for (const name of ['npx', 'git', 'gh', 'zip', 'unzip']) {
    await writeFakeExecutable(bin, name, `
require('node:fs').appendFileSync(process.env.FAKE_FORBIDDEN_MARKER, '${name}');
process.exit(97);
`);
  }

  const installEnv = syntheticNpmEnv(iso, npmCache);
  // Only explicit stubs and resolved toolchain directories are visible. Real
  // npm needs its standard POSIX utilities; client/archive tools are trapped.
  const toolchainDirectories = [bin, installedToolDirectory('npm'), path.dirname(process.execPath)];
  if (process.platform !== 'win32') {
    for (const name of ['bash', 'env', 'uname']) toolchainDirectories.push(installedToolDirectory(name));
  }
  installEnv.PATH = [...new Set(toolchainDirectories)].join(path.delimiter);
  installEnv.FAKE_COMMAND_LOG = commandLog;
  installEnv.FAKE_FORBIDDEN_MARKER = forbiddenMarker;
  const installed = spawnSync(process.execPath, [
    installer,
    '--release-dir', releaseDir,
    '--extension-dir', extensionDir,
    '--plugin-root', pluginRoot,
    '--apply',
    '--skip-skills',
    '--skip-extension',
  ], {
    cwd: root,
    env: installEnv,
    encoding: 'utf8',
    timeout: 300000,
  });
  const installOutput = `${installed.stdout ?? ''}\n${installed.stderr ?? ''}${installed.error ? `\n${installed.error}` : ''}`;
  assert.equal(installed.status, 0, installOutput);
  assert.equal(await exists(forbiddenMarker), false, 'installer or npm ci invoked npx');
  const installedManifest = JSON.parse(await readFile(path.join(pluginRoot, 'node_modules/rea-agents/package.json'), 'utf8'));
  assert.equal(installedManifest.name, 'rea-agents');
  assert.equal(installedManifest.version, '7.2.0');
  assert.equal(await exists(path.join(pluginRoot, 'node_modules/esbuild')), false, '--omit=dev was not honored');
  const commands = (await readFile(commandLog, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.ok(commands.some((entry) => entry.argv.join(' ').startsWith('plugins install ')));
  assert.ok(commands.some((entry) => entry.argv.join(' ').startsWith('plugins show ')));

  const directory = path.join(iso.root, 'input');
  const capture = path.join(directory, 'capture');
  const out = path.join(directory, 'out');
  const reportPath = path.join(directory, 'report.json');
  await mkdir(path.join(capture, 'scripts'), { recursive: true });
  await writeFile(path.join(capture, 'manifest.json'), `${JSON.stringify({
    schema: 'hermes-browser-capture/1',
    caseId: 'locked-offline-apply',
    status: 'complete',
  })}\n`);
  await writeFile(path.join(capture, 'scripts/manifest.json'), `${JSON.stringify({
    count: 1,
    scripts: [{ index: 0, file: 'scripts/app.js' }],
  })}\n`);
  await writeFile(path.join(capture, 'scripts/app.js'), 'window.lockedOffline = { value: 42 };\n');

  const runtimeMarker = path.join(iso.root, 'forbidden-runtime-network-or-npx');
  const trapBin = path.join(iso.root, 'runtime-trap-bin');
  await mkdir(trapBin);
  for (const name of ['npm', 'npx']) {
    await writeFakeExecutable(trapBin, name, `
require('node:fs').appendFileSync(process.env.REA_RUNTIME_TRAP_MARKER, '${name}');
process.exit(97);
`);
  }
  const networkTrap = path.join(iso.root, 'runtime-network-trap.cjs');
  await writeFile(networkTrap, `const fs = require('node:fs');
const net = require('node:net');
const http = require('node:http');
const https = require('node:https');
function trapped() {
  fs.writeFileSync(process.env.REA_RUNTIME_TRAP_MARKER, 'network');
  throw new Error('REA runtime network trap');
}
globalThis.fetch = trapped;
net.connect = trapped;
net.createConnection = trapped;
net.Socket.prototype.connect = trapped;
http.request = trapped;
https.request = trapped;
http.get = trapped;
https.get = trapped;
`);
  const ambientRea = path.join(iso.root, 'ambient-rea.mjs');
  await writeFile(ambientRea, `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(runtimeMarker)}, 'ambient REA_CLI');\n`);
  const offlineEnv = syntheticNpmEnv(iso, npmCache);
  Object.assign(offlineEnv, {
    PATH: trapBin,
    NODE_OPTIONS: `--require=${networkTrap}`,
    REA_RUNTIME_TRAP_MARKER: runtimeMarker,
    REA_CLI: `${process.execPath} ${ambientRea}`,
    HERMES_BROWSER_INPUT_ROOT: directory,
    HERMES_BROWSER_OUTPUT_ROOT: directory,
    npm_config_offline: 'true',
    NPM_CONFIG_OFFLINE: 'true',
    HTTP_PROXY: 'http://127.0.0.1:9',
    HTTPS_PROXY: 'http://127.0.0.1:9',
    ALL_PROXY: 'http://127.0.0.1:9',
    NO_PROXY: '',
  });

  const runStdout = stream();
  const runStderr = stream();
  const runCode = await runMain([capture, '--run', '--confirm', '--json', '--out-dir', out], {
    root: pluginRoot,
    env: offlineEnv,
    cwd: directory,
    inputRoots: [directory],
    outputRoots: [directory],
    stdout: runStdout,
    stderr: runStderr,
  });
  assert.equal(runCode, 0, `${runStdout.read()}\n${runStderr.read()}`);
  const summary = JSON.parse(runStdout.read());
  assert.equal(summary.schema, 'hermes-browser-rea-run/1');
  assert.equal(summary.status, 'complete');
  assert.equal(summary.commands.length, 1);
  assert.equal(summary.commands[0].argv[0], process.execPath);
  assert.equal(summary.commands[0].argv[1], path.join(pluginRoot, 'node_modules/rea-agents/scripts/rea.mjs'))
  assert.equal(summary.commands[0].argv.includes('npx'), false);
  assert.equal(await exists(runtimeMarker), false, 'REA run used npx, npm, ambient REA_CLI, or network');

  const reportStdout = stream();
  const reportStderr = stream();
  const reportCode = await reportMain([out, '--out', reportPath, '--json'], {
    root: pluginRoot,
    env: offlineEnv,
    cwd: directory,
    inputRoots: [directory],
    outputRoots: [directory],
    stdout: reportStdout,
    stderr: reportStderr,
  });
  assert.equal(reportCode, 0, `${reportStdout.read()}\n${reportStderr.read()}`);
  const report = JSON.parse(reportStdout.read());
  assert.equal(report.schema, 'hermes-browser-rea-report/1');
  assert.equal(report.status, 'complete');
  assert.ok(report.analyses.app?.summary);
  assert.equal(await exists(reportPath), true);
  assert.equal(await exists(runtimeMarker), false, 'REA report used npx, npm, ambient REA_CLI, or network');

  t.diagnostic(`Synthetic locked apply/offline proof ${JSON.stringify({
    pluginRoot,
    npmCache,
    reaVersion: installedManifest.version,
    runStatus: summary.status,
    reportStatus: report.status,
    runtimeNetworkOrNpx: await exists(runtimeMarker),
  })}`);
});
