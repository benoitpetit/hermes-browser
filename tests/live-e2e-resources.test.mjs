// REL-13 boundary and watchdog tests for the live E2E helpers.
// All fixtures are synthetic and use registerIsolation; no real Hermes home,
// profile, credential, state, Chrome, or live E2E script is touched.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as helpers from '../scripts/live-e2e-helpers.mjs';
import { registerIsolation } from './test-isolation.mjs';

const {
  BoundedLog,
  BoundedEvents,
  createWatchdog,
  createChildRegistry,
  resolvePreferredPort,
  resolveWatchdogMs,
  LOG_LIMIT_BYTES,
  CDP_EVENT_LIMIT,
  WATCHDOG_EXIT_CODE,
  DEFAULT_WATCHDOG_MS,
} = helpers;
const helpersPath = fileURLToPath(new URL('../scripts/live-e2e-helpers.mjs', import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function waitForExit(child, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`child did not exit within ${timeoutMs}ms`)), timeoutMs);
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
  });
}

test('resource constants and parsers have explicit finite defaults', () => {
  assert.equal(LOG_LIMIT_BYTES, 1024 * 1024);
  assert.equal(CDP_EVENT_LIMIT, 10000);
  assert.ok(Number.isInteger(WATCHDOG_EXIT_CODE) && WATCHDOG_EXIT_CODE !== 0 && WATCHDOG_EXIT_CODE !== 1);
  assert.ok(Number.isFinite(DEFAULT_WATCHDOG_MS) && DEFAULT_WATCHDOG_MS >= 60000);
  assert.equal(resolvePreferredPort('8776'), 8776);
  assert.equal(resolvePreferredPort('0'), null);
  assert.equal(resolvePreferredPort('65536'), null);
  assert.equal(resolvePreferredPort('abc'), null);
  assert.equal(resolveWatchdogMs(undefined), DEFAULT_WATCHDOG_MS);
  assert.equal(resolveWatchdogMs('5000'), 5000);
  assert.equal(resolveWatchdogMs('-1'), DEFAULT_WATCHDOG_MS);
});

test('watchdog rejects invalid deadlines and fires exactly once', async () => {
  assert.throws(() => createWatchdog({ timeoutMs: 0, onTimeout: () => {} }), /positive/);
  assert.throws(() => createWatchdog({ timeoutMs: -5, onTimeout: () => {} }), /positive/);
  let calls = 0;
  const watchdog = createWatchdog({ timeoutMs: 40, onTimeout: () => { calls += 1; } });
  try {
    await sleep(120);
    assert.equal(watchdog.fired, true);
    assert.equal(calls, 1);
  } finally {
    watchdog.cancel();
  }
});

test('watchdog cancellation prevents a completed run from waiting for its deadline', async () => {
  let calls = 0;
  const watchdog = createWatchdog({ timeoutMs: 40, onTimeout: () => { calls += 1; } });
  watchdog.cancel();
  await sleep(100);
  assert.equal(watchdog.fired, false);
  assert.equal(calls, 0);
});

test('a hung synthetic fixture exits with the distinct watchdog code', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-live-e2e-watchdog-hung-' });
  const script = path.join(iso.root, 'hung-fixture.mjs');
  writeFileSync(script, `import { createWatchdog, WATCHDOG_EXIT_CODE } from ${JSON.stringify(helpersPath)};
const watchdog = createWatchdog({ timeoutMs: 80, onTimeout: () => {
  console.error('hung-fixture watchdog fired');
  process.exit(WATCHDOG_EXIT_CODE);
} });
void watchdog;
setInterval(() => {}, 1000);
await new Promise(() => {});
`);
  const child = spawn(process.execPath, [script], { env: iso.spawnEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  iso.trackChild(child);
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const { code } = await waitForExit(child);
  assert.equal(code, WATCHDOG_EXIT_CODE, stderr);
  assert.match(stderr, /hung-fixture watchdog fired/);
});

test('watchdog awaits asynchronous child cleanup before its completion settles', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-live-e2e-watchdog-await-' });
  const script = path.join(iso.root, 'child.mjs');
  writeFileSync(script, 'setInterval(() => {}, 1000);\n');
  const child = spawn(process.execPath, [script], { env: iso.spawnEnv(), stdio: ['ignore', 'ignore', 'ignore'] });
  iso.trackChild(child);
  const registry = createChildRegistry({ graceMs: 100 });
  registry.trackChild(child, { detached: false });
  let cleaned = false;
  const watchdog = createWatchdog({
    timeoutMs: 40,
    onTimeout: async () => {
      await registry.close();
      cleaned = true;
    },
  });
  while (!watchdog.fired) await sleep(10);
  await watchdog.completion;
  assert.equal(cleaned, true);
  assert.ok(child.exitCode !== null || child.signalCode !== null, 'watchdog must await actual child termination');
  assert.equal(registry.children.size, 0);
});

