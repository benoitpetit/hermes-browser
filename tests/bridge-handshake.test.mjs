// SEC-13 token handshake unit tests (src/bridge-auth.mjs).
//
// The raw pairing token must never cross the wire: the WebSocket subprotocol
// is the non-secret hermes-browser-v1 and authorization is a single-use
// random 256-bit nonce challenge answered with HMAC-SHA256(pairingToken,
// nonce). These tests pin the challenge behavior directly against the guard
// with synthetic sockets: exact proof acceptance, wrong/missing/malformed
// proof rejection, captured-proof replay to a fresh nonce, single-use nonce
// consumption, timeout fail-closed with listener/timer cleanup, the
// concurrent-handshake bound, and cross-implementation agreement with the
// extension's crypto.subtle proof (extension/bridge-transport.mjs).
//
// No real home, token file, or Chrome is touched: every fixture is synthetic.

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHmac, randomBytes } from 'node:crypto';

import {
  BRIDGE_HANDSHAKE_TIMEOUT_MS,
  MAX_PENDING_HANDSHAKES,
  BridgeHandshakeGuard,
  computeBridgeProof,
  createBridgeNonce,
  verifyBridgeProof,
} from '../src/bridge-auth.mjs';
import { computeBridgeProof as computeExtensionProof } from '../extension/bridge-transport.mjs';

const token = 'a'.repeat(64);
const otherToken = 'b'.repeat(64);

class FakeSocket extends EventEmitter {
  readyState = 1;
  sent = [];
  closeCalls = [];

  send(value) {
    this.sent.push(typeof value === 'string' ? value : value.toString());
  }

  close(code, reason) {
    this.closeCalls.push({ code, reason });
    this.readyState = 3;
    this.emit('close', code, reason);
  }

  receivedMessages() {
    return this.sent.map((value) => JSON.parse(value));
  }
}

function expectedProof(key, nonce) {
  return createHmac('sha256', Buffer.from(key, 'utf8')).update(nonce, 'utf8').digest('hex');
}

function lastChallenge(socket) {
  const frames = socket.receivedMessages();
  const challenge = frames.find((frame) => frame.type === 'auth_challenge');
  assert.ok(challenge, `expected an auth_challenge frame, got: ${JSON.stringify(frames)}`);
  return challenge;
}

test('SEC-13 handshake constants: 15 s timeout aligned with the command timeout and a declared concurrent-handshake bound', () => {
  assert.equal(BRIDGE_HANDSHAKE_TIMEOUT_MS, 15_000);
  assert.ok(Number.isInteger(MAX_PENDING_HANDSHAKES) && MAX_PENDING_HANDSHAKES >= 1);
});

test('SEC-13 nonces are random 256-bit hex and unique per challenge', () => {
  const first = createBridgeNonce();
  const second = createBridgeNonce();
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.match(second, /^[0-9a-f]{64}$/);
  assert.notEqual(first, second);
});

test('SEC-13 computeBridgeProof matches an independent node:crypto HMAC-SHA256 vector', () => {
  const nonce = createBridgeNonce();
  assert.equal(computeBridgeProof(token, nonce), expectedProof(token, nonce));
  assert.equal(computeBridgeProof(otherToken, nonce), expectedProof(otherToken, nonce));
  assert.notEqual(computeBridgeProof(token, nonce), computeBridgeProof(token, createBridgeNonce()));
});

test('SEC-13 extension crypto.subtle proof agrees byte-for-byte with the server proof', async () => {
  const nonce = createBridgeNonce();
  const extensionProof = await computeExtensionProof(token, nonce);
  assert.equal(extensionProof, computeBridgeProof(token, nonce));
  assert.equal(extensionProof, expectedProof(token, nonce));
  assert.match(extensionProof, /^[0-9a-f]{64}$/);
});

