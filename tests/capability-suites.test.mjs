import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CAPABILITY_SUITES, runCapabilitySuites } from '../scripts/capability-suites.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const summary = ({ tests = 2, pass = 2, fail = 0, cancelled = 0, skipped = 0, todo = 0, lines = [] } = {}) => ({
  status: 0,
  stderr: '',
  stdout: [
    ...lines,
    `ℹ tests ${tests}`,
    `ℹ pass ${pass}`,
    `ℹ fail ${fail}`,
    `ℹ cancelled ${cancelled}`,
    `ℹ skipped ${skipped}`,
    `ℹ todo ${todo}`,
  ].join('\n'),
});

test('CI-01 capability manifest names existing behavioral test files only', () => {
  assert.ok(CAPABILITY_SUITES.length > 0);
  for (const suite of CAPABILITY_SUITES) {
    assert.ok(suite.files.length > 0, suite.name);
    for (const file of suite.files) {
      assert.match(file, /^tests\/.*\.test\.mjs$/);
      assert.equal(existsSync(path.join(root, file)), true, `${suite.name}: ${file}`);
    }
  }
});

test('CI-01 capability runner executes every suite with a synthetic sanitized environment', () => {
  const calls = [];
  const result = runCapabilitySuites({
    root,
    env: {
      ...process.env,
      HERMES_BROWSER_STATE_DIR: '/canary/state',
      NODE_TEST_CONTEXT: 'parent-canary',
      HERMES_LIVE_E2E_COVERAGE_REPORT: '/canary/stale-report',
      HERMES_LIVE_E2E_RUN_ID: 'stale-run',
      CHROME_EXTRA_ARGS: '--canary',
      REA_CLI: '/canary/rea',
    },
    spawnImpl: (file, args, options) => {
      calls.push({ file, args, options });
      return summary();
    },
  });
  assert.equal(result.ok, true, result.failures.join(', '));
  assert.equal(calls.length, CAPABILITY_SUITES.length);
  assert.equal(result.totalTests, CAPABILITY_SUITES.length * 2);
  assert.equal(result.totalPassed, result.totalTests);
  for (const call of calls) {
    assert.equal(call.file, process.execPath);
    assert.ok(call.args.includes('--test'));
    assert.ok(call.args.includes('--test-name-pattern=.*'));
    assert.equal(call.options.env.HERMES_BROWSER_STATE_DIR, undefined);
    assert.equal(call.options.env.NODE_TEST_CONTEXT, undefined);
    assert.equal(call.options.env.HERMES_LIVE_E2E_COVERAGE_REPORT, undefined);
    assert.equal(call.options.env.HERMES_LIVE_E2E_RUN_ID, undefined);
    assert.equal(call.options.env.CHROME_EXTRA_ARGS, undefined);
    assert.equal(call.options.env.REA_CLI, undefined);
    assert.match(call.options.env.HOME, /hermes-capability-suites-/);
    assert.match(call.options.env.TMPDIR, /hermes-capability-suites-/);
  }
});

test('CI-01 capability runner rejects zero-test, failed, skipped, incomplete, and nonzero suites', () => {
  const cases = [
    ['zero-test', summary({ tests: 0, pass: 0 })],
    ['failed', summary({ tests: 2, pass: 1, fail: 1 })],
    ['skipped', summary({ tests: 2, pass: 1, skipped: 1 })],
    ['incomplete', { status: 0, stdout: 'ℹ tests 2\nℹ pass 2', stderr: '' }],
    ['nonzero', { ...summary(), status: 1 }],
  ];
  for (const [name, child] of cases) {
    const result = runCapabilitySuites({ root, spawnImpl: () => child });
    assert.equal(result.ok, false, name);
    assert.equal(result.failures.length, CAPABILITY_SUITES.length, name);
  }
});

test('CI-03 only explicit ratified Windows live skips are accounted on Windows', () => {
  const approved = summary({
    tests: 2,
    pass: 1,
    skipped: 1,
    lines: ['﹣ pipe control # WINDOWS_LIVE_UNSUPPORTED: remote-debugging-pipe'],
  });
  const windows = runCapabilitySuites({ root, platform: 'win32', spawnImpl: () => approved });
  assert.equal(windows.ok, true, windows.failures.join(', '));
  assert.equal(windows.totalApprovedSkips, CAPABILITY_SUITES.length);
  assert.equal(windows.totalUnapprovedSkips, 0);
  assert.equal(windows.totalPassed + windows.totalApprovedSkips, windows.totalTests);

  for (const [name, platform, child] of [
    ['ordinary Windows skip', 'win32', summary({ tests: 2, pass: 1, skipped: 1, lines: ['﹣ control # ordinary reason'] })],
    ['missing skip reason', 'win32', summary({ tests: 2, pass: 1, skipped: 1 })],
    ['approved marker on Linux', 'linux', approved],
  ]) {
    const result = runCapabilitySuites({ root, platform, spawnImpl: () => child });
    assert.equal(result.ok, false, name);
    assert.ok(result.totalUnapprovedSkips > 0, name);
  }
});
