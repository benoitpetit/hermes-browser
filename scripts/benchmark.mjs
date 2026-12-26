#!/usr/bin/env node
// MAIN-01 repeatable benchmark slice.
//
// Replaces the old wall-clock micro-budget pass/fail test with repeatable
// measurements of the three hot paths: tool-registry construction, URL
// redaction, and tool-schema export. Methodology is FIXED: exactly one warmup
// run plus ten measured runs per scenario, executed sequentially. Wall-clock
// min/median/p95/max is reported as DIAGNOSTIC ONLY — this module applies no
// numeric wall-clock threshold, and any future threshold requires separate
// ratification (see docs/benchmarks.md).
//
// Resource usage is reported, not gated: RSS delta, event-loop delay, and
// active handles/resources before vs after each scenario, plus Node /
// platform / CPU / CI metadata. Metadata never copies environment values: CI
// is detected from well-known flag NAMES only.
//
// Safety: real scenarios require explicit synthetic paths and a sanitized
// environment. This module never defaults to the real home, real credentials,
// or a real browser profile. The CLI builds its own temporary root and
// removes it afterwards.
//
// JSON output schema: hermes-browser-benchmark/1 (documented in
// docs/benchmarks.md).

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { cpus, tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

import { redactUrl } from '../extension/helpers.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { buildSchemaDocument, CONTRACT_VERSION } from './export-schemas.mjs';
import { expectedTools } from './expected-tools.mjs';

export const BENCHMARK_SCHEMA = 'hermes-browser-benchmark/1';
export const DEFAULT_WARMUP_RUNS = 1;
export const DEFAULT_MEASURED_RUNS = 10;
export const DEFAULT_REDACTION_ITERATIONS = 20000;

// Public, synthetic fixture values (not secrets). Callers may override them.
const SYNTHETIC_EXTENSION_ID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SYNTHETIC_PORT = 8877;
const REDACTION_SAMPLE_URL = 'https://example.com/path?token=abc&x=1';

const CI_FLAG_PROVIDERS = [
  ['GITHUB_ACTIONS', 'github-actions'],
  ['GITLAB_CI', 'gitlab-ci'],
  ['CIRCLECI', 'circleci'],
  ['TRAVIS', 'travis'],
  ['BUILDKITE', 'buildkite'],
  ['JENKINS_URL', 'jenkins'],
  ['CI', 'generic'],
];

function invariant(condition, message) {
  if (!condition) throw new Error(`benchmark scenario invariant failed: ${message}`);
}

/**
 * Linear-interpolation percentile (the numpy/R "type 7" method) over samples
 * sorted in ascending order. p must be within [0, 1].
 */
export function percentile(sortedSamples, p) {
  if (!Array.isArray(sortedSamples) || sortedSamples.length === 0) {
    throw new TypeError('percentile requires at least one sorted sample.');
  }
  for (const sample of sortedSamples) {
    if (typeof sample !== 'number' || !Number.isFinite(sample)) {
      throw new TypeError('percentile samples must be finite numbers.');
    }
  }
  if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1) {
    throw new RangeError('percentile p must be a number within [0, 1].');
  }
  for (let index = 1; index < sortedSamples.length; index += 1) {
    if (sortedSamples[index] < sortedSamples[index - 1]) {
      throw new TypeError('percentile requires samples sorted in ascending order.');
    }
  }
  const rank = p * (sortedSamples.length - 1);
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  const weight = rank - lower;
  return sortedSamples[lower] * (1 - weight) + sortedSamples[upper] * weight;
}

/**
 * Summarize wall-clock samples as { count, min, median, p95, max }. The input
 * array is not mutated. Diagnostic only: no threshold is applied here.
 */
export function summarize(samples) {
  if (!Array.isArray(samples) || samples.length === 0) {
    throw new TypeError('summarize requires a non-empty array with at least one sample.');
  }
  for (const sample of samples) {
    if (typeof sample !== 'number' || !Number.isFinite(sample)) {
      throw new TypeError('summarize samples must be finite numbers.');
    }
  }
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    count: sorted.length,
    min: sorted[0],
    median: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    max: sorted[sorted.length - 1],
  };
}

