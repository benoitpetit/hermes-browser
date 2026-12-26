import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expectedTools, osGuiExceptionTools } from '../scripts/expected-tools.mjs';
import {
  createCoverageRecorder,
  evaluateCoverageReport,
  LIVE_COVERAGE_SCHEMA,
} from '../scripts/live-coverage.mjs';
import { runLiveE2E } from '../scripts/run-live-e2e.mjs';
import { testPosix } from './platform-boundary.mjs';

const silent = { log() {}, error() {} };

function successfulEntries() {
  return expectedTools
    .filter((name) => !osGuiExceptionTools.has(name))
    .map((name, index) => ({ sequence: index + 1, name, dryRun: false, outcome: 'success', settled: true }));
}

function completedReport(runId = 'synthetic-run') {
  return {
    schema: LIVE_COVERAGE_SCHEMA,
    runId,
    runOutcome: 'completed',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:01.000Z',
    overflow: false,
    invocations: successfulEntries(),
  };
}

async function tempDirectory(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'hermes-live-coverage-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('CI-01 recorder separates success, dry-run, and errors without retaining arguments', async (t) => {
  const dir = await tempDirectory(t);
  const reportPath = path.join(dir, 'coverage.json');
  const recorder = createCoverageRecorder({ runId: 'recorder-run', reportPath, startedAt: '2026-01-01T00:00:00.000Z' });
  const success = recorder.start('browser_status', { secret: 'success-canary' });
  recorder.finish(success, { result: { content: [] } });
  const dry = recorder.start('browser_tabs', { dry_run: true, secret: 'dry-canary' });
  recorder.finish(dry, { result: { content: [] } });
  const toolError = recorder.start('browser_click', { secret: 'error-canary' });
  recorder.finish(toolError, { result: { isError: true, content: [{ text: 'error-canary' }] } });
  const transportError = recorder.start('browser_fill', { secret: 'transport-canary' });
  recorder.finish(transportError, { error: new Error('transport-canary') });
  const report = recorder.write('completed');

  assert.deepEqual(report.invocations.map((entry) => entry.outcome), ['success', 'dry-run', 'error', 'error']);
  assert.ok(report.invocations.every((entry) => entry.settled === true));
  const serialized = await readFile(reportPath, 'utf8');
  for (const canary of ['success-canary', 'dry-canary', 'error-canary', 'transport-canary', 'secret']) {
    assert.equal(serialized.includes(canary), false, `report leaked ${canary}`);
  }
});

testPosix('CI-01 coverage report writer enforces private 0600 mode', async (t) => {
  const dir = await tempDirectory(t);
  const reportPath = path.join(dir, 'coverage.json');
  const recorder = createCoverageRecorder({ runId: 'mode-run', reportPath, startedAt: '2026-01-01T00:00:00.000Z' });
  recorder.write('completed');
  assert.equal((await stat(reportPath)).mode & 0o777, 0o600);
});

test('CI-01 evaluator accepts complete successful coverage with only the zero-call GUI exception', () => {
  const result = evaluateCoverageReport(completedReport(), { runId: 'synthetic-run' });
  assert.equal(result.ok, true, result.failures.join('\n'));
  assert.equal(result.covered, expectedTools.length - 1);
  assert.deepEqual(result.uncovered, []);
  assert.deepEqual(result.exceptions, ['browser_downloads_show']);
  assert.deepEqual(result.unknown, []);
});

test('CI-01 evaluator excludes dry-run-only and error-only calls from successful coverage', () => {
  for (const outcome of ['dry-run', 'error']) {
    const report = completedReport();
    report.invocations[0] = { ...report.invocations[0], outcome, dryRun: outcome === 'dry-run' };
    const result = evaluateCoverageReport(report, { runId: 'synthetic-run' });
    assert.equal(result.ok, false);
    assert.ok(result.uncovered.includes(report.invocations[0].name));
    assert.ok(result.failures.some((failure) => /no successful non-dry-run invocation/.test(failure)));
  }
});

