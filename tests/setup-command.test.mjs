import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HELP, parseOptions, runSetup } from '../src/setup-command.mjs';
import { registerIsolation, stripHermesEnv } from './test-isolation.mjs';
import { testPosix } from './platform-boundary.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function listeningServer() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port };
}

test('setup CLI help runs from another cwd and documents Hermes/no-npm usage', (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-setup-help-' });
  const output = execFileSync(process.execPath, [path.join(root, 'scripts/setup-bridge.mjs'), '--help'], {
    cwd: iso.root,
    encoding: 'utf8',
    env: iso.spawnEnv(),
  });
  assert.match(output, /In Hermes/);
  assert.match(output, /without running npm install/);
  assert.match(output, /browser_rotate_token/);
});

test('setup CLI options reject contradictory flags and unknown arguments', () => {
  assert.equal(parseOptions(['--help']).help, true);
  assert.equal(parseOptions(['--show-token']).showToken, true);
  assert.throws(() => parseOptions(['--rotate-token', '--check']), /cannot be combined/);
  assert.throws(() => parseOptions(['--nope']), /Unknown option/);
  assert.throws(() => parseOptions(['--port', '0']), /--port/);
});

testPosix('setup creates a private token, keeps it out of JSON, and reports readiness', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-setup-' });
  const home = iso.homeDirectory;
  const tokenFile = path.join(home, 'bridge-token');
  const { server, port } = await listeningServer();
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const env = { ...stripHermesEnv(process.env), HOME: home, HERMES_BROWSER_TOKEN_FILE: tokenFile };
  const lines = [];
  const result = await runSetup({
    pluginRoot: process.cwd(),
    extensionDir: path.join(process.cwd(), 'extension'),
    env,
    homeDirectory: home,
    port,
    detectExtension: () => ({ detected: true, profiles: [{ profile: '/tmp/Default' }], rootsScanned: 1, note: 'registered' }),
    json: true,
    log: (line) => lines.push(line),
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.report.ready, true);
  const output = lines.join('\n');
  const token = (await readFile(tokenFile, 'utf8')).trim();
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.ok(!output.includes(token), 'setup JSON leaked the token without --show-token');
  assert.equal((await stat(tokenFile)).mode & 0o077, 0);
});

testPosix('setup --show-token and --rotate-token display/rotate the token explicitly', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-setup-rotate-' });
  const home = iso.homeDirectory;
  const tokenFile = path.join(home, 'bridge-token');
  const { server, port } = await listeningServer();
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const env = { ...stripHermesEnv(process.env), HOME: home, HERMES_BROWSER_TOKEN_FILE: tokenFile };
  const base = {
    pluginRoot: process.cwd(),
    extensionDir: path.join(process.cwd(), 'extension'),
    env,
    homeDirectory: home,
    port,
    detectExtension: () => ({ detected: true, profiles: [], rootsScanned: 1, note: 'registered' }),
    log: () => {},
  };
  const first = await runSetup({ ...base, showToken: true });
  assert.equal(first.exitCode, 0);
  const oldToken = first.report.token.value;
  assert.ok(oldToken);
  const rotated = await runSetup({ ...base, rotateToken: true, showToken: true });
  assert.equal(rotated.exitCode, 0);
  assert.equal(rotated.report.token.rotated, true);
  assert.notEqual(rotated.report.token.value, oldToken);
  assert.match(rotated.report.token.value, /^[0-9a-f]{64}$/);
  assert.equal((await stat(tokenFile)).mode & 0o077, 0);
});

test('setup accepts a direct environment token without creating a file or leaking it', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-setup-direct-env-' });
  const home = iso.homeDirectory;
  const tokenFile = path.join(home, 'bridge-token');
  const token = 'a'.repeat(64);
  const { server, port } = await listeningServer();
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const lines = [];
  const result = await runSetup({
    pluginRoot: process.cwd(),
    extensionDir: path.join(process.cwd(), 'extension'),
    env: {
      ...stripHermesEnv(process.env),
      HOME: home,
      HERMES_BROWSER_TOKEN: token,
      HERMES_BROWSER_TOKEN_FILE: tokenFile,
    },
    homeDirectory: home,
    port,
    detectExtension: () => ({ detected: true, profiles: [], rootsScanned: 1, note: 'registered' }),
    json: true,
    log: (line) => lines.push(line),
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.report.ready, true);
  assert.equal(result.report.token.path, null);
  assert.equal(result.report.token.value, undefined);
  assert.ok(!lines.join('\n').includes(token));
  await assert.rejects(() => readFile(tokenFile), /ENOENT/);
});

test('setup shows a direct token only on request and refuses to rotate it', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-setup-direct-rotate-' });
  const home = iso.homeDirectory;
  const token = 'b'.repeat(64);
  const { server, port } = await listeningServer();
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = {
    pluginRoot: process.cwd(),
    extensionDir: path.join(process.cwd(), 'extension'),
    env: { ...stripHermesEnv(process.env), HOME: home, HERMES_BROWSER_TOKEN: token },
    homeDirectory: home,
    port,
    detectExtension: () => ({ detected: true, profiles: [], rootsScanned: 1, note: 'registered' }),
    log: () => {},
  };
  const shown = await runSetup({ ...base, showToken: true });
  assert.equal(shown.exitCode, 0);
  assert.equal(shown.report.token.value, token);
  const rotated = await runSetup({ ...base, rotateToken: true, showToken: true });
  assert.equal(rotated.exitCode, 2);
  assert.equal(rotated.report.ok, false);
  assert.match(rotated.report.token.error, /Cannot rotate.*HERMES_BROWSER_TOKEN/i);
  assert.equal(rotated.report.token.value, undefined);
});

test('setup --check is read-only and fails when no token is configured', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-setup-check-' });
  const home = iso.homeDirectory;
  const tokenFile = path.join(home, 'bridge-token');
  const { server, port } = await listeningServer();
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const env = { ...stripHermesEnv(process.env), HOME: home, HERMES_BROWSER_TOKEN_FILE: tokenFile };
  const result = await runSetup({
    pluginRoot: process.cwd(),
    extensionDir: path.join(process.cwd(), 'extension'),
    env,
    homeDirectory: home,
    port,
    check: true,
    json: true,
    detectExtension: () => ({ detected: true, profiles: [], rootsScanned: 1, note: 'registered' }),
    log: () => {},
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.ready, false);
  assert.equal(result.report.ok, false);
  await assert.rejects(() => readFile(tokenFile), /ENOENT/);
});