/**
 * Detect CI from well-known flag NAMES only. Flag values are never copied
 * into the result, so sensitive environment values cannot leak into reports.
 */
export function detectCi(env = process.env) {
  for (const [flag, provider] of CI_FLAG_PROVIDERS) {
    const value = env[flag];
    if (value === undefined || value === null || value === '' || value === false || value === 'false') continue;
    return { isCI: true, provider };
  }
  return { isCI: false, provider: null };
}

/**
 * Node/platform/CPU/CI metadata for a benchmark report. Deliberately minimal:
 * no hostnames, usernames, paths, or environment values are included.
 */
export function collectMetadata(env = process.env) {
  const cpuList = cpus() ?? [];
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpu: {
      model: cpuList[0]?.model ?? 'unknown',
      count: cpuList.length,
    },
    ci: detectCi(env),
  };
}

/** Snapshot RSS bytes and active handle/resource counts by type. */
export function snapshotResources() {
  const active = process.getActiveResourcesInfo();
  const activeResources = {};
  for (const resource of active) {
    activeResources[resource] = (activeResources[resource] ?? 0) + 1;
  }
  return {
    rssBytes: process.memoryUsage().rss,
    activeResourceCount: active.length,
    activeResources,
  };
}

function readEventLoopDelay(histogram) {
  const count = histogram.count;
  if (count === 0) return { count: 0, mean: null, p95: null, max: null };
  return {
    count,
    mean: histogram.mean / 1e6,
    p95: histogram.percentile(95) / 1e6,
    max: histogram.max / 1e6,
  };
}

/**
 * Measure one scenario with the FIXED methodology: exactly one untimed warmup
 * run plus ten measured runs. `scenario` is { name, run, validate?, afterRun? }:
 *   - run()        executes the measured work and returns its artifact.
 *   - validate?    checks the artifact for correctness on the warmup and every
 *                  measured run (untimed; a failure aborts the scenario).
 *   - afterRun?    cleans up the artifact after each invocation (untimed).
 * Only run() is inside the timed region; warmup, validate and afterRun are
 * excluded from samplesMs. `options.now` injects a clock for deterministic
 * tests. Returns the scenario result object (JSON-serializable).
 */
export async function measureScenario(scenario, options = {}) {
  if (!scenario || typeof scenario !== 'object') {
    throw new TypeError('scenario must be an object with name and run.');
  }
  if (typeof scenario.name !== 'string' || scenario.name.length === 0) {
    throw new TypeError('scenario name must be a non-empty string.');
  }
  if (typeof scenario.run !== 'function') {
    throw new TypeError(`scenario "${scenario.name}" requires a run function.`);
  }
  const now = options.now ?? (() => performance.now());
  if (typeof now !== 'function') throw new TypeError('options.now must be a function.');
  const { validate, afterRun } = scenario;
  const warmupRuns = DEFAULT_WARMUP_RUNS;
  const measuredRuns = DEFAULT_MEASURED_RUNS;

  const before = snapshotResources();
  const histogram = monitorEventLoopDelay({ resolution: 1 });
  histogram.enable();
  const samplesMs = [];
  let validationsPassed = 0;
  try {
    for (let index = 0; index < warmupRuns; index += 1) {
      const value = await scenario.run();
      if (typeof validate === 'function') {
        await validate(value);
        validationsPassed += 1;
      }
      if (typeof afterRun === 'function') await afterRun(value);
    }
    for (let index = 0; index < measuredRuns; index += 1) {
      const start = now();
      const value = await scenario.run();
      samplesMs.push(now() - start);
      if (typeof validate === 'function') {
        await validate(value);
        validationsPassed += 1;
      }
      if (typeof afterRun === 'function') await afterRun(value);
    }
  } finally {
    histogram.disable();
  }
  const after = snapshotResources();
  return {
    name: scenario.name,
    warmupRuns,
    measuredRuns,
    validationsPassed,
    samplesMs,
    wallTimeMs: summarize(samplesMs),
    eventLoopDelayMs: readEventLoopDelay(histogram),
    resources: {
      before,
      after,
      rssDeltaBytes: after.rssBytes - before.rssBytes,
      activeResourceDelta: after.activeResourceCount - before.activeResourceCount,
    },
  };
}

