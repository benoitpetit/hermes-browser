import {
  CaptureBudget,
  byteLengthOf,
  resolveBounds,
} from './runtime-trace-bounds-policy.mjs';
import {
  RUNTIME_TRACE_DEADLINES,
  RUNTIME_TRACE_TTL_MS,
  resolveDeadlines,
  resolveTtlMs,
} from './runtime-trace-deadlines-policy.mjs';
import { summarizeCpuProfile, summarizeTraceEvents } from './runtime-capture.mjs';

const DEPRECATION = 'Deprecated extension browser.trace alias; use the MCP browser_trace tool and its unified runtime tracer.';
const RETIRED_LIMIT = 32;
const defaultTimers = Object.freeze({
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (id) => clearTimeout(id),
});

export class RuntimeTraceAliasError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RuntimeTraceAliasError';
    this.code = code;
  }
}

function traceError(code, message) {
  return new RuntimeTraceAliasError(code, message);
}

/**
 * Deprecated MV3 transport alias. The server runtime tracer remains canonical
 * for MCP browser_trace; this adapter preserves the old extension bridge
 * surface while sharing capture bounds, deadlines, TTL, and summarizers.
 * MV3 can suspend timers, so status/stop also enforce lazy expiry.
 */
export function createRuntimeTraceAlias(options = {}) {
  if (typeof options.sendCommand !== 'function') throw new TypeError('sendCommand is required.');
  const sendCommand = options.sendCommand;
  const detach = typeof options.detach === 'function' ? options.detach : async () => {};
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const clock = options.timers ?? defaultTimers;
  const bounds = resolveBounds(options.bounds);
  const deadlines = resolveDeadlines(options.deadlines);
  const ttlMs = resolveTtlMs(options.ttlMs);
  const sessions = new Map();
  const retired = new Map();

  const result = (tabId, value) => ({
    tab_id: tabId,
    ...value,
    deprecated: true,
    alias_of: 'browser_trace',
    deprecation: DEPRECATION,
  });

  function retire(tabId, session, reason) {
    retired.delete(tabId);
    retired.set(tabId, { reason, at: now(), mode: session.mode });
    while (retired.size > RETIRED_LIMIT) retired.delete(retired.keys().next().value);
  }

  function cleanup(tabId, session, error = null) {
    if (session.cleanedUp) return false;
    session.cleanedUp = true;
    if (session.ttlTimer !== null) {
      clock.clearTimeout(session.ttlTimer);
      session.ttlTimer = null;
    }
    const closeError = error ?? traceError('TRACE_SESSION_CLOSED', 'The trace session was closed.');
    for (const waiter of session.waiters.splice(0)) waiter.reject(closeError);
    if (sessions.get(tabId) === session) sessions.delete(tabId);
    return true;
  }

  async function detachAfterTimeout(tabId, error) {
    if (!['CDP_COMMAND_TIMEOUT', 'TRACE_STOP_TIMEOUT'].includes(error?.code)) return;
    try { await detach(tabId); } catch { /* best-effort transport cleanup */ }
  }

  function sendWithDeadline(tabId, method, params, deadlineMs, timeoutCode = 'CDP_COMMAND_TIMEOUT') {
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const settle = (fn, value) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clock.clearTimeout(timer);
        fn(value);
      };
      const scheduled = clock.setTimeout(() => {
        settle(reject, traceError(timeoutCode, `${method} timed out after ${deadlineMs} ms.`));
      }, deadlineMs);
      timer = scheduled;
      if (settled) {
        clock.clearTimeout(scheduled);
        return;
      }
      Promise.resolve()
        .then(() => sendCommand(tabId, method, params))
        .then((value) => settle(resolve, value), (error) => settle(reject, error));
    });
  }

  function waitForTracingComplete(tabId, session, deadlineAt) {
    if (session.complete) return Promise.resolve();
    const remaining = deadlineAt - now();
    if (remaining <= 0) {
      return Promise.reject(traceError('TRACE_STOP_TIMEOUT', `Tracing did not complete within ${deadlines.traceStopMs} ms.`));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      let waiter = null;
      const settle = (fn, value) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clock.clearTimeout(timer);
        if (waiter) {
          const index = session.waiters.indexOf(waiter);
          if (index >= 0) session.waiters.splice(index, 1);
        }
        fn(value);
      };
      waiter = {
        resolve: () => settle(resolve),
        reject: (error) => settle(reject, error),
      };
      session.waiters.push(waiter);
      timer = clock.setTimeout(() => {
        settle(reject, traceError('TRACE_STOP_TIMEOUT', `Tracing did not complete within ${deadlines.traceStopMs} ms.`));
      }, remaining);
    });
  }

  function autoStop(tabId, session, reason) {
    if (session.autoStopPromise) return session.autoStopPromise;
    session.autoStopped = true;
    session.autoStopReason = reason;
    session.autoStopPromise = (async () => {
      try {
        if (session.mode === 'cpu') {
          await sendWithDeadline(tabId, 'Profiler.stop', {}, deadlines.commandMs).catch(() => {});
          await sendWithDeadline(tabId, 'Profiler.disable', {}, deadlines.commandMs).catch(() => {});
        } else {
          await sendWithDeadline(tabId, 'Tracing.end', {}, deadlines.traceStopMs, 'TRACE_STOP_TIMEOUT').catch(() => {});
        }
      } finally {
        const error = traceError('TRACE_AUTO_STOPPED', `The trace for this tab was auto-stopped (${reason}).`);
        if (cleanup(tabId, session, error)) retire(tabId, session, reason);
      }
    })();
    return session.autoStopPromise;
  }

  function armTtl(tabId, session) {
    const remaining = Math.max(0, session.expiresAt - now());
    session.ttlTimer = clock.setTimeout(() => { void autoStop(tabId, session, 'ttl'); }, remaining);
  }

  async function start(tabId, params) {
    const existing = sessions.get(tabId);
    if (existing) {
      if (!existing.autoStopped && now() < existing.expiresAt) {
        throw new Error('A trace is already active for this tab. Stop it before starting another.');
      }
      await autoStop(tabId, existing, existing.autoStopReason ?? 'ttl');
    }
    retired.delete(tabId);
    const mode = params.mode === 'trace' ? 'trace' : 'cpu';
    const startedAt = now();
    const session = {
      mode,
      startedAt,
      expiresAt: startedAt + ttlMs,
      chunks: [],
      budget: new CaptureBudget(bounds),
      complete: false,
      waiters: [],
      categories: null,
      ttlTimer: null,
      cleanedUp: false,
      autoStopped: false,
      autoStopReason: null,
      autoStopPromise: null,
    };
    sessions.set(tabId, session);
    try {
      if (mode === 'cpu') {
        await sendWithDeadline(tabId, 'Profiler.enable', {}, deadlines.commandMs);
        const interval = Math.min(1000000, Math.max(100, Math.round(Number(params.sampling_interval_us ?? 1000))));
        await sendWithDeadline(tabId, 'Profiler.setSamplingInterval', { interval }, deadlines.commandMs);
        await sendWithDeadline(tabId, 'Profiler.start', {}, deadlines.commandMs);
      } else {
        session.categories = String(params.categories ?? 'devtools.timeline,v8.execute').slice(0, 500);
        await sendWithDeadline(tabId, 'Tracing.start', { categories: session.categories, transferMode: 'ReportEvents' }, deadlines.commandMs);
      }
      armTtl(tabId, session);
      return result(tabId, {
        active: true,
        mode,
        started_at: startedAt,
        expires_at: session.expiresAt,
        ttl_ms: ttlMs,
      });
    } catch (error) {
      cleanup(tabId, session, error);
      await detachAfterTimeout(tabId, error);
      throw error;
    }
  }

  async function stop(tabId) {
    const session = sessions.get(tabId);
    if (!session) {
      const retiredInfo = retired.get(tabId);
      if (retiredInfo) {
        throw traceError('TRACE_AUTO_STOPPED', `The trace for this tab was already auto-stopped (${retiredInfo.reason}). Start a new trace with browser_trace action start.`);
      }
      throw new Error('No active trace for this tab. Start one with browser_trace action start.');
    }
    if (session.autoStopped || now() >= session.expiresAt) {
      await autoStop(tabId, session, session.autoStopReason ?? 'ttl');
      throw traceError('TRACE_AUTO_STOPPED', `The trace for this tab reached its ${ttlMs} ms TTL and was auto-stopped. Start a new trace with browser_trace action start.`);
    }
    const durationMs = now() - session.startedAt;
    let failure = null;
    try {
      if (session.mode === 'cpu') {
        const { profile } = await sendWithDeadline(tabId, 'Profiler.stop', {}, deadlines.commandMs);
        await sendWithDeadline(tabId, 'Profiler.disable', {}, deadlines.commandMs).catch(() => {});
        const profileBytes = byteLengthOf(profile ?? {});
        const capture = session.budget.tryAddCaptureBytes(profileBytes);
        if (!capture.accepted) {
          throw traceError('CAPTURE_TOO_LARGE', `The CPU profile captures ${profileBytes} bytes, exceeding the ${bounds.maxCaptureBytes}-byte captured-data bound.`);
        }
        return result(tabId, {
          mode: 'cpu',
          active: false,
          duration_ms: durationMs,
          capture: session.budget.snapshot(),
          ...summarizeCpuProfile(profile ?? {}),
        });
      }
      const stopDeadlineAt = now() + deadlines.traceStopMs;
      const remaining = stopDeadlineAt - now();
      if (remaining <= 0) throw traceError('TRACE_STOP_TIMEOUT', `Tracing did not complete within ${deadlines.traceStopMs} ms.`);
      await sendWithDeadline(tabId, 'Tracing.end', {}, remaining, 'TRACE_STOP_TIMEOUT');
      if (!session.complete) await waitForTracingComplete(tabId, session, stopDeadlineAt);
      return result(tabId, {
        mode: 'trace',
        active: false,
        duration_ms: durationMs,
        completed: session.complete,
        categories: session.categories,
        capture: session.budget.snapshot(),
        ...summarizeTraceEvents(session.chunks),
      });
    } catch (error) {
      failure = error;
      await detachAfterTimeout(tabId, error);
      throw error;
    } finally {
      cleanup(tabId, session, failure);
    }
  }

  async function status(tabId) {
    const session = sessions.get(tabId);
    if (!session) {
      const retiredInfo = retired.get(tabId);
      return result(tabId, {
        active: false,
        ...(retiredInfo ? { auto_stopped: true, auto_stop_reason: retiredInfo.reason, auto_stopped_at: retiredInfo.at } : {}),
      });
    }
    if (session.autoStopped || now() >= session.expiresAt) {
      await autoStop(tabId, session, session.autoStopReason ?? 'ttl');
      const retiredInfo = retired.get(tabId);
      return result(tabId, {
        active: false,
        auto_stopped: true,
        auto_stop_reason: retiredInfo?.reason ?? session.autoStopReason ?? 'ttl',
        ...(retiredInfo ? { auto_stopped_at: retiredInfo.at } : {}),
      });
    }
    return result(tabId, {
      active: true,
      mode: session.mode,
      started_at: session.startedAt,
      expires_at: session.expiresAt,
      ttl_ms: ttlMs,
      events: session.mode === 'trace' ? session.chunks.length : undefined,
      captured_bytes: session.budget.byteCount,
      truncated: session.budget.truncated,
    });
  }

  async function handle(tabId, params = {}) {
    if (!Number.isInteger(tabId) || tabId < 1) throw new Error('browser_trace requires a tab_id.');
    const action = params.action ?? 'status';
    if (action === 'start') return start(tabId, params);
    if (action === 'stop') return stop(tabId);
    if (action === 'status') return status(tabId);
    throw new Error('browser_trace action must be start, stop, or status.');
  }

  function onEvent(tabId, method, params = {}) {
    if (method !== 'Tracing.dataCollected' && method !== 'Tracing.tracingComplete') return false;
    const session = sessions.get(tabId);
    if (session?.mode === 'trace' && !session.cleanedUp) {
      if (method === 'Tracing.dataCollected') {
        for (const item of Array.isArray(params?.value) ? params.value : []) {
          const capture = session.budget.tryAddEvent(item);
          if (capture.accepted) session.chunks.push(item);
        }
      } else {
        session.complete = true;
        for (const waiter of session.waiters.splice(0)) waiter.resolve();
      }
    }
    return true;
  }

  function remove(tabId) {
    const session = sessions.get(tabId);
    if (session) cleanup(tabId, session, traceError('TRACE_SESSION_CLOSED', 'The trace session was closed by detach.'));
  }

  return { handle, onEvent, remove };
}