test('SEC-13 verifyBridgeProof accepts only the exact proof and never throws on malformed input', () => {
  const nonce = createBridgeNonce();
  const proof = computeBridgeProof(token, nonce);
  assert.equal(verifyBridgeProof(token, nonce, proof), true);
  assert.equal(verifyBridgeProof(token, nonce, computeBridgeProof(otherToken, nonce)), false);
  assert.equal(verifyBridgeProof(token, createBridgeNonce(), proof), false, 'a proof captured for another nonce must fail');
  for (const malformed of [undefined, null, 42, {}, '', 'xyz', proof.slice(1), `${proof}00`, proof.toUpperCase(), ` ${proof}`]) {
    assert.equal(verifyBridgeProof(token, nonce, malformed), false, `malformed proof ${JSON.stringify(malformed)} must fail closed without throwing`);
  }
  assert.equal(verifyBridgeProof('not-a-valid-token', nonce, proof), false, 'an invalid server token must fail closed');
});

test('SEC-13 guard sends exactly one nonce challenge and no other frame before authorization', () => {
  const guard = new BridgeHandshakeGuard({ pairingToken: token });
  const socket = new FakeSocket();
  let authorized = 0;
  assert.equal(guard.begin(socket, () => { authorized += 1; }), true);
  assert.equal(guard.pendingCount, 1);
  const frames = socket.receivedMessages();
  assert.equal(frames.length, 1, `only the challenge may be sent pre-auth: ${JSON.stringify(frames)}`);
  assert.equal(frames[0].type, 'auth_challenge');
  assert.match(frames[0].nonce, /^[0-9a-f]{64}$/);
  assert.equal(authorized, 0);
  assert.equal(socket.closeCalls.length, 0);
  guard.close();
});

test('SEC-13 guard authorizes on the exact proof, sends auth_ok, and cleans up listeners and timer', () => {
  const guard = new BridgeHandshakeGuard({ pairingToken: token });
  const socket = new FakeSocket();
  const authorized = [];
  guard.begin(socket, (accepted) => authorized.push(accepted));
  const { nonce } = lastChallenge(socket);
  const messageListeners = socket.listenerCount('message');
  assert.ok(messageListeners >= 1);

  socket.emit('message', JSON.stringify({ type: 'auth_response', proof: computeBridgeProof(token, nonce) }));

  assert.deepEqual(authorized, [socket], 'the exact proof authorizes this socket exactly once');
  assert.equal(guard.pendingCount, 0);
  assert.equal(socket.closeCalls.length, 0, 'an authorized socket must not be closed by the guard');
  assert.equal(socket.listenerCount('message'), messageListeners - 1, 'the guard message listener is removed after authorization');
  assert.equal(socket.listenerCount('close'), 0, 'the guard close listener is removed after authorization');
  const frames = socket.receivedMessages();
  assert.deepEqual(frames.map((frame) => frame.type), ['auth_challenge', 'auth_ok']);
  guard.close();
});

test('SEC-13 guard rejects a wrong-token proof and fails closed with full cleanup', () => {
  const guard = new BridgeHandshakeGuard({ pairingToken: token });
  const socket = new FakeSocket();
  let authorized = 0;
  guard.begin(socket, () => { authorized += 1; });
  const { nonce } = lastChallenge(socket);

  socket.emit('message', JSON.stringify({ type: 'auth_response', proof: computeBridgeProof(otherToken, nonce) }));

  assert.equal(authorized, 0);
  assert.equal(guard.pendingCount, 0);
  assert.equal(socket.closeCalls.length, 1);
  assert.equal(socket.closeCalls[0].code, 1008);
  assert.equal(socket.listenerCount('message'), 0);
  assert.equal(socket.listenerCount('close'), 0);
  assert.equal(socket.receivedMessages().some((frame) => frame.type === 'auth_ok'), false);
  guard.close();
});

