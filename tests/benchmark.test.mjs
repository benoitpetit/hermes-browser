import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';

import {
  BENCHMARK_SCHEMA,
  DEFAULT_MEASURED_RUNS,
  DEFAULT_REDACTION_ITERATIONS,
  DEFAULT_WARMUP_RUNS,
  collectMetadata,
  createRealScenarios,
  detectCi,
  measureScenario,
  percentile,
  runBenchmark,
  snapshotResources,
  summarize,
} from '../scripts/benchmark.mjs';
import { CONTRACT_VERSION } from '../scripts/export-schemas.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function assertClose(actual, expected, label) {
  assert.ok(
    Math.abs(actual - expected) < 1e-9,
    `${label}: expected ${expected}, got ${actual}`,
  );
}

function realScenarios(iso) {
  return createRealScenarios({
    homeDirectory: iso.homeDirectory,
    stateDir: iso.stateDir,
    auditDir: iso.auditDir,
    tokenPath: iso.tokenFile,
    env: iso.env,
  });
}

test('benchmark statistics: summarize reports count/min/median/p95/max for known inputs', () => {
  const summary = summarize([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual(Object.keys(summary).sort(), ['count', 'max', 'median', 'min', 'p95']);
  assert.equal(summary.count, 10);
  assert.equal(summary.min, 1);
  assert.equal(summary.max, 10);
  assertClose(summary.median, 5.5, 'median of 1..10');
  assertClose(summary.p95, 9.55, 'p95 of 1..10');

  assert.deepEqual(summarize([42]), { count: 1, min: 42, median: 42, p95: 42, max: 42 });

  // Unsorted input is sorted internally and the caller's array is not mutated.
  const input = [5, 1, 3];
  const unsorted = summarize(input);
  assert.deepEqual(input, [5, 1, 3]);
  assert.equal(unsorted.count, 3);
  assert.equal(unsorted.min, 1);
  assert.equal(unsorted.max, 5);
  assertClose(unsorted.median, 3, 'median of [1,3,5]');
  assertClose(unsorted.p95, 4.8, 'p95 of [1,3,5]');
});

test('benchmark statistics: percentile uses documented linear interpolation on sorted samples', () => {
  assert.equal(percentile([1, 2, 3, 4, 5], 0), 1);
  assert.equal(percentile([1, 2, 3, 4, 5], 1), 5);
  assert.equal(percentile([1, 2, 3, 4, 5], 0.5), 3);
  assert.equal(percentile([10, 20], 0.5), 15);
  assertClose(percentile([10, 20], 0.95), 19.5, 'p95 of [10,20]');

  assert.throws(() => percentile([], 0.5), /at least one/);
  assert.throws(() => percentile([1, 2], 1.5), /within \[0, 1\]/);
  assert.throws(() => percentile([1, 2], -0.1), /within \[0, 1\]/);
  assert.throws(() => percentile([2, 1], 0.5), /sorted/);
  assert.throws(() => summarize([]), /at least one/);
  assert.throws(() => summarize([1, Number.NaN]), /finite/);
  assert.throws(() => summarize([1, Number.POSITIVE_INFINITY]), /finite/);
  assert.throws(() => summarize('not-an-array'), /at least one|array/i);
});

test('benchmark methodology: exactly one warmup plus ten measured runs per scenario', async () => {
  assert.equal(BENCHMARK_SCHEMA, 'hermes-browser-benchmark/1');
  assert.equal(DEFAULT_WARMUP_RUNS, 1);
  assert.equal(DEFAULT_MEASURED_RUNS, 10);
  assert.ok(Number.isInteger(DEFAULT_REDACTION_ITERATIONS) && DEFAULT_REDACTION_ITERATIONS > 0);

  let runCalls = 0;
  let validateCalls = 0;
  let afterRunCalls = 0;
  const result = await measureScenario({
    name: 'counting',
    run: () => {
      runCalls += 1;
      return 'value';
    },
    validate: () => {
      validateCalls += 1;
    },
    afterRun: () => {
      afterRunCalls += 1;
    },
  });
  assert.equal(runCalls, 11, 'one warmup + ten measured runs must invoke run exactly 11 times');
  assert.equal(validateCalls, 11, 'validate must run on the warmup and every measured run');
  assert.equal(afterRunCalls, 11, 'afterRun must run on the warmup and every measured run');
  assert.equal(result.warmupRuns, 1);
  assert.equal(result.measuredRuns, 10);
  assert.equal(result.validationsPassed, 11);
  assert.equal(result.samplesMs.length, 10, 'only measured runs are sampled');
  assert.equal(result.wallTimeMs.count, 10);
  assert.deepEqual(
    Object.keys(result).sort(),
    ['eventLoopDelayMs', 'measuredRuns', 'name', 'resources', 'samplesMs', 'validationsPassed', 'wallTimeMs', 'warmupRuns'],
  );

  const bare = await measureScenario({ name: 'bare', run: () => {} });
  assert.equal(bare.validationsPassed, 0, 'no validate hook means no validations');
  assert.equal(bare.samplesMs.length, 10);
});

test('benchmark timing: warmup, validation and cleanup stay outside the measured samples', async () => {
  let clock = 0;
  const now = () => clock;
  let calls = 0;
  const result = await measureScenario({
    name: 'fake-clock',
    run: () => {
      calls += 1;
      // The warmup call costs 100ms; every measured run costs exactly 5ms.
      clock += calls === 1 ? 100 : 5;
    },
    validate: () => {
      clock += 1000;
    },
    afterRun: () => {
      clock += 1000;
    },
  }, { now });
  assert.deepEqual(result.samplesMs, [5, 5, 5, 5, 5, 5, 5, 5, 5, 5]);
  assert.equal(result.wallTimeMs.count, 10);
  assert.equal(result.wallTimeMs.min, 5);
  assert.equal(result.wallTimeMs.max, 5);
  assertClose(result.wallTimeMs.median, 5, 'median');
  assertClose(result.wallTimeMs.p95, 5, 'p95');
});

test('benchmark API: invalid scenarios and failing runs are rejected', async () => {
  await assert.rejects(measureScenario({ name: '', run: () => {} }), /name/);
  await assert.rejects(measureScenario({ name: 'missing-run' }), /run/);
  await assert.rejects(
    measureScenario({
      name: 'boom',
      run: () => {
        throw new Error('boom');
      },
    }),
    /boom/,
  );
  await assert.rejects(
    measureScenario({
      name: 'invalid-artifact',
      run: () => 'bad',
      validate: () => {
        throw new Error('artifact invalid');
      },
    }),
    /artifact invalid/,
  );
  await assert.rejects(runBenchmark([], {}), /non-empty/);
});

test('benchmark metadata: reports Node/platform/CPU/CI without copying environment values', () => {
  const canary = 'canary-secret-value-9f8e7d6c';
  const metadata = collectMetadata({
    ...process.env,
    CI: 'true',
    GITHUB_ACTIONS: 'true',
    HERMES_BROWSER_STATE_KEY: canary,
    HERMES_BROWSER_TOKEN: canary,
    BENCHMARK_CANARY: canary,
  });
  assert.deepEqual(Object.keys(metadata).sort(), ['arch', 'ci', 'cpu', 'node', 'platform']);
  assert.equal(metadata.node, process.version);
  assert.equal(metadata.platform, process.platform);
  assert.equal(metadata.arch, process.arch);
  assert.deepEqual(Object.keys(metadata.cpu).sort(), ['count', 'model']);
  assert.equal(typeof metadata.cpu.model, 'string');
  assert.ok(metadata.cpu.count > 0);
  assert.deepEqual(metadata.ci, { isCI: true, provider: 'github-actions' });
  assert.ok(
    !JSON.stringify(metadata).includes(canary),
    'metadata must not copy sensitive environment values',
  );
});

test('benchmark metadata: CI detection reads only well-known flag names, never values', () => {
  assert.deepEqual(detectCi({}), { isCI: false, provider: null });
  assert.deepEqual(detectCi({ CI: 'false' }), { isCI: false, provider: null });
  assert.deepEqual(detectCi({ CI: '' }), { isCI: false, provider: null });
  assert.deepEqual(detectCi({ CI: '1' }), { isCI: true, provider: 'generic' });
  assert.deepEqual(detectCi({ GITLAB_CI: '1' }), { isCI: true, provider: 'gitlab-ci' });
  assert.deepEqual(
    detectCi({ CI: 'true', GITHUB_ACTIONS: 'true' }),
    { isCI: true, provider: 'github-actions' },
  );
  assert.deepEqual(
    detectCi({ GITHUB_ACTIONS: 'secret-run-id-123' }),
    { isCI: true, provider: 'github-actions' },
    'only the flag name is reported, never its value',
  );
});

test('benchmark resources: snapshot reports RSS bytes and active resource counts', () => {
  const snapshot = snapshotResources();
  assert.deepEqual(Object.keys(snapshot).sort(), ['activeResourceCount', 'activeResources', 'rssBytes']);
  assert.ok(Number.isFinite(snapshot.rssBytes) && snapshot.rssBytes > 0);
  assert.ok(Number.isInteger(snapshot.activeResourceCount) && snapshot.activeResourceCount >= 0);
  const total = Object.values(snapshot.activeResources).reduce((sum, count) => sum + count, 0);
  assert.equal(total, snapshot.activeResourceCount);
  for (const count of Object.values(snapshot.activeResources)) {
    assert.ok(Number.isInteger(count) && count > 0);
  }
});

test('benchmark report: runBenchmark emits the documented hermes-browser-benchmark/1 JSON shape', async () => {
  const report = await runBenchmark([
    { name: 'alpha', run: () => 'a', validate: () => {}, afterRun: () => {} },
    { name: 'beta', run: async () => 'b' },
  ], { env: {} });

  assert.deepEqual(Object.keys(report).sort(), ['generatedAt', 'metadata', 'methodology', 'scenarios', 'schema']);
  assert.equal(report.schema, 'hermes-browser-benchmark/1');
  assert.ok(!Number.isNaN(Date.parse(report.generatedAt)), 'generatedAt must be an ISO timestamp');
  assert.deepEqual(report.methodology, {
    warmupRuns: 1,
    measuredRuns: 10,
    wallClockStatus: 'diagnostic-only',
    percentileMethod: 'linear-interpolation',
  });
  assert.equal(report.metadata.node, process.version);
  assert.deepEqual(report.metadata.ci, { isCI: false, provider: null });
  assert.deepEqual(report.scenarios.map((scenario) => scenario.name), ['alpha', 'beta']);

  for (const scenario of report.scenarios) {
    assert.equal(scenario.warmupRuns, 1);
    assert.equal(scenario.measuredRuns, 10);
    assert.equal(scenario.samplesMs.length, 10);
    assert.equal(scenario.wallTimeMs.count, 10);
    assert.deepEqual(Object.keys(scenario.wallTimeMs).sort(), ['count', 'max', 'median', 'min', 'p95']);
    const { min, median, p95, max } = scenario.wallTimeMs;
    assert.ok(min <= median && median <= p95 && p95 <= max, 'wall-clock summary ordering invariant');
    assert.deepEqual(
      Object.keys(scenario.resources).sort(),
      ['activeResourceDelta', 'after', 'before', 'rssDeltaBytes'],
    );
    assert.ok(scenario.resources.before.rssBytes > 0);
    assert.ok(scenario.resources.after.rssBytes > 0);
    assert.equal(typeof scenario.resources.rssDeltaBytes, 'number');
    assert.equal(typeof scenario.resources.activeResourceDelta, 'number');
    assert.deepEqual(Object.keys(scenario.eventLoopDelayMs).sort(), ['count', 'max', 'mean', 'p95']);
    assert.equal(typeof scenario.eventLoopDelayMs.count, 'number');
  }
  assert.equal(report.scenarios[0].validationsPassed, 11);
  assert.equal(report.scenarios[1].validationsPassed, 0);

  // The report must survive a JSON round-trip with no lossy values (NaN, Infinity, undefined).
  assert.deepEqual(JSON.parse(JSON.stringify(report)), report);
});

test('benchmark real scenarios: require explicit synthetic paths and expose the three MAIN-01 scenarios', () => {
  assert.throws(() => createRealScenarios(), /explicit synthetic/);
  assert.throws(() => createRealScenarios({ homeDirectory: '/tmp/only-home' }), /explicit synthetic/);
});

test('benchmark real scenarios: refuse real-home and non-temporary paths before constructing runners', () => {
  const forbidden = path.join(userInfo().homedir, 'hermes-benchmark-must-not-touch');
  assert.throws(() => createRealScenarios({
    homeDirectory: forbidden,
    stateDir: path.join(forbidden, 'state'),
    auditDir: path.join(forbidden, 'audit'),
    tokenPath: path.join(forbidden, 'token'),
  }), /synthetic temporary/i);
});

test('benchmark real scenarios: registry construction yields the 107-tool registry and disposes cleanly', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-benchmark-registry-' });
  const scenarios = realScenarios(iso);
  assert.deepEqual(
    scenarios.map((scenario) => scenario.name),
    ['registry-construction', 'redaction', 'schema-export'],
  );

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
  assert.equal(existsSync(lockFile), false, 'dispose must release the state writer lock (actual cleanup)');
});

test('benchmark real scenarios: schema export is valid and redaction redacts secrets', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-benchmark-artifacts-' });
  const scenarios = realScenarios(iso);

  const schema = scenarios.find((scenario) => scenario.name === 'schema-export');
  const doc = await schema.run();
  assert.equal(doc.contract, CONTRACT_VERSION);
  assert.equal(doc.tool_count, 107);
  assert.equal(doc.tools.length, 107);
  assert.deepEqual(doc.tools.map((tool) => tool.name), expectedTools);
  assert.ok(doc.tools.every((tool) => tool.inputSchema && tool.inputSchema.type === 'object'));

  const redaction = scenarios.find((scenario) => scenario.name === 'redaction');
  const output = await redaction.run();
  assert.ok(output.includes('REDACTED'), `expected a redaction marker in ${output}`);
  assert.ok(!output.includes('abc'), `secret value leaked in ${output}`);
});

