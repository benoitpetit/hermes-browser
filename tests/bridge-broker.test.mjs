import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { BridgeBroker } from '../src/bridge-broker.mjs';

class FakeSocket extends EventEmitter {
  sent = [];
  send(value) { this.sent.push(JSON.parse(value)); }
}

test('broker rejects commands clearly when the extension is not connected', async () => {
  const broker = new BridgeBroker();
  await assert.rejects(broker.request('browser.tabs'), { code: 'BRIDGE_UNAVAILABLE' });
});

test('broker correlates a command response and tracks attached tabs', async () => {
  const broker = new BridgeBroker();
  const socket = new FakeSocket();
  broker.connect(socket);
  socket.emit('message', JSON.stringify({ type: 'attached_tabs', tabs: [{ id: 8, title: 'Docs', url: 'https://example.test', selected: true }] }));

  const pending = broker.request('browser.snapshot', { tab_id: 8 });
  const request = socket.sent[0];
  assert.equal(request.method, 'browser.snapshot');
  assert.deepEqual(request.params, { tab_id: 8 });
  socket.emit('message', JSON.stringify({ type: 'response', id: request.id, ok: true, result: { title: 'Docs' } }));

  assert.deepEqual(await pending, { title: 'Docs' });
  assert.deepEqual(broker.status().attachedTabs, [{ id: 8, title: 'Docs', url: 'https://example.test/', selected: true }]);
});

test('broker ignores messages queued by a superseded extension socket', () => {
  const broker = new BridgeBroker({ heartbeatTimeoutMs: 1000 });
  const previous = new FakeSocket();
  const current = new FakeSocket();
  broker.connect(previous);
  broker.connect(current);

  current.emit('message', JSON.stringify({ type: 'attached_tabs', tabs: [{ id: 9, title: 'Current', url: 'https://current.test' }] }));
  const statusBeforeStaleMessage = broker.status();
  const countersBeforeStaleMessage = broker.counters;

  previous.emit('message', JSON.stringify({ type: 'attached_tabs', tabs: [{ id: 10, title: 'Stale', url: 'https://stale.test' }] }));

  assert.deepEqual(broker.status().attachedTabs, statusBeforeStaleMessage.attachedTabs);
  assert.deepEqual(broker.counters, countersBeforeStaleMessage);
});

test('broker ignores late close and error events from a superseded socket', () => {
  const broker = new BridgeBroker({ heartbeatTimeoutMs: 1000 });
  const previous = new FakeSocket();
  const current = new FakeSocket();
  broker.connect(previous);
  broker.connect(current);

  previous.emit('close');
  previous.emit('error', new Error('late socket failure'));

  assert.equal(broker.status().connected, true);
});

test('broker fails pending commands when the extension disconnects', async () => {
  const broker = new BridgeBroker({ defaultTimeoutMs: 200 });
  const socket = new FakeSocket();
  broker.connect(socket);
  const pending = broker.request('browser.tabs');
  socket.emit('close');
  await assert.rejects(pending, { code: 'BRIDGE_DISCONNECTED' });
});

test('broker records lastSeenAt for active extension diagnostics', () => {
  const broker = new BridgeBroker();
  assert.equal(broker.lastSeenAt, null);
  const before = Date.now();
  broker.connect(new FakeSocket());
  assert.ok(broker.lastSeenAt >= before);
});

test('broker drops a silent extension connection so a new one can reconnect', async () => {
  const broker = new BridgeBroker({ heartbeatTimeoutMs: 60 });
  const socket = new FakeSocket();
  socket.closeCalls = [];
  socket.close = (code, reason) => socket.closeCalls.push({ code, reason });
  broker.connect(socket);
  assert.equal(broker.status().connected, true);
  await new Promise((resolve) => setTimeout(resolve, 140));
  assert.equal(broker.status().connected, false);
  assert.equal(socket.closeCalls[0]?.code, 1013);
  assert.match(socket.closeCalls[0]?.reason ?? '', /heartbeat/i);
});

