// REL-12 ratified capture bounds for runtime tracing.
//
// Captured runtime-trace data is bounded by BOTH:
//   - 50,000 trace events, AND
//   - 64 MiB of captured data (UTF-8 bytes of the JSON serialization),
// and the CPU profile counts against the same 64 MiB byte budget — it is not
// exempt. Events beyond either bound are dropped and reported honestly via
// truncated/dropped counters; an indivisible capture (CPU profile) that would
// exceed the byte budget is rejected so the caller can fail honestly.
//
// This module is dependency-free and shared by the server and MV3 alias.

export const RUNTIME_TRACE_BOUNDS = Object.freeze({
  maxEvents: 50000,
  maxCaptureBytes: 64 * 1024 * 1024,
});

// The /json/list discovery body is bounded BEFORE it is parsed: a malicious or
// broken endpoint cannot force an unbounded read/parse. 1 MiB bounds a target
// list with thousands of entries while staying far above any legitimate list.
export const RUNTIME_TRACE_DISCOVERY_MAX_BODY_BYTES = 1024 * 1024;

export class RuntimeTraceBoundsError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RuntimeTraceBoundsError';
    this.code = code;
  }
}

function invalid(message) {
  return new RuntimeTraceBoundsError('BOUNDS_INVALID', message);
}

const encoder = new TextEncoder();

/** UTF-8 byte length of a string. */
export function utf8ByteLength(text) {
  return encoder.encode(String(text ?? '')).length;
}

/** UTF-8 byte length of the JSON serialization of `value` (0 for undefined). */
export function byteLengthOf(value) {
  const text = JSON.stringify(value);
  if (text === undefined) return 0;
  return encoder.encode(text).length;
}

function assertBounds(bounds) {
  if (typeof bounds !== 'object' || bounds === null || Array.isArray(bounds)) {
    throw invalid('bounds must be an object with maxEvents and maxCaptureBytes.');
  }
  for (const key of ['maxEvents', 'maxCaptureBytes']) {
    const value = bounds[key];
    if (!Number.isInteger(value) || value < 1) {
      throw invalid(`${key} must be a positive integer.`);
    }
    // F6: the exported constructor is an edge too — it can never raise the
    // ratified upper bounds, only lower them.
    if (value > RUNTIME_TRACE_BOUNDS[key]) {
      throw invalid(`${key} must not exceed the ratified ${RUNTIME_TRACE_BOUNDS[key]}.`);
    }
  }
  return Object.freeze({ maxEvents: bounds.maxEvents, maxCaptureBytes: bounds.maxCaptureBytes });
}

/**
 * Resolve capture bounds from partial overrides. Overrides may lower the
 * ratified bounds (tests, tuning) but can never raise them.
 */
export function resolveBounds(overrides = {}) {
  if (overrides === undefined || overrides === null) return RUNTIME_TRACE_BOUNDS;
  if (typeof overrides !== 'object' || Array.isArray(overrides)) throw invalid('bounds must be an object.');
  const resolved = { ...RUNTIME_TRACE_BOUNDS };
  for (const [key, value] of Object.entries(overrides)) {
    if (key !== 'maxEvents' && key !== 'maxCaptureBytes') throw invalid(`unknown bound "${key}".`);
    if (!Number.isInteger(value) || value < 1 || value > RUNTIME_TRACE_BOUNDS[key]) {
      throw invalid(`${key} must be an integer between 1 and ${RUNTIME_TRACE_BOUNDS[key]}.`);
    }
    resolved[key] = value;
  }
  return Object.freeze(resolved);
}

/**
 * A per-session captured-data budget. Tracks retained events/bytes and dropped
 * overflow honestly. tryAddEvent/tryAddCaptureBytes never throw for overflow;
 * they return { accepted, reason } where reason is 'event_limit' | 'byte_limit'
 * | null.
 */
export class CaptureBudget {
  constructor(bounds = RUNTIME_TRACE_BOUNDS) {
    this.bounds = assertBounds(bounds);
    this.eventCount = 0;
    this.byteCount = 0;
    this.droppedEventCount = 0;
    this.droppedByteCount = 0;
    this.truncated = false;
  }

  tryAddEvent(event) {
    // F11: measure first so EVERY drop — event-limit included — accounts the
    // dropped event's bytes honestly.
    const bytes = byteLengthOf(event);
    if (this.eventCount >= this.bounds.maxEvents) {
      this.droppedEventCount += 1;
      this.droppedByteCount += bytes;
      this.truncated = true;
      return { accepted: false, reason: 'event_limit' };
    }
    if (this.byteCount + bytes > this.bounds.maxCaptureBytes) {
      this.droppedEventCount += 1;
      this.droppedByteCount += bytes;
      this.truncated = true;
      return { accepted: false, reason: 'byte_limit' };
    }
    this.eventCount += 1;
    this.byteCount += bytes;
    return { accepted: true, reason: null };
  }

  /**
   * Account an indivisible capture (for example a CPU profile) against the same
   * byte budget. Returns { accepted, reason }; rejected bytes are not retained.
   */
  tryAddCaptureBytes(bytes) {
    if (!Number.isInteger(bytes) || bytes < 0) throw invalid('capture bytes must be a non-negative integer.');
    if (this.byteCount + bytes > this.bounds.maxCaptureBytes) {
      this.droppedByteCount += bytes;
      this.truncated = true;
      return { accepted: false, reason: 'byte_limit' };
    }
    this.byteCount += bytes;
    return { accepted: true, reason: null };
  }

  snapshot() {
    return {
      events: this.eventCount,
      bytes: this.byteCount,
      dropped_events: this.droppedEventCount,
      dropped_bytes: this.droppedByteCount,
      truncated: this.truncated,
      max_events: this.bounds.maxEvents,
      max_capture_bytes: this.bounds.maxCaptureBytes,
    };
  }
}
