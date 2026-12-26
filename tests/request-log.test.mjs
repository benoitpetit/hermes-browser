import test from 'node:test';
import assert from 'node:assert/strict';

import { clearRequestLog, createRequestLog, recentRequests, recordRequest } from '../extension/request-log.mjs';

test('captured requests are sanitized before being retained and can be retrieved newest first', () => {
  const log = createRequestLog();
  recordRequest(log, 'r1', {
    url: 'https://example.test/items?token=private',
    method: 'GET',
    requestHeaders: { Authorization: 'Bearer private', Accept: 'application/json' },
    startedAt: 1,
  });
  recordRequest(log, 'r2', { url: 'https://example.test/next', startedAt: 2 });

  assert.equal(log.byId.get('r1').url, 'https://example.test/items?token=%5BREDACTED%5D');
  assert.equal(log.byId.get('r1').requestHeaders.Authorization, '[REDACTED]');
  assert.deepEqual(recentRequests(log, 1).map((entry) => entry.requestId), ['r2']);
});

test('request log updates records without duplicates and evicts the oldest request', () => {
  const log = createRequestLog(2);
  recordRequest(log, 'r1', { url: 'https://example.test/1' });
  recordRequest(log, 'r2', { url: 'https://example.test/2' });
  recordRequest(log, 'r1', { status: 201 });
  assert.equal(log.byId.get('r1').status, 201);
  assert.equal(log.rows.length, 2);

  recordRequest(log, 'r3', { url: 'https://example.test/3' });
  assert.deepEqual(log.rows.map((entry) => entry.requestId), ['r3', 'r2']);
  assert.equal(log.byId.has('r1'), false);
});

test('clearing a request log removes records and index entries', () => {
  const log = createRequestLog();
  recordRequest(log, 'r1', { url: 'https://example.test/1' });
  clearRequestLog(log);
  assert.deepEqual(recentRequests(log), []);
  assert.equal(log.byId.size, 0);
});

test('SEC-13 request log never retains raw pairing tokens or legacy hb. subprotocol fragments', () => {
  const log = createRequestLog();
  const token = 'cd'.repeat(32);
  recordRequest(log, 'r1', {
    url: `https://example.test/items?token=${token}`,
    method: 'GET',
    requestHeaders: {
      'sec-websocket-protocol': `hermes-browser-v1, hb.${token}`,
      Accept: 'application/json',
    },
    responseHeaders: { 'x-echo': `hb.${token}` },
    failure: `handshake rejected for hb.${token}`,
    startedAt: 1,
  });

  const stored = JSON.stringify(log.byId.get('r1'));
  assert.equal(stored.includes(token), false, `the stored record must not contain the raw token: ${stored}`);
  assert.equal(stored.includes(`hb.${token}`), false, 'the stored record must not contain the legacy subprotocol fragment');
  const emitted = JSON.stringify(recentRequests(log));
  assert.equal(emitted.includes(token), false, `the emitted record must not contain the raw token: ${emitted}`);
  assert.equal(emitted.includes('hb.'), false, 'the emitted record must not contain the legacy hb. fragment');
  // Legitimate non-secret content survives.
  assert.equal(log.byId.get('r1').requestHeaders.Accept, 'application/json');
});

test('SEC-13 request log redacts bridge auth frame material (nonce, proof, hmac) if it ever appears', () => {
  const log = createRequestLog();
  const nonce = 'ef'.repeat(32);
  const proof = '0123456789abcdef'.repeat(4);
  recordRequest(log, 'r1', {
    url: 'https://example.test/',
    nonce,
    proof,
    hmac: proof,
    auth_response: { proof },
    requestHeaders: { 'x-hermes-proof': proof },
    startedAt: 1,
  });

  const stored = JSON.stringify(log.byId.get('r1'));
  assert.equal(stored.includes(proof), false, `the stored record must not retain proof material: ${stored}`);
  assert.equal(stored.includes(nonce), false, `the stored record must not retain nonce material: ${stored}`);
  const emitted = JSON.stringify(recentRequests(log));
  assert.equal(emitted.includes(proof), false);
  assert.equal(emitted.includes(nonce), false);
});
