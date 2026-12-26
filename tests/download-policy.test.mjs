import test from 'node:test';
import assert from 'node:assert/strict';

import { createReadStream } from 'node:fs';
import { chmod, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { getEventListeners } from 'node:events';

import {
  DOWNLOAD_LIMITS,
  DownloadPolicyError,
  abortableSleep,
  hashDownloadFile,
  isAbortError,
  resolveMaxBytes,
  sanitizeDownloadError,
  throwIfAborted,
} from '../src/download-policy.mjs';
import { testPosix } from './platform-boundary.mjs';

const MIB = 1024 * 1024;

async function tempDir(t, prefix = 'hermes-dl-policy-') {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function createSparseFile(file, size) {
  // truncate(2) needs an existing file; extending with zeros keeps the
  // fixture sparse on filesystems that support it.
  await writeFile(file, '');
  await truncate(file, size);
}

function assertNoPathLeak(value, secretPath) {
  const serialized = JSON.stringify(value);
  assert.ok(!serialized.includes(secretPath), `leaked absolute path: ${serialized}`);
  assert.ok(!serialized.includes(path.basename(secretPath)), `leaked file name: ${serialized}`);
  assert.ok(!serialized.includes(path.basename(path.dirname(secretPath))), `leaked directory name: ${serialized}`);
}

async function expectedSha256ForZeros(size) {
  // Independent streaming reference hash so the test never relies on the
  // implementation under test to compute its own expectation.
  const hash = createHash('sha256');
  const block = Buffer.alloc(MIB);
  let remaining = size;
  while (remaining > 0) {
    const slice = Math.min(remaining, block.length);
    hash.update(block.subarray(0, slice));
    remaining -= slice;
  }
  return hash.digest('hex');
}

test('resolveMaxBytes defaults to 100 MiB and enforces the 1..100 MiB range', () => {
  assert.equal(DOWNLOAD_LIMITS.maxBytes, 100 * MIB);
  assert.equal(resolveMaxBytes(undefined), 100 * MIB);
  assert.equal(resolveMaxBytes(1), 1);
  assert.equal(resolveMaxBytes(100 * MIB), 100 * MIB);
  for (const bad of [0, -1, 100 * MIB + 1, 1.5, NaN, '1024', null]) {
    assert.throws(() => resolveMaxBytes(bad), (error) => {
      assert.ok(error instanceof DownloadPolicyError);
      assert.equal(error.code, 'DOWNLOAD_LIMIT_INVALID');
      return true;
    }, `expected DOWNLOAD_LIMIT_INVALID for ${String(bad)}`);
  }
});

test('hashDownloadFile returns the SHA-256 and byte count for a small file', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, 'payload.bin');
  const content = Buffer.from('download body\n');
  await writeFile(file, content);
  const result = await hashDownloadFile(file);
  assert.equal(result.sha256, createHash('sha256').update(content).digest('hex'));
  assert.equal(result.bytes, content.length);
});

test('hashDownloadFile rejects a file one byte over the default cap before any read', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, 'oversized.bin');
  await createSparseFile(file, DOWNLOAD_LIMITS.maxBytes + 1);
  let openCalls = 0;
  const openStream = () => {
    openCalls += 1;
    return Readable.from([]);
  };
  await assert.rejects(
    hashDownloadFile(file, { openStream }),
    (error) => {
      assert.ok(error instanceof DownloadPolicyError);
      assert.equal(error.code, 'DOWNLOAD_TOO_LARGE');
      assertNoPathLeak({ message: error.message, code: error.code }, file);
      return true;
    },
  );
  assert.equal(openCalls, 0, 'oversized file must be rejected by pre-stat before the stream is opened');
});

