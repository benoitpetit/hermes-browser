// SEC-13 extension-side token handshake tests (extension/background.js).
//
// Proves through the real background.js message path (synthetic chrome +
// FakeWebSocket harness) that:
//   - the bridge WebSocket is created with ONLY the non-secret
//     hermes-browser-v1 subprotocol (the raw pairing token never appears in
//     the subprotocol, URL, or any sent frame);
//   - the extension answers the server's random nonce challenge with an
//     HMAC-SHA256(pairingToken, nonce) proof computed via crypto.subtle that
//     agrees byte-for-byte with node:crypto;
//   - hello / online / keepAlive happen only after the server's auth_ok;
//   - malformed or replayed challenges never produce proof material;
//   - neither the token nor the proof appears in console output;
//   - a close triggers a reconnect that again offers only the non-secret
//     subprotocol.
//
// Harness lifecycle note: dispatching real open/close events strands the
// service worker's keepAlive/reconnect timers and hangs the test process
// (a PRE-EXISTING harness property — the harness docs warn about it and no
// existing suite dispatches these events). These tests therefore enable
// node:test mock timers AFTER loadBackground and drive the flow with
// microtask flushes + manual ticks, so no real timer is ever armed. No real
// Chrome, profile, credential, or Hermes home is touched.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

import { loadBackground } from './extension-background-harness.mjs';

const TOKEN = 'ab'.repeat(32); // harness default bridgeToken
const EXTENSION_PROTOCOL = 'hermes-browser-v1';

function expectedProof(token, nonce) {
  return createHmac('sha256', Buffer.from(token, 'utf8')).update(nonce, 'utf8').digest('hex');
}

async function flushMicrotasks(rounds = 40) {
  for (let index = 0; index < rounds; index += 1) await new Promise((resolve) => setImmediate(resolve));
}

function sentFrames(socket) {
  return socket.sent.map((raw) => {
    try { return JSON.parse(raw); } catch { return null; }
  }).filter(Boolean);
}

