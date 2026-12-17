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