test('hashDownloadFile accepts a sparse file exactly at the cap with bounded stream chunks', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, 'at-cap.bin');
  await createSparseFile(file, DOWNLOAD_LIMITS.maxBytes);

  // Behavioral proof that hashing streams bounded chunks instead of reading
  // the whole file into memory. The injected openStream wraps the real
  // createReadStream and records every chunk the implementation consumes
  // through its async iterator (no extra buffering layer is added). A
  // whole-file readFile implementation never calls openStream and records
  // zero chunks, so these assertions fail deterministically for it. Note:
  // process.memoryUsage() is deliberately not asserted here — external
  // memory peaks measure V8 garbage-collection lag for dead chunk buffers,
  // not live bytes, and are machine-dependent.
  const chunkSizes = [];
  let seenOptions = null;
  let openCalls = 0;
  const openStream = (target, options) => {
    openCalls += 1;
    seenOptions = options;
    const stream = createReadStream(target, options);
    const original = stream[Symbol.asyncIterator].bind(stream);
    stream[Symbol.asyncIterator] = () => {
      const iterator = original();
      return {
        async next() {
          const result = await iterator.next();
          if (!result.done) chunkSizes.push(result.value.length);
          return result;
        },
        return: (value) => (iterator.return ? iterator.return(value) : Promise.resolve({ done: true, value })),
        throw: (error) => (iterator.throw ? iterator.throw(error) : Promise.reject(error)),
        [Symbol.asyncIterator]() { return this; },
      };
    };
    return stream;
  };

  const result = await hashDownloadFile(file, { openStream });
  assert.equal(result.bytes, DOWNLOAD_LIMITS.maxBytes);
  assert.equal(result.sha256, await expectedSha256ForZeros(DOWNLOAD_LIMITS.maxBytes));
  assert.equal(openCalls, 1, 'hashing must go through the bounded stream');
  assert.equal(seenOptions.highWaterMark, DOWNLOAD_LIMITS.chunkBytes, 'stream must request bounded chunks');
  assert.ok(chunkSizes.length > 1, `expected many streamed chunks, got ${chunkSizes.length}`);
  assert.ok(
    Math.max(...chunkSizes) <= DOWNLOAD_LIMITS.chunkBytes,
    `chunk size ${Math.max(...chunkSizes)} exceeds the ${DOWNLOAD_LIMITS.chunkBytes}-byte bound`,
  );
  assert.equal(
    chunkSizes.reduce((sum, size) => sum + size, 0),
    DOWNLOAD_LIMITS.maxBytes,
    'every byte of the fixture must flow through the bounded chunks',
  );
});

test('hashDownloadFile enforces a lower per-call max_bytes at the exact boundary', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, 'bounded.bin');
  await writeFile(file, Buffer.alloc(2048, 7));
  await assert.rejects(
    hashDownloadFile(file, { maxBytes: 1024 }),
    (error) => error instanceof DownloadPolicyError && error.code === 'DOWNLOAD_TOO_LARGE',
  );
  const atBoundary = await hashDownloadFile(file, { maxBytes: 2048 });
  assert.equal(atBoundary.bytes, 2048);
});

test('hashDownloadFile aborts mid-stream as soon as bytes exceed the cap', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, 'growing.bin');
  await writeFile(file, Buffer.alloc(16, 1));
  // The pre-stat passes (16 bytes), but the stream delivers more than the cap,
  // simulating a file that grows while it is being verified.
  const openStream = () => Readable.from([Buffer.alloc(512 * 1024, 2), Buffer.alloc(512 * 1024, 3), Buffer.alloc(512 * 1024, 4)]);
  await assert.rejects(
    hashDownloadFile(file, { maxBytes: MIB, openStream }),
    (error) => {
      assert.ok(error instanceof DownloadPolicyError);
      assert.equal(error.code, 'DOWNLOAD_TOO_LARGE');
      assertNoPathLeak({ message: error.message }, file);
      return true;
    },
  );
});

test('hashDownloadFile detects a file that changed while being hashed', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, 'changing.bin');
  await writeFile(file, Buffer.alloc(100, 5));
  const openStream = () => Readable.from([Buffer.alloc(50, 5)]);
  await assert.rejects(
    hashDownloadFile(file, { openStream }),
    (error) => error instanceof DownloadPolicyError && error.code === 'DOWNLOAD_CHANGED',
  );
});

test('hashDownloadFile rejects a missing file with a sanitized error', async (t) => {
  const dir = await tempDir(t, 'hermes-secret-dir-');
  const file = path.join(dir, 'secret-payload.bin');
  await assert.rejects(
    hashDownloadFile(file),
    (error) => {
      assert.ok(error instanceof DownloadPolicyError);
      assert.equal(error.code, 'DOWNLOAD_NOT_FOUND');
      assertNoPathLeak({ message: error.message, code: error.code }, file);
      return true;
    },
  );
});

testPosix('hashDownloadFile rejects an unreadable file with a sanitized error', async (t) => {
  const dir = await tempDir(t, 'hermes-secret-dir-');
  const file = path.join(dir, 'secret-payload.bin');
  await writeFile(file, Buffer.from('classified'));
  await chmod(file, 0o000);
  t.after(() => chmod(file, 0o600).catch(() => {}));
  await assert.rejects(
    hashDownloadFile(file),
    (error) => {
      assert.ok(error instanceof DownloadPolicyError);
      assert.equal(error.code, 'DOWNLOAD_UNREADABLE');
      assertNoPathLeak({ message: error.message, code: error.code }, file);
      return true;
    },
  );
});