test('REL-05 broker bounds pending requests at 1000 without rejecting existing commands', async () => {
  const broker = new BridgeBroker({ defaultTimeoutMs: 1000, heartbeatTimeoutMs: 0 });
  const socket = new FakeSocket();
  broker.connect(socket);
  const pending = Array.from({ length: 1000 }, (_, index) => broker.request('browser.tabs', { index }));
  const settled = Promise.allSettled(pending);

  await assert.rejects(broker.request('browser.tabs'), { code: 'BRIDGE_BACKPRESSURE' });
  assert.equal(socket.sent.length, 1000);
  assert.equal(broker.status().pendingRequests, 1000);

  socket.emit('message', JSON.stringify({ type: 'response', id: socket.sent[0].id, ok: true, result: { ok: true } }));
  assert.deepEqual(await pending[0], { ok: true });
  assert.equal(broker.status().pendingRequests, 999);

  socket.emit('close');
  const results = await settled;
  assert.equal(results[0].status, 'fulfilled');
  assert.ok(results.slice(1).every((result) => result.status === 'rejected'
    && result.reason?.code === 'BRIDGE_DISCONNECTED'));
});

test('REL-05 heartbeat measures command responsiveness instead of resetting on every event', async () => {
  const broker = new BridgeBroker({ defaultTimeoutMs: 100, heartbeatTimeoutMs: 60 });
  const socket = new FakeSocket();
  socket.close = () => {};
  broker.connect(socket);
  const flood = setInterval(() => {
    socket.emit('message', JSON.stringify({ type: 'browser_event', method: 'Network.requestWillBeSent', event: {} }));
  }, 10);
  try {
    await new Promise((resolve) => setTimeout(resolve, 260));
    assert.equal(broker.status().connected, false);
    assert.ok(socket.sent.some((message) => message.method === 'browser.tabs'));
  } finally {
    clearInterval(flood);
    socket.emit('close');
  }
});

test('REL-05 heartbeat stays connected when browser.tabs probes receive responses', async () => {
  const broker = new BridgeBroker({ defaultTimeoutMs: 100, heartbeatTimeoutMs: 40 });
  const socket = new FakeSocket();
  socket.close = () => {};
  const send = socket.send.bind(socket);
  socket.send = (value) => {
    send(value);
    const message = JSON.parse(value);
    if (message.method !== 'browser.tabs') return;
    queueMicrotask(() => socket.emit('message', JSON.stringify({
      type: 'response', id: message.id, ok: true, result: [],
    })));
  };
  broker.connect(socket);
  try {
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(broker.status().connected, true);
    assert.ok(socket.sent.filter((message) => message.method === 'browser.tabs').length >= 2);
  } finally {
    socket.emit('close');
  }
});

test('REL-05 broker preserves structured response error codes', async () => {
  const broker = new BridgeBroker({ heartbeatTimeoutMs: 0 });
  const socket = new FakeSocket();
  broker.connect(socket);
  const pending = broker.request('browser.bookmarks');
  const request = socket.sent[0];
  socket.emit('message', JSON.stringify({
    type: 'response',
    id: request.id,
    ok: false,
    code: 'BRIDGE_RESPONSE_TOO_LARGE',
    error: 'Browser response exceeds the transfer limit.',
  }));
  await assert.rejects(pending, { code: 'BRIDGE_RESPONSE_TOO_LARGE' });
  assert.equal(broker.status().connected, true);
});

// REL-12: optional AbortSignal propagation through broker pending requests.
// The extension protocol has no cancel frame, so an abort settles the local
// pending entry only; a late response for that id must be safely ignored and
// unrelated commands must survive (REL-05).