test('BoundedLog retains the exact byte boundary and tail metadata', () => {
  const log = new BoundedLog(LOG_LIMIT_BYTES);
  const payload = 'a'.repeat(LOG_LIMIT_BYTES);
  log.append(payload);
  assert.equal(log.byteLength, LOG_LIMIT_BYTES);
  assert.equal(log.bytesTotal, LOG_LIMIT_BYTES);
  assert.equal(log.bytesDropped, 0);
  assert.equal(log.truncated, false);
  assert.equal(log.toString(), payload);
  log.append('b');
  assert.equal(log.bytesTotal, LOG_LIMIT_BYTES + 1);
  assert.equal(log.truncated, true);
  assert.ok(log.byteLength <= LOG_LIMIT_BYTES);
  assert.ok(log.toString().endsWith('b'));
  assert.equal(log.bytesDropped, log.bytesTotal - log.byteLength);
});

test('BoundedLog bounds accumulated chunks and preserves tail APIs', () => {
  const log = new BoundedLog(1024);
  const chunk = 'x'.repeat(600);
  log.append(chunk).append(chunk).append(`${chunk}END-MARKER`);
  assert.equal(log.truncated, true);
  assert.ok(log.byteLength <= 1024);
  assert.equal(log.bytesDropped, log.bytesTotal - log.byteLength);
  assert.ok(log.toString().endsWith('END-MARKER'));
  assert.equal(log.tail(4), 'ARKER'.slice(-4));
  assert.equal(log.tail(0), '');
});

test('BoundedEvents enforces the exact count boundary and drops oldest first', () => {
  const events = new BoundedEvents({ limit: CDP_EVENT_LIMIT, byteLimit: LOG_LIMIT_BYTES });
  for (let index = 0; index < CDP_EVENT_LIMIT; index += 1) events.push({ seq: index });
  assert.equal(events.length, CDP_EVENT_LIMIT);
  assert.equal(events.droppedCount, 0);
  events.push({ seq: CDP_EVENT_LIMIT });
  assert.equal(events.length, CDP_EVENT_LIMIT);
  assert.equal(events.droppedCount, 1);
  assert.equal(events.at(0)?.seq, 1);
  assert.equal(events.at(-1)?.seq, CDP_EVENT_LIMIT);
  assert.equal(events.some((event) => event.seq === 0), false);
});

test('BoundedEvents preserves query methods and enforces serialized byte tails', () => {
  const events = new BoundedEvents({ limit: 3, byteLimit: 4096 });
  events.push({ kind: 'open' });
  events.push({ kind: 'message', data: 'one' });
  events.push({ kind: 'message', data: 'two' });
  events.push({ kind: 'close' });
  assert.equal(events.length, 3);
  assert.deepEqual(events.filter((event) => event.kind === 'message').map((event) => event.data), ['one', 'two']);
  assert.equal(events.find((event) => event.kind === 'close')?.kind, 'close');
  assert.deepEqual([...events].map((event) => event.kind), ['message', 'message', 'close']);

  const bytes = new BoundedEvents({ byteLimit: 1024 });
  for (let index = 0; index < 200; index += 1) bytes.push({ event: 'message', data: 'x'.repeat(100), index });
  assert.equal(bytes.truncated, true);
  assert.ok(bytes.byteLength <= 1024);
  assert.ok(bytes.bytesDropped > 0);
  assert.equal(bytes.at(-1)?.index, 199);
});
