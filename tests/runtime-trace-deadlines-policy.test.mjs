import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RUNTIME_TRACE_DEADLINES,
  RUNTIME_TRACE_TTL_MS,
  RuntimeTracePolicyError,
  resolveCommandDeadline,
  resolveDeadlines,
  resolveTtlMs,
} from '../src/runtime-trace-deadlines-policy.mjs';
import { registerIsolation } from './test-isolation.mjs';

// REL-12: injectable separate deadlines for runtime tracing. Discovery 3s,
// connect 5s, performance command 20s default / 60s max, axe 60s capability,
// trace-stop 45s, and a 15-minute session TTL. All fixtures are synthetic.

test('ratified deadline defaults are exact', (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-deadlines-defaults-' });
  assert.equal(RUNTIME_TRACE_DEADLINES.discoveryMs, 3000);
  assert.equal(RUNTIME_TRACE_DEADLINES.connectMs, 5000);
  assert.equal(RUNTIME_TRACE_DEADLINES.commandMs, 20000);
  assert.equal(RUNTIME_TRACE_DEADLINES.commandMaxMs, 60000);
  assert.equal(RUNTIME_TRACE_DEADLINES.axeMs, 60000);
  assert.equal(RUNTIME_TRACE_DEADLINES.traceStopMs, 45000);
  assert.equal(RUNTIME_TRACE_TTL_MS, 15 * 60 * 1000);
  assert.ok(Object.isFrozen(RUNTIME_TRACE_DEADLINES));
});

test('resolveDeadlines returns the ratified defaults when no overrides are given', (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-deadlines-resolve-' });
  const resolved = resolveDeadlines();
  assert.deepEqual({ ...resolved }, { ...RUNTIME_TRACE_DEADLINES });
  assert.ok(Object.isFrozen(resolved));
  assert.deepEqual({ ...resolveDeadlines({}) }, { ...RUNTIME_TRACE_DEADLINES });
  assert.deepEqual({ ...resolveDeadlines(undefined) }, { ...RUNTIME_TRACE_DEADLINES });
});

test('resolveDeadlines allows lowering every deadline for tests and tuning', (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-deadlines-lower-' });
  const resolved = resolveDeadlines({
    discoveryMs: 50,
    connectMs: 60,
    commandMs: 70,
    axeMs: 80,
    traceStopMs: 90,
  });
  assert.equal(resolved.discoveryMs, 50);
  assert.equal(resolved.connectMs, 60);
  assert.equal(resolved.commandMs, 70);
  assert.equal(resolved.axeMs, 80);
  assert.equal(resolved.traceStopMs, 90);
  assert.equal(resolved.commandMaxMs, 60000, 'the ratified command max is not lowered by overrides');
});

test('resolveDeadlines allows raising commandMs only up to the 60s max', (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-deadlines-command-max-' });
  assert.equal(resolveDeadlines({ commandMs: 60000 }).commandMs, 60000);
  assert.equal(resolveDeadlines({ commandMs: 20001 }).commandMs, 20001);
  assert.throws(
    () => resolveDeadlines({ commandMs: 60001 }),
    (error) => {
      assert.ok(error instanceof RuntimeTracePolicyError);
      assert.equal(error.code, 'DEADLINE_INVALID');
      return true;
    },
  );
});

test('resolveDeadlines fails closed when any non-command deadline is raised above its ratified value', (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-deadlines-raise-' });
  for (const [key, value] of [
    ['discoveryMs', 3001],
    ['connectMs', 5001],
    ['axeMs', 60001],
    ['traceStopMs', 45001],
  ]) {
    assert.throws(
      () => resolveDeadlines({ [key]: value }),
      (error) => error instanceof RuntimeTracePolicyError && error.code === 'DEADLINE_INVALID',
      `expected DEADLINE_INVALID for ${key}=${value}`,
    );
  }
});

