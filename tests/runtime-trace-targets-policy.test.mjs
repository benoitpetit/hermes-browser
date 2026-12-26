import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RuntimeTraceTargetError,
  selectPageTarget,
} from '../src/runtime-trace-targets-policy.mjs';
import { registerIsolation } from './test-isolation.mjs';

// REL-12: target selection uses an exact stable targetId only. URL/title
// selection is removed; stale, ambiguous, and missing targets fail closed, and
// duplicate URL/title pairs can never select the wrong target.

function fixtureTargets() {
  return [
    { id: 'TARGET-AAA', type: 'page', url: 'https://duplicate.test/', title: 'Same Title', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/TARGET-AAA' },
    { id: 'TARGET-BBB', type: 'page', url: 'https://duplicate.test/', title: 'Same Title', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/TARGET-BBB' },
    { id: 'TARGET-CCC', type: 'worker', url: 'https://duplicate.test/', title: 'Same Title', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/TARGET-CCC' },
    { id: 'TARGET-DDD', type: 'page', url: 'https://other.test/', title: 'Other' },
  ];
}

function assertTargetError(code, fn) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof RuntimeTraceTargetError, `expected RuntimeTraceTargetError, got ${error}`);
    assert.equal(error.code, code);
    return true;
  });
}

test('exact targetId selects the correct target among duplicate URL/title pages', (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-targets-exact-' });
  const targets = fixtureTargets();
  const first = selectPageTarget(targets, { targetId: 'TARGET-AAA' });
  const second = selectPageTarget(targets, { targetId: 'TARGET-BBB' });
  assert.equal(first.id, 'TARGET-AAA');
  assert.equal(second.id, 'TARGET-BBB');
  assert.equal(first.webSocketDebuggerUrl, 'ws://127.0.0.1:9222/devtools/page/TARGET-AAA');
  assert.equal(second.webSocketDebuggerUrl, 'ws://127.0.0.1:9222/devtools/page/TARGET-BBB');
  assert.notEqual(first.webSocketDebuggerUrl, second.webSocketDebuggerUrl, 'duplicate URL/title must not collapse to one target');
});

test('url and title are never consulted for selection', (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-targets-ignore-url-' });
  const targets = fixtureTargets();
  // Even when url/title point at a DIFFERENT target, the exact targetId wins.
  const selected = selectPageTarget(targets, {
    targetId: 'TARGET-AAA',
    url: 'https://other.test/',
    title: 'Other',
  });
  assert.equal(selected.id, 'TARGET-AAA');
  // URL/title alone (the removed selection mode) fail closed.
  assertTargetError('TARGET_ID_REQUIRED', () => selectPageTarget(targets, { url: 'https://duplicate.test/', title: 'Same Title' }));
  assertTargetError('TARGET_ID_REQUIRED', () => selectPageTarget(targets, {}));
});

test('missing or invalid targetId fails closed with TARGET_ID_REQUIRED', (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-targets-required-' });
  const targets = fixtureTargets();
  for (const bad of [undefined, null, '', 0, 42, {}, ['TARGET-AAA'], false]) {
    assertTargetError('TARGET_ID_REQUIRED', () => selectPageTarget(targets, { targetId: bad }));
  }
  assertTargetError('TARGET_ID_REQUIRED', () => selectPageTarget(targets));
  assertTargetError('TARGET_ID_REQUIRED', () => selectPageTarget(targets, null));
});

test('unknown (stale) targetId fails closed with TARGET_STALE', (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-targets-stale-' });
  assertTargetError('TARGET_STALE', () => selectPageTarget(fixtureTargets(), { targetId: 'TARGET-ZZZ' }));
  assertTargetError('TARGET_STALE', () => selectPageTarget([], { targetId: 'TARGET-AAA' }));
  assertTargetError('TARGET_STALE', () => selectPageTarget(null, { targetId: 'TARGET-AAA' }));
  assertTargetError('TARGET_STALE', () => selectPageTarget('not-an-array', { targetId: 'TARGET-AAA' }));
});

test('ambiguous targetId (duplicate id entries) fails closed with TARGET_AMBIGUOUS', (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-targets-ambiguous-' });
  const targets = fixtureTargets();
  targets.push({ ...targets[0] });
  assertTargetError('TARGET_AMBIGUOUS', () => selectPageTarget(targets, { targetId: 'TARGET-AAA' }));
});

test('non-page target fails closed with TARGET_NOT_PAGE', (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-targets-not-page-' });
  assertTargetError('TARGET_NOT_PAGE', () => selectPageTarget(fixtureTargets(), { targetId: 'TARGET-CCC' }));
});

test('page target without a WebSocket debugger URL fails closed with TARGET_NO_SOCKET', (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-targets-no-socket-' });
  assertTargetError('TARGET_NO_SOCKET', () => selectPageTarget(fixtureTargets(), { targetId: 'TARGET-DDD' }));
  const emptySocket = [{ id: 'TARGET-EEE', type: 'page', url: 'https://x.test/', title: 'X', webSocketDebuggerUrl: '' }];
  assertTargetError('TARGET_NO_SOCKET', () => selectPageTarget(emptySocket, { targetId: 'TARGET-EEE' }));
});
