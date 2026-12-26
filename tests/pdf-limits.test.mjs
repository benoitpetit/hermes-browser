import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  assertPdfOutputBytes,
  assertPdfPageCount,
  writePdfOutput,
} from '../src/pdf-policy.mjs';
import { testPosix } from './platform-boundary.mjs';

test('SEC-04 PDF page and output limits include the exact boundary', () => {
  assert.equal(assertPdfPageCount(500, { maxPages: 500 }), 500);
  assert.throws(() => assertPdfPageCount(501, { maxPages: 500 }), /500/);
  assert.equal(assertPdfOutputBytes(100, { maxBytes: 100 }), 100);
  assert.throws(() => assertPdfOutputBytes(101, { maxBytes: 100 }), /100/);
});

test('SEC-04 PDF output writer enforces size before writing', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hermes-pdf-writer-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'output.pdf');
  const resolved = { realPath: file };

  await assert.rejects(writePdfOutput(resolved, Buffer.alloc(4), { maxBytes: 3 }), /exceeds/);
  await assert.rejects(stat(file), { code: 'ENOENT' });
  await writePdfOutput(resolved, Buffer.alloc(3), { maxBytes: 3 });
  assert.equal((await stat(file)).size, 3);
});

testPosix('SEC-04 PDF output writer enforces private 0600 mode', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hermes-pdf-mode-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'output.pdf');
  await writePdfOutput({ realPath: file }, Buffer.alloc(3), { maxBytes: 3 });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
});
