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

test('prepared browser actions foreground the tab before waiting for overlay motion', async () => {
  const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8');
  const actionWrapper = source.match(/async function withPreparedAction\([\s\S]*?\n\}/)?.[0] ?? '';
  const foreground = actionWrapper.indexOf('await ensureInputFocus(tabId)');
  const visual = actionWrapper.indexOf('runVisualAction');
  assert.ok(foreground >= 0 && foreground < visual, 'the target tab must be foregrounded before overlay animation can wait on requestAnimationFrame');
});

test('browser scroll-to activates the selected target and scrolls before measuring its overlay', async () => {
  const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8');
  const caseStart = source.indexOf("case 'browser.scroll_to':");
  const caseEnd = source.indexOf('\n    case ', caseStart + 1);
  const scrollToCase = source.slice(caseStart, caseEnd);
  const activate = scrollToCase.indexOf('ensureInputFocus(tabId)');
  const scroll = scrollToCase.indexOf('scrollControlIntoView(tabId, target)');
  const refresh = scrollToCase.indexOf('targetMetrics(tabId, ref)', scroll);
  const show = scrollToCase.indexOf('withPreparedAction', scroll);
  assert.ok(activate >= 0 && activate < scroll, 'scroll-to must activate its target before starting visual feedback');
  assert.ok(scroll >= 0 && scroll < refresh && refresh < show, 'scroll-to must scroll, refresh target metrics, then show the overlay');
  const workflowBranch = source.split('\n').find((line) => line.includes("else if (step.action === 'scroll_to')")) ?? '';
  const workflowActivate = workflowBranch.indexOf('ensureInputFocus(tabId)');
  const workflowScroll = workflowBranch.indexOf('scrollControlIntoView(tabId, target)');
  const workflowRefresh = workflowBranch.indexOf('targetMetrics(tabId, step.ref)', workflowScroll);
  const workflowShow = workflowBranch.indexOf('withPreparedAction', workflowScroll);
  assert.ok(workflowActivate >= 0 && workflowActivate < workflowScroll, 'workflow scroll-to must activate before visual feedback');
  assert.ok(workflowScroll >= 0 && workflowScroll < workflowRefresh && workflowRefresh < workflowShow, 'workflow scroll-to must refresh the post-scroll target before showing it');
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
  assert.match(capture, /if \(!overlayHidden\) throw new Error\(/);
  assert.match(capture, /if \(!painted\) throw new Error\(/);
  assert.match(capture, /finally\s*\{[\s\S]*setOverlayCaptureHidden\(tabId, false\)/);
});

test('browser screenshot can keep the overlay for dev verification', async () => {
  const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8');
  const capture = source.match(/async function captureScreenshot\([\s\S]*?\n\}/)?.[0] ?? '';
  assert.match(capture, /const keepOverlay = params\.include_overlay === true/);
  assert.match(capture, /if \(!keepOverlay && overlayAttached\)/);
  assert.ok(capture.indexOf('if (!keepOverlay && overlayAttached)') < capture.indexOf('setOverlayCaptureHidden(tabId, true)'));
  const tools = await readFile(new URL('../src/browser-tools.mjs', import.meta.url), 'utf8');
  assert.match(tools, /include_overlay: z\.boolean\(\)/);
  assert.match(tools, /include_overlay/);
});

test('live visual-diff severity probes keep viewport dimensions stable', async () => {
  const source = await readFile(new URL('../scripts/live-e2e.mjs', import.meta.url), 'utf8');
  assert.match(source, /browser_evaluate'.*backgroundColor.*\n\s*const visualMajor = await callTool\('browser_visual_diff'/);
});

test('direct CDP overlay captures foreground the target and wait for a stable viewport', async () => {
  const source = await readFile(new URL('../scripts/live-e2e.mjs', import.meta.url), 'utf8');
  const captureStart = source.indexOf('const visualCdp = await visualTargetCdp();');
  const capture = source.slice(source.indexOf("const visualTab = await callTool('browser_tabs_open'"), captureStart);
  const activation = capture.indexOf("await callTool('browser_activate_tab', { tab_id: visualTabId });");
  const activeCheck = capture.indexOf('tabList(await callTool(\'browser_tabs\', {}))', activation);
  const stableViewport = capture.indexOf("script: '`${innerWidth}x${innerHeight}`'", activeCheck);
  assert.ok(activation >= 0 && activeCheck > activation, 'the direct CDP target must be activated and its active state verified');
  assert.ok(stableViewport > activeCheck, 'the active target viewport must be measured after activation');
  assert.ok(capture.indexOf('await sleep(50)', stableViewport) > stableViewport, 'viewport settling must wait between measurements');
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
