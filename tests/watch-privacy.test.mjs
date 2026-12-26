import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';

import { createWatcherManager } from '../src/watch.mjs';
import { testPosix } from './platform-boundary.mjs';

async function waitFor(file, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await stat(file);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  throw new Error(`Timed out waiting for ${file}`);
}

testPosix('PRIV-04 watcher output directories and files are private under restrictive umask', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-watch-privacy-'));
  const previous = process.umask(0o777);
  t.after(() => {
    process.umask(previous);
    return rm(root, { recursive: true, force: true });
  });
  const png = new PNG({ width: 1, height: 1 });
  png.data.set([10, 20, 30, 255]);
  const data = PNG.sync.write(png).toString('base64');
  const broker = {
    request: async (method) => {
      if (method === 'browser.screenshot') return { data, mimeType: 'image/png' };
      if (method === 'browser.watch.events_stop') return { stopped: true };
      return {};
    },
  };
  const watchers = createWatcherManager({
    broker,
    outputRoot: root,
    allowedRoots: [root],
    restore: false,
  });
  t.after(() => watchers.stopAll('test_cleanup').catch(() => {}));
  await watchers.start({
    tab_id: 1,
    mode: 'polling',
    interval_ms: 250,
    include_dom: false,
    include_network: false,
    include_console: false,
    include_screenshots: true,
    output_dir: 'out',
    max_events: 10,
    // v3 rule migration (deliberate): persist:false + output_dir is now
    // forbidden at the manager boundary (EPHEMERAL_OUTPUT_DIR_FORBIDDEN) —
    // ephemeral watchers are memory-only. This SEC-05 permission test needs
    // real file output, so it uses the default persistent mode; no store is
    // configured in this fixture, so nothing is persisted anywhere.
    persist: true,
  });

  const outputDir = path.join(root, 'out');
  const screenshotDir = path.join(outputDir, 'screenshots');
  const screenshot = path.join(screenshotDir, 'watch_1-1.png');
  await waitFor(screenshot);
  assert.equal((await stat(outputDir)).mode & 0o777, 0o700);
  assert.equal((await stat(screenshotDir)).mode & 0o777, 0o700);
  assert.equal((await stat(screenshot)).mode & 0o777, 0o600);
  assert.equal((await stat(path.join(outputDir, 'watch.jsonl'))).mode & 0o777, 0o600);
  const captured = PNG.sync.read(await readFile(screenshot));
  assert.deepEqual([captured.width, captured.height], [1, 1]);
});
