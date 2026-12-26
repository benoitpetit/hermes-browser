import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_DEBUG_PORT,
  DEFAULT_EXTENSION,
  buildChromeArgs,
  parseLaunchArgs,
} from '../scripts/chrome-launch.mjs';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'scripts/launch-chrome.mjs');

test('launcher has safe ephemeral defaults', () => {
  const options = parseLaunchArgs([]);

  assert.equal(options.url, 'about:blank');
  assert.equal(options.headless, false);
  assert.equal(options.profile, null);
  assert.equal(options.extension, DEFAULT_EXTENSION);
  assert.equal(options.debugPort, null);
  assert.equal(DEFAULT_DEBUG_PORT, null);
  assert.equal(options.timeoutMs, 20000);
  assert.equal(options.json, false);
});

test('launcher parses headless, URL, profile, extension, timeout, and JSON', () => {
  const options = parseLaunchArgs([
    '--headless',
    '--url',
    'https://example.com',
    '--profile',
    '/tmp/hermes-profile',
    '--extension',
    '/tmp/hermes-extension',
    '--timeout',
    '5000',
    '--json',
  ]);

  assert.equal(options.headless, true);
  assert.equal(options.url, 'https://example.com');
  assert.equal(options.profile, '/tmp/hermes-profile');
  assert.equal(options.extension, '/tmp/hermes-extension');
  assert.equal(options.debugPort, null);
  assert.equal(options.timeoutMs, 5000);
  assert.equal(options.json, true);
  assert.throws(() => parseLaunchArgs(['--debug-port', '9333']), /ephemeral|fixed|debug-port/i);
});

test('launcher parses an optional pairing token file', () => {
  const options = parseLaunchArgs(['--pair-token-file', '/tmp/hermes-bridge-token']);
  assert.equal(options.pairTokenFile, '/tmp/hermes-bridge-token');

  assert.throws(() => parseLaunchArgs(['--pair-token-file']), /pair-token-file/i);
});

test('launcher builds pipe-only Chrome args without weakening the sandbox', () => {
  const args = buildChromeArgs({
    profile: '/tmp/hermes-profile',
    extension: '/tmp/hermes-extension',
    headless: true,
    url: 'https://example.com',
  });

  assert.ok(args.includes('--headless=new'));
  assert.ok(args.includes('--user-data-dir=/tmp/hermes-profile'));
  assert.ok(args.includes('--load-extension=/tmp/hermes-extension'));
  assert.ok(args.includes('--remote-debugging-pipe'));
  assert.ok(!args.some((arg) => arg.startsWith('--remote-debugging-port')));
  assert.ok(args.includes('https://example.com'));
  assert.ok(!args.includes('--no-sandbox'));
});

test('launcher rejects forbidden flags and invalid values', () => {
  assert.throws(() => parseLaunchArgs(['--no-sandbox']), /no-sandbox/i);
  assert.throws(() => parseLaunchArgs(['--debug-port', 'not-a-port']), /port/i);
  assert.throws(() => parseLaunchArgs(['--url']), /url/i);
  assert.throws(() => parseLaunchArgs(['--unknown']), /Unknown argument/i);
});

test('CLI exposes help and rejects forbidden/invalid flags without launching', async () => {
  const { stdout } = await execFileAsync(process.execPath, [cli, '--help']);
  assert.match(stdout, /Usage: node scripts\/launch-chrome\.mjs/);

  await assert.rejects(execFileAsync(process.execPath, [cli, '--no-sandbox']), /no-sandbox/i);
  await assert.rejects(execFileAsync(process.execPath, [cli, '--debug-port', 'not-a-port']), /port/i);
});