test('SEC-13 captured proof replayed to a fresh nonce is rejected', () => {
  const guard = new BridgeHandshakeGuard({ pairingToken: token });
  const first = new FakeSocket();
  guard.begin(first, () => {});
  const firstChallenge = lastChallenge(first);
  const capturedProof = computeBridgeProof(token, firstChallenge.nonce);
  first.emit('message', JSON.stringify({ type: 'auth_response', proof: capturedProof }));
  assert.equal(first.closeCalls.length, 0, 'the original proof succeeds on its own nonce');

  const second = new FakeSocket();
  let authorized = 0;
  guard.begin(second, () => { authorized += 1; });
  const secondChallenge = lastChallenge(second);
  assert.notEqual(secondChallenge.nonce, firstChallenge.nonce, 'each connection gets a fresh nonce');

  second.emit('message', JSON.stringify({ type: 'auth_response', proof: capturedProof }));

  assert.equal(authorized, 0, 'the captured proof must not authorize a fresh nonce');
  assert.equal(second.closeCalls.length, 1);
  assert.equal(second.closeCalls[0].code, 1008);
  assert.equal(guard.pendingCount, 0);
  guard.close();
});

test('SEC-13 nonce is single-use: a second response on the same socket is never processed', () => {
  const guard = new BridgeHandshakeGuard({ pairingToken: token });
  const socket = new FakeSocket();
  let authorized = 0;
  guard.begin(socket, () => { authorized += 1; });
  const { nonce } = lastChallenge(socket);
  const frame = JSON.stringify({ type: 'auth_response', proof: computeBridgeProof(token, nonce) });

  socket.emit('message', frame);
  socket.emit('message', frame);
  socket.emit('message', frame);

  assert.equal(authorized, 1, 'the nonce authorizes exactly once no matter how often the proof is replayed');
  assert.equal(guard.pendingCount, 0);
  guard.close();
});

test('SEC-13 malformed frames fail closed with listener and timer cleanup', () => {
  const malformedFrames = [
    'this is not json',
    JSON.stringify(null),
    JSON.stringify({ type: 'hello', extension: {} }),
    JSON.stringify({ type: 'auth_response' }),
    JSON.stringify({ type: 'auth_response', proof: 'xyz' }),
    JSON.stringify({ type: 'auth_response', proof: 42 }),
    JSON.stringify(['auth_response']),
  ];
  for (const frame of malformedFrames) {
    const guard = new BridgeHandshakeGuard({ pairingToken: token });
    const socket = new FakeSocket();
    let authorized = 0;
    guard.begin(socket, () => { authorized += 1; });
    lastChallenge(socket);

    socket.emit('message', frame);

    assert.equal(authorized, 0, `frame ${frame} must never authorize`);
    assert.equal(socket.closeCalls.length, 1, `frame ${frame} must close the socket`);
    assert.equal(socket.closeCalls[0].code, 1008);
    assert.equal(guard.pendingCount, 0, `frame ${frame} must release the pending slot`);
    assert.equal(socket.listenerCount('message'), 0, `frame ${frame} must remove the message listener`);
    assert.equal(socket.listenerCount('close'), 0, `frame ${frame} must remove the close listener`);
    guard.close();
  }
});

test('SEC-13 handshake timeout fails closed and releases every listener and timer', async () => {
  const guard = new BridgeHandshakeGuard({ pairingToken: token, timeoutMs: 40 });
  const socket = new FakeSocket();
  let authorized = 0;
  guard.begin(socket, () => { authorized += 1; });
  lastChallenge(socket);
  assert.equal(guard.pendingCount, 1);

  await new Promise((resolve) => setTimeout(resolve, 120));

  assert.equal(authorized, 0, 'a silent peer must never be authorized');
  assert.equal(socket.closeCalls.length, 1, 'the timeout closes the unauthorized socket');
  assert.equal(socket.closeCalls[0].code, 1008);
  assert.equal(guard.pendingCount, 0, 'the timeout releases the pending slot');
  assert.equal(socket.listenerCount('message'), 0);
  assert.equal(socket.listenerCount('close'), 0);

  // A late proof after the timeout finds no pending entry and changes nothing.
  socket.emit('message', JSON.stringify({ type: 'auth_response', proof: computeBridgeProof(token, '0'.repeat(64)) }));
  assert.equal(authorized, 0);
  assert.equal(socket.closeCalls.length, 1);
  guard.close();
});

