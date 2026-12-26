import { PAGE_RESULT_MAX_CHARS } from './result-bounds.mjs';

// Shared, dependency-free performance metric reduction and page measurement.
// The builder serializes these exact functions into browser.evaluate; tests also
// execute that generated artifact in a fresh VM realm so no module-scope helper
// can accidentally be required by the page.

export function normalizePerformanceMetricsOptions(options = {}) {
  const durationMs = options?.duration_ms ?? 1000;
  const limit = options?.limit ?? 100;
  const include = options?.include ?? ['long_tasks', 'resources', 'vitals', 'memory'];
  const format = options?.format ?? 'summary';
  const maxEvents = options?.maxEvents ?? 50000;
  const maxCaptureBytes = options?.maxCaptureBytes ?? 64 * 1024 * 1024;
  const maxResultChars = options?.maxResultChars ?? PAGE_RESULT_MAX_CHARS;
  if (!Number.isInteger(durationMs) || durationMs < 100 || durationMs > 10000) {
    throw new RangeError('duration_ms must be an integer between 100 and 10000.');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new RangeError('limit must be an integer between 1 and 200.');
  }
  const allowed = new Set(['long_tasks', 'resources', 'vitals', 'memory']);
  if (!Array.isArray(include) || include.length > 8 || include.some((item) => !allowed.has(item))) {
    throw new RangeError('include contains an unsupported metric group.');
  }
  if (!['summary', 'json', 'trace'].includes(format)) throw new RangeError('format must be summary, json, or trace.');
  if (!Number.isInteger(maxEvents) || maxEvents < 1 || maxEvents > 50000) {
    throw new RangeError('maxEvents must be an integer between 1 and the ratified 50000.');
  }
  if (!Number.isInteger(maxCaptureBytes) || maxCaptureBytes < 1 || maxCaptureBytes > 64 * 1024 * 1024) {
    throw new RangeError('maxCaptureBytes must be an integer between 1 and the ratified 67108864.');
  }
  if (!Number.isInteger(maxResultChars) || maxResultChars < 1 || maxResultChars > PAGE_RESULT_MAX_CHARS) {
    throw new RangeError(`maxResultChars must be an integer between 1 and ${PAGE_RESULT_MAX_CHARS}.`);
  }
  return {
    duration_ms: durationMs,
    limit,
    include: [...new Set(include)],
    format,
    maxEvents,
    maxCaptureBytes,
    maxResultChars,
  };
}

