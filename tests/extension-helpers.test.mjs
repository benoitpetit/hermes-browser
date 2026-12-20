import test from 'node:test';
import assert from 'node:assert/strict';

import {
  bridgeOfflineMessage,
  bridgeOfflineTitle,
  bridgeIsHealthy,
  bridgeWebSocketUrl,
  bridgeHealthUrl,
  normalizeBridgePort,
  DEFAULT_BRIDGE_PORT,
  BRIDGE_HEALTH_URL,
  bridgeStatusLabel,
  isSensitiveField,
  isWritableField,
  validateFormFields,
  validateBatchSteps,
  normalizeBrowserUrl,
  normalizeHttpUrl,
  reconcileSelectedTabId,
  chooseDefaultTabId,
  resolveAttachedTabId,
  redactRequestRecord,
  redactUrl,
  redactBookmarkItem,
  redactCookie,
  redactHistoryItem,
  redactBodyText,
  decodeBase64Preview,
  isBinaryResponseMimeType,
  isResponseBodyPreviewTruncated,
  normalizeKeyChord,
  sanitizeRequestRecord,
  summarizeTab,
  ensureTabForeground,
  waitForTabUrl,
} from '../extension/helpers.mjs';

test('navigation accepts web URLs and refuses privileged browser schemes', () => {
  assert.equal(normalizeHttpUrl('example.com'), 'https://example.com/');
  assert.equal(normalizeHttpUrl('http://127.0.0.1:8080/path'), 'http://127.0.0.1:8080/path');
  assert.throws(() => normalizeHttpUrl('chrome://extensions'), /http and https/i);
  assert.throws(() => normalizeHttpUrl('javascript:alert(1)'), /http and https/i);
});

test('browser navigation URLs include file pages and blank tabs but still reject privileged schemes', () => {
  assert.equal(normalizeBrowserUrl('example.com/path'), 'https://example.com/path');
  assert.equal(normalizeBrowserUrl('about:blank'), 'about:blank');
  assert.equal(normalizeBrowserUrl('file:///home/ben/report.html'), 'file:///home/ben/report.html');
  assert.throws(() => normalizeBrowserUrl('chrome://settings'), /http, https, file, or about:blank/i);
  assert.throws(() => normalizeBrowserUrl('https://user:pass@example.com'), /credentials/i);
});

test('sensitive credential fields are never exposed for typing', () => {
  assert.equal(isSensitiveField({ type: 'password' }), true);
  assert.equal(isSensitiveField({ autocomplete: 'one-time-code' }), true);
  assert.equal(isSensitiveField({ name: 'credit_card_number' }), true);
  assert.equal(isSensitiveField({ name: 'pin' }), true);
  assert.equal(isSensitiveField({ name: 'shipping' }), false);
  assert.equal(isSensitiveField({ type: 'text', name: 'search' }), false);
});

test('selected attached tab is used by default and explicit tab IDs remain valid', () => {
  const attached = new Set([11, 12]);
  assert.equal(resolveAttachedTabId(undefined, attached, 12), 12);
  assert.equal(resolveAttachedTabId(11, attached, 12), 11);
  assert.throws(() => resolveAttachedTabId(undefined, new Set(), null), /No attached tabs/);
  assert.throws(() => resolveAttachedTabId(undefined, attached, null), /Multiple tabs/);
  assert.throws(() => resolveAttachedTabId(99, attached, 12), /not attached/);
});

test('selected tab reconciliation keeps a valid choice and only auto-selects an unambiguous tab', () => {
  assert.equal(reconcileSelectedTabId(12, new Set([11, 12])), 12);
  assert.equal(reconcileSelectedTabId(99, new Set([11])), 11);
  assert.equal(reconcileSelectedTabId(99, new Set([11, 12])), null);
  assert.equal(reconcileSelectedTabId(11, new Set()), null);
});

test('extension form validation rejects omitted values but preserves explicit empty and false values', () => {
  assert.throws(() => validateFormFields({ fields: [{ ref: 'e1', type: 'text' }] }), /value.*required/i);
  assert.throws(() => validateFormFields({ fields: [{ ref: 'e1', type: 'select' }] }), /values.*required/i);
  assert.throws(() => validateFormFields({ fields: [{ ref: 'e1', type: 'check' }] }), /checked.*required/i);
  assert.deepEqual(validateFormFields({ fields: [
    { ref: 'e1', type: 'text', value: '' },
    { ref: 'e2', type: 'select', values: [] },
    { ref: 'e3', type: 'check', checked: false },
  ] }), [
    { ref: 'e1', type: 'text', value: '' },
    { ref: 'e2', type: 'select', values: [] },
    { ref: 'e3', type: 'check', checked: false },
  ]);
});

