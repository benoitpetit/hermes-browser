import { writeFileSync } from 'node:fs';
import { expectedTools, osGuiExceptionTools } from './expected-tools.mjs';

export const LIVE_COVERAGE_SCHEMA = 'hermes-browser-live-coverage/1';
export const RUNTIME_COVERAGE_SCHEMA = 'hermes-browser-tool-coverage-runtime/1';

/**
 * Record tool names and outcomes only. Arguments are deliberately never
 * retained: live fixtures can contain pairing tokens and other secret canaries.
 */
export function createCoverageRecorder({
  runId,
  reportPath,
  startedAt = new Date().toISOString(),
  maxInvocations = 10000,
} = {}) {
  if (typeof runId !== 'string' || !runId) throw new Error('A non-empty coverage runId is required.');
  if (typeof reportPath !== 'string' || !reportPath) throw new Error('A coverage reportPath is required.');
  if (!Number.isInteger(maxInvocations) || maxInvocations < 1) throw new Error('maxInvocations must be a positive integer.');
  const invocations = [];
  let overflow = false;

  return {
    start(name, args = {}) {
      const call = {
        sequence: invocations.length + 1,
        name: typeof name === 'string' && name ? name.slice(0, 128) : '<invalid>',
        dryRun: args?.dry_run === true,
        outcome: 'pending',
        settled: false,
      };
      if (invocations.length >= maxInvocations) {
        overflow = true;
      } else {
        invocations.push(call);
      }
      return call;
    },
    finish(call, { result = null, error = null } = {}) {
      if (!call || call.settled) return;
      call.settled = true;
      call.outcome = error || !result || typeof result !== 'object' || result.isError === true
        ? 'error'
        : call.dryRun ? 'dry-run' : 'success';
    },
    write(runOutcome) {
      const report = {
        schema: LIVE_COVERAGE_SCHEMA,
        runId,
        runOutcome,
        startedAt,
        finishedAt: new Date().toISOString(),
        overflow,
        invocations: invocations.map((entry) => ({ ...entry })),
      };
      writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
      return report;
    },
  };
}

/** Fail closed on stale, malformed, incomplete, or non-behavioral coverage. */
export function evaluateCoverageReport(report, {
  runId,
  expected = expectedTools,
  exceptionTools = osGuiExceptionTools,
} = {}) {
  const failures = [];
  const fail = (message) => failures.push(message);
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    return {
      schema: RUNTIME_COVERAGE_SCHEMA,
      ok: false,
      tools: expected.length,
      covered: 0,
      coveredTools: [],
      uncovered: [...expected],
      exceptions: [...exceptionTools],
      exceptionCount: exceptionTools.size,
      unknown: [],
      invocations: 0,
      failures: ['coverage report must be an object'],
    };
  }
  if (report.schema !== LIVE_COVERAGE_SCHEMA) fail(`unsupported coverage schema: ${String(report.schema)}`);
  if (typeof runId !== 'string' || !runId || report.runId !== runId) fail('coverage report runId is missing, stale, or mismatched');
  if (report.runOutcome !== 'completed') fail(`coverage runOutcome must be completed, received ${String(report.runOutcome)}`);
  if (report.overflow === true) fail('coverage invocation bound overflowed');
  const started = Date.parse(report.startedAt);
  const finished = Date.parse(report.finishedAt);
  if (!Number.isFinite(started) || !Number.isFinite(finished) || finished < started) fail('coverage report timestamps are invalid');

  const entries = Array.isArray(report.invocations) ? report.invocations : [];
  if (!Array.isArray(report.invocations)) fail('coverage invocations must be an array');
  if (entries.length === 0) fail('coverage report contains zero tool invocations');
  const sequences = new Set();
  const unknown = new Set();
  const successful = new Set();
  let successfulInvocations = 0;
  let dryRunInvocations = 0;
  let errorInvocations = 0;
  const exceptionInvocations = new Map([...exceptionTools].map((name) => [name, 0]));

  for (const [index, entry] of entries.entries()) {
    const label = `invocation ${index + 1}`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      fail(`${label} must be an object`);
      continue;
    }
    if (!Number.isInteger(entry.sequence) || entry.sequence < 1 || sequences.has(entry.sequence)) fail(`${label} has an invalid or duplicate sequence`);
    sequences.add(entry.sequence);
    if (typeof entry.name !== 'string' || !entry.name) fail(`${label} has no valid tool name`);
    if (typeof entry.dryRun !== 'boolean') fail(`${label} has no valid dryRun marker`);
    if (!['success', 'dry-run', 'error', 'pending'].includes(entry.outcome)) fail(`${label} has an invalid outcome`);
    if (entry.settled !== true || entry.outcome === 'pending') fail(`${label} did not settle before report writing`);
    if (entry.outcome === 'success' && entry.dryRun === true) fail(`${label} marks a dry-run as successful coverage`);
    if (entry.outcome === 'dry-run' && entry.dryRun !== true) fail(`${label} has an inconsistent dry-run outcome`);

    if (typeof entry.name === 'string' && !expected.includes(entry.name)) unknown.add(entry.name);
    if (exceptionInvocations.has(entry.name)) exceptionInvocations.set(entry.name, exceptionInvocations.get(entry.name) + 1);
    if (entry.outcome === 'success' && entry.dryRun === false && entry.settled === true) {
      successful.add(entry.name);
      successfulInvocations += 1;
    } else if (entry.outcome === 'dry-run') {
      dryRunInvocations += 1;
    } else if (entry.outcome === 'error' || entry.outcome === 'pending') {
      errorInvocations += 1;
    }
  }

  for (const name of unknown) fail(`unknown tool invoked: ${name}`);
  for (const [name, count] of exceptionInvocations) {
    if (count !== 0) fail(`OS-GUI exception ${name} must have zero invocations, received ${count}`);
  }
  const coveredTools = expected.filter((name) => successful.has(name));
  const uncovered = expected.filter((name) => !successful.has(name) && !exceptionTools.has(name));
  if (uncovered.length > 0) fail(`no successful non-dry-run invocation: ${uncovered.join(', ')}`);

  return {
    schema: RUNTIME_COVERAGE_SCHEMA,
    ok: failures.length === 0,
    tools: expected.length,
    covered: coveredTools.length,
    coveredTools,
    uncovered,
    exceptions: [...exceptionTools],
    exceptionCount: exceptionTools.size,
    unknown: [...unknown].sort(),
    invocations: entries.length,
    successfulInvocations,
    dryRunInvocations,
    errorInvocations,
    failures,
  };
}
