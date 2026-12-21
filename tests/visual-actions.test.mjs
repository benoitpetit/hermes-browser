import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { withVisualAction } from '../extension/visual-actions.mjs';

test('visual action moves before the browser action and does not wait for visual cleanup', async () => {
  const events = [];
  let finishCleanup;
  const cleanup = new Promise((resolve) => { finishCleanup = resolve; });
  const rect = { x: 10, y: 20, width: 80, height: 30 };
  const resultPromise = withVisualAction({
    action: 'click',
    rect: { x: 0, y: 0, width: 10, height: 10 },
    params: { button: 'left' },
    refresh: async () => {
      events.push('refresh');
      return { rect };
    },
    show: async (state) => {
      events.push(['show', state]);
    },
    run: async (currentRect, currentParams) => {
      events.push(['run', currentRect, currentParams]);
      return 'clicked';
    },
    end: (state) => {
      events.push(['end', state]);
      return cleanup;
    },
  });

  const result = await Promise.race([
    resultPromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('visual cleanup blocked the browser action')), 100)),
  ]);
  assert.equal(result, 'clicked');
  assert.equal(events[0], 'refresh');
  assert.deepEqual(events[1], ['show', { action: 'click', rect, params: { button: 'left' } }]);
  assert.deepEqual(events[2], ['run', rect, { button: 'left' }]);
  assert.deepEqual(events[3], ['end', { action: 'click' }]);
  finishCleanup();
});

test('background wires cursor visuals around browser actions', async () => {
  const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8');
  const actionWrapper = source.match(/async function withPreparedAction\([\s\S]*?\n\}/)?.[0] ?? '';
  assert.match(source, /withVisualAction as runVisualAction/);
  assert.match(source, /visualEndExpression/);
  assert.match(actionWrapper, /runVisualAction/);
  assert.match(actionWrapper, /visualShowExpression/);
  assert.match(actionWrapper, /visualEndExpression/);
});

test('browser screenshot hides only the Hermes overlay and restores it in finally', async () => {
  const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8');
  const capture = source.match(/async function captureScreenshot\([\s\S]*?\n\}/)?.[0] ?? '';
  assert.match(source, /visualCaptureHideExpression/);
  assert.match(source, /visualCaptureRestoreExpression/);
  assert.match(capture, /setOverlayCaptureHidden\(tabId, true\)/);
  assert.match(capture, /setOverlayCaptureHidden\(tabId, false\)/);
  assert.ok(capture.indexOf('setOverlayCaptureHidden(tabId, true)') < capture.indexOf('waitForOverlayPaint(tabId)'));
  assert.ok(capture.indexOf('waitForOverlayPaint(tabId)') < capture.indexOf("'Page.captureScreenshot'"));
  assert.match(capture, /finally\s*\{[\s\S]*setOverlayCaptureHidden\(tabId, false\)/);
});

test('live visual-diff severity probes keep viewport dimensions stable', async () => {
  const source = await readFile(new URL('../scripts/live-e2e.mjs', import.meta.url), 'utf8');
  assert.match(source, /browser_evaluate'.*backgroundColor.*\n\s*const visualMajor = await callTool\('browser_visual_diff'/);
});

test('CI preserves controlled screenshot evidence for visual overlay failures', async () => {
  const script = await readFile(new URL('../scripts/live-e2e.mjs', import.meta.url), 'utf8');
  const workflow = await readFile(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8');
  assert.match(script, /path\.join\(visualArtifactDir, 'hermes-visual-controlled\.png'\)/);
  assert.match(script, /yellowBounds/);
  assert.match(script, /yellowEdgePixels/);
  assert.match(script, /yellowPixels < 500/);
  assert.match(script, /yellowEdgePixels < 100/);
  assert.match(workflow, /HERMES_LIVE_E2E_CAPTURE_DIR: \$\{\{ runner\.temp \}\}\/hermes-live-captures/);
  assert.match(workflow, /name: Upload visual E2E captures on failure/);
});