test('extension batch validation rejects incomplete actions and enforces the 20-step limit', () => {
  assert.throws(() => validateBatchSteps({ steps: [{ action: 'fill', ref: 'e1' }] }), /text.*required/i);
  assert.throws(() => validateBatchSteps({ steps: [{ action: 'select', ref: 'e1' }] }), /values.*required/i);
  assert.throws(() => validateBatchSteps({ steps: [{ action: 'check', ref: 'e1' }] }), /checked.*required/i);
  assert.throws(() => validateBatchSteps({ steps: Array(21).fill({ action: 'back' }) }), /20/);
  assert.deepEqual(validateBatchSteps({ steps: [
    { action: 'fill', ref: 'e1', text: '' },
    { action: 'select', ref: 'e2', values: [] },
    { action: 'check', ref: 'e3', checked: false },
  ] }), [
    { action: 'fill', ref: 'e1', text: '' },
    { action: 'select', ref: 'e2', values: [] },
    { action: 'check', ref: 'e3', checked: false },
  ]);
});

test('default tab selection recovers when its previously selected tab has closed', () => {
  const remainingTabs = [
    { id: 8, url: 'https://active.example/', active: true },
    { id: 9, url: 'https://other.example/', active: false },
  ];
  assert.equal(chooseDefaultTabId(7, remainingTabs), 8);
});

