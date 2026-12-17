import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HELP, parseOptions, runSetup } from '../src/setup-command.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function listeningServer() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port };
}

test('setup CLI help runs from another cwd and documents Hermes/no-npm usage', () => {
  const output = execFileSync(process.execPath, [path.join(root, 'scripts/setup-bridge.mjs'), '--help'], {
    cwd: tmpdir(),
    encoding: 'utf8',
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

test('setup creates a private token, keeps it out of JSON, and reports readiness', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'hermes-setup-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const { server, port } = await listeningServer();
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const env = { ...process.env };
  delete env.HERMES_BROWSER_TOKEN;
  env.HERMES_BROWSER_TOKEN_FILE = path.join(home, 'bridge-token');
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
  const token = (await readFile(env.HERMES_BROWSER_TOKEN_FILE, 'utf8')).trim();
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.ok(!output.includes(token), 'setup JSON leaked the token without --show-token');
  assert.equal((await stat(env.HERMES_BROWSER_TOKEN_FILE)).mode & 0o077, 0);
});

test('setup --show-token and --rotate-token display/rotate the token explicitly', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'hermes-setup-rotate-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const { server, port } = await listeningServer();
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const env = { ...process.env };
  delete env.HERMES_BROWSER_TOKEN;
  env.HERMES_BROWSER_TOKEN_FILE = path.join(home, 'bridge-token');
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
  assert.equal((await stat(env.HERMES_BROWSER_TOKEN_FILE)).mode & 0o077, 0);
});

test('setup --check is read-only and fails when no token is configured', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'hermes-setup-check-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const { server, port } = await listeningServer();
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const env = { ...process.env };
  delete env.HERMES_BROWSER_TOKEN;
  env.HERMES_BROWSER_TOKEN_FILE = path.join(home, 'bridge-token');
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
  await assert.rejects(() => readFile(env.HERMES_BROWSER_TOKEN_FILE), /ENOENT/);
});