test('resolveDeadlines rejects invalid values and unknown keys', (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-deadlines-invalid-' });
  for (const bad of [0, -1, 1.5, NaN, Infinity, '3000', null, true, {}]) {
    assert.throws(
      () => resolveDeadlines({ discoveryMs: bad }),
      (error) => error instanceof RuntimeTracePolicyError && error.code === 'DEADLINE_INVALID',
      `expected DEADLINE_INVALID for discoveryMs=${String(bad)}`,
    );
  }
  assert.throws(
    () => resolveDeadlines({ bogusMs: 1000 }),
    (error) => error instanceof RuntimeTracePolicyError && error.code === 'DEADLINE_INVALID',
  );
  assert.throws(
    () => resolveDeadlines({ commandMaxMs: 1000 }),
    (error) => error instanceof RuntimeTracePolicyError && error.code === 'DEADLINE_INVALID',
    'the ratified command max itself is not overridable',
  );
});

test('resolveCommandDeadline defaults to 20s and enforces the 1..60s range', (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-deadlines-command-' });
  const deadlines = resolveDeadlines();
  assert.equal(resolveCommandDeadline(deadlines, undefined), 20000);
  assert.equal(resolveCommandDeadline(deadlines), 20000);
  assert.equal(resolveCommandDeadline(deadlines, 1), 1);
  assert.equal(resolveCommandDeadline(deadlines, 60000), 60000);
  for (const bad of [0, -5, 60001, 1.5, NaN, '20000', null]) {
    assert.throws(
      () => resolveCommandDeadline(deadlines, bad),
      (error) => error instanceof RuntimeTracePolicyError && error.code === 'DEADLINE_INVALID',
      `expected DEADLINE_INVALID for command deadline ${String(bad)}`,
    );
  }
});

test('resolveTtlMs defaults to 15 minutes and can be lowered but never raised', (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-deadlines-ttl-' });
  assert.equal(resolveTtlMs(undefined), RUNTIME_TRACE_TTL_MS);
  assert.equal(resolveTtlMs(), RUNTIME_TRACE_TTL_MS);
  assert.equal(resolveTtlMs(1000), 1000);
  assert.equal(resolveTtlMs(RUNTIME_TRACE_TTL_MS), RUNTIME_TRACE_TTL_MS);
  for (const bad of [0, -1, RUNTIME_TRACE_TTL_MS + 1, 1.5, NaN, '900000', null]) {
    assert.throws(
      () => resolveTtlMs(bad),
      (error) => error instanceof RuntimeTracePolicyError && error.code === 'TTL_INVALID',
      `expected TTL_INVALID for ${String(bad)}`,
    );
  }
});

test('F6: resolveCommandDeadline cannot be bypassed with a hand-crafted config object', (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-deadlines-f6-' });
  const forged = { commandMs: 10 ** 9, commandMaxMs: 10 ** 9 };
  assert.throws(
    () => resolveCommandDeadline(forged, 10 ** 9),
    (error) => error instanceof RuntimeTracePolicyError && error.code === 'DEADLINE_INVALID',
    'an override above the ratified 60s max must fail even when the config claims a higher max',
  );
  assert.throws(
    () => resolveCommandDeadline(forged, undefined),
    (error) => error instanceof RuntimeTracePolicyError && error.code === 'DEADLINE_INVALID',
    'a hand-crafted base commandMs above the ratified max must fail closed',
  );
  const inflatedMax = { commandMs: 20000, commandMaxMs: 10 ** 9 };
  assert.throws(
    () => resolveCommandDeadline(inflatedMax, 60001),
    (error) => error instanceof RuntimeTracePolicyError && error.code === 'DEADLINE_INVALID',
    'the ratified 60s max is the one authority, not the passed config',
  );
  assert.equal(resolveCommandDeadline(inflatedMax, 60000), 60000, 'the ratified max itself still applies');
  assert.equal(resolveCommandDeadline(inflatedMax, undefined), 20000);
});
