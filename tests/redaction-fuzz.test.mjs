import test from 'node:test';
import assert from 'node:assert/strict';
import { redactUrl, redactBodyText } from '../extension/helpers.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

function rng(seed) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = rng(0xC0FFEE);
const pick = (values) => values[Math.floor(rand() * values.length)];
const token = () => Array.from({ length: 16 }, () => 'abcdefghijklmnopqrstuvwxyz0123456789'[Math.floor(rand() * 36)]).join('');

test('redaction fuzz: secret query params and credentials never survive', () => {
  const secretParams = ['token', 'password', 'pass', 'secret', 'apiKey', 'api_key', 'authorization', 'cookie', 'session', 'auth', 'credential', 'otp'];
  for (let i = 0; i < 300; i += 1) {
    const value = token();
    const key = pick(secretParams);
    const url = `https://user:${value}@example.com/path?${encodeURIComponent(key)}=${encodeURIComponent(value)}&safe=1#access_token=${encodeURIComponent(value)}`;
    const redacted = redactUrl(url);
    assert.equal(typeof redacted, 'string');
    assert.ok(!redacted.includes(value), `secret survived URL redaction: ${redacted}`);
    assert.match(redacted, /REDACTED/);
  }
  for (let i = 0; i < 200; i += 1) {
    const value = token();
    const garbage = Array.from({ length: Math.floor(rand() * 80) }, () => String.fromCharCode(33 + Math.floor(rand() * 90))).join('');
    const redacted = redactUrl(`not a url ${garbage} ${value}?token=${value}`);
    assert.equal(typeof redacted, 'string');
    assert.ok(!redacted.includes(value), `secret survived malformed URL redaction: ${redacted}`);
    assert.ok(redacted.length <= 4000);
  }
});

test('redaction fuzz: JSON and text bodies never leak secret values and stay bounded', () => {
  const bodyKeys = ['password', 'token', 'secret', 'authorization', 'cookie', 'apiKey', 'session', 'credential', 'otp'];
  const inlineKeys = ['access_token', 'password', 'api_key', 'authorization', 'session', 'secret'];
  for (let i = 0; i < 200; i += 1) {
    const value = token();
    const body = JSON.stringify({ [pick(bodyKeys)]: value, nested: { [pick(bodyKeys)]: value, ok: 'visible' }, list: ['visible'] });
    const redacted = redactBodyText(body, 'application/json', 20000);
    assert.equal(typeof redacted, 'string');
    assert.ok(!redacted.includes(value), `secret survived JSON body redaction: ${redacted}`);
    const parsed = JSON.parse(redacted);
    assert.ok(parsed);
    const inline = `hello ${pick(inlineKeys)}=${value} Bearer ${value}`;
    const textRedacted = redactBodyText(inline, 'text/plain', 20000);
    assert.ok(!textRedacted.includes(value), `secret survived inline text redaction: ${textRedacted}`);
    assert.ok(textRedacted.length <= 20000);
    assert.equal(redactBodyText('x'.repeat(50000), 'text/plain', 100).length, 100);
  }
  for (let i = 0; i < 100; i += 1) {
    const value = token();
    const garbage = Array.from({ length: Math.floor(rand() * 200) }, () => String.fromCharCode(32 + Math.floor(rand() * 90))).join('');
    for (const mimeType of ['application/json', 'text/plain']) {
      const redacted = redactBodyText(`${garbage} ${value}`, mimeType, 200);
      assert.equal(typeof redacted, 'string');
      assert.ok(!redacted.includes(value), `secret survived ${mimeType} redaction: ${redacted}`);
      assert.ok(redacted.length <= 200);
    }
  }
});

test('schema validation fuzz: safeParse never throws and rejects wrong types', async (t) => {
  const iso = registerIsolation(t);
  const fake = { agentTabIds: new Set(), status: () => ({ connected: false, attachedTabs: [] }), request: async () => ({}) };
  const tools = iso.trackTools(createBrowserTools(fake, iso.toolOptions()));
  const names = ['browser_windows_set_bounds', 'browser_emulate', 'browser_tabs_discard', 'browser_bookmarks_import', 'browser_history_import'];
  const keys = ['window_id', 'width', 'height', 'state', 'script_execution', 'tab_id', 'tab_ids', 'input', 'dry_run', 'max_items'];
  const values = [() => undefined, () => null, () => rand() > 0.5, () => Math.floor(rand() * 10), () => token(), () => ({ x: token() }), () => [Math.floor(rand() * 5), token()]];
  for (const name of names) {
    const schema = tools.get(name).inputSchema;
    for (let i = 0; i < 150; i += 1) {
      const input = {};
      const count = Math.floor(rand() * 4);
      for (let k = 0; k < count; k += 1) input[pick(keys)] = pick(values)();
      const result = schema.safeParse(input);
      assert.equal(typeof result.success, 'boolean', `${name} safeParse returned no boolean`);
    }
  }
  assert.equal(tools.get('browser_windows_set_bounds').inputSchema.safeParse({ window_id: 'x' }).success, false);
  assert.equal(tools.get('browser_emulate').inputSchema.safeParse({ script_execution: 'yes' }).success, false);
  assert.equal(tools.get('browser_tabs_discard').inputSchema.safeParse({}).success, false);
  assert.equal(tools.get('browser_tabs_discard').inputSchema.safeParse({ tab_id: 1 }).success, true);
});
