import { abortableSleep } from './download-policy.mjs';

/**
 * Composition adapter for runtime measurement. The real createRuntimeTracer
 * owns measure(); the fallback exists only for older injected tracers used by
 * embedders/tests and preserves their established start/stop behavior.
 */
export async function measureRuntimeTrace(tracer, args = {}) {
  if (!tracer || typeof tracer !== 'object') throw new TypeError('A runtime tracer is required.');
  if (typeof tracer.measure === 'function') return tracer.measure(args);
  if (typeof tracer.start !== 'function' || typeof tracer.stop !== 'function') {
    throw new TypeError('The injected runtime tracer must expose measure() or start()/stop().');
  }

  const tabId = args?.tab_id;
  const durationMs = args?.durationMs ?? args?.duration_ms ?? 1000;
  if (!Number.isInteger(tabId) || tabId < 1) throw new Error('browser_trace requires a tab_id.');
  if (!Number.isInteger(durationMs) || durationMs < 100 || durationMs > 10000) {
    throw new RangeError('durationMs must be an integer between 100 and 10000 ms.');
  }
  const mode = args?.mode === 'trace' ? 'trace' : 'cpu';
  const callerSignal = args?.signal ?? null;
  let stopPromise = null;
  let abortCleanupPromise = null;
  const stopTracer = (signal = callerSignal) => {
    if (signal === null && callerSignal?.aborted) {
      abortCleanupPromise ??= Promise.resolve().then(() => tracer.stop({ tab_id: tabId, signal: null }));
      return abortCleanupPromise;
    }
    stopPromise ??= Promise.resolve().then(() => tracer.stop({ tab_id: tabId, signal }));
    return stopPromise;
  };

  try {
    await tracer.start({ ...args, tab_id: tabId, mode, signal: callerSignal });
    await abortableSleep(durationMs, callerSignal);
    return await stopTracer();
  } finally {
    // Legacy injected tracers historically received a best-effort stop even
    // when start failed. Keep that compatibility only on this fallback path.
    await stopTracer(callerSignal?.aborted ? null : callerSignal).catch(() => {});
  }
}