test('benchmark CLI: node scripts/benchmark.mjs emits hermes-browser-benchmark/1 JSON for the real registry', () => {
  const canary = 'canary-cli-secret-5t4g3f2e';
  const result = spawnSync(process.execPath, ['scripts/benchmark.mjs'], {
    cwd: root,
    env: {
      ...process.env,
      HERMES_BROWSER_STATE_KEY: canary,
      HERMES_BROWSER_TOKEN: canary,
      BENCHMARK_CANARY_SECRET: canary,
    },
    encoding: 'utf8',
    timeout: 180000,
  });
  assert.equal(result.error, undefined, `spawn failed: ${result.error ?? ''}`);
  assert.equal(result.signal, null, `child terminated by ${result.signal}\n${result.stderr}`);
  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.ok(!result.stdout.includes(canary), 'CLI output must not copy sensitive environment values');
  assert.ok(!result.stderr.includes(canary), 'CLI stderr must not copy sensitive environment values');

  const report = JSON.parse(result.stdout);
  assert.equal(report.schema, 'hermes-browser-benchmark/1');
  assert.equal(report.methodology.wallClockStatus, 'diagnostic-only');
  assert.equal(report.metadata.node, process.version);
  assert.deepEqual(
    report.scenarios.map((scenario) => scenario.name),
    ['registry-construction', 'redaction', 'schema-export'],
  );
  for (const scenario of report.scenarios) {
    assert.equal(scenario.warmupRuns, 1);
    assert.equal(scenario.measuredRuns, 10);
    assert.equal(scenario.samplesMs.length, 10);
    assert.equal(
      scenario.validationsPassed,
      11,
      `${scenario.name} must validate the real artifact on the warmup and every measured run`,
    );
    assert.equal(scenario.wallTimeMs.count, 10);
    const { min, median, p95, max } = scenario.wallTimeMs;
    assert.ok(min > 0, `${scenario.name} min must come from a real measurement`);
    assert.ok(min <= median && median <= p95 && p95 <= max);
    assert.ok(Number.isFinite(scenario.resources.rssDeltaBytes));
    assert.ok(Number.isFinite(scenario.resources.activeResourceDelta));
  }
});

