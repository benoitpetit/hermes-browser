import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { createStateStore } from '../src/state-store.mjs';
import { registerIsolation } from './test-isolation.mjs';
import { loadBackground } from './extension-background-harness.mjs';

async function fixture(t) {
  const iso = registerIsolation(t, { prefix: 'hermes-dry-run-tools-' });
  const broker = {
    agentTabIds: new Set(),
    calls: [],
    status: () => ({ connected: true, attachedTabs: [{ id: 1 }] }),
    request(method, params) {
      this.calls.push({ method, params });
      if (method === 'browser.tabs') {
        // SEC-09 inventory fixture: tab 1 is attached and selected.
        return Promise.resolve([{ id: 1, attached: true, selected: true, url: 'https://example.test/', title: 'Example', target_id: 'TARGET-1' }]);
      }
      return Promise.resolve({ ok: true, method, params });
    },
  };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  return { tools, broker, iso };
}

// Broker calls excluding the read-only SEC-09 tab-inventory fetches.
const operationCalls = (broker) => broker.calls.filter((call) => call.method !== 'browser.tabs');

test('browser_batch dry_run plans steps without executing or echoing text/values', async (t) => {
  const { tools, broker } = await fixture(t);
  const before = broker.calls.length;
  const result = await tools.get('browser_batch').handler({
    tab_id: 1,
    dry_run: true,
    steps: [
      { action: 'navigate', url: 'https://example.com/complete?token=secret-token' },
      { action: 'fill', ref: 'ref-1', text: 'super-secret-text' },
      { action: 'press', key: 'Enter' },
    ],
  });

  assert.equal(result.ok, true);
  assert.equal(result.dry_run, true);
  assert.equal(result.completed, 0);
  assert.equal(result.total, 3);
  assert.equal(result.planned.length, 3);
  assert.deepEqual(result.planned.map((step) => step.action), ['navigate', 'fill', 'press']);
  assert.equal(result.planned[0].ref, undefined);
  assert.ok(!result.planned[0].url.includes('secret-token'));
  assert.ok(!('text' in result.planned[1]), 'batch dry-run must not echo fill text');
  assert.ok(!('key' in result.planned[2]), 'batch dry-run must not echo press keys');
  assert.equal(broker.calls.length, before);
});

test('destructive tools dry_run return a plan and never call the broker', async (t) => {
  const { tools, broker } = await fixture(t);
  const cases = [
    ['browser_tabs_close', { tab_id: 1 }],
    ['browser_tabs_close_many', { tab_ids: [1, 2] }],
    ['browser_windows_close', { window_id: 1 }],
    ['browser_cookies_clear', { origin: 'https://example.com' }],
    ['browser_downloads_clear', { all: true }],
    ['browser_history_delete', { url: 'https://example.com/old?token=secret-token' }],
    ['browser_bookmarks_remove', { id: '123' }],
    ['browser_clear_permissions', { origin: 'https://example.com' }],
    ['browser_clear_requests', { tab_id: 1 }],
    ['browser_launch', { action: 'stop' }],
    ['browser_record', { action: 'delete', recording_id: 'r1' }],
    ['browser_schedule', { action: 'purge', confirm: true }],
    ['browser_storage', { action: 'clear', origin: 'https://example.com', confirm: true }],
    ['browser_storage', { action: 'caches', evict: true, cache_name: 'hermes-cache-check', confirm: true }],
    ['browser_storage', { action: 'service_workers', sw_action: 'unregister', scope_url: 'https://example.com/', confirm: true }],
    ['browser_storage', { action: 'service_workers', sw_action: 'skip_waiting', scope_url: 'https://example.com/', confirm: true }],
    ['browser_storage', { action: 'service_workers', sw_action: 'update', scope_url: 'https://example.com/' }],
  ];

  for (const [name, args] of cases) {
    const before = broker.calls.length;
    const result = await tools.get(name).handler({ ...args, dry_run: true });
    assert.equal(result.ok, true, name);
    assert.equal(result.dry_run, true, name);
    assert.equal(result.tool, name, name);
    assert.equal(result.planned, true, name);
    assert.ok(result.effects, name);
    assert.equal(broker.calls.length, before, `${name} must not call the broker`);
  }

  const set = await tools.get('browser_storage').handler({
    action: 'set',
    tab_id: 1,
    storage: 'local_storage',
    key: 'user-key',
    value: 'super-secret-value',
    confirm: true,
    dry_run: true,
  });
  assert.equal(set.dry_run, true);
  assert.equal(set.target.key, 'user-key');
  assert.ok(!('value' in set.target), 'storage dry-run must not echo the value');

  const cancel = await tools.get('browser_schedule').handler({ action: 'cancel', job_id: 'j1', dry_run: true });
  assert.equal(cancel.dry_run, true);
  assert.equal(cancel.target.job_id, 'j1');
  assert.equal(cancel.target.scope, 'job');

  const purge = await tools.get('browser_schedule').handler({ action: 'purge', confirm: true, dry_run: true });
  assert.equal(purge.dry_run, true);
  assert.equal(purge.target.scope, 'all');
});

