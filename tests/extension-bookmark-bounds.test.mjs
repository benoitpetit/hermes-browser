// REL-13 extension-side bookmark bounds (extension/background.js +
// extension/bridge-transport.mjs).
//
// Ratified bounds (docs/correction-plan.md section 2, "Bookmarks" and
// "Bridge" rows): 10,000 flattened entries and 8,000,000 characters AND
// 8,000,000 UTF-8 bytes per serialized bridge response. The entry cap is
// enforced while flattening (before allocation grows without bound); the
// serialized bounds are enforced by sendBridgeMessage in
// extension/bridge-transport.mjs, which this suite drives end-to-end through
// the real browser.bookmarks_list handler rather than duplicating the
// bounds in background.js.
//
// Exact limit / limit+1 / multibyte cases are measured from the actual sent
// frames, so the tests stay correct if envelope overhead changes. All
// fixtures are synthetic; no real Chrome or user bookmarks are touched.

import test from 'node:test';
import assert from 'node:assert/strict';

import { loadBackground } from './extension-background-harness.mjs';
import {
  MAX_BRIDGE_RESPONSE_BYTES,
  MAX_BRIDGE_RESPONSE_CHARS,
  MAX_BOOKMARK_LIST_ENTRIES,
} from '../extension/bridge-transport.mjs';

const encoder = new TextEncoder();

function makeNodes(count, { title = (i) => `Bookmark ${i}`, url = (i) => `https://example.test/${i}` } = {}) {
  return Array.from({ length: count }, (_, index) => ({
    id: `b${index}`,
    title: title(index),
    url: url(index),
    parentId: '0',
  }));
}

function lastSentFrame(socket, before) {
  const fresh = socket.sent.slice(before);
  assert.ok(fresh.length >= 1, 'a response frame was sent');
  return fresh[fresh.length - 1];
}

test('REL-13 extension exports the ratified bookmark entry bound and bridge bounds from one module', () => {
  assert.equal(MAX_BOOKMARK_LIST_ENTRIES, 10_000);
  assert.equal(MAX_BRIDGE_RESPONSE_CHARS, 8_000_000);
  assert.equal(MAX_BRIDGE_RESPONSE_BYTES, 8_000_000);
});

test('REL-13 bookmarks_list flattens exactly 10,000 entries and rejects 10,001 with a structured error', async () => {
  const atLimit = await loadBackground({ bookmarks: makeNodes(MAX_BOOKMARK_LIST_ENTRIES) });
  const okResult = await atLimit.request('browser.bookmarks_list', {});
  assert.equal(okResult.bookmarks.length, MAX_BOOKMARK_LIST_ENTRIES, 'exactly 10,000 flattened entries pass');

  const overLimit = await loadBackground({ bookmarks: makeNodes(MAX_BOOKMARK_LIST_ENTRIES + 1) });
  const before = overLimit.socket.sent.length;
  const rejected = await overLimit.requestRaw('browser.bookmarks_list', {});
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'BOOKMARK_ENTRY_LIMIT_EXCEEDED');
  assert.match(rejected.error, /10000/);
  assert.equal(rejected.result, undefined, 'no partial bookmark list is returned');
  const frame = lastSentFrame(overLimit.socket, before);
  assert.ok(frame.length < 1000, 'the structured error frame is small and carries no bookmark data');
});

test('REL-13 bookmarks_list query path enforces the same 10,000 entry bound', async () => {
  const atLimit = await loadBackground({ bookmarks: makeNodes(MAX_BOOKMARK_LIST_ENTRIES, { title: (i) => `matchme ${i}` }) });
  const okResult = await atLimit.request('browser.bookmarks_list', { query: 'matchme' });
  assert.equal(okResult.bookmarks.length, MAX_BOOKMARK_LIST_ENTRIES);

  const overLimit = await loadBackground({ bookmarks: makeNodes(MAX_BOOKMARK_LIST_ENTRIES + 1, { title: (i) => `matchme ${i}` }) });
  const rejected = await overLimit.requestRaw('browser.bookmarks_list', { query: 'matchme' });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'BOOKMARK_ENTRY_LIMIT_EXCEEDED');
});

test('REL-13 bookmarks_list keeps redaction default and the explicit redact:false artifact path', async () => {
  const secretUrl = 'https://example.com/page?token=secret-canary';
  const env = await loadBackground({ bookmarks: makeNodes(1, { url: () => secretUrl }) });

  const redacted = await env.request('browser.bookmarks_list', {});
  assert.equal(JSON.stringify(redacted).includes('secret-canary'), false, 'default redaction strips the secret query parameter');

  const raw = await env.request('browser.bookmarks_list', { redact: false });
  assert.equal(raw.bookmarks[0].url, secretUrl, 'redact:false keeps the exact URL for the legitimate export path');
});