/** Patch a signal's listener registration to count active abort listeners. */
function countAbortListeners(signal) {
  const counter = { active: 0 };
  const originalAdd = signal.addEventListener.bind(signal);
  const originalRemove = signal.removeEventListener.bind(signal);
  signal.addEventListener = (...args) => {
    if (args[0] === 'abort') counter.active += 1;
    return originalAdd(...args);
  };
  signal.removeEventListener = (...args) => {
    if (args[0] === 'abort') counter.active -= 1;
    return originalRemove(...args);
  };
  return counter;
}

test('REL-12 broker aborts an in-flight request via AbortSignal and cleans up pending state', async () => {
  const broker = new BridgeBroker({ defaultTimeoutMs: 200, heartbeatTimeoutMs: 0 });
  const socket = new FakeSocket();
  broker.connect(socket);
  const controller = new AbortController();
  const pending = broker.request('browser.snapshot', { tab_id: 8 }, 200, { signal: controller.signal });
  assert.equal(broker.status().pendingRequests, 1);

  controller.abort();
  await assert.rejects(pending, { code: 'BRIDGE_ABORTED' });
  assert.equal(broker.status().pendingRequests, 0, 'an aborted request must leave the pending map');
  assert.equal(broker.status().connected, true, 'aborting one command must not drop the connection');
});

test('REL-12 broker rejects an already-aborted signal without sending the command', async () => {
  const broker = new BridgeBroker({ heartbeatTimeoutMs: 0 });
  const socket = new FakeSocket();
  broker.connect(socket);
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    broker.request('browser.tabs', {}, 100, { signal: controller.signal }),
    { code: 'BRIDGE_ABORTED' },
  );
  assert.equal(socket.sent.length, 0, 'an aborted request must not reach the extension');
  assert.equal(broker.status().pendingRequests, 0);
});

test('REL-12 broker ignores a late response for an aborted request and keeps unrelated commands alive', async () => {
  const broker = new BridgeBroker({ defaultTimeoutMs: 200, heartbeatTimeoutMs: 0 });
  const socket = new FakeSocket();
  broker.connect(socket);
  const controller = new AbortController();
  const aborted = broker.request('browser.slow', {}, 200, { signal: controller.signal });
  const unrelated = broker.request('browser.other', {}, 200);
  const abortedId = socket.sent[0].id;
  const unrelatedId = socket.sent[1].id;

  controller.abort();
  await assert.rejects(aborted, { code: 'BRIDGE_ABORTED' });

  // The extension may still answer the aborted command; the late response
  // must be ignored without disturbing broker state.
  socket.emit('message', JSON.stringify({ type: 'response', id: abortedId, ok: true, result: { late: true } }));
  assert.equal(broker.status().pendingRequests, 1, 'only the unrelated request remains pending');

  socket.emit('message', JSON.stringify({ type: 'response', id: unrelatedId, ok: true, result: { ok: true } }));
  assert.deepEqual(await unrelated, { ok: true }, 'REL-05 unrelated-command survival under abort');
  assert.equal(broker.status().pendingRequests, 0);
  assert.equal(broker.status().connected, true);
});

test('REL-12 broker removes the abort listener when a request settles normally', async () => {
  const broker = new BridgeBroker({ heartbeatTimeoutMs: 0 });
  const socket = new FakeSocket();
  broker.connect(socket);
  const controller = new AbortController();
  const listeners = countAbortListeners(controller.signal);

  const pending = broker.request('browser.tabs', {}, 1000, { signal: controller.signal });
  assert.equal(listeners.active, 1);
  socket.emit('message', JSON.stringify({ type: 'response', id: socket.sent[0].id, ok: true, result: [] }));
  assert.deepEqual(await pending, []);
  assert.equal(listeners.active, 0, 'a settled request must not leak abort listeners');

  controller.abort(); // late abort must be a safe no-op
  assert.equal(broker.status().pendingRequests, 0);
  assert.equal(broker.status().connected, true);
});