test('destructive tools require confirmation for real execution and truthfully plan supported dry_run actions', async (t) => {
  const { tools, broker } = await fixture(t);
  const before = operationCalls(broker).length;
  await assert.rejects(
    () => tools.get('browser_tabs_close').handler({ tab_id: 1 }),
    (error) => error.code === 'CONFIRM_REQUIRED',
  );
  assert.equal(operationCalls(broker).length, before, 'unconfirmed real execution has zero broker side effects');
  await tools.get('browser_tabs_close').handler({ tab_id: 1, confirm: true });
  assert.equal(operationCalls(broker).length, before + 1, 'confirmed destructive tool executes without dry_run');

  await assert.rejects(
    () => tools.get('browser_storage').handler({ action: 'quota', tab_id: 1, dry_run: true }),
    /supports clear\/set\/delete, cache eviction, or SW update\/unregister\/skip_waiting only/,
  );
  const startPlan = await tools.get('browser_record').handler({ action: 'start', tab_id: 1, dry_run: true });
  assert.equal(startPlan.dry_run, true);
  assert.equal(startPlan.confirm_required, true);
  assert.equal(operationCalls(broker).length, before + 1, 'record start dry-run adds no broker side effect');
});

test('browser_storage dry-run rejects unsupported list/read operations instead of silently running them', async (t) => {
  const { tools } = await fixture(t);
  await assert.rejects(
    () => tools.get('browser_storage').handler({ action: 'service_workers', sw_action: 'list', dry_run: true }),
    /supports clear\/set\/delete, cache eviction, or SW update\/unregister\/skip_waiting only/,
  );
  await assert.rejects(
    () => tools.get('browser_storage').handler({ action: 'caches', dry_run: true }),
    /supports clear\/set\/delete, cache eviction, or SW update\/unregister\/skip_waiting only/,
  );
});

test('browser_record replay dry_run still plans and delete dry_run plans without executing', async (t) => {
  const { tools, broker } = await fixture(t);
  const started = await tools.get('browser_record').handler({ action: 'start', tab_id: 1, name: 'dry', confirm: true });
  await tools.get('browser_press').handler({ tab_id: 1, key: 'Enter' });
  const stopped = await tools.get('browser_record').handler({ action: 'stop', recording_id: started.recording_id, confirm: true });
  assert.equal(stopped.steps_count, 1);

  const replay = await tools.get('browser_record').handler({ action: 'replay', recording_id: started.recording_id, dry_run: true });
  assert.equal(replay.ok, true);
  assert.equal(replay.dryRun, true);
  assert.equal(replay.completed, 0);
  assert.equal(replay.confirm_required, true);
  assert.equal(replay.results[0].confirm_required, false, 'the recorded transient press keeps its exception');

  const before = broker.calls.length;
  const remove = await tools.get('browser_record').handler({ action: 'delete', recording_id: started.recording_id, dry_run: true });
  assert.equal(remove.dry_run, true);
  assert.equal(remove.target.recording_id, started.recording_id);
  assert.match(remove.effects, /encrypted server state/i);
  assert.equal(broker.calls.length, before);
});

