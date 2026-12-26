import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {
  buildPerformanceMetricsScript,
  measurePerformanceMetrics,
  reduceCoreWebVitals,
} from '../extension/performance-metrics.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { RUNTIME_TRACE_DEADLINES } from '../src/runtime-trace-deadlines-policy.mjs';
import { registerIsolation } from './test-isolation.mjs';

function fakeRuntime(entries = {}, { hiddenOnTimeout = false } = {}) {
  const observers = [];
  const listeners = new Map();
  class FakePerformanceObserver {
    constructor(callback) {
      this.callback = callback;
      this.disconnected = false;
      observers.push(this);
    }
    observe(options) {
      this.options = options;
      const key = options.type === 'event'
        ? (options.buffered ? 'eventBuffered' : 'eventLive')
        : options.type;
      const threshold = options.durationThreshold ?? 0;
      const queued = (entries[key] ?? []).filter((entry) => typeof entry.duration !== 'number' || entry.duration >= threshold);
      if (queued.length > 0) this.callback({ getEntries: () => queued });
    }
    disconnect() { this.disconnected = true; }
  }
  const runtime = {
    PerformanceObserver: FakePerformanceObserver,
    TextEncoder,
    resourceReads: 0,
    performance: {
      now: () => 1000,
      memory: { usedJSHeapSize: 1234 },
      getEntriesByType: (type) => {
        runtime.resourceReads += 1;
        return type === 'resource' ? (entries.resources ?? []) : [];
      },
    },
    document: {
      visibilityState: 'visible',
      addEventListener: (name, callback) => listeners.set(name, callback),
      removeEventListener: (name, callback) => {
        if (listeners.get(name) === callback) listeners.delete(name);
      },
    },
    setTimeout: (callback) => {
      if (hiddenOnTimeout) {
        runtime.document.visibilityState = 'hidden';
        listeners.get('visibilitychange')?.();
      }
      callback();
      return 1;
    },
    clearTimeout: () => {},
  };
  return { runtime, observers, listeners };
}

const shift = (startTime, value, hadRecentInput = false) => ({ startTime, value, hadRecentInput });
const lcp = (startTime, time, element = {}) => ({ startTime, renderTime: time, loadTime: time, element, size: 100 });
const event = (startTime, duration, interactionId) => ({ startTime, duration, interactionId, processingStart: startTime + 1 });

test('MAIN-01 CLS uses session windows, the 5 s cap, and excludes recent input', () => {
  const gapWindows = reduceCoreWebVitals({
    layoutShifts: [shift(0, 0.1), shift(500, 0.2), shift(2000, 0.4), shift(2500, 0.9, true)],
  });
  assert.equal(gapWindows.cls, 0.4);
  const capped = reduceCoreWebVitals({
    layoutShifts: Array.from({ length: 7 }, (_, index) => shift(index * 1000, 0.01)),
  });
  assert.equal(capped.cls, 0.06);
  assert.equal(reduceCoreWebVitals({ layoutShifts: [shift(0, 0.5, true)] }).cls, 0);
});

test('MAIN-01 LCP keeps null-element candidates, selects the final candidate, and honors hidden finalization', () => {
  const result = reduceCoreWebVitals({
    largestContentfulPaints: [
      { ...lcp(100, 120, { tagName: 'IMG' }), element: { tagName: 'IMG' } },
      { ...lcp(200, 220, null), element: null },
      lcp(300, 320, { tagName: 'DIV' }),
    ],
    hiddenAt: 250,
  });
  assert.equal(result.lcp, 220);
  assert.equal(result.lcp_start_time, 200);
  assert.equal(result.lcp_element_tag, null);
  assert.equal(result.lcp_final, true);
  assert.equal(result.final, undefined, 'ambiguous lifetime-final wording is not exposed');
  assert.equal(reduceCoreWebVitals().lcp, null);
});

