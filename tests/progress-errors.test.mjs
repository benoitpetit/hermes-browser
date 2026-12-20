import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { ERROR_CODES, ToolError, toolError, toolErrorResult } from '../src/errors.mjs';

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
  const home = await mkdtemp(path.join(tmpdir(), 'hermes-progress-errors-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { ...process.env };
  delete env.HERMES_BROWSER_STATE_KEY;
  const broker = fakeBroker();
  const tools = createBrowserTools(broker, {
    homeDirectory: home,
    env,
    stateDir: path.join(home, 'state'),
    tokenConfigured: false,
  });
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
  const started = await tools.get('browser_record').handler({ action: 'start', tab_id: 1, name: 'progress' });
  await tools.get('browser_press').handler({ tab_id: 1, key: 'Enter' });
  const stopped = await tools.get('browser_record').handler({ action: 'stop', recording_id: started.recording_id });
  assert.equal(stopped.steps_count, 1);

  const events = [];
  const context = { reportProgress: async (progress, total, message) => events.push({ progress, total, message }) };
  const result = await tools.get('browser_record').handler({
    action: 'replay',
    recording_id: started.recording_id,
    continue_on_error: true,
  }, context);
  assert.equal(result.ok, true);
  assert.deepEqual(events.map((event) => event.progress), [1]);
  assert.match(events[0].message, /browser_press done/);
});

test('browser_record replay dry_run returns the plan without executing', async (t) => {
  const { tools, broker } = await fixtureWithBroker(t);
  const started = await tools.get('browser_record').handler({ action: 'start', tab_id: 1, name: 'dry' });
  await tools.get('browser_press').handler({ tab_id: 1, key: 'Enter' });
  const stopped = await tools.get('browser_record').handler({ action: 'stop', recording_id: started.recording_id });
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