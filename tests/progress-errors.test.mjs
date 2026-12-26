import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { ERROR_CODES, ToolError, toolError, toolErrorResult } from '../src/errors.mjs';
import { registerIsolation } from './test-isolation.mjs';

function fakeBroker() {
  return {
    agentTabIds: new Set(),
    calls: [],
    status: () => ({ connected: false, attachedTabs: [] }),
    request(method, params) {
      this.calls.push({ method, params });
      if (params?.key === 'boom') return Promise.reject(new Error('boom'));
      return Promise.resolve({ method, params });
    },
  };
}

async function fixtureWithBroker(t) {
  const iso = registerIsolation(t, { prefix: 'hermes-progress-errors-' });
  const broker = fakeBroker();
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  return { tools, broker };
}

async function fixture(t) {
  const { tools } = await fixtureWithBroker(t);
  return tools;
}

test('browser_workflow emits per-step progress and keeps the existing result shape', async (t) => {
  const tools = await fixture(t);
  const events = [];
  const context = { reportProgress: async (progress, total, message) => events.push({ progress, total, message }) };
  const result = await tools.get('browser_workflow').handler({
    tab_id: 1,
    steps: [
      { action: 'browser_press', params: { key: 'Enter' } },
      { action: 'browser_press', params: { key: 'Tab' } },
    ],
  }, context);
  assert.equal(result.ok, true);
  assert.equal(result.completed, 2);
  assert.equal(result.total, 2);
  assert.deepEqual(events.map((event) => event.progress), [1, 2]);
  assert.ok(events.every((event) => event.total === 2));
  assert.match(events[0].message, /browser_press done/);
  assert.match(events[1].message, /browser_press done/);
});

test('browser_workflow reports failures and continues when requested', async (t) => {
  const tools = await fixture(t);
  const events = [];
  const context = { reportProgress: async (progress, total, message) => events.push({ progress, total, message }) };
  const result = await tools.get('browser_workflow').handler({
    tab_id: 1,
    continue_on_error: true,
    steps: [
      { action: 'browser_press', params: { key: 'boom' } },
      { action: 'browser_press', params: { key: 'Tab' } },
    ],
  }, context);
  assert.equal(result.ok, true);
  assert.equal(result.completed, 1);
  assert.equal(result.results.length, 2);
  assert.equal(result.results[0].ok, false);
  assert.match(result.results[0].error, /boom/);
  assert.match(events[0].message, /failed/);
  assert.match(events[1].message, /browser_press done/);
});

test('browser_record replay emits progress per recording step', async (t) => {
  const tools = await fixture(t);
  const started = await tools.get('browser_record').handler({ action: 'start', tab_id: 1, name: 'progress', confirm: true });
  await tools.get('browser_press').handler({ tab_id: 1, key: 'Enter' });
  const stopped = await tools.get('browser_record').handler({ action: 'stop', recording_id: started.recording_id, confirm: true });
  assert.equal(stopped.steps_count, 1);

  const events = [];
  const context = { reportProgress: async (progress, total, message) => events.push({ progress, total, message }) };
  const result = await tools.get('browser_record').handler({
    action: 'replay',
    recording_id: started.recording_id,
    continue_on_error: true,
    confirm: true,
  }, context);
  assert.equal(result.ok, true);
  assert.deepEqual(events.map((event) => event.progress), [1]);
  assert.match(events[0].message, /browser_press done/);
});

test('browser_record replay dry_run returns the plan without executing', async (t) => {
  const { tools, broker } = await fixtureWithBroker(t);
  const started = await tools.get('browser_record').handler({ action: 'start', tab_id: 1, name: 'dry', confirm: true });
  await tools.get('browser_press').handler({ tab_id: 1, key: 'Enter' });
  const stopped = await tools.get('browser_record').handler({ action: 'stop', recording_id: started.recording_id, confirm: true });
  assert.equal(stopped.steps_count, 1);

  const callsBefore = broker.calls.length;
  const result = await tools.get('browser_record').handler({
    action: 'replay',
    recording_id: started.recording_id,
    dry_run: true,
  });

  assert.equal(result.ok, true);
  assert.equal(result.dryRun, true);
  assert.equal(result.completed, 0);
  assert.equal(result.total, 1);
  assert.equal(result.planned.length, 1);
  assert.equal(result.results[0].planned, true);
  assert.equal(broker.calls.length, callsBefore);
});

test('structured error results expose stable codes without changing the message', () => {
  const confirmed = toolErrorResult(toolError(ERROR_CODES.CONFIRM_REQUIRED, 'action requires confirm'));
  assert.equal(confirmed.isError, true);
  assert.equal(confirmed.structuredContent.code, 'CONFIRM_REQUIRED');
  assert.equal(confirmed.structuredContent.category, 'tool');
  assert.match(confirmed.content[0].text, /requires confirm/);

  const plain = toolErrorResult(new Error('unexpected'));
  assert.equal(plain.structuredContent.code, 'INTERNAL_ERROR');
  assert.equal(plain.structuredContent.message, 'unexpected');

  assert.ok(new ToolError('CUSTOM_CODE', 'custom') instanceof ToolError);
  assert.equal(toolErrorResult(new ToolError('CUSTOM_CODE', 'custom')).structuredContent.code, 'CUSTOM_CODE');
});

test('structured error results carry top-level code PLUS root cause (causeCode) in both branches', () => {
  // ToolError branch: top-level recovery code with the root cause as additive causeCode.
  const toolResult = toolErrorResult(toolError(ERROR_CODES.STATE_RECOVERY_REQUIRED, 'state requires explicit recovery', {
    category: 'state',
    recoveryRequired: true,
    causeCode: 'STATE_MALFORMED_JSON',
    collection: 'recordings',
  }));
  assert.equal(toolResult.structuredContent.code, 'STATE_RECOVERY_REQUIRED', 'ToolError top-level code');
  assert.equal(toolResult.structuredContent.causeCode, 'STATE_MALFORMED_JSON', 'ToolError root cause as additive causeCode');
  assert.equal(toolResult.structuredContent.collection, 'recordings', 'ToolError collection carried');
  assert.equal(toolResult.structuredContent.recoveryRequired, true);

  // Plain coded-error branch: same top-level-code-plus-root-cause contract.
  const plainCoded = new Error('state collection unavailable');
  plainCoded.code = 'STATE_RECOVERY_REQUIRED';
  plainCoded.category = 'state';
  plainCoded.causeCode = 'STATE_READ_FAILED';
  plainCoded.recoveryRequired = true;
  const plainResult = toolErrorResult(plainCoded);
  assert.equal(plainResult.structuredContent.code, 'STATE_RECOVERY_REQUIRED', 'plain top-level code');
  assert.equal(plainResult.structuredContent.causeCode, 'STATE_READ_FAILED', 'plain root cause as additive causeCode');
  assert.equal(plainResult.structuredContent.recoveryRequired, true);

  // Unsafe root-cause values are dropped in both branches.
  const unsafeTool = toolErrorResult(toolError('STATE_RECOVERY_REQUIRED', 'boom', { causeCode: '../../etc/passwd' }));
  assert.equal(unsafeTool.structuredContent.causeCode, undefined, 'unsafe ToolError causeCode dropped');
  const unsafePlain = new Error('boom');
  unsafePlain.code = 'STATE_RECOVERY_REQUIRED';
  unsafePlain.causeCode = '/home/ben/secret';
  assert.equal(toolErrorResult(unsafePlain).structuredContent.causeCode, undefined, 'unsafe plain causeCode dropped');
});