/**
 * Run every scenario SEQUENTIALLY (repeatability: no cross-scenario
 * interference) and build the hermes-browser-benchmark/1 report.
 * `options.env` is used only for CI metadata detection; `options.now` is
 * forwarded to each scenario for deterministic tests.
 */
export async function runBenchmark(scenarios, options = {}) {
  if (!Array.isArray(scenarios) || scenarios.length === 0) {
    throw new TypeError('runBenchmark requires a non-empty array of scenarios.');
  }
  const report = {
    schema: BENCHMARK_SCHEMA,
    generatedAt: new Date().toISOString(),
    methodology: {
      warmupRuns: DEFAULT_WARMUP_RUNS,
      measuredRuns: DEFAULT_MEASURED_RUNS,
      wallClockStatus: 'diagnostic-only',
      percentileMethod: 'linear-interpolation',
    },
    metadata: collectMetadata(options.env ?? process.env),
    scenarios: [],
  };
  for (const scenario of scenarios) {
    report.scenarios.push(await measureScenario(scenario, { now: options.now }));
  }
  return report;
}

function sanitizeEnv(env) {
  const clean = { ...env };
  for (const key of Object.keys(clean)) {
    if (key.startsWith('HERMES_BROWSER_') || key.startsWith('NODE_TEST_')) delete clean[key];
  }
  delete clean.CHROME_EXTRA_ARGS;
  delete clean.REA_CLI;
  delete clean.HERMES_LIVE_E2E_COVERAGE_REPORT;
  delete clean.HERMES_LIVE_E2E_RUN_ID;
  return clean;
}