test('REL-13 bookmarks_list serialized response is accepted at exactly 8,000,000 chars and rejected at +1', async () => {
  const env = await loadBackground({ bookmarks: makeNodes(1, { title: () => 'a'.repeat(1000) }) });
  const socket = env.socket;

  const before1 = socket.sent.length;
  await env.requestRaw('browser.bookmarks_list', { redact: false });
  const frame1 = lastSentFrame(socket, before1);
  const overhead = frame1.length - 1000;
  assert.ok(overhead > 0);

  // Same-length request ids (req_1..req_3) keep the envelope overhead stable.
  env.state.bookmarks[0].title = 'a'.repeat(MAX_BRIDGE_RESPONSE_CHARS - overhead);
  const before2 = socket.sent.length;
  const atLimit = await env.requestRaw('browser.bookmarks_list', { redact: false });
  const frame2 = lastSentFrame(socket, before2);
  assert.equal(atLimit.ok, true);
  assert.equal(frame2.length, MAX_BRIDGE_RESPONSE_CHARS, 'the accepted frame is exactly at the character bound');
  assert.equal(encoder.encode(frame2).length, MAX_BRIDGE_RESPONSE_CHARS, 'ASCII frame is also exactly at the byte bound');

  env.state.bookmarks[0].title = 'a'.repeat(MAX_BRIDGE_RESPONSE_CHARS - overhead + 1);
  const before3 = socket.sent.length;
  const overLimit = await env.requestRaw('browser.bookmarks_list', { redact: false });
  const frame3 = lastSentFrame(socket, before3);
  assert.equal(overLimit.ok, false);
  assert.equal(overLimit.code, 'BRIDGE_RESPONSE_TOO_LARGE');
  assert.ok(frame3.length < 1000, 'the oversized payload itself is never sent');
  assert.equal(frame3.includes('https://example.test/'), false, 'the fallback carries no bookmark data');
});

test('REL-13 bookmarks_list enforces the UTF-8 byte bound independently at exactly 8,000,000 bytes', async () => {
  const env = await loadBackground({ bookmarks: makeNodes(1, { title: () => '€'.repeat(1000) }) });
  const socket = env.socket;

  const before1 = socket.sent.length;
  await env.requestRaw('browser.bookmarks_list', { redact: false });
  const frame1 = lastSentFrame(socket, before1);
  const bytes1 = encoder.encode(frame1).length;
  const chars1 = frame1.length;
  assert.ok(bytes1 > chars1, 'multibyte fixture actually exercises the byte bound');

  // Pad with ASCII until the serialized frame is EXACTLY 8,000,000 bytes.
  // Characters stay below the character bound because the € overhead holds
  // them back: chars = 8,000,000 - (bytes1 - chars1) < 8,000,000.
  const asciiPadding = MAX_BRIDGE_RESPONSE_BYTES - bytes1;
  assert.ok(asciiPadding > 0);
  env.state.bookmarks[0].title = `${'€'.repeat(1000)}${'a'.repeat(asciiPadding)}`;
  const before2 = socket.sent.length;
  const atLimit = await env.requestRaw('browser.bookmarks_list', { redact: false });
  const frame2 = lastSentFrame(socket, before2);
  assert.equal(atLimit.ok, true);
  assert.equal(encoder.encode(frame2).length, MAX_BRIDGE_RESPONSE_BYTES, 'accepted at exactly the byte bound');
  assert.ok(frame2.length < MAX_BRIDGE_RESPONSE_CHARS, 'character count is below the char bound here');

  // One more ASCII character: bytes exceed the bound while characters remain
  // below it, proving the byte bound rejects independently.
  env.state.bookmarks[0].title = `${'€'.repeat(1000)}${'a'.repeat(asciiPadding + 1)}`;
  const before3 = socket.sent.length;
  const overLimit = await env.requestRaw('browser.bookmarks_list', { redact: false });
  const frame3 = lastSentFrame(socket, before3);
  assert.equal(overLimit.ok, false);
  assert.equal(overLimit.code, 'BRIDGE_RESPONSE_TOO_LARGE');
  assert.ok(frame3.length < 1000);
});

test('REL-13 bookmarks_list rejects a response at the character limit whose UTF-8 bytes exceed the byte bound', async () => {
  const env = await loadBackground({ bookmarks: makeNodes(1, { title: () => '€'.repeat(1000) }) });
  const socket = env.socket;

  const before1 = socket.sent.length;
  await env.requestRaw('browser.bookmarks_list', { redact: false });
  const frame1 = lastSentFrame(socket, before1);
  const chars1 = frame1.length;

  // Tune the € count so the serialized frame is EXACTLY at the character
  // bound; its UTF-8 byte count is then far above the byte bound.
  const extraEuros = MAX_BRIDGE_RESPONSE_CHARS - chars1;
  assert.ok(extraEuros > 0);
  env.state.bookmarks[0].title = '€'.repeat(1000 + extraEuros);
  const before2 = socket.sent.length;
  const rejected = await env.requestRaw('browser.bookmarks_list', { redact: false });
  const frame2 = lastSentFrame(socket, before2);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'BRIDGE_RESPONSE_TOO_LARGE');
  assert.ok(frame2.length < 1000, 'the multibyte payload is never sent');
});

test('REL-13 oversized bookmark responses leave unrelated commands usable', async () => {
  const env = await loadBackground({ bookmarks: makeNodes(1, { title: () => 'a'.repeat(MAX_BRIDGE_RESPONSE_CHARS) }) });
  const rejected = await env.requestRaw('browser.bookmarks_list', { redact: false });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'BRIDGE_RESPONSE_TOO_LARGE');

  const history = await env.request('browser.history_list', {});
  assert.ok(Array.isArray(history.history ?? history.items ?? []), 'an unrelated command still succeeds after the oversized response');
});