test('hashDownloadFile rejects a non-regular file with a sanitized error', async (t) => {
  const dir = await tempDir(t);
  await assert.rejects(
    hashDownloadFile(dir),
    (error) => error instanceof DownloadPolicyError && error.code === 'DOWNLOAD_NOT_REGULAR',
  );
});

test('hashDownloadFile throws AbortError when the signal is already aborted', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, 'payload.bin');
  await writeFile(file, Buffer.from('download body\n'));
  const controller = new AbortController();
  controller.abort();
  let openCalls = 0;
  const openStream = () => {
    openCalls += 1;
    return Readable.from([]);
  };
  await assert.rejects(
    hashDownloadFile(file, { signal: controller.signal, openStream }),
    (error) => isAbortError(error),
  );
  assert.equal(openCalls, 0, 'aborted signal must stop hashing before the stream opens');
});

test('hashDownloadFile aborts honestly mid-stream and cleans up listeners', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, 'slow.bin');
  await writeFile(file, Buffer.alloc(64, 9));
  const controller = new AbortController();
  const openStream = () => Readable.from((async function* () {
    for (let index = 0; index < 64; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      yield Buffer.alloc(1024, index);
    }
  })());
  const pending = hashDownloadFile(file, { signal: controller.signal, openStream });
  await new Promise((resolve) => setTimeout(resolve, 40));
  controller.abort();
  await assert.rejects(pending, (error) => {
    assert.ok(isAbortError(error), `expected AbortError, got ${error?.name}: ${error?.message}`);
    return true;
  });
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0, 'abort listeners must be removed after hashing ends');
});

test('abortableSleep resolves after the delay and cleans up listeners', async () => {
  const controller = new AbortController();
  const started = Date.now();
  await abortableSleep(20, controller.signal);
  assert.ok(Date.now() - started >= 15);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('abortableSleep rejects with AbortError on abort and cleans up listeners', async () => {
  const controller = new AbortController();
  const pending = abortableSleep(60000, controller.signal);
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending, (error) => isAbortError(error));
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('abortableSleep rejects immediately when the signal is already aborted', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(abortableSleep(10, controller.signal), (error) => isAbortError(error));
});

test('abortableSleep without a signal behaves like a plain sleep', async () => {
  const started = Date.now();
  await abortableSleep(15, null);
  assert.ok(Date.now() - started >= 10);
});

test('throwIfAborted throws a honest AbortError only when aborted', () => {
  const controller = new AbortController();
  throwIfAborted(controller.signal);
  throwIfAborted(null);
  throwIfAborted(undefined);
  controller.abort();
  assert.throws(() => throwIfAborted(controller.signal), (error) => isAbortError(error));
});

test('sanitizeDownloadError maps filesystem failures to safe structured messages', () => {
  const secret = '/home/ben/.ssh/secret-dir/secret-file.bin';
  const cases = [
    [Object.assign(new Error(`ENOENT: no such file or directory, open '${secret}'`), { code: 'ENOENT' }), 'DOWNLOAD_NOT_FOUND'],
    [Object.assign(new Error(`EACCES: permission denied, open '${secret}'`), { code: 'EACCES' }), 'DOWNLOAD_UNREADABLE'],
    [Object.assign(new Error(`EPERM: operation not permitted, open '${secret}'`), { code: 'EPERM' }), 'DOWNLOAD_UNREADABLE'],
    [Object.assign(new Error(`EISDIR: illegal operation on a directory, read '${secret}'`), { code: 'EISDIR' }), 'DOWNLOAD_NOT_REGULAR'],
    [new Error(`broker exploded while reading ${secret}`), 'DOWNLOAD_READ_FAILED'],
    ['a string failure mentioning ' + secret, 'DOWNLOAD_READ_FAILED'],
  ];
  for (const [error, code] of cases) {
    const sanitized = sanitizeDownloadError(error);
    assert.ok(sanitized instanceof DownloadPolicyError);
    assert.equal(sanitized.code, code);
    assertNoPathLeak({ message: sanitized.message, code: sanitized.code }, secret);
  }
  const policy = new DownloadPolicyError('DOWNLOAD_TOO_LARGE', 'Downloaded file exceeds the limit.');
  assert.equal(sanitizeDownloadError(policy), policy, 'policy errors pass through unchanged');
  const abort = new DOMException('The operation was aborted.', 'AbortError');
  assert.equal(sanitizeDownloadError(abort), abort, 'AbortError passes through unchanged');
});
