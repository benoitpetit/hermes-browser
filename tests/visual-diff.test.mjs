import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PNG } from 'pngjs';

import { createBrowserTools } from '../src/browser-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';
import { testPosix } from './platform-boundary.mjs';

function solid(width, height, rgb) {
  const image = new PNG({ width, height });
  for (let i = 0; i < width * height; i += 1) {
    image.data[i * 4] = rgb[0];
    image.data[i * 4 + 1] = rgb[1];
    image.data[i * 4 + 2] = rgb[2];
    image.data[i * 4 + 3] = 255;
  }
  return PNG.sync.write(image);
}

function withDot(width, height, rgb, dotRgb, x, y, size = 2) {
  const image = PNG.sync.read(solid(width, height, rgb));
  for (let dy = 0; dy < size; dy += 1) {
    for (let dx = 0; dx < size; dx += 1) {
      const i = ((y + dy) * width + (x + dx)) * 4;
      image.data[i] = dotRgb[0];
      image.data[i + 1] = dotRgb[1];
      image.data[i + 2] = dotRgb[2];
    }
  }
  return PNG.sync.write(image);
}

function brokerFor(images) {
  let index = 0;
  return {
    calls: [],
    status: () => ({ connected: true, attachedTabs: [{ id: 1 }] }),
    request(method, params) {
      this.calls.push({ method, params });
      if (method !== 'browser.screenshot') return Promise.resolve({ method, params });
      const data = images[index % images.length] ?? images[0];
      index += 1;
      return Promise.resolve({ method: 'browser.screenshot', params, data: data.toString('base64') });
    },
  };
}

function pngHeader(width, height) {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12, 'ascii');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  bytes[24] = 8;
  bytes[25] = 6;
  return bytes;
}

const WIDTH = 40;
const HEIGHT = 30;
const baselineImage = solid(WIDTH, HEIGHT, [200, 30, 30]);
const minorImage = withDot(WIDTH, HEIGHT, [200, 30, 30], [0, 0, 255], 5, 5, 2);
const majorImage = solid(WIDTH, HEIGHT, [20, 120, 20]);

test('browser_visual_diff compares identical/minor/major and annotates', async (t) => {
  const iso = registerIsolation(t);
  const root = iso.root;
  const baseline = path.join(root, 'baseline.png');
  const annotation = path.join(root, 'annotation.png');
  const broker = brokerFor([baselineImage, baselineImage, minorImage, majorImage, baselineImage]);
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  const visual = tools.get('browser_visual_diff');

  const created = await visual.handler({ tab_id: 1, baseline_path: baseline, confirm: true });
  assert.equal(created.status, 'new-baseline');
  assert.deepEqual(created.dimensions, { width: WIDTH, height: HEIGHT });

  const same = await visual.handler({ tab_id: 1, baseline_path: baseline, tolerance: 0.5 });
  assert.equal(same.status, 'identical');
  assert.equal(same.severity, 'none');
  assert.equal(same.changed_pixels, 0);

  const minor = await visual.handler({ tab_id: 1, baseline_path: baseline, tolerance: 0.5, annotations: true, annotation_path: annotation, confirm: true });
  assert.equal(minor.status, 'identical');
  assert.equal(minor.severity, 'minor');
  assert.ok(minor.changed_pixels > 0);
  assert.ok(minor.changed_ratio > 0);
  const annotated = PNG.sync.read(await readFile(annotation));
  assert.deepEqual([annotated.width, annotated.height], [WIDTH, HEIGHT]);

  const major = await visual.handler({ tab_id: 1, baseline_path: baseline, tolerance: 0.01 });
  assert.equal(major.status, 'different');
  assert.equal(major.severity, 'major');
  assert.ok(major.changed_ratio > 0.01);

  const reset = await visual.handler({ tab_id: 1, baseline_path: baseline, update_baseline: true, confirm: true });
  assert.equal(reset.status, 'new-baseline');
});

