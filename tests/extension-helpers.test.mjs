import test from 'node:test';
import assert from 'node:assert/strict';

import {
  isSensitiveField,
  isWritableField,
  normalizeHttpUrl,
  reconcileSelectedTabId,
  resolveAttachedTabId,
  redactRequestRecord,
  sanitizeRequestRecord,
} from '../extension/helpers.mjs';

test('navigation accepts web URLs and refuses privileged browser schemes', () => {
  assert.equal(normalizeHttpUrl('example.com'), 'https://example.com/');
  assert.equal(normalizeHttpUrl('http://127.0.0.1:8080/path'), 'http://127.0.0.1:8080/path');
  assert.throws(() => normalizeHttpUrl('chrome://extensions'), /http ou https/i);
  assert.throws(() => normalizeHttpUrl('javascript:alert(1)'), /http ou https/i);
});

test('sensitive credential fields are never exposed for typing', () => {
  assert.equal(isSensitiveField({ type: 'password' }), true);
  assert.equal(isSensitiveField({ autocomplete: 'one-time-code' }), true);
  assert.equal(isSensitiveField({ name: 'credit_card_number' }), true);
  assert.equal(isSensitiveField({ type: 'text', name: 'search' }), false);
});

test('selected attached tab is used by default and explicit tab IDs remain valid', () => {
  const attached = new Set([11, 12]);
  assert.equal(resolveAttachedTabId(undefined, attached, 12), 12);
  assert.equal(resolveAttachedTabId(11, attached, 12), 11);
  assert.throws(() => resolveAttachedTabId(undefined, new Set(), null), /Aucun onglet attaché/);
  assert.throws(() => resolveAttachedTabId(undefined, attached, null), /Plusieurs onglets/);
  assert.throws(() => resolveAttachedTabId(99, attached, 12), /n’est pas attaché/);
});

test('selected tab reconciliation keeps a valid choice and only auto-selects an unambiguous tab', () => {
  assert.equal(reconcileSelectedTabId(12, new Set([11, 12])), 12);
  assert.equal(reconcileSelectedTabId(99, new Set([11])), 11);
  assert.equal(reconcileSelectedTabId(99, new Set([11, 12])), null);
  assert.equal(reconcileSelectedTabId(11, new Set()), null);
});

test('typing is restricted to writable, non-sensitive fields', () => {
  assert.equal(isWritableField({ tag: 'input', type: 'text' }), true);
  assert.equal(isWritableField({ tag: 'textarea' }), true);
  assert.equal(isWritableField({ tag: 'div', editable: true }), true);
  assert.equal(isWritableField({ tag: 'input', type: 'password' }), false);
  assert.equal(isWritableField({ tag: 'input', type: 'checkbox' }), false);
  assert.equal(isWritableField({ tag: 'div' }), false);
});

test('captured request headers and strings are bounded before storage and transport', () => {
  const headers = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`X-Test-${index}`, 'v'.repeat(1000)]));
  headers.Authorization = 'Bearer private';
  const row = redactRequestRecord({
    url: `https://example.test/${'x'.repeat(5000)}?token=private`,
    requestHeaders: headers,
  });
  assert.equal(row.url.length <= 4000, true);
  assert.equal(Object.keys(row.requestHeaders).length <= 12, true);
  assert.equal(row.requestHeaders['X-Test-0'].length <= 256, true);
  assert.equal(row.requestHeaders.Authorization, '[REDACTED]');
});

test('request records can be sanitized in place before they are retained', () => {
  const record = {
    url: 'https://example.test/api?token=private',
    requestHeaders: { Authorization: 'Bearer private', Accept: 'application/json' },
  };
  assert.equal(sanitizeRequestRecord(record), record);
  assert.equal(record.url, 'https://example.test/api?token=%5BREDACTED%5D');
  assert.equal(record.requestHeaders.Authorization, '[REDACTED]');
  assert.equal(record.requestHeaders.Accept, 'application/json');
});

test('captured requests are bounded and redact secrets before sending to Hermes', () => {
  const row = redactRequestRecord({
    url: 'https://api.example.test/items?token=abc&q=ok',
    requestHeaders: { Authorization: 'Bearer abc', Accept: 'application/json' },
    responseHeaders: { 'Set-Cookie': 'sid=abc', 'Content-Type': 'application/json' },
  });
  assert.equal(row.url, 'https://api.example.test/items?token=%5BREDACTED%5D&q=ok');
  assert.equal(row.requestHeaders.Authorization, '[REDACTED]');
  assert.equal(row.requestHeaders.Accept, 'application/json');
  assert.equal(row.responseHeaders['Set-Cookie'], '[REDACTED]');
});