test('CI-01 evaluator rejects unknown tools and any OS-GUI exception invocation', () => {
  const unknown = completedReport();
  unknown.invocations.push({ sequence: 1000, name: 'browser_unknown', dryRun: false, outcome: 'success', settled: true });
  const unknownResult = evaluateCoverageReport(unknown, { runId: 'synthetic-run' });
  assert.equal(unknownResult.ok, false);
  assert.deepEqual(unknownResult.unknown, ['browser_unknown']);

  const gui = completedReport();
  gui.invocations.push({ sequence: 1000, name: 'browser_downloads_show', dryRun: false, outcome: 'success', settled: true });
  const guiResult = evaluateCoverageReport(gui, { runId: 'synthetic-run' });
  assert.equal(guiResult.ok, false);
  assert.ok(guiResult.failures.some((failure) => /zero invocations/.test(failure)));
});

test('CI-01 evaluator fails closed on stale, non-completed, zero-call, unsettled, and overflowing reports', () => {
  const cases = [
    ['stale', (report) => { report.runId = 'older-run'; }, /runId/],
    ['non-completed', (report) => { report.runOutcome = 'failed'; }, /runOutcome/],
    ['zero-call', (report) => { report.invocations = []; }, /zero tool invocations/],
    ['unsettled', (report) => { report.invocations[0].outcome = 'pending'; report.invocations[0].settled = false; }, /did not settle/],
    ['overflow', (report) => { report.overflow = true; }, /overflowed/],
    ['timestamps', (report) => { report.finishedAt = '2025-01-01T00:00:00.000Z'; }, /timestamps/],
  ];
  for (const [name, mutate, expected] of cases) {
    const report = completedReport();
    mutate(report);
    const result = evaluateCoverageReport(report, { runId: 'synthetic-run' });
    assert.equal(result.ok, false, name);
    assert.ok(result.failures.some((failure) => expected.test(failure)), `${name}: ${result.failures.join('\n')}`);
  }
});

test('CI-01 live wrapper consumes a fresh completed report after a zero-status child', async () => {
  const logs = [];
  const logger = { log: (line) => logs.push(line), error: (line) => logs.push(line) };
  const status = await runLiveE2E({
    args: ['--headless'],
    logger,
    runChildImpl: async ({ args, env, runId, reportPath }) => {
      assert.deepEqual(args, ['--headless']);
      assert.equal(env.HERMES_LIVE_E2E_RUN_ID, runId);
      assert.equal(env.HERMES_LIVE_E2E_COVERAGE_REPORT, reportPath);
      await writeFile(reportPath, JSON.stringify(completedReport(runId)));
      return 0;
    },
  });
  assert.equal(status, 0, logs.join('\n'));
  assert.ok(logs.some((line) => /Runtime coverage result: PASS/.test(line)));
});

test('CI-01 live wrapper rejects missing, unparseable, stale, non-completed, and zero-call reports', async () => {
  const cases = ['missing', 'unparseable', 'stale', 'non-completed', 'zero-call'];
  for (const kind of cases) {
    const status = await runLiveE2E({
      logger: silent,
      runChildImpl: async ({ runId, reportPath }) => {
        if (kind === 'missing') return 0;
        if (kind === 'unparseable') {
          await writeFile(reportPath, '{not-json');
          return 0;
        }
        const report = completedReport(runId);
        if (kind === 'stale') report.runId = 'stale-run';
        if (kind === 'non-completed') report.runOutcome = 'watchdog';
        if (kind === 'zero-call') report.invocations = [];
        await writeFile(reportPath, JSON.stringify(report));
        return 0;
      },
    });
    assert.equal(status, 1, kind);
  }
});

test('CI-01 live wrapper preserves a child failure and never turns it into coverage green', async () => {
  const status = await runLiveE2E({ logger: silent, runChildImpl: async () => 17 });
  assert.equal(status, 17);
});
