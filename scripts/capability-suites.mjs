import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const moduleRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Real behavioral suites only; no live-source or runtime-report parsing. */
export const CAPABILITY_SUITES = Object.freeze([
  {
    name: 'tabs and extension policy',
    files: ['tests/tab-policy.test.mjs', 'tests/extension-sec09-matrix.test.mjs', 'tests/extension-sec09-hardening.test.mjs', 'tests/extension-sec13-destructive.test.mjs'],
  },
  {
    name: 'capture and pinned REA',
    files: ['tests/capture-bounds.test.mjs', 'tests/capture-tools-policy.test.mjs', 'tests/rea-policy.test.mjs', 'tests/rea-tools.test.mjs'],
  },
  {
    name: 'workflow and transverse cancellation',
    files: ['tests/workflow-concurrency.test.mjs', 'tests/workflow-cancellation.test.mjs', 'tests/rel12-transverse.test.mjs'],
  },
  {
    name: 'recorder scheduler watcher and artifact bounds',
    files: ['tests/recorder-limits.test.mjs', 'tests/scheduler-lifecycle.test.mjs', 'tests/watch-lifecycle-integration.test.mjs', 'tests/artifact-registry-bounds-latch.test.mjs'],
  },
  {
    name: 'trace storage and visual policies',
    files: ['tests/main01-compatibility.test.mjs', 'tests/core-web-vitals.test.mjs', 'tests/runtime-trace-measure.test.mjs', 'tests/runtime-trace-alias.test.mjs', 'tests/runtime-trace-bounds-policy.test.mjs', 'tests/runtime-trace-deadlines-policy.test.mjs', 'tests/storage-kv-tools.test.mjs', 'tests/visual-diff-policy.test.mjs'],
  },
  {
    name: 'emulation cookies and isolated worlds',
    files: ['tests/emulation-presets.test.mjs', 'tests/extension-sec11-cookie.test.mjs', 'tests/extension-sec12-isolated.test.mjs'],
  },
  {
    name: 'setup pairing and bridge authentication',
    files: ['tests/setup-command.test.mjs', 'tests/setup-wizard.test.mjs', 'tests/bridge-auth.test.mjs'],
  },
  {
    name: 'headless launcher and Chrome probe',
    files: ['tests/launch-chrome.test.mjs', 'tests/chrome-launch-security.test.mjs', 'tests/ci-chrome.test.mjs', 'tests/chrome-sandbox.test.mjs'],
  },
  {
    name: 'state audit launcher and path security',
    files: [
      'tests/state-store-windows-acl.test.mjs',
      'tests/audit-log.test.mjs',
      'tests/launcher-security.test.mjs',
      'tests/windows-acl.test.mjs',
      'tests/output-write-policy.test.mjs',
      'tests/output-append-policy.test.mjs',
      'tests/output-directory-policy.test.mjs',
    ],
  },
  {
    name: 'portable tooling and release safety',
    files: [
      'tests/tool-executable.test.mjs',
      'tests/fake-bin.test.mjs',
      'tests/path-identity.test.mjs',
      'tests/platform-boundary.test.mjs',
      'tests/full-checkup.test.mjs',
      'tests/benchmark.test.mjs',
      'tests/perf-budget.test.mjs',
      'tests/doc-privacy.test.mjs',
      'tests/release-notes.test.mjs',
      'tests/build-release-workers.test.mjs',
      'tests/release-allowlists.test.mjs',
      'tests/sbom.test.mjs',
      'tests/ci03-isolation.test.mjs',
      'tests/zip-writer.test.mjs',
      'tests/verify-release-checksums.test.mjs',
      'tests/install-release-dependencies.test.mjs',
      'tests/install-release-sec13.test.mjs',
      'tests/sync-installed-plugin-sec13.test.mjs',
    ],
  },
].map((suite) => Object.freeze({ ...suite, files: Object.freeze([...suite.files]) })));

function metric(output, name) {
  const spec = new RegExp(`ℹ ${name} (\\d+)`).exec(output);
  if (spec) return Number(spec[1]);
  // Node's TAP reporter (used when stdout is not a TTY) uses `# name N`.
  const tap = new RegExp(`^# ${name} (\\d+)$`, 'm').exec(output);
  return tap ? Number(tap[1]) : null;
}

export const WINDOWS_LIVE_SKIP_PREFIX = 'WINDOWS_LIVE_UNSUPPORTED:';

