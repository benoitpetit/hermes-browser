import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RUNTIME_TRACE_BOUNDS,
  CaptureBudget,
  RuntimeTraceBoundsError,
  byteLengthOf,
  resolveBounds,
} from '../src/runtime-trace-bounds-policy.mjs';
import { registerIsolation } from './test-isolation.mjs';

// REL-12: captured runtime-trace data is bounded by 50,000 events AND 64 MiB
// of captured data, CPU profile included. Boundary tests below use exact
// byte counts derived from JSON.stringify (ASCII => bytes === string length),
// never from the implementation's own byte counter.

const MIB = 1024 * 1024;

test('ratified bounds are exact: 50000 events and 64 MiB', (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-bounds-constants-' });
  assert.equal(RUNTIME_TRACE_BOUNDS.maxEvents, 50000);
  assert.equal(RUNTIME_TRACE_BOUNDS.maxCaptureBytes, 64 * MIB);
  assert.ok(Object.isFrozen(RUNTIME_TRACE_BOUNDS));
});

test('byteLengthOf measures UTF-8 bytes of the JSON serialization', (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-bounds-bytes-' });
  // {"n":""} is 8 ASCII bytes; each added ASCII char adds exactly 1 byte.
  assert.equal(byteLengthOf({ n: '' }), 8);
  assert.equal(byteLengthOf({ n: 'x'.repeat(92) }), 100);
  // "é" is one UTF-16 char but two UTF-8 bytes: 9 chars -> 10 bytes.
  assert.equal(byteLengthOf({ n: 'é' }), 10);
  assert.equal(byteLengthOf(undefined), 0);
  assert.equal(byteLengthOf(null), 4);
});

test('event limit: exactly 50000 events accepted, event 50001 dropped (default bounds)', (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-bounds-event-boundary-' });
  const budget = new CaptureBudget();
  for (let i = 0; i < 50000; i += 1) {
    const result = budget.tryAddEvent({ i });
    assert.equal(result.accepted, true, `event ${i + 1} must be accepted`);
  }
  assert.equal(budget.eventCount, 50000);
  assert.equal(budget.truncated, false);
  const overflow = budget.tryAddEvent({ i: 50000 });
  assert.equal(overflow.accepted, false);
  assert.equal(overflow.reason, 'event_limit');
  assert.equal(budget.eventCount, 50000, 'the 50001st event is not retained');
  assert.equal(budget.droppedEventCount, 1);
  assert.equal(budget.truncated, true);
});

test('byte limit: exactly 64 MiB accepted, 64 MiB + 1 byte rejected (default bounds)', (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-bounds-byte-boundary-' });
  const exact = new CaptureBudget();
  assert.deepEqual(exact.tryAddCaptureBytes(64 * MIB), { accepted: true, reason: null });
  assert.equal(exact.byteCount, 64 * MIB);
  assert.equal(exact.truncated, false);
  const oneMore = exact.tryAddCaptureBytes(1);
  assert.equal(oneMore.accepted, false);
  assert.equal(oneMore.reason, 'byte_limit');
  assert.equal(exact.byteCount, 64 * MIB, 'rejected bytes are not retained');
  assert.equal(exact.droppedByteCount, 1);
  assert.equal(exact.truncated, true);

  const over = new CaptureBudget();
  const rejected = over.tryAddCaptureBytes(64 * MIB + 1);
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.reason, 'byte_limit');
  assert.equal(over.byteCount, 0);
});

test('event byte limit: exact boundary accepted, boundary + 1 rejected (injected bounds)', (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-bounds-event-bytes-' });
  // {"n":"..."} with 92 ASCII padding chars serializes to exactly 100 bytes.
  const exactEvent = { n: 'x'.repeat(92) };
  assert.equal(JSON.stringify(exactEvent).length, 100, 'fixture must be exactly 100 ASCII bytes');

  const budget = new CaptureBudget({ maxEvents: 10, maxCaptureBytes: 100 });
  assert.deepEqual(budget.tryAddEvent(exactEvent), { accepted: true, reason: null });
  assert.equal(budget.byteCount, 100);
  assert.equal(budget.truncated, false);
  const oneMore = budget.tryAddEvent({ n: 'y' });
  assert.equal(oneMore.accepted, false);
  assert.equal(oneMore.reason, 'byte_limit');
  assert.equal(budget.eventCount, 1, 'the over-budget event is not retained');
  assert.equal(budget.truncated, true);

  const smaller = new CaptureBudget({ maxEvents: 10, maxCaptureBytes: 99 });
  const rejected = smaller.tryAddEvent(exactEvent);
  assert.equal(rejected.accepted, false, '100 bytes into a 99-byte budget must fail');
  assert.equal(rejected.reason, 'byte_limit');
});

test('event count limit fires independently of the byte budget', (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-bounds-count-independent-' });
  const budget = new CaptureBudget({ maxEvents: 2, maxCaptureBytes: 1000 });
  assert.equal(budget.tryAddEvent({ a: 1 }).accepted, true);
  assert.equal(budget.tryAddEvent({ a: 2 }).accepted, true);
  const third = budget.tryAddEvent({ a: 3 });
  assert.equal(third.accepted, false);
  assert.equal(third.reason, 'event_limit');
  assert.ok(budget.byteCount < 1000, 'byte budget still had room; the event limit fired');
});