async function waitForCondition(read, description, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() >= deadline) assert.fail(`Timed out waiting for ${description}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function waitForFrame(socket, type) {
  return waitForCondition(
    () => sentFrames(socket).find((frame) => frame.type === type),
    `${type} frame`,
  );
}

function captureConsole() {
  const lines = [];
  const originals = { log: console.log, warn: console.warn, error: console.error };
  for (const level of Object.keys(originals)) {
    console[level] = (...args) => { lines.push(args.map(String).join(' ')); };
  }
  return {
    lines,
    restore() {
      for (const [level, original] of Object.entries(originals)) console[level] = original;
    },
  };
}

test('SEC-13 extension connects with only the non-secret subprotocol and never wires the token', async () => {
  const consoleCapture = captureConsole();
  try {
    const env = await loadBackground({ bridgeToken: TOKEN });
    assert.ok(env.socket, 'the bridge socket was created');
    assert.deepEqual(env.socket.protocols, [EXTENSION_PROTOCOL]);
    assert.equal(JSON.stringify(env.socket.protocols).includes(TOKEN), false, 'the raw token must not appear in the subprotocol offer');
    assert.equal(env.socket.url.includes(TOKEN), false, 'the raw token must not appear in the bridge URL');
    assert.equal(env.socket.url, 'ws://127.0.0.1:8766');
    await flushMicrotasks();
    assert.equal(env.socket.sent.length, 0, 'the extension sends nothing before the server challenge');
    const consoleText = consoleCapture.lines.join('\n');
    assert.equal(consoleText.includes(TOKEN), false, 'console output must not contain the pairing token');
  } finally {
    consoleCapture.restore();
  }
});

test('SEC-13 extension answers the nonce challenge with a crypto.subtle HMAC proof and hellos only after auth_ok', async (t) => {
  const consoleCapture = captureConsole();
  const env = await loadBackground({ bridgeToken: TOKEN });
  const socket = env.socket;
  // Mock timers only AFTER loadBackground (its own waits need real timers);
  // this keeps the keepAlive interval synthetic so the process can exit.
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  try {
    const nonce = 'cd'.repeat(32);
    socket.dispatch('message', { data: JSON.stringify({ type: 'auth_challenge', nonce }) });
    const response = await waitForFrame(socket, 'auth_response');
    assert.equal(response.proof, expectedProof(TOKEN, nonce), 'the proof is HMAC-SHA256(pairingToken, nonce)');
    assert.match(response.proof, /^[0-9a-f]{64}$/);
    assert.equal(JSON.stringify(response).includes(TOKEN), false, 'the auth_response frame must not contain the raw token');
    assert.equal(socket.sent.some((raw) => raw.includes(TOKEN)), false, 'no sent frame may contain the raw token');

    // No hello before the server confirms authorization.
    assert.equal(sentFrames(socket).some((frame) => frame.type === 'hello'), false);

    socket.dispatch('message', { data: JSON.stringify({ type: 'auth_ok' }) });
    const hello = await waitForFrame(socket, 'hello');
    assert.equal(hello.extension.id, 'harnessextensionid00000000000000');
    assert.equal(typeof hello.extension.version, 'string');

    // A replayed challenge after authorization produces no new proof material.
    const proofsBefore = socket.sent.filter((raw) => raw.includes('auth_response')).length;
    socket.dispatch('message', { data: JSON.stringify({ type: 'auth_challenge', nonce: 'ef'.repeat(32) }) });
    await flushMicrotasks();
    assert.equal(socket.sent.filter((raw) => raw.includes('auth_response')).length, proofsBefore, 'a post-auth challenge must be ignored');

    const consoleText = consoleCapture.lines.join('\n');
    assert.equal(consoleText.includes(TOKEN), false, 'console output must not contain the pairing token');
    assert.equal(consoleText.includes(response.proof), false, 'console output must not contain the proof');
  } finally {
    t.mock.timers.reset();
    consoleCapture.restore();
  }
});

test('SEC-13 extension ignores malformed challenges and never leaks proof material for them', async (t) => {
  const env = await loadBackground({ bridgeToken: TOKEN });
  const socket = env.socket;
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  try {
    for (const challenge of [
      { type: 'auth_challenge' },
      { type: 'auth_challenge', nonce: 'xyz' },
      { type: 'auth_challenge', nonce: 42 },
      { type: 'auth_challenge', nonce: 'AB'.repeat(32) },
      { type: 'auth_challenge', nonce: 'ab'.repeat(31) },
    ]) {
      socket.dispatch('message', { data: JSON.stringify(challenge) });
    }
    socket.dispatch('message', { data: 'not json at all' });
    await flushMicrotasks();
    assert.equal(
      socket.sent.some((raw) => raw.includes('auth_response')),
      false,
      `malformed challenges must never produce a proof frame: ${JSON.stringify(socket.sent)}`,
    );
    assert.equal(socket.sent.some((raw) => raw.includes(TOKEN)), false);
  } finally {
    t.mock.timers.reset();
  }
});

test('SEC-13 extension reconnects with the non-secret protocol after the socket closes', async (t) => {
  const env = await loadBackground({ bridgeToken: TOKEN });
  const first = env.socket;
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  try {
    first.dispatch('message', { data: JSON.stringify({ type: 'auth_challenge', nonce: 'cd'.repeat(32) }) });
    await waitForFrame(first, 'auth_response');
    first.dispatch('message', { data: JSON.stringify({ type: 'auth_ok' }) });
    await waitForFrame(first, 'hello');

    // Close with mocked timers: the reconnect backoff is synthetic, so it
    // cannot strand a real timer; tick it manually to fire the reconnect.
    first.close();
    t.mock.timers.tick(1000);
    const reconnected = await waitForCondition(() => {
      const instances = globalThis.WebSocket.instances ?? [];
      return instances.length >= 2 ? instances[instances.length - 1] : null;
    }, 'reconnect socket');
    assert.deepEqual(reconnected.protocols, [EXTENSION_PROTOCOL]);
    assert.equal(JSON.stringify(reconnected.protocols).includes(TOKEN), false);
  } finally {
    t.mock.timers.reset();
  }
});