testPosix('browser_visual_diff writes private 0600 baseline and annotation files', async (t) => {
  const iso = registerIsolation(t);
  const baseline = path.join(iso.root, 'baseline.png');
  const annotation = path.join(iso.root, 'annotation.png');
  const broker = brokerFor([baselineImage, baselineImage, minorImage]);
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  const visual = tools.get('browser_visual_diff');
  await visual.handler({ tab_id: 1, baseline_path: baseline, confirm: true });
  await visual.handler({ tab_id: 1, baseline_path: baseline, tolerance: 0.5 });
  await visual.handler({
    tab_id: 1,
    baseline_path: baseline,
    tolerance: 0.5,
    annotations: true,
    annotation_path: annotation,
    confirm: true,
  });
  assert.equal((await stat(baseline)).mode & 0o777, 0o600);
  assert.equal((await stat(annotation)).mode & 0o777, 0o600);
});

test('REL-04 browser_visual_diff confirms writes but leaves read-only comparisons unchanged', async (t) => {
  const iso = registerIsolation(t);
  const root = iso.root;
  const baseline = path.join(root, 'baseline.png');
  const annotation = path.join(root, 'annotation.png');
  const broker = brokerFor([baselineImage, baselineImage]);
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
  const visual = tools.get('browser_visual_diff');

  await assert.rejects(
    visual.handler({ tab_id: 1, baseline_path: baseline, tolerance: 0.01 }),
    /confirm/i,
  );
  assert.equal(broker.calls.length, 0);
  await assert.rejects(stat(baseline), { code: 'ENOENT' });

  const created = await visual.handler({ tab_id: 1, baseline_path: baseline, tolerance: 0.01, confirm: true });
  assert.equal(created.status, 'new-baseline');
  const callsAfterCreate = broker.calls.length;
  const same = await visual.handler({ tab_id: 1, baseline_path: baseline, tolerance: 0.01 });
  assert.equal(same.status, 'identical');
  assert.ok(broker.calls.length > callsAfterCreate);

  const callsBeforeAnnotation = broker.calls.length;
  await assert.rejects(visual.handler({
    tab_id: 1,
    baseline_path: baseline,
    tolerance: 0.01,
    annotations: true,
    annotation_path: annotation,
  }), /confirm/i);
  assert.equal(broker.calls.length, callsBeforeAnnotation);
  await assert.rejects(stat(annotation), { code: 'ENOENT' });
});

test('REL-04 browser_visual_diff rejects oversized dimensions before baseline writes', async (t) => {
  const iso = registerIsolation(t);
  const root = iso.root;
  const baseline = path.join(root, 'baseline.png');
  const current = path.join(root, 'current.png');
  await writeFile(current, pngHeader(4001, 4000));
  const broker = brokerFor([baselineImage]);
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));

  await assert.rejects(tools.get('browser_visual_diff').handler({
    tab_id: 1,
    baseline_path: baseline,
    current_path: current,
    confirm: true,
  }), { code: 'VISUAL_IMAGE_TOO_LARGE' });
  assert.equal(broker.calls.length, 0);
  await assert.rejects(stat(baseline), { code: 'ENOENT' });
});

test('REL-03 browser_visual_diff compares an existing current_path without object path errors', async (t) => {
  const iso = registerIsolation(t);
  const root = iso.root;
  const baseline = path.join(root, 'baseline.png');
  const current = path.join(root, 'current.png');
  await writeFile(baseline, baselineImage);
  await writeFile(current, baselineImage);
  const tools = iso.trackTools(createBrowserTools(brokerFor([baselineImage]), iso.toolOptions({ audit: false })));

  const result = await tools.get('browser_visual_diff').handler({
    tab_id: 1,
    baseline_path: baseline,
    current_path: current,
    tolerance: 0.01,
  });
  assert.equal(result.status, 'identical');
  assert.equal(result.changed_pixels, 0);
});
