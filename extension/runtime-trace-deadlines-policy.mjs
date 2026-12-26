// REL-12 ratified deadlines for runtime tracing primitives.
//
// Every blocking phase of a runtime trace has its own injectable deadline so a
// slow phase can never stall the others indefinitely:
//   - discovery:  HTTP GET /json/list target discovery        (3s)
//   - connect:    WebSocket open to the page target           (5s)
//   - command:    one CDP performance command                 (20s default,
//                                                          60s absolute max)
//   - axe:        the axe-core capability (inject + run)      (60s)
//   - traceStop:  Tracing.end + tracingComplete drain         (45s)
// Sessions additionally carry a 15-minute TTL after which they are auto-stopped.
//
// Overrides may LOWER any deadline (tests, tuning) and may raise the per-command
// deadline up to the ratified 60s max, but can never raise a phase above its
// ratified value. This module is dependency-free and shared by the server and
// MV3 alias.

export const RUNTIME_TRACE_DEADLINES = Object.freeze({
  discoveryMs: 3000,
  connectMs: 5000,
  commandMs: 20000,
  commandMaxMs: 60000,
  axeMs: 60000,
  traceStopMs: 45000,
});

export const RUNTIME_TRACE_TTL_MS = 15 * 60 * 1000;

export class RuntimeTracePolicyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RuntimeTracePolicyError';
    this.code = code;
  }
}

function invalid(message) {
  return new RuntimeTracePolicyError('DEADLINE_INVALID', message);
}

function assertDeadline(key, value, max) {
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw invalid(`${key} must be an integer between 1 and ${max} ms.`);
  }
  return value;
}

const OVERRIDABLE = Object.freeze({
  discoveryMs: RUNTIME_TRACE_DEADLINES.discoveryMs,
  connectMs: RUNTIME_TRACE_DEADLINES.connectMs,
  commandMs: RUNTIME_TRACE_DEADLINES.commandMaxMs,
  axeMs: RUNTIME_TRACE_DEADLINES.axeMs,
  traceStopMs: RUNTIME_TRACE_DEADLINES.traceStopMs,
});

/**
 * Resolve a full deadline set from partial overrides. Unknown keys, invalid
 * values, the ratified commandMaxMs itself, and any raise above a phase's
 * ratified maximum fail closed with DEADLINE_INVALID.
 */
export function resolveDeadlines(overrides = {}) {
  if (overrides === undefined || overrides === null) return Object.freeze({ ...RUNTIME_TRACE_DEADLINES });
  if (typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw invalid('deadlines must be an object of millisecond overrides.');
  }
  const resolved = { ...RUNTIME_TRACE_DEADLINES };
  for (const [key, value] of Object.entries(overrides)) {
    if (key === 'commandMaxMs') {
      // Idempotent re-resolution of an already-resolved set is allowed; any
      // actual change to the ratified max fails closed.
      if (value !== RUNTIME_TRACE_DEADLINES.commandMaxMs) {
        throw invalid('commandMaxMs is ratified and cannot be overridden.');
      }
      continue;
    }
    if (!Object.hasOwn(OVERRIDABLE, key)) {
      throw invalid(`unknown or non-overridable deadline "${key}".`);
    }
    resolved[key] = assertDeadline(key, value, OVERRIDABLE[key]);
  }
  return Object.freeze(resolved);
}

/**
 * Resolve the deadline for one CDP command. Defaults to the 20s performance
 * command deadline; callers may lower it or raise it up to the 60s max.
 *
 * F6: the RATIFIED maximum is the one authority. A hand-crafted config object
 * passed to this exported edge can never raise the cap (or smuggle in an
 * over-ratified base), it can only lower it.
 */
export function resolveCommandDeadline(deadlines, override) {
  const config = deadlines ?? RUNTIME_TRACE_DEADLINES;
  const cap = Math.min(
    Number.isInteger(config.commandMaxMs) ? config.commandMaxMs : RUNTIME_TRACE_DEADLINES.commandMaxMs,
    RUNTIME_TRACE_DEADLINES.commandMaxMs,
  );
  const base = config.commandMs ?? RUNTIME_TRACE_DEADLINES.commandMs;
  assertDeadline('commandMs', base, cap);
  if (override === undefined) return base;
  return assertDeadline('command deadline', override, cap);
}

/** Resolve the session TTL: 15 minutes by default, lowerable, never raiseable. */
export function resolveTtlMs(ttlMs) {
  if (ttlMs === undefined) return RUNTIME_TRACE_TTL_MS;
  if (!Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > RUNTIME_TRACE_TTL_MS) {
    throw new RuntimeTracePolicyError('TTL_INVALID', `ttlMs must be an integer between 1 and ${RUNTIME_TRACE_TTL_MS} ms.`);
  }
  return ttlMs;
}
