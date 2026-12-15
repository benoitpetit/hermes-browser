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