test('typing is restricted to writable, non-sensitive fields', () => {
  assert.equal(isWritableField({ tag: 'input', type: 'text' }), true);
  assert.equal(isWritableField({ tag: 'textarea' }), true);
  assert.equal(isWritableField({ tag: 'div', editable: true }), true);
  assert.equal(isWritableField({ tag: 'input', type: 'password' }), false);
  assert.equal(isWritableField({ tag: 'input', type: 'password' }, { allowSensitive: false }), false);
  assert.equal(isWritableField({ tag: 'input', type: 'password' }, { allowSensitive: 'true' }), false);
  assert.equal(isWritableField({ tag: 'input', type: 'password' }, { allowSensitive: true }), true);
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

test('tab summaries redact URL secrets and mark controllability and attachment state', () => {
  const summary = summarizeTab({
    id: 8,
    title: 'Account overview',
    url: 'https://example.test/account?token=hidden#access_token=also-hidden',
    active: true,
    windowId: 3,
    groupId: 4,
  }, { selectedTabId: 8, attached: true });
  assert.equal(summary.id, 8);
  assert.equal(summary.active, true);
  assert.equal(summary.selected, true);
  assert.equal(summary.attached, true);
  assert.equal(summary.controllable, true);
  assert.doesNotMatch(summary.url, /hidden/);
  assert.match(summary.url, /token=%5BREDACTED%5D/);
  assert.equal(summarizeTab({ id: 9, url: 'chrome://settings' }).controllable, false);
});

test('keyboard chord parser separates modifiers from a single key', () => {
  assert.deepEqual(normalizeKeyChord('Control+Shift+A'), { key: 'A', modifiers: ['Control', 'Shift'] });
  assert.deepEqual(normalizeKeyChord('Ctrl+Enter'), { key: 'Enter', modifiers: ['Control'] });
  assert.deepEqual(normalizeKeyChord('a', ['Shift']), { key: 'a', modifiers: ['Shift'] });
  assert.throws(() => normalizeKeyChord('Control+Bogus+A'), /unsupported modifier/i);
  assert.throws(() => normalizeKeyChord('Control+Shift'), /key/i);
});

test('response body previews redact structured and inline secrets before truncating', () => {
  const json = redactBodyText(JSON.stringify({ access_token: 'abc', user: { email: 'a@example.test', password: 'secret' } }), 'application/json', 1000);
  assert.doesNotMatch(json, /abc|secret/);
  assert.match(json, /\[REDACTED\]/);
  const text = redactBodyText('Authorization: Bearer *** access_token=xyz987 other=ok', 'text/plain', 1000);
  assert.doesNotMatch(text, /abc123|xyz987/);
  assert.match(text, /other=ok/);
  assert.match(redactBodyText('{"token":', 'application/json', 1000), /omitted/i);
});

test('JSON body previews redact the auth key without matching author or authentication', () => {
  const json = redactBodyText(
    '{"auth":"private-auth","author":"public-author","authentication":"public-authentication"}',
    'application/json',
    1000,
  );
  assert.equal(json, '{"auth":"[REDACTED]","author":"public-author","authentication":"public-authentication"}');
});

test('inline body previews redact auth values without matching author or authentication', () => {
  const text = redactBodyText(
    'auth=private-auth author=public-author authentication=public-authentication',
    'text/plain',
    1000,
  );
  assert.equal(text, 'auth=[REDACTED] author=public-author authentication=public-authentication');
});

test('network body previews redact financial identifiers in JSON and inline text', () => {
  const json = redactBodyText(
    '{"credit_card_number":"card-value","cvv":"987","note":"public-note","shipping":"standard"}',
    'application/json',
    1000,
  );
  assert.doesNotMatch(json, /card-value|987/);
  assert.match(json, /\[REDACTED\]/);
  assert.match(json, /public-note/);
  assert.match(json, /"shipping":"standard"/);

  const text = redactBodyText(
    'credit_card_number=card-value cvv=987 note=public-note shipping=standard',
    'text/plain',
    1000,
  );
  assert.doesNotMatch(text, /card-value|987/);
  assert.match(text, /note=public-note/);
  assert.match(text, /shipping=standard/);
});

test('space-separated financial body labels redact values without matching ordinary labels', () => {
  const json = redactBodyText(
    '{"credit card number":"json-credit","cc number":"json-cc","card number":"json-card","security code":"json-security","author":"public-author","authentication":"public-authentication","shipping":"public-shipping","note":"public-note"}',
    'application/json',
    1000,
  );
  assert.equal(json, '{"credit card number":"[REDACTED]","cc number":"[REDACTED]","card number":"[REDACTED]","security code":"[REDACTED]","author":"public-author","authentication":"public-authentication","shipping":"public-shipping","note":"public-note"}');

  const text = redactBodyText(
    'credit card number=inline-credit cc number=inline-cc card number=inline-card security code=inline-security author=public-author authentication=public-authentication shipping=public-shipping note=public-note',
    'text/plain',
    1000,
  );
  assert.equal(text, 'credit card number=[REDACTED] cc number=[REDACTED] card number=[REDACTED] security code=[REDACTED] author=public-author authentication=public-authentication shipping=public-shipping note=public-note');

  const groupedCardNumber = redactBodyText('credit card number=4111 1111 1111 1111 shipping=standard note=keep', 'text/plain', 1000);
  assert.equal(groupedCardNumber, 'credit card number=[REDACTED] shipping=standard note=keep');
});

test('base64 response previews decode only a bounded prefix', () => {
  const encoded = Buffer.from('safe '.repeat(1000), 'utf8').toString('base64');
  const preview = decodeBase64Preview(encoded, 20, 'text/plain');
  assert.equal(preview.length <= 20, true);
  assert.equal(preview, 'safe safe safe safe ');
});

test('base64 response truncation status follows decoded preview length', () => {
  const atLimit = Buffer.from('a'.repeat(100), 'utf8').toString('base64');
  const overLimit = Buffer.from('a'.repeat(101), 'utf8').toString('base64');

  assert.equal(isResponseBodyPreviewTruncated({ body: atLimit, base64Encoded: true }, 'text/plain', 100), false);
  assert.equal(isResponseBodyPreviewTruncated({ body: overLimit, base64Encoded: true }, 'text/plain', 100), true);
  assert.equal(isResponseBodyPreviewTruncated({ body: 'a'.repeat(100), base64Encoded: false }, 'text/plain', 100), false);
  assert.equal(isResponseBodyPreviewTruncated({ body: 'a'.repeat(101), base64Encoded: false }, 'text/plain', 100), true);
});

test('base64 response previews omit known binary MIME types', () => {
  const encoded = Buffer.from('not text content', 'utf8').toString('base64');
  assert.match(decodeBase64Preview(encoded, 100, 'image/png'), /omitted/i);
  assert.match(decodeBase64Preview(encoded, 100, 'application/octet-stream'), /omitted/i);
});

test('response body MIME classification fails closed for missing and non-text types', () => {
  assert.equal(isBinaryResponseMimeType(''), true);
  assert.equal(isBinaryResponseMimeType('application/vnd.ms-excel'), true);
  assert.equal(isBinaryResponseMimeType('text/plain'), false);
  assert.equal(isBinaryResponseMimeType('application/json; charset=utf-8'), false);
});

test('base64 response previews omit printable bytes for unknown or unlisted MIME types', () => {
  const encoded = Buffer.from('printable binary payload', 'utf8').toString('base64');
  assert.match(decodeBase64Preview(encoded, 100, ''), /omitted/i);
  assert.match(decodeBase64Preview(encoded, 100, 'application/vnd.ms-excel'), /omitted/i);
});

test('response previews omit unsupported MIME bodies in both encodings and preserve text and JSON', async () => {
  const { previewResponseBody } = await import('../extension/helpers.mjs');
  const encodedPrintable = Buffer.from('printable payload', 'utf8').toString('base64');
  for (const mimeType of ['', 'application/vnd.ms-excel']) {
    assert.match(previewResponseBody({ body: encodedPrintable, base64Encoded: true }, mimeType, 100), /omitted/i);
    assert.match(previewResponseBody({ body: 'printable raw payload', base64Encoded: false }, mimeType, 100), /omitted/i);
  }

  const encodedText = Buffer.from('plain text body', 'utf8').toString('base64');
  assert.equal(previewResponseBody({ body: encodedText, base64Encoded: true }, 'text/plain', 100), 'plain text body');
  assert.equal(previewResponseBody({ body: 'plain text body', base64Encoded: false }, 'text/plain', 100), 'plain text body');

  const json = '{"ok":true}';
  const encodedJson = Buffer.from(json, 'utf8').toString('base64');
  assert.equal(previewResponseBody({ body: encodedJson, base64Encoded: true }, 'application/json', 100), json);
  assert.equal(previewResponseBody({ body: json, base64Encoded: false }, 'application/json', 100), json);
});

test('base64 response previews omit malformed UTF-8 and retain valid text', () => {
  const malformed = Buffer.from([0xff, 0xfe, 0x61]).toString('base64');
  assert.match(decodeBase64Preview(malformed, 100, 'text/plain'), /omitted/i);

  const valid = Buffer.from('valid text response', 'utf8').toString('base64');
  assert.equal(decodeBase64Preview(valid, 100, 'text/plain'), 'valid text response');

  const validAtBoundary = Buffer.from(`${'a'.repeat(10)}€${'€'.repeat(20)}`, 'utf8').toString('base64');
  assert.equal(decodeBase64Preview(validAtBoundary, 11, 'text/plain'), 'a'.repeat(10));
});

test('captured and displayed URLs redact secret query parameters, hash parameters, and userinfo', () => {
  const url = redactUrl('https://person:password@example.test/path?access_token=query-secret&q=hello#/route?session_id=fragment-secret&state=keep');
  assert.doesNotMatch(url, /person|password|query-secret|fragment-secret/);
  assert.match(url, /access_token=%5BREDACTED%5D/);
  assert.match(url, /session_id=%5BREDACTED%5D/);
  assert.match(url, /q=hello/);
  assert.match(url, /state=keep/);
});

test('history, bookmark, and cookie helpers redact URLs and cookie values', () => {
  const history = redactHistoryItem({
    id: '1',
    url: 'https://user:secret@example.test/search?access_token=tok&q=hello',
    title: 'Private search',
  });
  assert.doesNotMatch(history.url, /user:secret|access_token=tok/);
  assert.match(history.url, /q=hello/);
  assert.equal(history.title, 'Private search');

  const bookmark = redactBookmarkItem({ id: '2', title: 'Doc', url: 'https://example.test/a?session_id=abc#x' });
  assert.doesNotMatch(bookmark.url, /abc/);
  assert.equal(bookmark.id, '2');

  const cookie = redactCookie({ name: 'session', value: 'super-secret', domain: 'example.test', path: '/' });
  assert.equal(cookie.value, '[REDACTED]');
  assert.equal(cookie.name, 'session');
  assert.deepEqual(redactCookie({ name: 'flag' }), { name: 'flag' });
  assert.equal(redactCookie(undefined), undefined);
});

test('ensureTabForeground activates only an inactive tab and focuses its window', async () => {
  const calls = [];
  const activated = await ensureTabForeground({
    tabId: 7,
    getTab: async (id) => ({ id, active: false, windowId: 3 }),
    updateTab: async (id, props) => { calls.push(['tab', id, props]); return { id, active: true }; },
    updateWindow: async (id, props) => { calls.push(['window', id, props]); return { id }; },
    wait: async () => calls.push(['wait']),
  });
  assert.equal(activated, true);
  assert.deepEqual(calls, [
    ['tab', 7, { active: true }],
    ['window', 3, { focused: true }],
    ['wait'],
  ]);
});

test('ensureTabForeground leaves an active tab alone when its window is focused', async () => {
  let calls = 0;
  const activated = await ensureTabForeground({
    tabId: 1,
    getTab: async () => ({ id: 1, active: true, windowId: 2 }),
    updateTab: async () => { calls += 1; },
    updateWindow: async () => { calls += 1; },
    getWindow: async () => ({ id: 2, focused: true }),
    wait: async () => { calls += 1; },
  });
  assert.equal(activated, false);
  assert.equal(calls, 0);
});

test('ensureTabForeground focuses the window for an active tab when the window is unfocused', async () => {
  const calls = [];
  const activated = await ensureTabForeground({
    tabId: 1,
    getTab: async () => ({ id: 1, active: true, windowId: 2 }),
    updateTab: async () => { calls.push(['tab']); },
    updateWindow: async (id, props) => { calls.push(['window', id, props]); },
    getWindow: async () => ({ id: 2, focused: false }),
    wait: async () => { calls.push(['wait']); },
  });
  assert.equal(activated, true);
  assert.deepEqual(calls, [['window', 2, { focused: true }], ['wait']]);
});

test('ensureTabForeground reports a missing tab', async () => {
  await assert.rejects(
    () => ensureTabForeground({ tabId: 99, getTab: async () => null, updateTab: async () => {}, updateWindow: async () => {} }),
    /no longer exists/,
  );
});

test('waitForTabUrl waits for the new tab URL before returning', async () => {
  const pages = ['chrome://newtab/', 'about:blank', 'https://example.com/'];
  let index = 0;
  const tab = await waitForTabUrl({
    tabId: 5,
    url: 'https://example.com/',
    getTab: async () => ({ id: 5, url: pages[Math.min(index, pages.length - 1)] }),
    delay: async () => { index += 1; },
    timeoutMs: 1000,
  });
  assert.equal(tab.url, 'https://example.com/');
});

test('waitForTabUrl accepts a final controllable page but rejects a privileged one', async () => {
  const redirected = await waitForTabUrl({
    tabId: 6,
    url: 'https://example.com/',
    getTab: async () => ({ id: 6, url: 'https://cdn.example.com/final' }),
    delay: async () => {},
    timeoutMs: 20,
  });
  assert.equal(redirected.url, 'https://cdn.example.com/final');

  await assert.rejects(() => waitForTabUrl({
    tabId: 7,
    url: 'https://example.com/',
    getTab: async () => ({ id: 7, url: 'chrome://newtab/' }),
    delay: async () => {},
    timeoutMs: 20,
  }), /cannot be controlled/);
});

test('bridge offline guidance names the endpoint and the recovery action', () => {
  const message = bridgeOfflineMessage('ws://127.0.0.1:8766');
  const title = bridgeOfflineTitle('ws://127.0.0.1:8766');
  assert.match(message, /127\.0\.0\.1:8766/);
  assert.match(message, /Start Hermes/i);
  assert.match(title, /bridge offline/i);
});

test('bridge port configuration is validated and loopback-only', () => {
  assert.equal(DEFAULT_BRIDGE_PORT, 8766);
  assert.equal(normalizeBridgePort(8776), 8776);
  assert.equal(normalizeBridgePort('9000'), 9000);
  assert.equal(normalizeBridgePort(0), 8766);
  assert.equal(normalizeBridgePort(65536), 8766);
  assert.equal(normalizeBridgePort('not-a-port'), 8766);
  assert.equal(bridgeWebSocketUrl(8776), 'ws://127.0.0.1:8776');
  assert.equal(bridgeHealthUrl(8776), 'http://127.0.0.1:8776/healthz');
  assert.equal(bridgeWebSocketUrl(), 'ws://127.0.0.1:8766');
});

test('bridge preflight accepts the health endpoint and treats failures as offline', async () => {
  const healthy = await bridgeIsHealthy({
    fetchImpl: async (url, options) => {
      assert.equal(url, BRIDGE_HEALTH_URL);
      assert.equal(options.cache, 'no-store');
      assert.ok(options.signal);
      return { ok: true, json: async () => ({ ok: true }) };
    },
  });
  assert.equal(healthy, true);
  assert.equal(await bridgeIsHealthy({ fetchImpl: async () => ({ ok: false, json: async () => ({ ok: true }) }) }), false);
  assert.equal(await bridgeIsHealthy({ fetchImpl: async () => ({ ok: true, json: async () => ({ ok: false }) }) }), false);
  assert.equal(await bridgeIsHealthy({ fetchImpl: async () => { throw new Error('ERR_CONNECTION_REFUSED'); } }), false);
});

test('bridge preflight gives up instead of opening a socket when the bridge is slow', async () => {
  const fetchImpl = (_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
  assert.equal(await bridgeIsHealthy({ fetchImpl, timeoutMs: 20 }), false);
});

test('bridge status label reflects pairing, offline, and online states', () => {
  assert.match(bridgeStatusLabel({ paired: false }), /Not paired/i);
  assert.match(bridgeStatusLabel({ paired: true, online: false }), /Bridge offline/i);
  assert.match(bridgeStatusLabel({ paired: true, online: true }), /Bridge connected/i);
});
