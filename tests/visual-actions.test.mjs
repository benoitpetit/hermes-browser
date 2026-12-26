import test from 'node:test';
import assert from 'node:assert/strict';
import { withVisualAction } from '../extension/visual-actions.mjs';

// Background wiring and real screenshot/overlay behavior are proven by the
// real Chromium live E2E, not by regexes over background.js or live-e2e.mjs.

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

test('visual refresh and show failures never block the browser action', async () => {
  const events = [];
  const result = await withVisualAction({
    action: 'click',
    refresh: async () => { throw new Error('synthetic refresh failure'); },
    show: async () => { events.push('show'); throw new Error('synthetic show failure'); },
    run: async () => { events.push('run'); return 'acted'; },
    end: () => { events.push('end'); },
  });
  assert.equal(result, 'acted');
  assert.deepEqual(events, ['show', 'run', 'end']);
});

test('visual action propagates the browser error while still scheduling cleanup', async () => {
  const events = [];
  await assert.rejects(withVisualAction({
    action: 'scroll_to',
    run: async () => { events.push('run'); throw new Error('synthetic action failure'); },
    end: () => { events.push('end'); return Promise.reject(new Error('synthetic cleanup failure')); },
  }), /synthetic action failure/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ['run', 'end']);
});

test('visual cleanup exceptions are contained without changing a successful action', async () => {
  const result = await withVisualAction({
    action: 'click',
    run: async () => 'ok',
    end: () => { throw new Error('synthetic synchronous cleanup failure'); },
  });
  assert.equal(result, 'ok');
});
