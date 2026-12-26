# Hermes Browser benchmarks (MAIN-01)

This document describes the repeatable benchmark slice for MAIN-01 ("Reduce
complexity without changing behavior accidentally"). It replaces the former
wall-clock micro-budget pass/fail test with repeatable measurements and
resource-usage reporting for the three hot paths: tool-registry construction,
URL redaction, and tool-schema export.

## Command

```sh
npm run benchmark
# equivalent direct form:
node scripts/benchmark.mjs
```

The CLI prints one JSON report on stdout and exits 0 only when every scenario
passed its correctness validation on the warmup and on every measured run. It
runs entirely inside a synthetic temporary root (removed afterwards) with a
sanitized environment: inherited `HERMES_BROWSER_*` and `NODE_TEST_*` values
are stripped, including when an API caller supplies its own environment. Every
input path must be inside the OS temporary directory and outside the real
account home reported by `os.userInfo().homedir`; the real home, credentials,
and browser profiles are never read or written.
Redirect stdout to a file to keep a report, for example
`node scripts/benchmark.mjs > benchmark-report.json`.

Focused tests for the benchmark API, the CLI, and the rewritten performance
suite:

```sh
node scripts/run-unit-tests.mjs tests/benchmark.test.mjs tests/perf-budget.test.mjs
```

The benchmark/statistics API is also importable from `scripts/benchmark.mjs`
(`summarize`, `percentile`, `collectMetadata`, `detectCi`,
`snapshotResources`, `measureScenario`, `runBenchmark`, `createRealScenarios`)
so tests can prove call counts, known statistic inputs, and metadata behavior
with fake scenarios and an injected clock.

## Methodology

The methodology is fixed in code and identical for every scenario:

- Exactly **one warmup run plus 10 measured runs** per scenario. The warmup
  run is untimed and excluded from the samples; it exists to absorb
  one-time costs (JIT, lazy initialization) so the measured runs are
  repeatable.
- Scenarios execute **sequentially**, never in parallel, so one scenario
  cannot perturb another scenario's measurements.
- Only the scenario's `run()` function is inside the timed region. Correctness
  validation (`validate`) and cleanup (`afterRun`, for example disposing a
  registry so the state writer lock and workers are released) happen outside
  the timed region and are excluded from `samplesMs`.
- Wall-clock statistics use linear interpolation between closest ranks (the
  numpy/R "type 7" percentile method): `median` is the 0.5 percentile and
  `p95` the 0.95 percentile over the sorted measured samples.
- Each scenario carries a correctness validation that runs on the warmup and
  on every measured run (11 validations per scenario). A benchmark that
  measures a broken artifact aborts instead of reporting numbers for it:
  registry construction must yield the canonical 107-tool registry, redaction
  must emit a redaction marker without leaking the sample secret, and schema
  export must produce a valid document whose `tool_count` and tool names match
  the 107-tool registry.

## Scenarios

| Scenario | Measured work per run | Cleanup |
| --- | --- | --- |
| `registry-construction` | `createBrowserTools(fakeBroker, syntheticOptions)` plus `await tools.ready` against a synthetic state directory | `tools.dispose()` after every run (untimed) |
| `redaction` | 20,000 `redactUrl` calls over a fixed sample URL containing a secret query parameter | none needed (pure function) |
| `schema-export` | `buildSchemaDocument()` (builds the full tool JSON Schema document) | self-cleaning: temporary home removed and tools disposed inside the export |

## JSON report schema: `hermes-browser-benchmark/1`

The report is a single JSON object with exactly these top-level fields:

- `schema` — the string `hermes-browser-benchmark/1`.
- `generatedAt` — ISO 8601 timestamp of the report.
- `methodology` — object with exactly:
  - `warmupRuns` — `1`.
  - `measuredRuns` — `10`.
  - `wallClockStatus` — `diagnostic-only` (see below).
  - `percentileMethod` — `linear-interpolation`.
- `metadata` — execution environment, deliberately minimal:
  - `node` — Node.js version (for example `v26.14.0`).
  - `platform` — `process.platform` (for example `linux`).
  - `arch` — `process.arch` (for example `x64`).
  - `cpu` — object with `model` (first CPU model string) and `count` (logical CPU count).
  - `ci` — object with `isCI` (boolean) and `provider` (for example
    `github-actions`, `gitlab-ci`, `generic`, or `null`). CI is detected from
    well-known flag **names** only (`GITHUB_ACTIONS`, `GITLAB_CI`, `CI`, ...);
    flag values are never copied.
- `scenarios` — array of scenario results, in execution order. Each result has
  exactly:
  - `name` — scenario name (`registry-construction`, `redaction`, `schema-export`).
  - `warmupRuns` — `1`; `measuredRuns` — `10`.
  - `validationsPassed` — number of invocations whose artifact passed the
    correctness validation (`11` when the scenario has a validate hook, `0`
    otherwise).
  - `samplesMs` — array of the 10 measured wall-clock samples in milliseconds
    (warmup excluded).
  - `wallTimeMs` — diagnostic summary of `samplesMs` with exactly `count`,
    `min`, `median`, `p95`, `max` (milliseconds).
  - `eventLoopDelayMs` — event-loop delay histogram over the whole scenario
    (warmup + measured runs + cleanup) with `count` (number of delay samples)
    and `mean`, `p95`, `max` in milliseconds; `mean`/`p95`/`max` are `null`
    when `count` is `0`.
  - `resources` — object with exactly:
    - `before` / `after` — resource snapshots taken before the warmup and
      after the last cleanup. Each snapshot has `rssBytes` (resident set size
      in bytes), `activeResourceCount` (number of active handles/resources),
      and `activeResources` (map of resource type to count, from
      `process.getActiveResourcesInfo()`).
    - `rssDeltaBytes` — `after.rssBytes - before.rssBytes` (RSS delta).
    - `activeResourceDelta` — `after.activeResourceCount - before.activeResourceCount`.

No field contains hostnames, usernames, paths, or environment variable values.

## Resource metrics and metadata privacy

Besides wall time, every scenario reports the RSS delta, the event-loop
delay histogram, and the active handles/resources before vs after the
scenario. These are reported for diagnosis and trend comparison; they are not
compared against numeric limits. The Node/platform/CPU/CI metadata identifies
the machine class of a report without copying sensitive environment values:
only well-known CI flag names are inspected, and no environment value,
credential, token, or path is ever embedded in the report.

## Diagnostic wall-clock status

`methodology.wallClockStatus` is `diagnostic-only`: the `min`/`median`/`p95`/`max`
wall-clock numbers are reported for humans and trend comparison, and
**no numeric wall-clock threshold is asserted anywhere**. The test suites
(`tests/benchmark.test.mjs`, `tests/perf-budget.test.mjs`) assert only:

- the fixed methodology (one warmup run plus 10 measured runs, proven by call
  counts and by an injected-clock test showing warmup/validation/cleanup stay
  outside the samples),
- known statistic inputs for `summarize`/`percentile`,
- metadata shape and the absence of copied environment values,
- the documented JSON shape (including a lossless JSON round-trip),
- correctness of the real artifacts (107-tool registry, schema validity,
  redaction marker) on every invocation, and
- behavioral resource assertions only where they are deterministic — for
  example that disposing a registry releases the state writer lock
  (`state.lock` disappears) — never flaky timing limits or handle-count
  equalities.

## Latest local diagnostic report — 2026-12-25

The exact JSON report is published in
[`benchmark-results-2026-12-25.json`](benchmark-results-2026-12-25.json). It was
produced by `node scripts/benchmark.mjs` at `2026-12-25T14:35:27.090Z` on Node
`v26.14.0`, Linux `x64`, an AMD Ryzen 5 7535U with 12 logical CPUs, outside CI.
Every scenario passed all 11 correctness validations. Wall-clock and event-loop
values below are milliseconds rounded to three decimals; RSS deltas are exact
bytes. The scenarios shared one sequential process, so these are diagnostic
observations, not isolated per-scenario memory bounds.

| Scenario | Min | Median | p95 | Max | RSS delta (bytes) | Event-loop count / mean / p95 / max | Active-resource delta |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `registry-construction` | 23.101 | 27.085 | 33.393 | 33.677 | 58,634,240 | 219 / 1.453 / 2.124 / 13.812 | +1 |
| `redaction` | 39.002 | 39.535 | 41.088 | 41.118 | 36,368,384 | 0 / n/a / n/a / n/a | 0 |
| `schema-export` | 35.475 | 41.265 | 51.505 | 54.695 | 26,816,512 | 254 / 1.832 / 9.699 / 21.398 | 0 |

The registry scenario's `+1` active-resource observation and all RSS deltas are
retained in the raw report rather than hidden by a pass/fail threshold. They do
not establish a leak or a universal resource bound; they identify what a future
reviewed threshold proposal would need to investigate.

## Thresholds need separate ratification

Any future numeric wall-clock or resource threshold is **not** part of this
slice. Thresholds need separate ratification (per the MAIN-01 correction plan
and its Lot 4 exit review, which asks for published repeatable benchmark
methodology and resource-usage results rather than a single wall-clock
micro-budget). Until such thresholds are ratified and documented here, benchmark
output informs; it does not gate.