export function reduceCoreWebVitals(entries = {}, options = {}) {
  const maxEvents = options?.maxEvents ?? 50000;
  if (!Number.isInteger(maxEvents) || maxEvents < 1 || maxEvents > 50000) {
    throw new RangeError('maxEvents must be an integer between 1 and the ratified 50000.');
  }
  const layoutShifts = Array.isArray(entries?.layoutShifts) ? entries.layoutShifts : [];
  const largestContentfulPaints = Array.isArray(entries?.largestContentfulPaints) ? entries.largestContentfulPaints : [];
  const events = Array.isArray(entries?.events) ? entries.events : [];
  const firstInput = Array.isArray(entries?.firstInput) ? entries.firstInput : [];
  const totalEvents = layoutShifts.length + largestContentfulPaints.length + events.length + firstInput.length;
  if (totalEvents > maxEvents) {
    throw new RangeError(`CORE_WEB_VITALS_EVENT_LIMIT_EXCEEDED: received ${totalEvents}, limit ${maxEvents}.`);
  }
  const finite = (value) => typeof value === 'number' && Number.isFinite(value);
  const hiddenAt = finite(entries?.hiddenAt) ? entries.hiddenAt : null;
  const eligible = (entry) => entry && finite(entry.startTime);
  const lcpEligible = (entry) => eligible(entry) && (hiddenAt === null || entry.startTime <= hiddenAt);
  const byStartTime = (left, right) => left.entry.startTime - right.entry.startTime || left.index - right.index;

  const lcpCandidates = largestContentfulPaints
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => lcpEligible(entry))
    .sort(byStartTime);
  const finalLcp = lcpCandidates.at(-1)?.entry ?? null;
  let lcpElementTag = null;
  if (finalLcp?.element && typeof finalLcp.element.tagName === 'string') {
    const tag = finalLcp.element.tagName.toUpperCase();
    if (/^[A-Z][A-Z0-9-]{0,19}$/.test(tag)) lcpElementTag = tag;
  }
  const renderTime = finalLcp && finite(finalLcp.renderTime) && finalLcp.renderTime > 0 ? finalLcp.renderTime : null;
  const loadTime = finalLcp && finite(finalLcp.loadTime) && finalLcp.loadTime > 0 ? finalLcp.loadTime : null;
  const lcpValue = finalLcp ? (renderTime ?? loadTime ?? finalLcp.startTime) : null;

  // CLS and INP are lifetime metrics: unlike LCP they resume after a page is
  // visible again, so the first-hide cutoff is deliberately NOT applied here.
  const shifts = layoutShifts
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => eligible(entry) && finite(entry.value) && entry.value > 0 && entry.hadRecentInput !== true)
    .sort(byStartTime);
  let cls = 0;
  let windowValue = 0;
  let windowStart = null;
  let previousStart = null;
  for (const { entry } of shifts) {
    if (windowStart === null || entry.startTime - previousStart > 1000 || entry.startTime - windowStart > 5000) {
      windowValue = 0;
      windowStart = entry.startTime;
    }
    windowValue += entry.value;
    previousStart = entry.startTime;
    cls = Math.max(cls, windowValue);
  }

  const interactions = new Map();
  for (const entry of events) {
    if (!eligible(entry) || !finite(entry.duration) || entry.duration <= 0 || !finite(entry.interactionId) || entry.interactionId <= 0) continue;
    const key = String(entry.interactionId);
    interactions.set(key, Math.max(interactions.get(key) ?? 0, entry.duration));
  }
  const durations = [...interactions.values()].sort((left, right) => left - right);
  const inp = durations.length > 0 ? durations[Math.ceil(durations.length * 0.98) - 1] : null;

  let firstInputDelay = null;
  let firstInputStart = null;
  for (const entry of firstInput) {
    if (!eligible(entry) || !finite(entry.processingStart)) continue;
    if (firstInputStart === null || entry.startTime < firstInputStart) {
      firstInputStart = entry.startTime;
      firstInputDelay = Math.max(0, entry.processingStart - entry.startTime);
    }
  }

  return {
    lcp: lcpValue,
    lcp_start_time: finalLcp?.startTime ?? null,
    lcp_element_tag: lcpElementTag,
    lcp_final: hiddenAt !== null,
    cls: Number(cls.toFixed(6)),
    inp,
    inp_interaction_count: interactions.size,
    first_input_delay: firstInputDelay,
    scope: 'buffered_history_and_measurement_window',
  };
}

