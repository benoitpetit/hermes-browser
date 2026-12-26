import test from 'node:test';
import assert from 'node:assert/strict';
import { validateUploadRequest } from '../extension/upload-policy.mjs';

test('SEC-01 extension upload defense requires confirmation and canonical allowed roots', () => {
  assert.throws(() => validateUploadRequest({ files: ['/tmp/root/a.txt'], input_roots: ['/tmp/root'] }), /confirm/i);
  assert.throws(() => validateUploadRequest({ confirm: true, files: ['/tmp/root/a.txt'], input_roots: [] }), /input root/i);
  assert.throws(
    () => validateUploadRequest({ confirm: true, files: ['/tmp/outside/a.txt'], input_roots: ['/tmp/root'] }),
    /outside the allowed input roots/i,
  );
  assert.throws(
    () => validateUploadRequest({ confirm: true, files: ['/tmp/root/../outside/a.txt'], input_roots: ['/tmp/root'] }),
    /canonical|outside the allowed input roots/i,
  );
});

test('SEC-01 extension upload defense accepts only bounded canonical file lists', () => {
  const params = { confirm: true, files: ['/tmp/root/a.txt'], input_roots: ['/tmp/root'] };
  assert.deepEqual(validateUploadRequest(params), ['/tmp/root/a.txt']);
  assert.deepEqual(
    validateUploadRequest({ confirm: true, files: ['C:\\root\\a.txt'], input_roots: ['C:\\root'] }),
    ['C:\\root\\a.txt'],
  );
  assert.throws(
    () => validateUploadRequest({ confirm: true, files: Array.from({ length: 21 }, (_, index) => `/tmp/root/${index}.txt`), input_roots: ['/tmp/root'] }),
    /20/,
  );
});
