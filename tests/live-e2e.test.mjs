import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bridgeHasControl,
  createTabAttachmentTracker,
  isTimeoutRetrySafeTool,
  runScrollToWithTimeoutRecovery,
} from '../scripts/live-e2e-helpers.mjs';

test('timeout retry policy admits reads and rejects stateful actions', () => {
  for (const name of ['browser_status', 'browser_snapshot', 'browser_network_list', 'browser_console']) {
    assert.equal(isTimeoutRetrySafeTool(name), true, `${name} is a read-only recovery candidate`);
  }
  for (const name of ['browser_tabs_open', 'browser_click', 'browser_fill', 'browser_select', 'browser_select_tab', 'browser_press', 'browser_drag', 'browser_screenshot', 'browser_scroll_to']) {
    assert.equal(isTimeoutRetrySafeTool(name), false, `${name} must not be blindly retried`);
  }
});

test('confirmed select is required before a restored or duplicated tab can be used', () => {
  const tracker = createTabAttachmentTracker();
  assert.throws(() => tracker.select(42), /confirm/i);
  assert.equal(tracker.attached.has(42), false, 'unconfirmed select must not attach');
  assert.throws(() => tracker.assertAttached(42), /not attached/i);
  tracker.select(42, { confirm: true });
  assert.equal(tracker.assertAttached(42), 42);
  tracker.detach(42);
  assert.throws(() => tracker.assertAttached(42), /not attached/i);
});

test('bridge readiness unwraps MCP tool-call content before checking status and tabs', () => {
  const status = { content: [{ type: 'text', text: JSON.stringify({ connected: true }) }] };
  const tabs = { content: [{ type: 'text', text: JSON.stringify({ tabs: [{ id: 8, attached: true }] }) }] };

  assert.equal(bridgeHasControl(status, tabs), true);
  assert.equal(bridgeHasControl(status, { content: [{ type: 'text', text: JSON.stringify({ tabs: [{ id: 8 }] }) }] }), false);
});

test('a timed-out browser_scroll_to is not replayed when its postcondition is already true', async () => {
  let attempts = 0;
  const result = await runScrollToWithTimeoutRecovery({
    scrollTo: async () => {
      attempts += 1;
      throw new Error('Timed out waiting for MCP tools/call');
    },
    verifyPostcondition: async () => true,
  });

  assert.deepEqual(result, { recoveredAfterTimeout: true });
  assert.equal(attempts, 1);
});

test('a timed-out browser_scroll_to fails without replay when its postcondition is false', async () => {
  let attempts = 0;

  await assert.rejects(runScrollToWithTimeoutRecovery({
    scrollTo: async () => {
      attempts += 1;
      throw new Error('Timed out waiting for MCP tools/call');
    },
    verifyPostcondition: async () => false,
  }), /Timed out waiting for MCP/);
  assert.equal(attempts, 1);
});
