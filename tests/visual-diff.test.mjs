import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';

import { createBrowserTools } from '../src/browser-tools.mjs';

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

const WIDTH = 40;
const HEIGHT = 30;
const baselineImage = solid(WIDTH, HEIGHT, [200, 30, 30]);
const minorImage = withDot(WIDTH, HEIGHT, [200, 30, 30], [0, 0, 255], 5, 5, 2);
const majorImage = solid(WIDTH, HEIGHT, [20, 120, 20]);

test('browser_visual_diff creates a 0600 baseline, compares identical/minor/major and annotates', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-visual-test-'));
  const baseline = path.join(root, 'baseline.png');
  const annotation = path.join(root, 'annotation.png');
  const broker = brokerFor([baselineImage, baselineImage, minorImage, majorImage, baselineImage]);
  const tools = createBrowserTools(broker);
  const visual = tools.get('browser_visual_diff');

  const created = await visual.handler({ tab_id: 1, baseline_path: baseline });
  assert.equal(created.status, 'new-baseline');
  assert.deepEqual(created.dimensions, { width: WIDTH, height: HEIGHT });
  assert.equal((await stat(baseline)).mode & 0o777, 0o600);

  const same = await visual.handler({ tab_id: 1, baseline_path: baseline, tolerance: 0.5 });
  assert.equal(same.status, 'identical');
  assert.equal(same.severity, 'none');
  assert.equal(same.changed_pixels, 0);

  const minor = await visual.handler({ tab_id: 1, baseline_path: baseline, tolerance: 0.5, annotations: true, annotation_path: annotation });
  assert.equal(minor.status, 'identical');
  assert.equal(minor.severity, 'minor');
  assert.ok(minor.changed_pixels > 0);
  assert.ok(minor.changed_ratio > 0);
  assert.equal((await stat(annotation)).mode & 0o777, 0o600);
  const annotated = PNG.sync.read(await readFile(annotation));
  assert.deepEqual([annotated.width, annotated.height], [WIDTH, HEIGHT]);

  const major = await visual.handler({ tab_id: 1, baseline_path: baseline, tolerance: 0.01 });
  assert.equal(major.status, 'different');
  assert.equal(major.severity, 'major');
  assert.ok(major.changed_ratio > 0.01);

  const reset = await visual.handler({ tab_id: 1, baseline_path: baseline, update_baseline: true });
  assert.equal(reset.status, 'new-baseline');

  await rm(root, { recursive: true, force: true });
});
