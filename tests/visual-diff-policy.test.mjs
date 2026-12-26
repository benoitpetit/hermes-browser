import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';

import {
  VISUAL_DIFF_LIMITS,
  decodePngBase64,
  inspectPngBytes,
  readPngHeader,
} from '../src/visual-diff-policy.mjs';
import { comparePngFiles } from '../src/visual-diff.mjs';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function header(width, height) {
  const bytes = Buffer.alloc(33);
  PNG_SIGNATURE.copy(bytes);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12, 'ascii');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  bytes[24] = 8;
  bytes[25] = 6;
  return bytes;
}

function solid(width, height, rgb) {
  const image = new PNG({ width, height });
  for (let index = 0; index < width * height; index += 1) {
    image.data[index * 4] = rgb[0];
    image.data[index * 4 + 1] = rgb[1];
    image.data[index * 4 + 2] = rgb[2];
    image.data[index * 4 + 3] = 255;
  }
  return PNG.sync.write(image);
}

test('REL-04 PNG headers enforce the exact 16 MP boundary before decode', () => {
  const atLimit = inspectPngBytes(header(4000, 4000));
  assert.equal(atLimit.pixels, 16_000_000);
  assert.equal(atLimit.decodedBytes, 64_000_000);
  assert.throws(() => inspectPngBytes(header(4001, 4000)), { code: 'VISUAL_IMAGE_TOO_LARGE' });
  assert.throws(() => inspectPngBytes(header(0, 10)), { code: 'VISUAL_IMAGE_INVALID' });
});

test('REL-04 sparse input above 64 MiB is rejected from metadata before allocation', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-visual-policy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'oversized.png');
  const handle = await open(file, 'w');
  await handle.truncate(VISUAL_DIFF_LIMITS.maxInputBytes + 1);
  await handle.close();
  await assert.rejects(readPngHeader(file), { code: 'VISUAL_IMAGE_TOO_LARGE' });
});

test('REL-04 base64 length is rejected before decoding when over the input bound', () => {
  const limits = { maxPixels: 16, maxDecodedBytes: 64, maxInputBytes: 16 };
  assert.throws(() => decodePngBase64('A'.repeat(100), limits), { code: 'VISUAL_IMAGE_TOO_LARGE' });
});

test('REL-04 worker compares real PNG bytes and returns a decodable annotation', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-visual-worker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const baseline = path.join(root, 'baseline.png');
  const current = path.join(root, 'current.png');
  const baselineBytes = solid(8, 6, [10, 20, 30]);
  const currentBytes = solid(8, 6, [200, 100, 50]);
  await writeFile(baseline, baselineBytes);
  await writeFile(current, currentBytes);

  const result = await comparePngFiles({ baselinePath: baseline, currentPath: current, annotations: true });
  assert.equal(result.dimensionsChanged, false);
  assert.equal(result.width, 8);
  assert.equal(result.height, 6);
  assert.equal(result.changed, 48);
  assert.ok(result.threadId > 0);
  const annotation = PNG.sync.read(result.annotation);
  assert.deepEqual([annotation.width, annotation.height], [8, 6]);
});

test('REL-04 dimension mismatch is reported before pixel allocation', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-visual-dimensions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const baseline = path.join(root, 'baseline.png');
  const current = path.join(root, 'current.png');
  await writeFile(baseline, solid(8, 6, [10, 20, 30]));
  await writeFile(current, solid(4, 6, [10, 20, 30]));
  const result = await comparePngFiles({ baselinePath: baseline, currentPath: current });
  assert.equal(result.dimensionsChanged, true);
  assert.deepEqual(result.baseline, { width: 8, height: 6 });
  assert.deepEqual(result.current, { width: 4, height: 6 });
  assert.equal(result.annotation, null);
});
