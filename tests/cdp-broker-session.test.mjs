import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { createCdpBroker, cdpAuthHeaders } from '../src/cdp-broker.mjs';
import { CDP_BROKER_PROTOCOL } from '../src/cdp-broker-protocol.mjs';
import { registerIsolation } from './test-isolation.mjs';

const CREDENTIAL = '03'.repeat(32);

class ManualTransport extends EventEmitter {
  sent = [];
  closed = false;
  send(raw) {
    const message = typeof raw === 'string' ? JSON.parse(raw) : raw;
    this.sent.push(message);
  }
  close() { this.closed = true; }
}

async function makeBroker(t, timeoutMs = 100) {
  const transport = new ManualTransport();
  const broker = await createCdpBroker({ transport, credential: CREDENTIAL, requestTimeoutMs: timeoutMs });
  t.after(() => broker.close());
  return { broker, transport };
}

async function openSocket(broker, path, t) {
  const socket = new WebSocket(`${broker.webSocketEndpoint}${path}`, CDP_BROKER_PROTOCOL, {
    headers: cdpAuthHeaders(CREDENTIAL),
  });
  t.after(() => socket.terminate());
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WebSocket open timed out')), 1500);
    socket.once('open', () => { clearTimeout(timer); resolve(); });
    socket.once('error', (error) => { clearTimeout(timer); reject(error); });
  });
  assert.equal(socket.protocol, CDP_BROKER_PROTOCOL);
  return socket;
}

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return predicate();
}

async function attachPage(broker, transport, t, targetId = 'target-A', sessionId = 'session-A') {
  const socket = await openSocket(broker, `/devtools/page/${targetId}`, t);
  assert.ok(await waitFor(() => transport.sent.some((message) => message.method === 'Target.attachToTarget')));
  const attach = transport.sent.find((message) => message.method === 'Target.attachToTarget');
  transport.emit('message', { id: attach.id, result: { sessionId } });
  assert.ok(await waitFor(() => broker.sessionOwners.has(sessionId)));
  return { socket, attach, sessionId };
}

async function attachBrowser(broker, transport, t, sessionId = 'session-B') {
  const socket = await openSocket(broker, '/devtools/browser', t);
  socket.send(JSON.stringify({ id: 1, method: 'Target.attachToTarget', params: { targetId: 'target-B', flatten: true } }));
  assert.ok(await waitFor(() => transport.sent.some((message) => message.method === 'Target.attachToTarget')));
  const attach = transport.sent.find((message) => message.method === 'Target.attachToTarget');
  transport.emit('message', { id: attach.id, result: { sessionId } });
  assert.ok(await waitFor(() => broker.sessionOwners.has(sessionId)));
  return { socket, attach, sessionId };
}

function waitForClose(socket, timeoutMs = 400) {
  if (socket.readyState === WebSocket.CLOSED) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => { socket.off('close', onClose); resolve(false); }, timeoutMs);
    const onClose = () => { clearTimeout(timer); resolve(true); };
    socket.once('close', onClose);
  });
}

test('SEC-08 detach commands use params.sessionId and revoke the owned session', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-detach-command-' });
  const { broker, transport } = await makeBroker(t);
  const { socket, sessionId } = await attachBrowser(broker, transport, t);

  socket.send(JSON.stringify({ id: 2, method: 'Target.detachFromTarget', params: { sessionId } }));
  assert.ok(await waitFor(() => transport.sent.some((message) => message.method === 'Target.detachFromTarget')));
  const detach = transport.sent.find((message) => message.method === 'Target.detachFromTarget');
  assert.equal(detach.params.sessionId, sessionId);
  assert.equal(detach.sessionId, undefined, 'detach is a browser-level command');
  transport.emit('message', { id: detach.id, result: {} });
  assert.ok(await waitFor(() => !broker.sessionOwners.has(sessionId)), 'detach response must revoke ownership');
});

test('SEC-08 detached events read message.params.sessionId and close stale page sessions', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-detach-event-' });
  const { broker, transport } = await makeBroker(t);
  const { socket, sessionId } = await attachPage(broker, transport, t);

  transport.emit('message', { method: 'Target.detachedFromTarget', params: { sessionId } });
  assert.ok(await waitFor(() => !broker.sessionOwners.has(sessionId)), 'event must revoke ownership');
  assert.equal(await waitForClose(socket), true, 'stale page connection must close');
});

test('SEC-08 late attach response after timeout is detached', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-late-attach-' });
  const { broker, transport } = await makeBroker(t, 30);
  const socket = await openSocket(broker, '/devtools/page/target-late', t);
  assert.ok(await waitFor(() => transport.sent.some((message) => message.method === 'Target.attachToTarget')));
  const attach = transport.sent.find((message) => message.method === 'Target.attachToTarget');
  await new Promise((resolve) => setTimeout(resolve, 80));
  transport.emit('message', { id: attach.id, result: { sessionId: 'session-late' } });

  assert.ok(await waitFor(() => transport.sent.some((message) => message.method === 'Target.detachFromTarget'
    && message.params?.sessionId === 'session-late')), 'late session must be detached');
  const detach = transport.sent.find((message) => message.method === 'Target.detachFromTarget');
  assert.equal(detach.sessionId, undefined);
  assert.equal(socket.readyState === WebSocket.CLOSED || socket.readyState === WebSocket.CLOSING, true);
});

test('SEC-08 mismatched session responses are dropped and close the connection', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-mismatched-response-' });
  const { broker, transport } = await makeBroker(t);
  const { socket, sessionId } = await attachPage(broker, transport, t);
  const received = [];
  socket.on('message', (raw) => received.push(JSON.parse(raw.toString())));

  socket.send(JSON.stringify({ id: 42, method: 'Runtime.evaluate', params: { expression: '1 + 1' } }));
  assert.ok(await waitFor(() => transport.sent.some((message) => message.method === 'Runtime.evaluate')));
  const request = transport.sent.find((message) => message.method === 'Runtime.evaluate');
  assert.equal(request.sessionId, sessionId);
  transport.emit('message', { id: request.id, sessionId: 'session-WRONG', result: { result: { value: 2 } } });

  assert.equal(await waitForClose(socket), true);
  assert.equal(received.some((message) => message.id === 42), false, 'mismatched response must not be delivered');
});

test('SEC-08 closing a page connection detaches with params.sessionId', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-close-detach-' });
  const { broker, transport } = await makeBroker(t);
  const { socket, sessionId } = await attachPage(broker, transport, t);
  socket.terminate();
  assert.ok(await waitFor(() => transport.sent.some((message) => message.method === 'Target.detachFromTarget')));
  const detach = transport.sent.find((message) => message.method === 'Target.detachFromTarget');
  assert.equal(detach.params.sessionId, sessionId);
  assert.equal(detach.sessionId, undefined);
});