export function runCapabilitySuites({
  root = moduleRoot,
  env = process.env,
  spawnImpl = spawnSync,
  timeoutMs = 120000,
  platform = process.platform,
} = {}) {
  const temporaryRoot = mkdtempSync(path.join(tmpdir(), 'hermes-capability-suites-'));
  const home = path.join(temporaryRoot, 'home');
  const temp = path.join(temporaryRoot, 'tmp');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(temp, { recursive: true, mode: 0o700 });
  const childEnv = {
    ...env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    TMPDIR: temp,
    TEMP: temp,
    TMP: temp,
  };
  for (const key of Object.keys(childEnv)) {
    if (key.startsWith('HERMES_BROWSER_') || key.startsWith('NODE_TEST_')) delete childEnv[key];
  }
  delete childEnv.CHROME_EXTRA_ARGS;
  delete childEnv.REA_CLI;
  delete childEnv.HERMES_LIVE_E2E_COVERAGE_REPORT;
  delete childEnv.HERMES_LIVE_E2E_RUN_ID;

  const suites = [];
  try {
    for (const suite of CAPABILITY_SUITES) {
      const args = [
        '--test',
        '--test-concurrency=1',
        '--test-name-pattern=.*',
        ...suite.files.map((file) => path.join(root, file)),
      ];
      let result;
      try {
        result = spawnImpl(process.execPath, args, {
          cwd: root,
          env: childEnv,
          encoding: 'utf8',
          timeout: timeoutMs,
          maxBuffer: 20 * 1024 * 1024,
        });
      } catch (error) {
        suites.push({ name: suite.name, files: [...suite.files], ok: false, tests: 0, passed: 0, detail: String(error) });
        continue;
      }
      const output = `${result?.stdout ?? ''}\n${result?.stderr ?? ''}${result?.error ? `\n${result.error}` : ''}`;
      const counts = Object.fromEntries(['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo'].map((name) => [name, metric(output, name)]));
      const complete = Object.values(counts).every((value) => Number.isInteger(value));
      const skipReasons = [...new Set([
        ...output.matchAll(/^# .*#\s+SKIP\s+(.+)$/gm),
        ...output.matchAll(/^﹣\s+.*#\s+(.+)$/gm),
      ])].map((match) => match[1].trim());
      const skipEvidenceComplete = counts.skipped === 0 || skipReasons.length === counts.skipped;
      const approvedSkipReasons = skipReasons.filter((reason) => (
        (platform === 'win32' && reason.startsWith(WINDOWS_LIVE_SKIP_PREFIX))
        || (platform === 'darwin' && (
          reason.startsWith('synthetic fake-broker')
          || reason.startsWith('synthetic Windows ACL')
        ))
      ));
      const approvedSkips = counts.skipped > 0 && skipEvidenceComplete ? approvedSkipReasons.length : 0;
      const unapprovedSkips = Math.max(0, (counts.skipped ?? 0) - approvedSkips);
      const ok = result?.status === 0 && !result?.error && complete && skipEvidenceComplete
        && counts.tests > 0 && counts.pass + approvedSkips === counts.tests
        && counts.fail === 0 && counts.cancelled === 0 && unapprovedSkips === 0 && counts.todo === 0;
      suites.push({
        name: suite.name,
        files: [...suite.files],
        ok,
        ...counts,
        approvedSkips,
        unapprovedSkips,
        detail: ok
          ? `${counts.pass}/${counts.tests} behavioral tests passed${approvedSkips ? `; ${approvedSkips} ratified Windows-live skip(s)` : ''}`
          : output.slice(-5000),
      });
    }
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }

  const failures = suites.filter((suite) => !suite.ok).map((suite) => suite.name);
  return {
    schema: 'hermes-browser-capability-suites/1',
    ok: failures.length === 0 && suites.length === CAPABILITY_SUITES.length,
    suites,
    totalTests: suites.reduce((total, suite) => total + (suite.tests ?? 0), 0),
    totalPassed: suites.reduce((total, suite) => total + (suite.pass ?? 0), 0),
    totalApprovedSkips: suites.reduce((total, suite) => total + (suite.approvedSkips ?? 0), 0),
    totalUnapprovedSkips: suites.reduce((total, suite) => total + (suite.unapprovedSkips ?? 0), 0),
    failures,
  };
}