export async function measurePerformanceMetrics(options = {}, runtime = globalThis) {
  const normalized = normalizePerformanceMetricsOptions(options);
  const { duration_ms: durationMs, limit, include, maxEvents, maxCaptureBytes, maxResultChars } = normalized;
  if (!runtime?.performance || typeof runtime.setTimeout !== 'function') {
    throw new TypeError('A browser performance runtime is required.');
  }
  const includeLongTasks = include.includes('long_tasks');
  const includeResources = include.includes('resources');
  const includeVitals = include.includes('vitals');
  const includeMemory = include.includes('memory');
  const collections = { layoutShifts: [], largestContentfulPaints: [], events: [], firstInput: [] };
  const kinds = { layoutShift: 'layoutShifts', lcp: 'largestContentfulPaints', event: 'events', firstInput: 'firstInput' };
  const encoder = includeVitals ? new runtime.TextEncoder() : null;
  let eventCount = 0;
  let byteCount = 0;
  let droppedEventCount = 0;
  let droppedByteCount = 0;
  let truncated = false;
  const finiteOrNull = (value) => typeof value === 'number' && Number.isFinite(value) ? value : null;
  const cleanTag = (element) => {
    if (!element || typeof element.tagName !== 'string') return null;
    const tag = element.tagName.toUpperCase();
    return /^[A-Z][A-Z0-9-]{0,19}$/.test(tag) ? tag : null;
  };
  const add = (kind, entry) => {
    let sanitized;
    if (kind === 'layoutShift') {
      sanitized = { startTime: finiteOrNull(entry?.startTime), value: finiteOrNull(entry?.value), hadRecentInput: entry?.hadRecentInput === true };
    } else if (kind === 'lcp') {
      sanitized = {
        startTime: finiteOrNull(entry?.startTime),
        renderTime: finiteOrNull(entry?.renderTime),
        loadTime: finiteOrNull(entry?.loadTime),
        size: finiteOrNull(entry?.size),
        element: entry?.element ? { tagName: cleanTag(entry.element) } : null,
      };
    } else if (kind === 'event') {
      sanitized = {
        startTime: finiteOrNull(entry?.startTime),
        duration: finiteOrNull(entry?.duration),
        interactionId: finiteOrNull(entry?.interactionId),
        processingStart: finiteOrNull(entry?.processingStart),
      };
    } else {
      sanitized = { startTime: finiteOrNull(entry?.startTime), processingStart: finiteOrNull(entry?.processingStart) };
    }
    const bytes = encoder.encode(JSON.stringify(sanitized)).length;
    if (eventCount >= maxEvents || byteCount + bytes > maxCaptureBytes) {
      droppedEventCount += 1;
      droppedByteCount += bytes;
      truncated = true;
      return false;
    }
    eventCount += 1;
    byteCount += bytes;
    collections[kinds[kind]].push(sanitized);
    return true;
  };
  const capture = () => ({
    events: eventCount,
    bytes: byteCount,
    dropped_events: droppedEventCount,
    dropped_bytes: droppedByteCount,
    truncated,
    max_events: maxEvents,
    max_capture_bytes: maxCaptureBytes,
  });

  const legacy = { lcp: null, cls: 0, inp: null };
  const longTasks = [];
  const observers = [];
  const pushLongTask = (entry) => {
    longTasks.push({ startTime: entry?.startTime, duration: entry?.duration, name: String(entry?.name ?? '').slice(0, 120) });
    longTasks.sort((left, right) => right.duration - left.duration || left.startTime - right.startTime);
    if (longTasks.length > limit) longTasks.length = limit;
  };
  const observe = (type, options, callback) => {
    try {
      if (typeof runtime.PerformanceObserver !== 'function') return;
      const observer = new runtime.PerformanceObserver((list) => {
        for (const entry of list.getEntries()) callback(entry);
      });
      observers.push(observer);
      observer.observe({ type, ...options });
    } catch { /* Unsupported entry types remain null/empty, as before. */ }
  };
  let hiddenAt = null;
  const onVisibilityChange = () => {
    if (hiddenAt === null && runtime.document?.visibilityState === 'hidden') hiddenAt = runtime.performance.now();
  };
  let timer = null;

  const fitResult = (value) => {
    if (JSON.stringify(value ?? null).length <= maxResultChars) return value;
    const fitted = { ...value, result_truncated: { long_tasks: 0, resources: 0, memory: false } };
    while (JSON.stringify(fitted).length > maxResultChars) {
      const longTaskCount = Array.isArray(fitted.long_tasks) ? fitted.long_tasks.length : 0;
      const resourceCount = Array.isArray(fitted.resources) ? fitted.resources.length : 0;
      if (longTaskCount === 0 && resourceCount === 0) break;
      const key = longTaskCount === 0 ? 'resources' : (resourceCount === 0 || longTaskCount >= resourceCount ? 'long_tasks' : 'resources');
      fitted[key] = fitted[key].slice(0, -1);
      fitted.result_truncated[key] += 1;
    }
    if (JSON.stringify(fitted).length > maxResultChars && fitted.memory !== undefined) {
      fitted.memory = undefined;
      fitted.result_truncated.memory = true;
    }
    if (JSON.stringify(fitted).length > maxResultChars) {
      const error = new Error(`Performance result exceeds the ${maxResultChars}-character limit after bounded omission.`);
      error.code = 'PERFORMANCE_RESULT_TOO_LARGE';
      throw error;
    }
    return fitted;
  };

  try {
    if (includeLongTasks) observe('longtask', { buffered: true }, pushLongTask);
    if (includeVitals) {
      observe('largest-contentful-paint', { buffered: true }, (entry) => {
        if (entry?.element) {
          legacy.lcp = {
            startTime: entry.startTime,
            renderTime: entry.renderTime ?? entry.startTime,
            loadTime: entry.loadTime ?? entry.startTime,
          };
        }
        add('lcp', entry);
      });
      observe('layout-shift', { buffered: true }, (entry) => {
        if (entry?.value > 0) legacy.cls = Number((legacy.cls + entry.value).toFixed(6));
        add('layoutShift', entry);
      });
      // Standard INP uses buffered history and the web-vitals 40 ms threshold.
      // The separate 100 ms live observer preserves the legacy last-event value.
      observe('event', { durationThreshold: 40, buffered: true }, (entry) => add('event', entry));
      observe('event', { durationThreshold: 100 }, (entry) => {
        if (entry?.duration > 0) legacy.inp = entry.duration;
      });
      observe('first-input', { buffered: true }, (entry) => add('firstInput', entry));
      runtime.document?.addEventListener?.('visibilitychange', onVisibilityChange);
      if (hiddenAt === null && runtime.document?.visibilityState === 'hidden') hiddenAt = runtime.performance.now();
    }
    const memory = includeMemory ? runtime.performance.memory ?? null : null;
    await new Promise((resolve) => { timer = runtime.setTimeout(resolve, durationMs); });

    const resources = [];
    if (includeResources) {
      for (const entry of runtime.performance.getEntriesByType('resource')) {
        resources.push({
          name: String(entry?.name ?? '').slice(0, 500),
          initiatorType: entry?.initiatorType,
          duration: entry?.duration,
          transferSize: entry?.transferSize,
          startTime: entry?.startTime,
        });
        resources.sort((left, right) => right.duration - left.duration || left.startTime - right.startTime);
        if (resources.length > limit) resources.length = limit;
      }
    }
    const full = {
      duration_ms: durationMs,
      long_tasks: includeLongTasks ? longTasks : undefined,
      resources: includeResources ? resources : undefined,
      vitals: includeVitals ? legacy : undefined,
      core_web_vitals: includeVitals ? {
        ...reduceCoreWebVitals({ ...collections, hiddenAt }, { maxEvents }),
        capture: capture(),
      } : undefined,
      memory: includeMemory ? memory : undefined,
      vitals_deprecation: includeVitals
        ? 'Deprecated: vitals.lcp/cls/inp retain legacy estimate semantics; use additive core_web_vitals.lcp/cls/inp instead.'
        : undefined,
    };
    const output = normalized.format === 'json' ? full : {
      ...full,
      long_tasks: includeLongTasks ? longTasks.length : undefined,
      resources: includeResources ? resources.length : undefined,
    };
    return fitResult(output);
  } finally {
    if (timer !== null && typeof runtime.clearTimeout === 'function') {
      try { runtime.clearTimeout(timer); } catch { /* best-effort timer cleanup */ }
    }
    for (const observer of observers) {
      try { observer.disconnect(); } catch { /* best-effort observer cleanup */ }
    }
    try { runtime.document?.removeEventListener?.('visibilitychange', onVisibilityChange); } catch { /* best-effort listener cleanup */ }
  }
}

export function buildPerformanceMetricsScript(options = {}) {
  const normalized = normalizePerformanceMetricsOptions(options);
  return `(async () => {
    const PAGE_RESULT_MAX_CHARS = ${PAGE_RESULT_MAX_CHARS};
    const normalizePerformanceMetricsOptions = ${normalizePerformanceMetricsOptions.toString()};
    const reduceCoreWebVitals = ${reduceCoreWebVitals.toString()};
    const measurePerformanceMetrics = ${measurePerformanceMetrics.toString()};
    return measurePerformanceMetrics(${JSON.stringify(normalized)});
  })()`;
}
