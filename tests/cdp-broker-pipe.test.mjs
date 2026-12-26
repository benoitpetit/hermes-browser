import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { PipeCdpTransport } from '../src/cdp-broker-pipe.mjs';
import { registerIsolation } from './test-isolation.mjs';

const NUL = Buffer.from([0]);

function jsonWithBytes(bytes) {
  const empty = JSON.stringify({ x: '' });
  const padding = bytes - Buffer.byteLength(empty);
  assert.ok(padding >= 0);
  const value = JSON.stringify({ x: 'a'.repeat(padding) });
  assert.equal(Buffer.byteLength(value), bytes);
  return value;
}

function makePipe(t, maxMessageBytes = 1024) {
  const readable = new PassThrough();
  const writable = new PassThrough();
  const transport = new PipeCdpTransport({ readable, writable, maxMessageBytes });
  const messages = [];
  const errors = [];
  transport.on('message', (message) => messages.push(message));
  transport.on('error', (error) => errors.push(error));
  t.after(() => transport.close());
  return { readable, writable, transport, messages, errors };
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
}

test('SEC-08 pipe accepts exact byte limit and rejects limit+1 complete frames', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-pipe-exact-' });
  const exact = makePipe(t, 1024);
  exact.readable.write(Buffer.concat([Buffer.from(jsonWithBytes(1023)), NUL]));
  await flush();
  assert.equal(exact.messages.length, 1);
  assert.equal(exact.errors.length, 0);
  assert.equal(exact.transport.closed, false);

  const oversized = makePipe(t, 1024);
  oversized.readable.write(Buffer.concat([Buffer.from(jsonWithBytes(1024)), NUL]));
  await flush();
  assert.equal(oversized.transport.closed, true);
  assert.ok(oversized.errors.some((error) => /bound|exceed/i.test(error.message)));
  assert.equal(oversized.messages.length, 0);
});

test('SEC-08 pipe rejects an oversized coalesced frame before later frames', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-pipe-coalesced-' });
  const { readable, transport, messages, errors } = makePipe(t, 1024);
  const oversized = Buffer.concat([Buffer.from(jsonWithBytes(1024)), NUL]);
  const valid = Buffer.concat([Buffer.from('{"id":2,"result":{}}'), NUL]);
  readable.write(Buffer.concat([oversized, valid]));
  await flush();
  assert.equal(transport.closed, true);
  assert.equal(messages.length, 0);
  assert.ok(errors.some((error) => /bound|exceed/i.test(error.message)));
});

test('SEC-08 pipe checks split and multibyte frames by bytes', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-pipe-split-' });
  const split = makePipe(t, 1024);
  const frame = Buffer.concat([Buffer.from(jsonWithBytes(1024)), NUL]);
  split.readable.write(frame.subarray(0, 17));
  split.readable.write(frame.subarray(17));
  await flush();
  assert.equal(split.transport.closed, true);
  assert.equal(split.messages.length, 0);

  const multibyteFrame = Buffer.concat([Buffer.from(`{"x":"${'💥'.repeat(300)}"}`), NUL]);
  const exactBytes = multibyteFrame.length;
  assert.ok(exactBytes > 1024);
  const exact = makePipe(t, exactBytes);
  const splitAt = 13; // inside the UTF-8 payload, not a character-oriented offset
  exact.readable.write(multibyteFrame.subarray(0, splitAt));
  exact.readable.write(multibyteFrame.subarray(splitAt));
  await flush();
  assert.equal(exact.transport.closed, false);
  assert.equal(exact.messages.length, 1);

  const tooSmall = makePipe(t, exactBytes - 1);
  tooSmall.readable.write(multibyteFrame.subarray(0, splitAt));
  tooSmall.readable.write(multibyteFrame.subarray(splitAt));
  await flush();
  assert.equal(tooSmall.transport.closed, true);
  assert.equal(tooSmall.messages.length, 0);
  assert.ok(tooSmall.errors.some((error) => /bound|exceed/i.test(error.message)));
});

test('SEC-08 pipe supports small explicit bounds without weakening exact checks', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-pipe-small-' });
  const pipe = makePipe(t, 32);
  const exact = Buffer.concat([Buffer.from(jsonWithBytes(31)), NUL]);
  pipe.readable.write(exact);
  await flush();
  assert.equal(pipe.messages.length, 1);
  const oversized = makePipe(t, 32);
  oversized.readable.write(Buffer.concat([Buffer.from(jsonWithBytes(32)), NUL]));
  await flush();
  assert.equal(oversized.transport.closed, true);
  assert.equal(oversized.messages.length, 0);
});

test('SEC-08 pipe contains late stream errors after transport close', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-pipe-late-error-' });
  const { readable, writable, transport, errors } = makePipe(t);
  readable.emit('close');
  await flush();
  assert.equal(transport.closed, true);
  assert.doesNotThrow(() => readable.emit('error', new Error('synthetic late ECONNRESET')));
  assert.doesNotThrow(() => writable.emit('error', new Error('synthetic late EPIPE')));
  assert.equal(errors.length, 0, 'late errors after close must not be re-emitted or escape');
});

test('SEC-08 readable close ends writable fd3 and detaches data/close listeners but guards late errors', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-pipe-close-' });
  const { readable, writable, transport } = makePipe(t);
  readable.emit('close');
  await flush();
  assert.equal(transport.closed, true);
  assert.equal(writable.writableEnded, true, 'fd3 must be ended');
  assert.equal(readable.listenerCount('data'), 0);
  assert.equal(readable.listenerCount('error'), 1);
  assert.equal(readable.listenerCount('close'), 0);
  assert.equal(writable.listenerCount('error'), 1);
});
