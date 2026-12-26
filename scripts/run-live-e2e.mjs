import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateCoverageReport } from './live-coverage.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function defaultRunChild({ args, env }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, 'scripts/live-e2e.mjs'), ...args], {
      cwd: root,
      env,
      stdio: 'inherit',
    });
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve(signal ? 1 : code ?? 1));
  });
}

/**
 * Run live E2E once and consume only the fresh report produced by that child.
 * This wrapper is intentionally absent from npm test and capability-check.
 */
export async function runLiveE2E({
  args = [],
  env = process.env,
  runChildImpl = defaultRunChild,
  logger = console,
} = {}) {
  const reportDir = await mkdtemp(path.join(tmpdir(), 'hermes-live-coverage-runner-'));
  const reportPath = path.join(reportDir, 'coverage.json');
  const runId = randomUUID();
  try {
    const childEnv = {
      ...env,
      HERMES_LIVE_E2E_COVERAGE_REPORT: reportPath,
      HERMES_LIVE_E2E_RUN_ID: runId,
    };
    let status;
    try {
      status = await runChildImpl({ args, env: childEnv, runId, reportPath, root });
    } catch (error) {
      logger.error(`Live E2E runner failed: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
    if (status !== 0) {
      logger.error(`Live E2E failed with status ${status}; runtime coverage did not pass.`);
      return Number.isInteger(status) && status > 0 ? status : 1;
    }

    let report;
    try {
      report = JSON.parse(await readFile(reportPath, 'utf8'));
    } catch (error) {
      logger.error(`Live E2E produced no readable fresh coverage report: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
    const evaluation = evaluateCoverageReport(report, { runId });
    logger.log(`Runtime tool coverage: ${evaluation.covered}/${evaluation.tools} successful non-dry-run tools; ${evaluation.exceptionCount} zero-invocation OS-GUI exception(s); ${evaluation.invocations} total calls (${evaluation.successfulInvocations} success, ${evaluation.dryRunInvocations} dry-run, ${evaluation.errorInvocations} error).`);
    for (const failure of evaluation.failures) logger.error(`FAIL runtime coverage: ${failure}`);
    logger.log(`Runtime coverage result: ${evaluation.ok ? 'PASS' : 'FAIL'}`);
    return evaluation.ok ? 0 : 1;
  } finally {
    await rm(reportDir, { recursive: true, force: true });
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invokedPath && invokedPath === fileURLToPath(import.meta.url)) {
  process.exitCode = await runLiveE2E({ args: process.argv.slice(2) });
}
