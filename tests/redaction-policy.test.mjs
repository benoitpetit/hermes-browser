import test from 'node:test';
import assert from 'node:assert/strict';

import { redactBodyText, redactRequestRecord, redactUrl } from '../extension/helpers.mjs';
import { redactValue } from '../src/audit-log.mjs';

const CANARY = 'a1b2c3d4e5f6g7h8';

test('PRIV-01 malformed URLs fail closed while safe relative URLs keep their shape', () => {
  assert.equal(redactUrl(`not a url?token=${CANARY}`), '[UNPARSEABLE URL OMITTED]');
  const relative = redactUrl(`/cb?session_id=${CANARY}&state=1`);
  assert.equal(relative, '/cb?session_id=%5BREDACTED%5D&state=1');
  assert.ok(!relative.includes(CANARY));
  assert.ok(!redactUrl(`https://example.test/%E0%A4%A?token=${CANARY}`).includes(CANARY));
});

test('PRIV-01 bare high-entropy tokens do not pass through body or audit redaction', () => {
  for (const input of [CANARY, `prefix ${CANARY} suffix`, `Bearer ${CANARY}`]) {
    const redacted = redactBodyText(input, 'text/plain', 1000);
    assert.ok(!redacted.includes(CANARY), redacted);
  }
  const audited = JSON.stringify(redactValue({ note: CANARY, nested: { value: CANARY } }));
  assert.ok(!audited.includes(CANARY), audited);
});

test('PRIV-01 extension request headers cover session identifiers', () => {
  const record = redactRequestRecord({
    url: 'https://example.test/',
    requestHeaders: { 'X-Session-Id': CANARY, Accept: 'application/json' },
  });
  assert.equal(record.requestHeaders['X-Session-Id'], '[REDACTED]');
  assert.equal(record.requestHeaders.Accept, 'application/json');
});

test('PRIV-01 bridge and audit share the canonical redaction functions', async () => {
  const helpers = await import('../extension/helpers.mjs');
  const core = await import('../src/bridge-core.mjs');
  assert.equal(typeof helpers.redactHeaders, 'function');
  assert.equal(typeof helpers.redactInlineSecrets, 'function');
  assert.equal(core.redactUrl, helpers.redactUrl);
  assert.equal(core.redactBodyText, helpers.redactBodyText);
  assert.equal(core.redactHeaders, helpers.redactHeaders);
});