test('MAIN-01 LCP uses loadTime when cross-origin renderTime is zero', () => {
  const result = reduceCoreWebVitals({
    largestContentfulPaints: [{ startTime: 100, renderTime: 0, loadTime: 2500, size: 5000, element: { tagName: 'IMG' } }],
  });
  assert.equal(result.lcp, 2500);
});

test('MAIN-01 first hide finalizes only LCP; CLS and INP retain post-re-show lifetime activity', () => {
  const result = reduceCoreWebVitals({
    largestContentfulPaints: [lcp(100, 120), lcp(300, 320)],
    layoutShifts: [shift(100, 0.1), shift(300, 0.2)],
    events: [event(100, 50, 1), event(300, 200, 2)],
    hiddenAt: 200,
  });
  assert.equal(result.lcp, 120);
  assert.equal(result.lcp_final, true);
  assert.equal(result.cls, 0.3);
  assert.equal(result.inp, 200);
  assert.equal(result.inp_interaction_count, 2);
});

test('MAIN-01 INP groups interactions, uses the p98 nearest rank, and reduces first input independently', () => {
  const events = [];
  for (let interactionId = 1; interactionId <= 60; interactionId += 1) {
    events.push(event(interactionId * 10, interactionId - 0.5, interactionId));
    events.push(event(interactionId * 10 + 1, interactionId, interactionId));
  }
  events.push(event(5000, 999, 0));
  const result = reduceCoreWebVitals({
    events: events.reverse(),
    firstInput: [
      { startTime: 100, processingStart: 150 },
      { startTime: 50, processingStart: 80 },
    ],
  });
  assert.equal(result.inp, 59);
  assert.equal(result.inp_interaction_count, 60);
  assert.equal(result.first_input_delay, 30);
});

test('MAIN-01 vitals reduction enforces exact event limits without mutating inputs', () => {
  const entries = [shift(0, 0.1), shift(100, 0.2)];
  const snapshot = JSON.stringify(entries);
  assert.equal(reduceCoreWebVitals({ layoutShifts: entries }, { maxEvents: 2 }).cls, 0.3);
  assert.throws(() => reduceCoreWebVitals({ layoutShifts: entries }, { maxEvents: 1 }), /CORE_WEB_VITALS_EVENT_LIMIT_EXCEEDED/);
  assert.equal(JSON.stringify(entries), snapshot);
  assert.throws(() => reduceCoreWebVitals({}, { maxEvents: 50001 }), /maxEvents/);
});

test('MAIN-01 measurement enforces event/byte overflow and always disconnects observers', async () => {
  const { runtime, observers, listeners } = fakeRuntime({
    'layout-shift': [shift(0, 0.1), shift(100, 0.2), shift(200, 0.3)],
  });
  const result = await measurePerformanceMetrics({ duration_ms: 100, limit: 2, include: ['vitals'] }, {
    ...runtime,
    setTimeout: runtime.setTimeout,
  });
  assert.equal(result.core_web_vitals.capture.events, 3);
  assert.equal(result.core_web_vitals.capture.truncated, false);
  assert.ok(observers.length >= 5);
  assert.ok(observers.every((observer) => observer.disconnected));
  assert.equal(listeners.has('visibilitychange'), false);

  const limited = fakeRuntime({ 'layout-shift': [shift(0, 0.1), shift(100, 0.2), shift(200, 0.3)] });
  const overflow = await measurePerformanceMetrics({ duration_ms: 100, limit: 2, include: ['vitals'], maxEvents: 2 }, limited.runtime);
  assert.equal(overflow.core_web_vitals.capture.events, 2);
  assert.equal(overflow.core_web_vitals.capture.dropped_events, 1);
  assert.equal(overflow.core_web_vitals.capture.truncated, true);
  assert.ok(limited.observers.every((observer) => observer.disconnected));

  const bytes = fakeRuntime({ 'layout-shift': [shift(0, 0.1)] });
  const byteOverflow = await measurePerformanceMetrics({ duration_ms: 100, include: ['vitals'], maxCaptureBytes: 1 }, bytes.runtime);
  assert.equal(byteOverflow.core_web_vitals.capture.dropped_events, 1);
  assert.equal(byteOverflow.core_web_vitals.capture.truncated, true);
  await assert.rejects(measurePerformanceMetrics({ maxEvents: 50001 }, fakeRuntime().runtime), /maxEvents/);
});

