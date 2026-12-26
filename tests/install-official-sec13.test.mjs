import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { registerIsolation } from './test-isolation.mjs';
import { SEC13_VERSION, makeFakeBin } from './sec13-synthetic.mjs';
import { evaluateScannerReport } from '../scripts/install-official.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const installer = path.join(root, 'scripts/install-official.mjs');

async function fixture(t) {
  const iso = registerIsolation(t, { prefix: 'sec13-official-' });
  const bin = path.join(iso.root, 'bin');
  await makeFakeBin(bin);
  const pluginRoot = path.join(iso.homeDirectory, '.hermes/plugins/hermes-browser');
  const backupDir = path.join(iso.root, 'backups');
  await mkdir(path.join(pluginRoot, 'server'), { recursive: true });
  await writeFile(path.join(pluginRoot, 'package.json'), `${JSON.stringify({ name: 'hermes-browser', version: SEC13_VERSION })}\n`);
  await writeFile(path.join(pluginRoot, 'plugin.json'), `${JSON.stringify({ name: 'hermes-browser', version: SEC13_VERSION })}\n`);
  await writeFile(path.join(pluginRoot, 'server/standalone.cjs'), '// synthetic installed bundle\n');
  const log = path.join(iso.root, 'hermes.log');
  const run = (report, args = ['--apply', '--force']) => {
    const result = spawnSync(process.execPath, [installer, ...args], {
      cwd: root,
      env: iso.spawnEnv({
        PATH: bin,
        HERMES_BROWSER_PLUGIN_ROOT: pluginRoot,
        HERMES_BROWSER_BACKUP_DIR: backupDir,
        FAKE_HERMES_LOG: log,
        FAKE_SCAN_REPORT: typeof report === 'string' ? report : JSON.stringify(report),
      }),
      encoding: 'utf8',
      timeout: 20000,
    });
    return {
      status: result.status ?? 1,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? (result.error ? String(result.error) : ''),
    };
  };
  const calls = async () => existsSync(log) ? (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean) : [];
  return { iso, pluginRoot, backupDir, log, run, calls };
}

const securityReport = (detail) => ({
  ok: false,
  checks: [{ name: 'security scan', ok: false, detail }],
});

test('SEC-13 unreviewed scanner identity blocks even when the caller supplies --force', async (t) => {
  const f = await fixture(t);
  const result = f.run(securityReport('dangerous: execute_command (scripts/install-official.mjs:1)'));
  assert.equal(result.status, 2, `${result.stdout}\n${result.stderr}`);
  assert.deepEqual(await f.calls(), ['plugins validate . --json']);
  assert.equal(existsSync(f.backupDir), false, 'backup/write occurred before scanner acceptance');
  assert.match(`${result.stdout}\n${result.stderr}`, /unreviewed|blocked|scanner/i);
});

test('SEC-13 reviewed finding identity survives workflow line movement and gates force', async (t) => {
  const f = await fixture(t);
  const moved = securityReport('dangerous: read_secrets_file (vendor/axe-core.min.js:999), setuid_setgid (.github/workflows/test.yml:1)');
  const result = f.run(moved);
  assert.equal(result.status, 1, `synthetic install should be reached and then stopped:\n${result.stdout}\n${result.stderr}`);
  const calls = await f.calls();
  assert.equal(calls.length, 2, calls.join('\n'));
  assert.equal(calls[0], 'plugins validate . --json');
  assert.match(calls[1], /^plugins install /);
  assert.match(calls[1], /--force/, 'only the exactly reviewed findings may activate the gated force path');
});

test('SEC-13 known scanner basename aliases resolve only to the canonical reviewed sources', async (t) => {
  const f = await fixture(t);
  const aliases = securityReport('dangerous: read_secrets_file (axe-core.min.js:777), setuid_setgid (test.yml:2)');
  const result = f.run(aliases);
  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
  const calls = await f.calls();
  assert.equal(calls.length, 2, calls.join('\n'));
  assert.equal(calls[0], 'plugins validate . --json');
  assert.match(calls[1], /--force/);
});

