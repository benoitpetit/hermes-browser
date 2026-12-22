import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bridgeHasControl, runScrollToWithTimeoutRecovery } from '../scripts/live-e2e-helpers.mjs';

const source = readFileSync(new URL('../scripts/live-e2e.mjs', import.meta.url), 'utf8');

test('live E2E cleanup follows a recovered comprehensive tab', () => {
  const recovery = source.match(/const refreshComprehensive = async \(\) => \{[\s\S]*?\n  \};/)?.[0] ?? '';
  assert.match(recovery, /comprehensiveTab = tab;\s*comprehensiveTabId = comprehensiveTab\.id;/);
  assert.match(source, /let comprehensiveTabId = comprehensiveTab\.id;/);
  assert.match(source, /browser_select_tab', \{ tab_id: comprehensiveTabId \}\)/);
});

test('live E2E retries timeouts only for read-only tools', () => {
  const retryable = source.match(/const timeoutRetrySafeTools = new Set\(\[([\s\S]*?)\]\);/)?.[1] ?? '';
  const callTool = source.match(/async function callTool\(name, args = \{\}\) \{([\s\S]*?)\n\}/)?.[1] ?? '';

  assert.ok(retryable.includes("'browser_snapshot'"), 'read-only snapshot calls may recover from a timeout');
  assert.match(callTool, /timeoutRetrySafeTools\.has\(name\)/);
  assert.match(source, /await runScrollToWithTimeoutRecovery\(\{/);
  assert.match(source, /verifyPostcondition: async \(\) => \{/);
  for (const name of ['browser_tabs_open', 'browser_click', 'browser_fill', 'browser_select', 'browser_press', 'browser_drag', 'browser_screenshot', 'browser_scroll_to']) {
    assert.doesNotMatch(retryable, new RegExp(`['"]${name}['"]`), `${name} must not be blindly retried`);
  }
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
