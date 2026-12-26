import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';

import {
  BENCHMARK_SCHEMA,
  DEFAULT_MEASURED_RUNS,
  DEFAULT_WARMUP_RUNS,
  createRealScenarios,
  runBenchmark,
} from '../scripts/benchmark.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

// MAIN-01: the old wall-clock micro-budget pass/fail assertions (registry < 500ms,
// 20k redactions < 2000ms, schema export < 1500ms) are REPLACED by repeatable
// measurements: exactly one warmup plus ten measured runs per scenario, with
// min/median/p95/max wall time reported as DIAGNOSTIC ONLY. No numeric
// wall-clock threshold is asserted anywhere in this file; any future threshold
// needs separate ratification (see docs/benchmarks.md).

test('performance benchmark: registry construction, redaction and schema export measured repeatably (diagnostic only)', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-perf-budget-' });
  const scenarios = createRealScenarios({
    homeDirectory: iso.homeDirectory,
    stateDir: iso.stateDir,
    auditDir: iso.auditDir,
    tokenPath: iso.tokenFile,
    env: iso.env,
  });
  assert.deepEqual(
    scenarios.map((scenario) => scenario.name),
    ['registry-construction', 'redaction', 'schema-export'],
  );

  const report = await runBenchmark(scenarios, { env: iso.env });

  assert.equal(report.schema, BENCHMARK_SCHEMA);
  assert.equal(report.schema, 'hermes-browser-benchmark/1');
  assert.equal(report.methodology.warmupRuns, DEFAULT_WARMUP_RUNS);
  assert.equal(report.methodology.measuredRuns, DEFAULT_MEASURED_RUNS);
  assert.equal(report.methodology.wallClockStatus, 'diagnostic-only');
  assert.equal(report.metadata.node, process.version);
  assert.equal(report.metadata.platform, process.platform);

  for (const scenario of report.scenarios) {
    // Exactly one warmup plus ten measured runs per scenario.
    assert.equal(scenario.warmupRuns, 1, `${scenario.name} warmup count`);
    assert.equal(scenario.measuredRuns, 10, `${scenario.name} measured run count`);
    assert.equal(scenario.samplesMs.length, 10, `${scenario.name} sample count`);
    assert.ok(
      scenario.samplesMs.every((sample) => Number.isFinite(sample) && sample >= 0),
      `${scenario.name} samples must be real finite measurements`,
    );
    // Correctness was validated on the warmup and every measured run.
    assert.equal(scenario.validationsPassed, 11, `${scenario.name} validation count`);

    // min/median/p95/max wall time: diagnostic only, NO numeric threshold.
    const { count, min, median, p95, max } = scenario.wallTimeMs;
    assert.equal(count, 10);
    for (const value of [min, median, p95, max]) assert.ok(Number.isFinite(value));
    assert.ok(min <= median && median <= p95 && p95 <= max, `${scenario.name} summary ordering`);
    t.diagnostic(
      `${scenario.name}: wall ms min=${min.toFixed(3)} median=${median.toFixed(3)} `
      + `p95=${p95.toFixed(3)} max=${max.toFixed(3)} (diagnostic only, no threshold)`,
    );

    // Resource usage is reported before/after, never asserted against a limit.
    assert.ok(scenario.resources.before.rssBytes > 0);
    assert.ok(scenario.resources.after.rssBytes > 0);
    assert.ok(Number.isFinite(scenario.resources.rssDeltaBytes));
    assert.ok(Number.isFinite(scenario.resources.activeResourceDelta));
    assert.equal(typeof scenario.eventLoopDelayMs.count, 'number');
    t.diagnostic(
      `${scenario.name}: rssDelta=${scenario.resources.rssDeltaBytes} bytes, `
      + `activeResourceDelta=${scenario.resources.activeResourceDelta}, `
      + `eventLoopDelay count=${scenario.eventLoopDelayMs.count} (diagnostic only)`,
    );
  }

  // Correctness: the 107-tool registry and schema validity were enforced by the
  // scenario validation hooks on all 11 invocations of each scenario above.
  // Spot-check the real artifacts directly as well.
  const registry = scenarios.find((scenario) => scenario.name === 'registry-construction');
  const lockFile = path.join(iso.stateDir, 'state.lock');
  const tools = await registry.run();
  try {
    assert.equal(tools.size, 107);
    assert.equal(tools.size, expectedTools.length);
    for (const name of expectedTools) assert.ok(tools.get(name), `registry is missing ${name}`);
    assert.equal(existsSync(lockFile), true, 'state writer lock must be held while the registry is alive');
  } finally {
    await registry.afterRun(tools);
  }
  // Actual cleanup: disposal released the state writer lock (deterministic
  // behavioral assertion, not a timing limit).
  assert.equal(existsSync(lockFile), false, 'dispose must release the state writer lock');

  const schema = scenarios.find((scenario) => scenario.name === 'schema-export');
  const doc = await schema.run();
  assert.equal(doc.tool_count, 107);
  assert.equal(doc.tools.length, 107);
  assert.deepEqual(doc.tools.map((tool) => tool.name), expectedTools);
  assert.ok(doc.tools.every((tool) => tool.inputSchema && tool.inputSchema.type === 'object'));

  const redaction = scenarios.find((scenario) => scenario.name === 'redaction');
  const output = await redaction.run();
  assert.ok(output.includes('REDACTED'), `expected a redaction marker in ${output}`);
  assert.ok(!output.includes('abc'), `secret value leaked in ${output}`);
});