test('benchmark documentation: docs/benchmarks.md documents methodology, command, JSON fields and diagnostic status', () => {
  const doc = readFileSync(path.join(root, 'docs/benchmarks.md'), 'utf8');
  assert.match(doc, /hermes-browser-benchmark\/1/, 'documents the JSON schema id');
  assert.match(doc, /node scripts\/benchmark\.mjs/, 'documents the command');
  assert.match(doc, /one warmup/i, 'documents the single warmup run');
  assert.match(doc, /10 measured runs/i, 'documents the ten measured runs');
  assert.match(doc, /sequential/i, 'documents sequential scenario execution');
  assert.match(doc, /\bmin\b/, 'documents the min field');
  assert.match(doc, /\bmedian\b/, 'documents the median field');
  assert.match(doc, /\bp95\b/, 'documents the p95 field');
  assert.match(doc, /\bmax\b/, 'documents the max field');
  assert.match(doc, /samplesMs/, 'documents samplesMs');
  assert.match(doc, /wallTimeMs/, 'documents wallTimeMs');
  assert.match(doc, /eventLoopDelayMs/, 'documents eventLoopDelayMs');
  assert.match(doc, /rssDeltaBytes/, 'documents rssDeltaBytes');
  assert.match(doc, /RSS/, 'documents RSS delta reporting');
  assert.match(doc, /event-loop delay/i, 'documents event-loop delay reporting');
  assert.match(doc, /active (handles|resources)/i, 'documents active handle/resource reporting');
  assert.match(doc, /\bNode\b/, 'documents Node metadata');
  assert.match(doc, /platform/i, 'documents platform metadata');
  assert.match(doc, /\bCPU\b/, 'documents CPU metadata');
  assert.match(doc, /\bCI\b/, 'documents CI metadata');
  assert.match(doc, /diagnostic/i, 'documents diagnostic-only wall-clock status');
  assert.match(doc, /ratif/i, 'documents that thresholds need separate ratification');
});
