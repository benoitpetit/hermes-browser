import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHmac } from 'node:crypto';

import { BridgeBroker } from '../src/bridge-broker.mjs';
import {
  MAX_BOOKMARK_LIST_ENTRIES,
  MAX_BRIDGE_RESPONSE_BYTES,
  MAX_BRIDGE_RESPONSE_CHARS,
  computeBridgeProof,
  sendBridgeMessage,
} from '../extension/bridge-transport.mjs';

function socket() {
  return {
    readyState: 1,
    sent: [],
    closed: false,
    send(value) { this.sent.push(value); },
    close() { this.closed = true; },
  };
}

test('REL-05 transport uses the ratified 8M character/byte safety bounds', () => {
  assert.equal(MAX_BRIDGE_RESPONSE_CHARS, 8_000_000);
  assert.equal(MAX_BRIDGE_RESPONSE_BYTES, 8_000_000);
  const target = socket();
  assert.equal(sendBridgeMessage(target, { type: 'response', id: 'small', ok: true, result: { ok: true } }), true);
  assert.equal(target.sent.length, 1);
  assert.equal(target.closed, false);
});

test('REL-05 oversized response returns a structured error and leaves unrelated commands usable', () => {
  const target = socket();
  const accepted = sendBridgeMessage(target, {
    type: 'response', id: 'large', ok: true, result: { data: 'x'.repeat(8_000_001) },
  });
  assert.equal(accepted, false);
  assert.equal(target.sent.length, 1);
  const fallback = JSON.parse(target.sent[0]);
  assert.deepEqual(fallback, {
    type: 'response',
    id: 'large',
    ok: false,
    code: 'BRIDGE_RESPONSE_TOO_LARGE',
    error: 'Browser response exceeds the 8000000-character/8000000-byte transfer limit.',
  });
  assert.ok(target.sent[0].length < 1000);
  assert.equal(target.closed, false);

  assert.equal(sendBridgeMessage(target, { type: 'response', id: 'other', ok: true, result: { ok: true } }), true);
  assert.equal(JSON.parse(target.sent[1]).id, 'other');
});

test('REL-05 UTF-8 bytes are bounded even when character count is below the cap', () => {
  const target = socket();
  const accepted = sendBridgeMessage(target, {
    type: 'response', id: 'unicode', ok: true, result: { data: '€'.repeat(3_000_000) },
  }, { maxChars: 8_000_000, maxBytes: 8_000_000 });
  assert.equal(accepted, false);
  assert.equal(JSON.parse(target.sent[0]).code, 'BRIDGE_RESPONSE_TOO_LARGE');
  assert.equal(target.closed, false);
});

test('REL-05 exact custom boundary is accepted and one unit above is rejected', () => {
  const target = socket();
  const message = { type: 'response', id: 'boundary', ok: true, result: { data: 'abc' } };
  const serialized = JSON.stringify(message);
  const bytes = new TextEncoder().encode(serialized).length;
  assert.equal(sendBridgeMessage(target, message, { maxChars: serialized.length, maxBytes: bytes }), true);
  assert.equal(sendBridgeMessage(target, message, { maxChars: serialized.length - 1, maxBytes: bytes }), false);
  assert.equal(JSON.parse(target.sent[1]).code, 'BRIDGE_RESPONSE_TOO_LARGE');
});

test('REL-05 oversized events omit their payload and retain only a bounded method name', () => {
  const target = socket();
  const accepted = sendBridgeMessage(target, {
    type: 'browser_event', tab_id: 7, method: 'Network.responseReceived', event: { secret: 'CANARY', data: 'x'.repeat(8_000_001) },
  });
  assert.equal(accepted, false);
  const fallback = JSON.parse(target.sent[0]);
  assert.equal(fallback.type, 'browser_event');
  assert.equal(fallback.method, 'Hermes.responseTooLarge');
  assert.equal(fallback.tab_id, 7);
  assert.equal(fallback.event.original_method, 'Network.responseReceived');
  assert.ok(!target.sent[0].includes('CANARY'));
});

test('REL-05 oversized response does not reject an unrelated pending command end to end', async () => {
  const broker = new BridgeBroker({ heartbeatTimeoutMs: 0 });
  const brokerSocket = new EventEmitter();
  brokerSocket.readyState = 1;
  brokerSocket.sent = [];
  brokerSocket.send = (value) => brokerSocket.sent.push(JSON.parse(value));
  brokerSocket.close = () => {};
  const extensionSocket = {
    readyState: 1,
    send(value) { queueMicrotask(() => brokerSocket.emit('message', value)); },
  };
  broker.connect(brokerSocket);
  const large = broker.request('browser.large');
  const other = broker.request('browser.other');
  const otherResult = { ok: true };
  for (const request of brokerSocket.sent) {
    sendBridgeMessage(extensionSocket, {
      type: 'response',
      id: request.id,
      ok: true,
      result: request.method === 'browser.large' ? { data: 'x'.repeat(8_000_001) } : otherResult,
    });
  }
  await assert.rejects(large, { code: 'BRIDGE_RESPONSE_TOO_LARGE' });
  assert.deepEqual(await other, otherResult);
  assert.equal(broker.status().connected, true);
  brokerSocket.emit('close');
});

test('SEC-13 extension computeBridgeProof matches node:crypto HMAC-SHA256 and fails closed on bad input', async () => {
  const token = 'ab'.repeat(32);
  const nonce = 'cd'.repeat(32);
  const expected = createHmac('sha256', Buffer.from(token, 'utf8')).update(nonce, 'utf8').digest('hex');
  assert.equal(await computeBridgeProof(token, nonce), expected);
  assert.match(await computeBridgeProof(token, nonce), /^[0-9a-f]{64}$/);
  // The proof is bound to the exact nonce: any other nonce yields a different proof.
  assert.notEqual(await computeBridgeProof(token, 'ef'.repeat(32)), expected);
  await assert.rejects(() => computeBridgeProof('short', nonce), /token/i);
  await assert.rejects(() => computeBridgeProof(token, 'xyz'), /nonce/i);
  await assert.rejects(() => computeBridgeProof(token, 42), /nonce/i);
});

test('REL-13 extension shares one ratified bookmark entry bound with the bridge transport module', () => {
  assert.equal(MAX_BOOKMARK_LIST_ENTRIES, 10_000);
});
