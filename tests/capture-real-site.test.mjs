import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildBaseEnv,
  buildServerEnv,
  parseArgs,
  runReaPipeline,
} from '../scripts/capture-real-site.mjs';
import { registerIsolation } from './test-isolation.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('capture-real-site parses args and rejects unknown ones', () => {
  assert.deepEqual(
    parseArgs(['--url', 'https://example.org', '--headless']),
    { url: 'https://example.org', headless: true },
  );
  assert.deepEqual(
    parseArgs(['--url', 'https://example.org', '--out', '/tmp/x']),
    { url: 'https://example.org', out: '/tmp/x' },
  );
  assert.equal(parseArgs(['--help']).help, true);
  assert.throws(() => parseArgs(['--bogus']), /unknown argument/i);
});

test('capture-real-site base env strips inherited Hermes settings and roots I/O synthetically', () => {
  const env = buildBaseEnv('/synthetic/run', {
    PATH: '/usr/bin',
    HERMES_BROWSER_TOKEN: 'leak',
    HERMES_BROWSER_PORT: '1',
    HERMES_BROWSER_REMOTE_DEBUG_URL: 'http://127.0.0.1:9222',
    CHROME_EXTRA_ARGS: '--no-sandbox',
    REA_CLI: 'rea',
  });
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HERMES_BROWSER_TOKEN, undefined);
  assert.equal(env.HERMES_BROWSER_PORT, undefined);
  assert.equal(env.HERMES_BROWSER_REMOTE_DEBUG_URL, undefined, 'no inherited fixed-port endpoint may survive');
  assert.equal(env.CHROME_EXTRA_ARGS, undefined);
  assert.equal(env.REA_CLI, undefined);
  assert.equal(env.HOME, '/synthetic/run');
  assert.equal(env.HERMES_BROWSER_INPUT_ROOT, '/synthetic/run');
  assert.equal(env.HERMES_BROWSER_OUTPUT_ROOT, '/synthetic/run');
  assert.equal(env.HERMES_BROWSER_STATE_DIR, '/synthetic/run/state');
  assert.equal(env.HERMES_BROWSER_AUDIT_DIR, '/synthetic/run/audit');
});

test('capture-real-site server env carries the broker endpoint and credential file, never the credential', () => {
  const baseEnv = buildBaseEnv('/synthetic/run', {});
  const credential = 'super-secret-cdp-credential';
  const remote = {
    endpoint: 'http://127.0.0.1:43229',
    credential,
    tokenFile: '/synthetic/run/.config/google-chrome/.hermes-cdp-abc.token',
  };
  const serverEnv = buildServerEnv(baseEnv, {
    token: 'a'.repeat(64),
    port: 8766,
    extensionId: 'fljmlgmegdhccacggimenpjgpghifmoh',
    remote,
  });
  assert.equal(serverEnv.HERMES_BROWSER_REMOTE_DEBUG_URL, remote.endpoint);
  assert.equal(serverEnv.HERMES_BROWSER_CDP_TOKEN_FILE, remote.tokenFile);
  assert.equal(serverEnv.HERMES_BROWSER_CDP_CREDENTIAL, undefined);
  assert.equal(serverEnv.HERMES_BROWSER_TOKEN, 'a'.repeat(64));
  assert.equal(serverEnv.HERMES_BROWSER_PORT, '8766');
  assert.equal(
    JSON.stringify(serverEnv).includes(credential),
    false,
    'the CDP credential must never enter the environment',
  );
});

test('capture-real-site REA run passes --confirm and synthetic explicit input/output roots', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-capture-rea-' });
  const runDir = iso.root;
  const calls = [];
  const execFileImpl = (file, args, options) => {
    calls.push({ file, args: [...args], options });
    return '';
  };
  const baseEnv = buildBaseEnv(runDir, {});
  const { runnerOk, report } = await runReaPipeline({
    root,
    captureDir: path.join(runDir, 'capture'),
    reaDir: path.join(runDir, 'rea'),
    reportPath: path.join(runDir, 'rea', 'report.json'),
    env: baseEnv,
    execFileImpl,
    readFileImpl: async () => JSON.stringify({ status: 'complete', runnerStatus: 'complete', warnings: [] }),
  });
  assert.equal(runnerOk, true);
  assert.equal(report.status, 'complete');
  assert.equal(calls.length, 2);
  const [runCall, reportCall] = calls;
  assert.ok(runCall.args.includes(path.join(root, 'scripts', 'capture-rea-run.mjs')));
  assert.ok(runCall.args.includes('--run'));
  assert.ok(runCall.args.includes('--confirm'), 'REA --run requires explicit --confirm');
  assert.equal(runCall.options.env.HERMES_BROWSER_INPUT_ROOT, runDir, 'REA input root must be the synthetic run dir');
  assert.equal(runCall.options.env.HERMES_BROWSER_OUTPUT_ROOT, runDir, 'REA output root must be the synthetic run dir');
  assert.ok(reportCall.args.includes(path.join(root, 'scripts', 'capture-rea-report.mjs')));
  assert.equal(reportCall.options.env.HERMES_BROWSER_INPUT_ROOT, runDir);
  assert.equal(reportCall.options.env.HERMES_BROWSER_OUTPUT_ROOT, runDir);
});
