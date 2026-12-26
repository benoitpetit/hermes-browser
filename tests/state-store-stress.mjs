import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { createStateStore } from '../src/state-store.mjs';

const JOB_COUNT = 100;
const STEPS_PER_JOB = 50;
const SERIALIZED_PARAMS_CHARS = 65536;
const COMMAND = 'HERMES_BROWSER_STATE_STRESS=1 node --expose-gc tests/state-store-stress.mjs';
const PARAMS_OVERHEAD = JSON.stringify({ value: '' }).length;
const progress = (message) => {
  if (process.env.HERMES_BROWSER_STATE_STRESS_VERBOSE === '1') console.error(message);
};

// REL-06 defines the boundary in UTF-16 code units of JSON.stringify(params),
// not in bytes and not in the length of the enclosing step object.
function paramsAtBoundary(jobIndex, stepIndex) {
  const prefix = `job-${jobIndex}-step-${stepIndex}-`;
  const value = prefix + 'x'.repeat(SERIALIZED_PARAMS_CHARS - PARAMS_OVERHEAD - prefix.length);
  const params = { value };
  assert.equal(JSON.stringify(params).length, SERIALIZED_PARAMS_CHARS);
  return params;
}

function makeFixture() {
  const jobs = [];
  for (let jobIndex = 0; jobIndex < JOB_COUNT; jobIndex += 1) {
    const steps = [];
    for (let stepIndex = 0; stepIndex < STEPS_PER_JOB; stepIndex += 1) {
      // Keep distinct objects and strings so the fixture represents 5,000
      // independently serialized steps rather than shared in-memory references.
      steps.push({ action: 'browser_evaluate', params: paramsAtBoundary(jobIndex, stepIndex) });
    }
    jobs.push({
      id: `sched_${jobIndex + 1}`,
      name: `state-store stress job ${jobIndex + 1}`,
      tab_id: 1,
      steps,
      status: 'paused',
      runs: 0,
      maxRuns: 1,
      intervalMs: 0,
      createdAt: 1,
      nextRunAt: 1,
      persist: true,
    });
  }
  assert.equal(jobs.length, JOB_COUNT);
  assert.ok(jobs.every((job) => job.steps.length === STEPS_PER_JOB));
  return jobs;
}

async function main() {
  const dir = await mkdtemp(path.join(tmpdir(), 'hermes-state-stress-'));
  const histogram = monitorEventLoopDelay({ resolution: 1 });
  let store;
  try {
    const jobs = makeFixture();
    progress('fixture constructed');
    store = createStateStore({
      dir,
      env: { HERMES_BROWSER_STATE_KEY: Buffer.alloc(32, 0x42).toString('base64') },
    });
    await store.ready;

    // GC is optional and only stabilizes the starting point; maxRSS remains a
    // process high-water mark and therefore includes fixture construction.
    globalThis.gc?.();
    const resourceBefore = process.resourceUsage();
    const memoryBefore = process.memoryUsage();
    histogram.enable();
    await new Promise((resolve) => setTimeout(resolve, 20));
    histogram.reset();

    let writeDurationMs;
    // Start in a timers-phase callback so the histogram includes main-thread
    // work before the first await and subsequent turns during the async write.
    await new Promise((resolve, reject) => {
      setTimeout(async () => {
        try {
          const startedAt = performance.now();
          progress('write started');
          await store.jobs.write(jobs);
          writeDurationMs = performance.now() - startedAt;
          progress('write finished');
          resolve();
        } catch (error) {
          reject(error);
        }
      }, 0);
    });

    // Allow the monitor to observe turns during and after the async write.
    await new Promise((resolve) => setTimeout(resolve, 30));
    histogram.disable();
    const resourceAfter = process.resourceUsage();
    const memoryAfter = process.memoryUsage();
    const stateStat = await stat(path.join(dir, 'jobs.json'));
    const maxEventLoopDelayNs = Number(histogram.max);
    const peakRssReported = resourceAfter.maxRSS;
    const peakRssKiB = process.platform === 'win32' ? peakRssReported / 1024 : peakRssReported;

    console.log(JSON.stringify({
      command: COMMAND,
      node: process.version,
      platform: process.platform,
      fixture: {
        jobs: JOB_COUNT,
        stepsPerJob: STEPS_PER_JOB,
        serializedSteps: JOB_COUNT * STEPS_PER_JOB,
        serializedParamsCharsPerStep: SERIALIZED_PARAMS_CHARS,
        serializedParamsCharsTotal: JOB_COUNT * STEPS_PER_JOB * SERIALIZED_PARAMS_CHARS,
        encryptedStateBytes: stateStat.size,
      },
      writeDurationMs,
      maxEventLoopDelayNs,
      maxEventLoopDelayMs: maxEventLoopDelayNs / 1e6,
      peakMemory: {
        // Node reports maxRSS in KiB on POSIX and bytes on Windows.
        maxRssReported: peakRssReported,
        reportedUnit: process.platform === 'win32' ? 'bytes' : 'KiB',
        peakRssKiB,
        peakRssMiB: peakRssKiB / 1024,
        maxRssBeforeWriteReported: resourceBefore.maxRSS,
        rssBytesBeforeWrite: memoryBefore.rss,
        rssBytesAfterWrite: memoryAfter.rss,
        heapUsedBytesAfterWrite: memoryAfter.heapUsed,
        note: 'maxRSS is a process high-water mark and includes fixture construction; it is not a write-only allocation measurement.',
      },
    }, null, 2));
  } finally {
    histogram.disable();
    if (store) await store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.env.HERMES_BROWSER_STATE_STRESS === '1') {
  await main();
} else {
  console.log(`Opt-in stress benchmark skipped. Run: ${COMMAND}`);
}