function isWithin(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function assertSyntheticTemporaryPaths(entries) {
  const temporaryRoot = path.resolve(tmpdir());
  const realHome = path.resolve(userInfo().homedir);
  const resolved = entries.map(([, value]) => path.resolve(value));
  for (const [name, value] of entries) {
    const candidate = path.resolve(value);
    if (!isWithin(temporaryRoot, candidate) || isWithin(realHome, candidate)) {
      throw new TypeError(`${name} must be inside a synthetic temporary directory outside the real home.`);
    }
  }
  if (new Set(resolved).size !== resolved.length) {
    throw new TypeError('benchmark home, state, audit, and token paths must be distinct synthetic temporary paths.');
  }
  return resolved;
}

function fakeBroker() {
  return {
    agentTabIds: new Set(),
    status: () => ({ connected: false, attachedTabs: [] }),
    request: async () => ({}),
  };
}

/**
 * The three real MAIN-01 scenarios. ALL paths are required and must be
 * synthetic (temporary) locations: this function never defaults to the real
 * home, real credentials, or a real profile. `options.env` defaults to a
 * sanitized copy of process.env (HERMES_BROWSER_* and NODE_TEST_* stripped).
 *
 * Each scenario carries a validate hook so every warmup and measured run
 * proves artifact correctness (107-tool registry, redaction marker, schema
 * validity); a failure aborts the benchmark instead of measuring a broken
 * artifact. The registry scenario's afterRun disposes each instance so the
 * state writer lock and workers are actually released between runs.
 */
export function createRealScenarios(options = {}) {
  const { homeDirectory, stateDir, auditDir, tokenPath } = options;
  if (!homeDirectory || !stateDir || !auditDir || !tokenPath) {
    throw new TypeError(
      'createRealScenarios requires explicit synthetic homeDirectory, stateDir, auditDir and tokenPath options; it never defaults to a real home.',
    );
  }
  const [resolvedHome] = assertSyntheticTemporaryPaths([
    ['homeDirectory', homeDirectory],
    ['stateDir', stateDir],
    ['auditDir', auditDir],
    ['tokenPath', tokenPath],
  ]);
  const env = sanitizeEnv(options.env ?? process.env);
  env.HOME = resolvedHome;
  env.USERPROFILE = resolvedHome;
  env.XDG_CONFIG_HOME = path.join(resolvedHome, '.config');
  env.TMPDIR = resolvedHome;
  env.TEMP = resolvedHome;
  env.TMP = resolvedHome;
  const extensionId = options.extensionId ?? SYNTHETIC_EXTENSION_ID;
  const port = options.port ?? SYNTHETIC_PORT;
  const redactionIterations = options.redactionIterations ?? DEFAULT_REDACTION_ITERATIONS;
  const toolOptions = {
    homeDirectory,
    stateDir,
    auditDir,
    tokenPath,
    tokenConfigured: false,
    extensionId,
    port,
    env,
    audit: false,
  };

  return [
    {
      name: 'registry-construction',
      run: async () => {
        const tools = createBrowserTools(fakeBroker(), { ...toolOptions });
        await tools.ready;
        return tools;
      },
      validate: (tools) => {
        invariant(
          tools.size === expectedTools.length,
          `registry construction produced ${tools.size} tools, expected ${expectedTools.length}`,
        );
        for (const name of expectedTools) {
          invariant(tools.get(name), `registry construction is missing tool ${name}`);
        }
      },
      afterRun: async (tools) => {
        await tools.dispose('benchmark');
      },
    },
    {
      name: 'redaction',
      run: () => {
        let output = '';
        for (let index = 0; index < redactionIterations; index += 1) {
          output = redactUrl(REDACTION_SAMPLE_URL);
        }
        return output;
      },
      validate: (output) => {
        invariant(
          typeof output === 'string' && output.includes('REDACTED'),
          'redaction did not emit a redaction marker for the secret sample parameter',
        );
        invariant(!output.includes('abc'), 'redaction leaked the secret sample value');
      },
    },
    {
      name: 'schema-export',
      run: () => buildSchemaDocument(),
      validate: (doc) => {
        invariant(doc && doc.contract === CONTRACT_VERSION, `schema export contract must be ${CONTRACT_VERSION}`);
        invariant(
          doc.tool_count === expectedTools.length,
          `schema export produced tool_count ${doc.tool_count}, expected ${expectedTools.length}`,
        );
        invariant(
          Array.isArray(doc.tools) && doc.tools.length === doc.tool_count,
          'schema export tools array length must equal tool_count',
        );
        for (const name of expectedTools) {
          invariant(doc.tools.some((tool) => tool.name === name), `schema export is missing tool ${name}`);
        }
      },
    },
  ];
}

// CLI: node scripts/benchmark.mjs — prints the hermes-browser-benchmark/1
// report as JSON on stdout. Runs entirely inside a synthetic temporary root
// that is removed afterwards; inherited HERMES_BROWSER_* values are stripped.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = mkdtempSync(path.join(tmpdir(), 'hermes-browser-benchmark-'));
  try {
    const homeDirectory = path.join(root, 'home');
    mkdirSync(homeDirectory, { recursive: true, mode: 0o700 });
    const env = sanitizeEnv(process.env);
    env.HOME = homeDirectory;
    env.USERPROFILE = homeDirectory;
    env.XDG_CONFIG_HOME = path.join(homeDirectory, '.config');
    env.TMPDIR = root;
    env.TEMP = root;
    env.TMP = root;
    const scenarios = createRealScenarios({
      homeDirectory,
      stateDir: path.join(root, 'state'),
      auditDir: path.join(root, 'audit'),
      tokenPath: path.join(root, 'token', 'bridge-token'),
      env,
    });
    const report = await runBenchmark(scenarios, { env });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } catch (error) {
    console.error(`Benchmark failed: ${error?.stack ?? error}`);
    process.exitCode = 1;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