test('MAIN-01 generated metrics script is standalone and preserves legacy vitals meanings additively', async () => {
  const fixture = fakeRuntime({
    longtask: [
      { startTime: 1, duration: 5, name: 'short' },
      { startTime: 2, duration: 50, name: 'worst' },
      { startTime: 3, duration: 10, name: 'second' },
    ],
    'largest-contentful-paint': [lcp(100, 110, { tagName: 'IMG' }), lcp(200, 220, null)],
    'layout-shift': [shift(0, 0.1), shift(100, 0.2), shift(200, 0.9, true)],
    eventBuffered: [event(100, 120, 1), event(200, 150, 2), event(300, 130, 1)],
    eventLive: [event(100, 120, 1), event(200, 150, 2), event(300, 130, 1)],
    'first-input': [{ startTime: 50, processingStart: 80 }],
    resources: [
      { name: 'https://example.test/small?token=secret', initiatorType: 'script', duration: 5, transferSize: 10, startTime: 1 },
      { name: 'https://example.test/worst', initiatorType: 'script', duration: 50, transferSize: 20, startTime: 2 },
      { name: 'https://example.test/second', initiatorType: 'script', duration: 10, transferSize: 30, startTime: 3 },
    ],
  });
  const script = buildPerformanceMetricsScript({ duration_ms: 100, limit: 2, include: ['long_tasks', 'resources', 'vitals', 'memory'], format: 'json' });
  assert.ok(script.length <= 20000, `generated script was ${script.length} characters; browser_evaluate allows 20000`);
  const value = await vm.runInNewContext(script, fixture.runtime);
  assert.equal(value.vitals.cls, 1.2, 'legacy CLS remains the old rounded sum, including recent input');
  assert.equal(value.vitals.lcp.startTime, 100, 'legacy LCP still ignores null elements');
  assert.equal(value.vitals.inp, 130, 'legacy INP remains the last live event duration');
  assert.equal(value.core_web_vitals.cls, 0.3, 'standard CLS excludes recent input');
  assert.equal(value.core_web_vitals.lcp, 220, 'standard LCP includes the null-element candidate');
  assert.equal(value.core_web_vitals.inp, 150, 'standard INP groups interactions instead of taking the last event');
  assert.equal(value.core_web_vitals.first_input_delay, 30);
  assert.match(value.vitals_deprecation, /Deprecated/);
  assert.deepEqual(Array.from(value.long_tasks, (entry) => entry.duration), [50, 10]);
  assert.deepEqual(Array.from(value.resources, (entry) => entry.duration), [50, 10]);
  assert.ok(fixture.observers.every((observer) => observer.disconnected));
});