test('dry-run plans skip audit writes without leaking secrets', async (t) => {
  const { tools, iso } = await fixture(t);
  await tools.ready;
  const files = ['audit.jsonl', 'audit-head.json'].map((name) => path.join(iso.auditDir, name));
  const readOptional = async (file) => {
    try { return await readFile(file); } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  };
  const before = await Promise.all(files.map(readOptional));

  const closePlan = await tools.get('browser_tabs_close').handler({ tab_id: 1, dry_run: true });
  assert.equal(closePlan.confirm_required, true);
  const secretPlan = await tools.get('browser_history_delete').handler({
    url: 'https://example.com/old?token=secret-token',
    dry_run: true,
  });
  assert.equal(secretPlan.confirm_required, true);
  assert.ok(!JSON.stringify(secretPlan).includes('secret-token'), 'dry-run plans redact secret-bearing URLs');

  const listing = await tools.get('browser_audit_log').handler({ action: 'list', limit: 50 });
  assert.equal(listing.entries.some((candidate) => ['browser_tabs_close', 'browser_history_delete'].includes(candidate.tool)), false, 'dry-run plans are not operational audit events');
  assert.deepEqual(await Promise.all(files.map(readOptional)), before, 'planning and inspection leave audit bytes unchanged');
});

test('SEC-02/SEC-13 extension downloads_clear requires all:true and confirm before erasing', async () => {
  const env = await loadBackground();
  const erases = [];
  env.chrome.downloads.erase = async (query) => {
    erases.push(query);
    return [1];
  };

  await assert.rejects(
    () => env.request('browser.downloads_clear', { all: true }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  await assert.rejects(
    () => env.request('browser.downloads_clear', { confirm: true }),
    /all: true/,
    'confirmed calls still reach the original all:true validation',
  );
  assert.equal(erases.length, 0);
  await env.request('browser.downloads_clear', { all: true, confirm: true });
  assert.equal(erases.length, 1);
  assert.equal(Object.keys(erases[0]).length, 0);
});

test('SEC-02/REL-10 restored recordings preserve invalid raw entries and quarantine replay', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec02-restored-recording-' });
  const stateDir = iso.stateDir;
  const env = iso.env;
  const state = createStateStore({ dir: stateDir, env });
  try {
    await state.ready;
    await state.recordings.write([
      { id: 'rec_good', tab_id: 1, steps: [{ action: 'browser_press', params: { key: 'Enter' } }], startedAt: 1, stoppedAt: 2 },
      { id: 'rec_bad', tab_id: 1, steps: [{ action: 'browser_press', params: {} }], startedAt: 1, stoppedAt: 2 },
    ]);
  } finally {
    await state.close();
  }
  const originalBytes = await readFile(path.join(stateDir, 'recordings.json'));
  const broker = {
    agentTabIds: new Set(),
    calls: [],
    status: () => ({ connected: true, attachedTabs: [{ id: 1 }] }),
    request(method, params) {
      this.calls.push({ method, params });
      return Promise.resolve({ method, params });
    },
  };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));

  const listed = await tools.get('browser_record').handler({ action: 'list' });
  assert.deepEqual(listed.recordings.map((recording) => recording.recording_id), ['rec_good']);
  const status = await tools.get('browser_status').handler();
  assert.equal(status.consumers.recorder.quarantined_records, 1);
  assert.equal(status.consumers.recorder.recovery_required, true);
  await assert.rejects(
    () => tools.get('browser_record').handler({ action: 'replay', recording_id: 'rec_good', dry_run: true }),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED',
  );
  await assert.rejects(
    () => tools.get('browser_record').handler({ action: 'replay', recording_id: 'rec_bad', dry_run: true }),
    (error) => error.code === 'NOT_FOUND',
  );
  assert.equal(broker.calls.length, 0);
  assert.deepEqual(await readFile(path.join(stateDir, 'recordings.json')), originalBytes, 'quarantine must not rewrite raw recordings');
});
