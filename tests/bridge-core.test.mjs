import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RingBuffer,
  assertAttachedTab,
  isExtensionOrigin,
  redactHeaders,
  redactUrl,
} from '../src/bridge-core.mjs';

const extensionId = 'abcdefghijklmnopabcdefghijklmnop';

test('only the configured Chrome extension origin can open the local bridge', () => {
  assert.equal(isExtensionOrigin(`chrome-extension://${extensionId}`, extensionId), true);
  assert.equal(isExtensionOrigin('https://example.com', extensionId), false);
  assert.equal(isExtensionOrigin(`chrome-extension://${extensionId}x`, extensionId), false);
  assert.equal(isExtensionOrigin(null, extensionId), false);
});

test('browser tools reject a tab that the user did not attach', () => {
  assert.equal(assertAttachedTab(12, new Set([12, 14])), 12);
  assert.throws(() => assertAttachedTab(13, new Set([12, 14])), /not attached/i);
  assert.throws(() => assertAttachedTab('12', new Set([12])), /tab id/i);
});

test('captured URLs redact common secret query parameters but retain ordinary params', () => {
  assert.equal(
    redactUrl('https://example.com/search?q=hello&access_token=secret&lang=fr#section'),
    'https://example.com/search?q=hello&access_token=%5BREDACTED%5D&lang=fr#section',
  );
  assert.equal(redactUrl('not a url'), '[UNPARSEABLE URL OMITTED]');
  assert.equal(redactUrl('https://example.com/cb#access_token=secret&state=1'), 'https://example.com/cb#access_token=%5BREDACTED%5D&state=1');
  assert.equal(redactUrl(undefined), '');
});

test('captured headers redact credentials and cookies case-insensitively', () => {
  assert.deepEqual(redactHeaders({
    Authorization: 'Bearer secret',
    Cookie: 'sid=secret',
    'X-Api-Key': 'secret',
    'X-Session-Id': 'session-secret',
    Accept: 'application/json',
  }), {
    Authorization: '[REDACTED]',
    Cookie: '[REDACTED]',
    'X-Api-Key': '[REDACTED]',
    'X-Session-Id': '[REDACTED]',
    Accept: 'application/json',
  });
});

test('request ring buffer stays bounded and returns newest entries first', () => {
  const buffer = new RingBuffer(2);
  buffer.push({ id: 1 });
  buffer.push({ id: 2 });
  buffer.push({ id: 3 });
  assert.deepEqual(buffer.list(), [{ id: 3 }, { id: 2 }]);
  buffer.clear();
  assert.deepEqual(buffer.list(), []);
});