test('MAIN-01 browser_performance executes the generated script and redacts additive results', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-main01-performance-' });
  const fixture = fakeRuntime({
    'layout-shift': [shift(0, 0.1), shift(100, 0.9, true)],
    resources: [{ name: 'https://example.test/app.js?token=secret', initiatorType: 'script', duration: 5, transferSize: 10, startTime: 1 }],
  });
  const broker = {
    agentTabIds: new Set([7]),
    calls: [],
    status: () => ({ connected: true, attachedTabs: [{ id: 7 }] }),
    async request(method, params, ...options) {
      this.calls.push({ method, params, options });
      if (method === 'browser.tabs') return [{ id: 7, attached: true, selected: true, url: 'https://example.test/', title: 'Synthetic', target_id: 'TARGET-7' }];
      if (method === 'browser.evaluate') return { result: await vm.runInNewContext(params.script, fixture.runtime) };
      throw new Error(`unexpected ${method}`);
    },
  };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
  const controller = new AbortController();
  const result = await tools.get('browser_performance').handler({
    tab_id: 7,
    action: 'metrics',
    duration_ms: 100,
    limit: 2,
    include: ['resources', 'vitals'],
    format: 'json',
  }, { signal: controller.signal });
  assert.equal(result.vitals.cls, 1);
  assert.equal(result.core_web_vitals.cls, 0.1);
  assert.equal(result.resources[0].name.includes('secret'), false);
  assert.match(result.resources[0].name, /REDACTED/);
  const evaluateCalls = broker.calls.filter((call) => call.method === 'browser.evaluate');
  assert.equal(evaluateCalls.length, 1);
  assert.equal(evaluateCalls[0].options[0], RUNTIME_TRACE_DEADLINES.commandMs);
  assert.equal(evaluateCalls[0].options[1].signal, controller.signal);

  const summary = await tools.get('browser_performance').handler({
    tab_id: 7,
    action: 'metrics',
    duration_ms: 100,
    limit: 2,
    include: ['resources', 'vitals'],
    format: 'summary',
  });
  assert.equal(typeof summary.resources, 'number');
  assert.equal(typeof summary.core_web_vitals.cls, 'number');
});

test('MAIN-01 a page already hidden at start reports LCP finalization honestly', async () => {
  const fixture = fakeRuntime({ 'largest-contentful-paint': [lcp(100, 120)] });
  fixture.runtime.document.visibilityState = 'hidden';
  const value = await measurePerformanceMetrics({ duration_ms: 100, include: ['vitals'] }, fixture.runtime);
  assert.equal(value.core_web_vitals.lcp_final, true);
  assert.equal(value.core_web_vitals.lcp, 120);
});

test('MAIN-01 visibility listener registration closes the check/listen hide race', async () => {
  const fixture = fakeRuntime({ 'largest-contentful-paint': [lcp(100, 120)] });
  Object.defineProperty(fixture.runtime.document, 'visibilityState', {
    configurable: true,
    get() {
      // Models a hide between the old state sample and listener registration.
      return fixture.listeners.has('visibilitychange') ? 'hidden' : 'visible';
    },
  });
  const value = await measurePerformanceMetrics({ duration_ms: 100, include: ['vitals'] }, fixture.runtime);
  assert.equal(value.core_web_vitals.lcp_final, true);
  assert.ok(fixture.observers.length > 0);
  assert.ok(fixture.observers.every((observer) => observer.disconnected));
  assert.equal(fixture.listeners.has('visibilitychange'), false);
});

test('MAIN-01 setup exceptions still disconnect every observer and listener', async () => {
  const memoryFixture = fakeRuntime();
  Object.defineProperty(memoryFixture.runtime.performance, 'memory', {
    get() { throw new Error('page-patched memory getter'); },
  });
  await assert.rejects(
    measurePerformanceMetrics({ duration_ms: 100, include: ['vitals', 'memory'] }, memoryFixture.runtime),
    /page-patched memory getter/,
  );
  assert.ok(memoryFixture.observers.length > 0, 'cleanup assertion must exercise real observers');
  assert.ok(memoryFixture.observers.every((observer) => observer.disconnected));
  assert.equal(memoryFixture.listeners.has('visibilitychange'), false);

  const listenerFixture = fakeRuntime();
  listenerFixture.runtime.document.addEventListener = () => { throw new Error('page-patched listener'); };
  await assert.rejects(
    measurePerformanceMetrics({ duration_ms: 100, include: ['vitals'] }, listenerFixture.runtime),
    /page-patched listener/,
  );
  assert.ok(listenerFixture.observers.every((observer) => observer.disconnected));
});