test('CPU profile capture shares the same 64 MiB byte budget as trace events', (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-bounds-cpu-shared-' });
  const budget = new CaptureBudget({ maxEvents: 50000, maxCaptureBytes: 100 });
  // {"n":"..."} with 52 chars -> 60 bytes.
  const event = { n: 'x'.repeat(52) };
  assert.equal(JSON.stringify(event).length, 60);
  assert.equal(budget.tryAddEvent(event).accepted, true);
  assert.equal(budget.byteCount, 60);
  // CPU profile bytes count against the SAME budget: 60 + 40 = exactly 100.
  assert.deepEqual(budget.tryAddCaptureBytes(40), { accepted: true, reason: null });
  assert.equal(budget.byteCount, 100);
  assert.equal(budget.tryAddCaptureBytes(1).accepted, false, 'limit + 1 byte is rejected');

  const other = new CaptureBudget({ maxEvents: 50000, maxCaptureBytes: 100 });
  other.tryAddEvent(event);
  const over = other.tryAddCaptureBytes(41);
  assert.equal(over.accepted, false, '60 + 41 = 101 bytes exceeds the 100-byte budget');
  assert.equal(over.reason, 'byte_limit');
});

test('snapshot reports honest capture accounting', (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-bounds-snapshot-' });
  const budget = new CaptureBudget({ maxEvents: 1, maxCaptureBytes: 50 });
  budget.tryAddEvent({ n: 'x'.repeat(42) }); // exactly 50 bytes
  budget.tryAddEvent({ n: 'y' }); // dropped: event limit (9 bytes)
  budget.tryAddCaptureBytes(1); // dropped: byte limit (1 byte)
  assert.deepEqual(budget.snapshot(), {
    events: 1,
    bytes: 50,
    dropped_events: 1,
    dropped_bytes: 10,
    truncated: true,
    max_events: 1,
    max_capture_bytes: 50,
  });
});

test('F11: event-limit drops increment dropped bytes by the dropped event size', (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-bounds-f11-' });
  const budget = new CaptureBudget({ maxEvents: 1, maxCaptureBytes: 1000 });
  assert.equal(budget.tryAddEvent({ n: 'a' }).accepted, true);
  const dropped = { n: 'b'.repeat(20) }; // {"n":"..."} -> 28 bytes
  assert.equal(JSON.stringify(dropped).length, 28);
  const result = budget.tryAddEvent(dropped);
  assert.equal(result.accepted, false);
  assert.equal(result.reason, 'event_limit');
  assert.equal(budget.droppedEventCount, 1);
  assert.equal(budget.droppedByteCount, 28, 'an event-limit drop must account the dropped event bytes');
  assert.equal(budget.snapshot().dropped_bytes, 28);
  assert.equal(budget.byteCount, 9, 'retained bytes are unchanged');
});

test('F6: the exported CaptureBudget constructor cannot bypass ratified upper bounds', (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-bounds-f6-' });
  assert.throws(
    () => new CaptureBudget({ maxEvents: 50001, maxCaptureBytes: 1024 }),
    (error) => error instanceof RuntimeTraceBoundsError && error.code === 'BOUNDS_INVALID',
    'maxEvents above the ratified 50000 must fail closed',
  );
  assert.throws(
    () => new CaptureBudget({ maxEvents: 1, maxCaptureBytes: 64 * MIB + 1 }),
    (error) => error instanceof RuntimeTraceBoundsError && error.code === 'BOUNDS_INVALID',
    'maxCaptureBytes above the ratified 64 MiB must fail closed',
  );
  const lowered = new CaptureBudget({ maxEvents: 1, maxCaptureBytes: 1024 });
  assert.equal(lowered.bounds.maxEvents, 1, 'lowering remains allowed');
  assert.equal(lowered.bounds.maxCaptureBytes, 1024);
});

test('resolveBounds defaults to the ratified bounds and only allows lowering them', (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-bounds-resolve-' });
  assert.deepEqual({ ...resolveBounds() }, { ...RUNTIME_TRACE_BOUNDS });
  assert.deepEqual({ ...resolveBounds({ maxEvents: 5, maxCaptureBytes: 10 }) }, { maxEvents: 5, maxCaptureBytes: 10 });
  for (const bad of [
    { maxEvents: 50001 },
    { maxCaptureBytes: 64 * MIB + 1 },
    { maxEvents: 0 },
    { maxCaptureBytes: -1 },
    { maxEvents: 1.5 },
    { maxEvents: '5' },
    { bogus: 1 },
  ]) {
    assert.throws(
      () => resolveBounds(bad),
      (error) => error instanceof RuntimeTraceBoundsError && error.code === 'BOUNDS_INVALID',
      `expected BOUNDS_INVALID for ${JSON.stringify(bad)}`,
    );
  }
});

test('CaptureBudget rejects invalid constructor bounds', (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-bounds-construct-' });
  for (const bad of [{ maxEvents: 0, maxCaptureBytes: 10 }, { maxEvents: 1, maxCaptureBytes: 0 }, { maxEvents: -1, maxCaptureBytes: -1 }]) {
    assert.throws(
      () => new CaptureBudget(bad),
      (error) => error instanceof RuntimeTraceBoundsError && error.code === 'BOUNDS_INVALID',
    );
  }
});
