import test from 'node:test';
import assert from 'node:assert/strict';
import { createRuntimeTraceAlias } from '../extension/runtime-trace-alias.mjs';
import { byteLengthOf } from '../extension/runtime-trace-bounds-policy.mjs';
import { RUNTIME_TRACE_TTL_MS } from '../extension/runtime-trace-deadlines-policy.mjs';
import { loadBackground } from './extension-background-harness.mjs';

const flush = () => new Promise((resolve) => setImmediate(resolve));

function fakeClock(startAt = 1000) {
  let current = startAt;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => current,
    timers: {
      setTimeout(callback, ms = 0) {
        const id = nextId++;
        timers.set(id, { callback, at: current + Number(ms) });
        return id;
      },
      clearTimeout(id) { timers.delete(id); },
    },
    elapse(ms) { current += ms; },
    advance(ms) {
      const target = current + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, entry]) => entry.at <= target)
          .sort((left, right) => left[1].at - right[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        current = Math.max(current, due[1].at);
        due[1].callback();
      }
      current = target;
    },
    pending: () => timers.size,
  };
}

function profile() {
  return {
    nodes: [{ id: 1, callFrame: { functionName: 'work', url: 'https://user:secret@example.test/app.js?token=abc123', lineNumber: 1 }, hitCount: 2 }],
    samples: [1],
  };
}

function harness(options = {}) {
  const clock = fakeClock();
  const calls = [];
  const detachCalls = [];
  let alias;
  const sendCommand = async (tabId, method, params) => {
    calls.push({ tabId, method, params });
    if (options.sendCommand) return options.sendCommand(tabId, method, params);
    if (method === 'Profiler.stop') return { profile: profile() };
    if (method === 'Tracing.end' && options.completeOnEnd !== false) {
      queueMicrotask(() => alias.onEvent(tabId, 'Tracing.tracingComplete', {}));
    }
    return {};
  };
  alias = createRuntimeTraceAlias({
    now: clock.now,
    timers: clock.timers,
    sendCommand,
    detach: async (tabId) => { detachCalls.push(tabId); },
    bounds: options.bounds,
    deadlines: options.deadlines,
    ttlMs: options.ttlMs,
  });
  return { alias, clock, calls, detachCalls };
}

test('MAIN-01 extension alias preserves CPU shapes, redaction, TTL metadata, and deprecation', async () => {
  const h = harness();
  const started = await h.alias.handle(1, { action: 'start', mode: 'cpu' });
  assert.equal(started.active, true);
  assert.equal(started.mode, 'cpu');
  assert.equal(started.expires_at - started.started_at, RUNTIME_TRACE_TTL_MS);
  assert.equal(started.ttl_ms, RUNTIME_TRACE_TTL_MS);
  assert.equal(started.deprecated, true);
  assert.equal(started.alias_of, 'browser_trace');
  const active = await h.alias.handle(1, { action: 'status' });
  assert.equal(active.active, true);
  assert.equal(active.expires_at, started.expires_at);
  h.clock.advance(1000);
  const stopped = await h.alias.handle(1, { action: 'stop' });
  assert.equal(stopped.active, false);
  assert.equal(stopped.duration_ms, 1000);
  assert.equal(stopped.samples_count, 1);
  assert.equal(stopped.top_functions[0].hits, 2);
  assert.equal(stopped.capture.truncated, false);
  assert.ok(stopped.capture.bytes > 0);
  assert.equal(JSON.stringify(stopped).includes('user:secret'), false);
  assert.equal(JSON.stringify(stopped).includes('token=abc123'), false);
  assert.equal(stopped.deprecated, true);
  assert.deepEqual(await h.alias.handle(1, { action: 'status' }), {
    tab_id: 1,
    active: false,
    deprecated: true,
    alias_of: 'browser_trace',
    deprecation: stopped.deprecation,
  });
  assert.equal(h.clock.pending(), 0);
});

test('MAIN-01 extension alias enforces exact event and byte bounds with honest overflow', async () => {
  const events = harness({ bounds: { maxEvents: 2 } });
  await events.alias.handle(1, { action: 'start', mode: 'trace' });
  events.alias.onEvent(1, 'Tracing.dataCollected', { value: [{ name: 'A' }, { name: 'B' }] });
  const exact = await events.alias.handle(1, { action: 'stop' });
  assert.equal(exact.event_count, 2);
  assert.equal(exact.capture.dropped_events, 0);
  assert.equal(exact.capture.truncated, false);

  await events.alias.handle(1, { action: 'start', mode: 'trace' });
  events.alias.onEvent(1, 'Tracing.dataCollected', { value: [{ name: 'C' }, { name: 'D' }, { name: 'E' }] });
  const overflow = await events.alias.handle(1, { action: 'stop' });
  assert.equal(overflow.event_count, 2);
  assert.equal(overflow.capture.dropped_events, 1);
  assert.equal(overflow.capture.truncated, true);

  const exactEvent = { name: 'X' };
  const bytes = harness({ bounds: { maxCaptureBytes: byteLengthOf(exactEvent) } });
  await bytes.alias.handle(1, { action: 'start', mode: 'trace' });
  bytes.alias.onEvent(1, 'Tracing.dataCollected', { value: [exactEvent, { name: 'Y' }] });
  const byteResult = await bytes.alias.handle(1, { action: 'stop' });
  assert.equal(byteResult.event_count, 1);
  assert.equal(byteResult.capture.bytes, byteLengthOf(exactEvent));
  assert.equal(byteResult.capture.dropped_events, 1);
  assert.equal(byteResult.capture.truncated, true);
});