test('REL-12 broker timeout settles cleanly with an attached signal', async () => {
  const broker = new BridgeBroker({ heartbeatTimeoutMs: 0 });
  const socket = new FakeSocket();
  broker.connect(socket);
  const controller = new AbortController();
  const listeners = countAbortListeners(controller.signal);

  const pending = broker.request('browser.tabs', {}, 60, { signal: controller.signal });
  await assert.rejects(pending, { code: 'BRIDGE_TIMEOUT' });
  assert.equal(listeners.active, 0, 'a timed-out request must not leak abort listeners');
  assert.equal(broker.status().pendingRequests, 0);

  controller.abort(); // late abort must be a safe no-op
  assert.equal(broker.status().pendingRequests, 0);
});

test('REL-12 broker disconnect rejects pending requests and cleans up their abort listeners', async () => {
  const broker = new BridgeBroker({ heartbeatTimeoutMs: 0 });
  const socket = new FakeSocket();
  broker.connect(socket);
  const controller = new AbortController();
  const listeners = countAbortListeners(controller.signal);

  const pending = broker.request('browser.tabs', {}, 1000, { signal: controller.signal });
  assert.equal(listeners.active, 1);
  socket.emit('close');
  await assert.rejects(pending, { code: 'BRIDGE_DISCONNECTED' });
  assert.equal(listeners.active, 0, 'disconnect must remove abort listeners');

  controller.abort(); // late abort must be a safe no-op
  assert.equal(broker.status().pendingRequests, 0);
});

test('F1 heartbeat skips backpressure without disconnecting; pending commands settle by their own timeouts', async () => {
  const broker = new BridgeBroker({ defaultTimeoutMs: 120, heartbeatTimeoutMs: 40, maxPendingRequests: 2 });
  const socket = new FakeSocket();
  socket.closeCalls = [];
  socket.close = (code, reason) => socket.closeCalls.push({ code, reason });
  // Answer heartbeat probes only; the two slow commands are never answered.
  const send = socket.send.bind(socket);
  socket.send = (value) => {
    send(value);
    const message = JSON.parse(value);
    if (message.method !== 'browser.tabs') return;
    queueMicrotask(() => socket.emit('message', JSON.stringify({
      type: 'response', id: message.id, ok: true, result: [],
    })));
  };
  broker.connect(socket);

  // Fill the pending map to maxPendingRequests with commands the extension
  // never answers; they must settle by their own timeouts (~120ms).
  const first = broker.request('browser.slow', { n: 1 });
  const second = broker.request('browser.slow', { n: 2 });
  assert.equal(broker.status().pendingRequests, 2);
  const firstSettled = assert.rejects(first, { code: 'BRIDGE_TIMEOUT' });
  const secondSettled = assert.rejects(second, { code: 'BRIDGE_TIMEOUT' });
  // Guard against unhandled-rejection noise on the red path; awaited below.
  firstSettled.catch(() => {});
  secondSettled.catch(() => {});

  // Heartbeat probes at ~40ms and ~80ms find the pending map full: each must
  // skip on backpressure (no probe frame sent, no disconnect, no rejection of
  // the unrelated pending commands).
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(broker.status().connected, true, 'heartbeat backpressure must not drop the socket');
  assert.equal(socket.closeCalls.length, 0, 'no heartbeat close may happen under backpressure');
  assert.equal(broker.status().pendingRequests, 2, 'unrelated pending commands must not be rejected early');
  assert.equal(
    socket.sent.filter((message) => message.method === 'browser.tabs').length,
    0,
    'a skipped probe must not reach the extension',
  );

  // The pending commands settle by their own timeouts, not by a disconnect.
  await firstSettled;
  await secondSettled;
  assert.equal(broker.status().connected, true);

  // Once the map drains, probes flow again and the connection stays up.
  await new Promise((resolve) => setTimeout(resolve, 140));
  assert.equal(broker.status().connected, true, 'socket must stay connected after the backlog drains');
  assert.ok(
    socket.sent.some((message) => message.method === 'browser.tabs'),
    'heartbeat probes must resume after the backlog drains',
  );
  socket.emit('close');
});