test('SEC-13 same rule at a different path is a different unreviewed identity', async (t) => {
  const f = await fixture(t);
  const result = f.run(securityReport('dangerous: read_secrets_file (vendor/axe-core.evil.js:12)'));
  assert.equal(result.status, 2, `${result.stdout}\n${result.stderr}`);
  assert.deepEqual(await f.calls(), ['plugins validate . --json']);
});

test('SEC-13 caller --force is not honored when the scanner is clean', async (t) => {
  const f = await fixture(t);
  const result = f.run({ ok: true, checks: [{ name: 'security scan', ok: true, detail: '' }] });
  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
  const calls = await f.calls();
  assert.equal(calls.length, 2, calls.join('\n'));
  assert.equal(calls[0], 'plugins validate . --json');
  assert.doesNotMatch(calls[1], /--force/);
});

test('SEC-13 malformed scanner output fails closed before installation', async (t) => {
  const f = await fixture(t);
  const result = f.run('this is not a scanner report');
  assert.equal(result.status, 2, `${result.stdout}\n${result.stderr}`);
  assert.deepEqual(await f.calls(), ['plugins validate . --json']);
  assert.equal(existsSync(f.backupDir), false);
});

test('SEC-13 scanner path aliases cannot reassign a reviewed identity to an ambiguous source file', async (t) => {
  const iso = registerIsolation(t, { prefix: 'sec13-scanner-alias-' });
  const report = securityReport('dangerous: read_secrets_file (axe-core.min.js:12), setuid_setgid (test.yml:56)');
  const ambiguous = path.join(iso.root, 'ambiguous');
  await mkdir(path.join(ambiguous, 'vendor'), { recursive: true });
  await mkdir(path.join(ambiguous, '.github/workflows'), { recursive: true });
  await writeFile(path.join(ambiguous, 'axe-core.min.js'), '// different root file\n');
  await writeFile(path.join(ambiguous, 'test.yml'), '# different root workflow\n');
  await writeFile(path.join(ambiguous, 'vendor/axe-core.min.js'), '// reviewed vendor file\n');
  await writeFile(path.join(ambiguous, '.github/workflows/test.yml'), '# reviewed workflow\n');
  const blocked = evaluateScannerReport(report, { sourceRoot: ambiguous, forceRequested: true });
  assert.equal(blocked.allowInstall, false, 'an alias that names a real different file must not inherit review');
  assert.equal(blocked.useForce, false);

  const unambiguous = path.join(iso.root, 'unambiguous');
  await mkdir(path.join(unambiguous, 'vendor'), { recursive: true });
  await mkdir(path.join(unambiguous, '.github/workflows'), { recursive: true });
  await writeFile(path.join(unambiguous, 'vendor/axe-core.min.js'), '// reviewed vendor file\n');
  await writeFile(path.join(unambiguous, '.github/workflows/test.yml'), '# reviewed workflow\n');
  const allowed = evaluateScannerReport(report, { sourceRoot: unambiguous, forceRequested: true });
  assert.equal(allowed.allowInstall, true);
  assert.equal(allowed.useForce, true);
});

test('SEC-13 structured identities ignore lines but reject duplicates and severity changes', () => {
  const finding = (line, severity = 'dangerous') => ({
    ok: false,
    checks: [{
      name: 'security scan',
      ok: false,
      findings: [
        { ruleId: 'setuid_setgid', path: '.github/workflows/test.yml', severity, line },
      ],
    }],
  });
  assert.equal(evaluateScannerReport(finding(1)).allowInstall, true);
  assert.equal(evaluateScannerReport(finding(1)).useForce, true, 'the reviewed set itself is the documented force gate');
  assert.equal(evaluateScannerReport(finding(999)).allowInstall, true);
  assert.equal(evaluateScannerReport(finding(56, 'warning')).allowInstall, false);
  const duplicate = finding(56);
  duplicate.checks[0].findings.push({ ruleId: 'setuid_setgid', path: '.github/workflows/test.yml', severity: 'dangerous', line: 999 });
  assert.equal(evaluateScannerReport(duplicate).allowInstall, false, 'duplicate occurrences must not collapse into one reviewed identity');
});