test('MAIN-01 extension alias TTL auto-stops once and lazy expiry cannot be bypassed', async () => {
  const timed = harness({ ttlMs: 50 });
  await timed.alias.handle(1, { action: 'start', mode: 'cpu' });
  timed.clock.advance(50);
  await flush();
  await flush();
  const status = await timed.alias.handle(1, { action: 'status' });
  assert.equal(status.active, false);
  assert.equal(status.auto_stopped, true);
  assert.equal(status.auto_stop_reason, 'ttl');
  await assert.rejects(timed.alias.handle(1, { action: 'stop' }), (error) => error.code === 'TRACE_AUTO_STOPPED');
  assert.equal(timed.calls.filter((call) => call.method === 'Profiler.stop').length, 1);
  assert.equal(timed.clock.pending(), 0);

  const lazy = harness({ ttlMs: 50 });
  await lazy.alias.handle(1, { action: 'start', mode: 'cpu' });
  lazy.clock.elapse(51);
  const lazyStatus = await lazy.alias.handle(1, { action: 'status' });
  assert.equal(lazyStatus.auto_stopped, true);
  lazy.clock.advance(0);
  await flush();
  assert.equal(lazy.calls.filter((call) => call.method === 'Profiler.stop').length, 1);
});

test('MAIN-01 extension alias bounds trace completion at 45 s and detaches on timeout', async () => {
  const h = harness({ completeOnEnd: false, deadlines: { traceStopMs: 50 } });
  await h.alias.handle(1, { action: 'start', mode: 'trace' });
  const pending = h.alias.handle(1, { action: 'stop' });
  await flush();
  h.clock.advance(50);
  await assert.rejects(pending, (error) => error.code === 'TRACE_STOP_TIMEOUT');
  assert.deepEqual(h.detachCalls, [1]);
  assert.equal(h.clock.pending(), 0);
  h.alias.onEvent(1, 'Tracing.tracingComplete', {});
  assert.deepEqual(h.detachCalls, [1], 'late completion cannot clean up twice');
});

test('MAIN-01 extension alias bounds CDP commands and preserves legacy error strings', async () => {
  const h = harness({ sendCommand: () => new Promise(() => {}), deadlines: { commandMs: 50 } });
  const pending = h.alias.handle(1, { action: 'start', mode: 'cpu' });
  await flush();
  h.clock.advance(50);
  await assert.rejects(pending, (error) => error.code === 'CDP_COMMAND_TIMEOUT');
  assert.deepEqual(h.detachCalls, [1]);
  assert.equal(h.clock.pending(), 0);

  const errors = harness();
  await assert.rejects(errors.alias.handle(1, { action: 'stop' }), /No active trace for this tab\. Start one with browser_trace action start\./);
  await errors.alias.handle(1, { action: 'start', mode: 'cpu' });
  await assert.rejects(errors.alias.handle(1, { action: 'start', mode: 'cpu' }), /A trace is already active for this tab\. Stop it before starting another\./);
  await assert.rejects(errors.alias.handle(1, { action: 'invalid' }), /browser_trace action must be start, stop, or status\./);
  await errors.alias.handle(1, { action: 'stop' });
});

test('MAIN-01 extension alias remove cleans local timers and waiters without remote commands', async () => {
  const h = harness({ completeOnEnd: false });
  await h.alias.handle(1, { action: 'start', mode: 'trace' });
  const pending = h.alias.handle(1, { action: 'stop' });
  await flush();
  const before = h.calls.length;
  h.alias.remove(1);
  await assert.rejects(pending, (error) => error.code === 'TRACE_SESSION_CLOSED');
  assert.equal(h.calls.length, before, 'remove issues no new remote command and never doubles Tracing.end');
  assert.equal(h.clock.pending(), 0);
  assert.equal(h.detachCalls.length, 0);
});

test('MAIN-01 real MV3 background routes trace events through the bounded deprecated alias', async () => {
  const env = await loadBackground({ tabs: [{ id: 1, url: 'https://example.test/', title: 'Synthetic' }] });
  await env.request('browser.select', { tab_id: 1, confirm: true });
  const started = await env.request('browser.trace', {
    tab_id: 1,
    action: 'start',
    mode: 'trace',
    categories: 'devtools.timeline',
  });
  assert.equal(started.active, true);
  assert.equal(started.deprecated, true);
  assert.equal(started.alias_of, 'browser_trace');
  env.state.events.debuggerEvent.fire({ tabId: 1 }, 'Tracing.dataCollected', {
    value: [{ name: 'RunTask' }, { name: 'RunTask' }, { name: 'FunctionCall' }],
  });
  const pending = env.request('browser.trace', { tab_id: 1, action: 'stop' });
  await flush();
  env.state.events.debuggerEvent.fire({ tabId: 1 }, 'Tracing.tracingComplete', {});
  const stopped = await pending;
  assert.equal(stopped.active, false);
  assert.equal(stopped.completed, true);
  assert.equal(stopped.event_count, 3);
  assert.equal(stopped.capture.events, 3);
  assert.equal(stopped.capture.truncated, false);
  assert.deepEqual(stopped.top_events[0], { name: 'RunTask', count: 2 });
  assert.equal(stopped.deprecated, true);
});