test('SEC-13 a peer that disconnects mid-handshake is cleaned up without authorizing', () => {
  const guard = new BridgeHandshakeGuard({ pairingToken: token, timeoutMs: 5000 });
  const socket = new FakeSocket();
  let authorized = 0;
  guard.begin(socket, () => { authorized += 1; });
  lastChallenge(socket);

  socket.emit('close', 1006, 'abnormal');

  assert.equal(authorized, 0);
  assert.equal(guard.pendingCount, 0);
  assert.equal(socket.listenerCount('message'), 0);
  guard.close();
});

test('SEC-13 concurrent unauthorized handshakes are bounded and slots free on settlement', () => {
  const guard = new BridgeHandshakeGuard({ pairingToken: token, maxPending: 2, timeoutMs: 5000 });
  const first = new FakeSocket();
  const second = new FakeSocket();
  const third = new FakeSocket();
  assert.equal(guard.begin(first, () => {}), true);
  assert.equal(guard.begin(second, () => {}), true);
  assert.equal(guard.pendingCount, 2);

  assert.equal(guard.begin(third, () => {}), false, 'the bound refuses excess unauthorized handshakes');
  assert.equal(third.closeCalls.length, 1, 'the refused socket is closed immediately');
  assert.equal(third.receivedMessages().length, 0, 'the refused socket is never sent a challenge');

  // Settling one handshake frees capacity for a new peer.
  const { nonce } = lastChallenge(first);
  first.emit('message', JSON.stringify({ type: 'auth_response', proof: computeBridgeProof(token, nonce) }));
  assert.equal(guard.pendingCount, 1);
  const fourth = new FakeSocket();
  assert.equal(guard.begin(fourth, () => {}), true);
  assert.equal(guard.pendingCount, 2);
  guard.close();
  assert.equal(guard.pendingCount, 0);
  assert.equal(second.closeCalls.length, 1, 'guard.close() closes still-pending sockets');
  assert.equal(fourth.closeCalls.length, 1);
});

test('SEC-13 guard close() is idempotent and never authorizes pending sockets', () => {
  const guard = new BridgeHandshakeGuard({ pairingToken: token });
  const socket = new FakeSocket();
  let authorized = 0;
  guard.begin(socket, () => { authorized += 1; });
  guard.close();
  guard.close();
  assert.equal(authorized, 0);
  assert.equal(guard.pendingCount, 0);
  assert.equal(socket.closeCalls.length, 1);
});

test('SEC-13 guard refuses to start without a valid pairing token or sane bounds', () => {
  assert.throws(() => new BridgeHandshakeGuard({ pairingToken: 'short' }), /pairing token/i);
  assert.throws(() => new BridgeHandshakeGuard({ pairingToken: token, timeoutMs: 0 }), /timeout/i);
  assert.throws(() => new BridgeHandshakeGuard({ pairingToken: token, maxPending: 0 }), /maxPending/i);
});

test('SEC-13 challenge and proof frames never contain the raw pairing token', () => {
  const guard = new BridgeHandshakeGuard({ pairingToken: token });
  const socket = new FakeSocket();
  guard.begin(socket, () => {});
  const { nonce } = lastChallenge(socket);
  const proof = computeBridgeProof(token, nonce);
  const clientFrame = JSON.stringify({ type: 'auth_response', proof });
  socket.emit('message', clientFrame);

  // Both directions on the wire: the guard's challenge/auth_ok and the
  // client's auth_response.
  const wire = [...socket.sent, clientFrame].join('\n');
  assert.equal(wire.includes(token), false, 'the raw token must never appear on the wire');
  assert.equal(wire.includes(proof), true, 'the single-use proof itself is the only credential material sent');
  assert.equal(wire.includes('hb.'), false, 'the legacy token subprotocol fragment must not appear');
  // The proof is bound to this nonce only: it is useless for any other nonce.
  assert.equal(verifyBridgeProof(token, randomBytes(32).toString('hex'), proof), false);
  guard.close();
});