test('MAIN-01 standard INP uses the 40 ms threshold while legacy keeps 100 ms', async () => {
  const fixture = fakeRuntime({
    eventBuffered: [event(100, 60, 1)],
    eventLive: [event(100, 60, 1)],
  });
  const value = await measurePerformanceMetrics({ duration_ms: 100, include: ['vitals'] }, fixture.runtime);
  assert.equal(value.core_web_vitals.inp, 60);
  assert.equal(value.vitals.inp, null);
  const standard = fixture.observers.find((observer) => observer.options?.type === 'event' && observer.options.buffered);
  const legacy = fixture.observers.find((observer) => observer.options?.type === 'event' && !observer.options.buffered);
  assert.equal(standard.options.durationThreshold, 40);
  assert.equal(legacy.options.durationThreshold, 100);
});

test('MAIN-01 include gates measurement work as well as output fields', async () => {
  const fixture = fakeRuntime({
    'layout-shift': [shift(0, 0.1)],
    resources: [{ name: 'https://example.test/', duration: 1 }],
  });
  const value = await measurePerformanceMetrics({ duration_ms: 100, include: ['memory'] }, fixture.runtime);
  assert.equal(fixture.observers.length, 0);
  assert.equal(fixture.runtime.resourceReads, 0);
  assert.equal(value.long_tasks, undefined);
  assert.equal(value.resources, undefined);
  assert.equal(value.core_web_vitals, undefined);
  assert.equal(value.vitals, undefined);
});

test('MAIN-01 metrics results honor the existing 100000-character cap with honest omissions', async () => {
  const entries = {
    longtask: Array.from({ length: 200 }, (_, index) => ({ startTime: index, duration: index + 1, name: 'x'.repeat(120) })),
    resources: Array.from({ length: 200 }, (_, index) => ({
      name: `https://example.test/${String(index).padStart(3, '0')}-${'x'.repeat(450)}`,
      initiatorType: 'script',
      duration: index + 1,
      transferSize: 100,
      startTime: index,
    })),
  };
  const jsonFixture = fakeRuntime(entries);
  const json = await measurePerformanceMetrics({
    duration_ms: 100,
    limit: 200,
    include: ['long_tasks', 'resources', 'vitals', 'memory'],
    format: 'json',
  }, jsonFixture.runtime);
  assert.ok(JSON.stringify(json).length <= 100000, `serialized result was ${JSON.stringify(json).length}`);
  assert.ok(json.result_truncated.long_tasks + json.result_truncated.resources > 0);
  assert.equal(json.result_truncated.long_tasks, 200 - json.long_tasks.length);
  assert.equal(json.result_truncated.resources, 200 - json.resources.length);
  assert.equal(typeof json.core_web_vitals.cls, 'number');

  const summaryFixture = fakeRuntime(entries);
  const summary = await measurePerformanceMetrics({
    duration_ms: 100,
    limit: 200,
    include: ['long_tasks', 'resources', 'vitals', 'memory'],
    format: 'summary',
  }, summaryFixture.runtime);
  assert.equal(summary.long_tasks, 200, 'summary reports collected counts before JSON array fitting');
  assert.equal(summary.resources, 200, 'summary reports collected counts before JSON array fitting');
  assert.equal(summary.result_truncated, undefined);
  assert.ok(JSON.stringify(summary).length <= 100000);
  await assert.rejects(
    measurePerformanceMetrics({ maxResultChars: 100001 }, fakeRuntime().runtime),
    /maxResultChars/,
  );

  const impossibleFixture = fakeRuntime(entries);
  await assert.rejects(
    measurePerformanceMetrics({
      duration_ms: 100,
      limit: 200,
      include: ['long_tasks', 'resources', 'vitals', 'memory'],
      format: 'json',
      maxResultChars: 1,
    }, impossibleFixture.runtime),
    (error) => error.code === 'PERFORMANCE_RESULT_TOO_LARGE',
  );
  assert.ok(impossibleFixture.observers.length > 0);
  assert.ok(impossibleFixture.observers.every((observer) => observer.disconnected));
  assert.equal(impossibleFixture.listeners.has('visibilitychange'), false);
});
