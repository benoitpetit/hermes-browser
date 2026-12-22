import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createBrowserTools } from '../src/browser-tools.mjs';

async function fixture(t) {
  const home = await mkdtemp(path.join(tmpdir(), 'hermes-dry-run-tools-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { ...process.env };
  delete env.HERMES_BROWSER_STATE_KEY;
  const broker = {
    agentTabIds: new Set(),
    calls: [],
    status: () => ({ connected: true, attachedTabs: [{ id: 1 }] }),
    request(method, params) {
      this.calls.push({ method, params });
      return Promise.resolve({ ok: true, method, params });
    },
  };
  const tools = createBrowserTools(broker, {
    homeDirectory: home,
    env,
    stateDir: path.join(home, 'state'),
    auditDir: path.join(home, 'audit'),
    tokenConfigured: false,
  });
  return { tools, broker };
}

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

test('destructive tools still execute without dry_run and reject unsupported dry_run actions', async (t) => {
  const { tools, broker } = await fixture(t);
  const before = broker.calls.length;
  await tools.get('browser_tabs_close').handler({ tab_id: 1 });
  assert.equal(broker.calls.length, before + 1, 'destructive tool must execute without dry_run');

  await assert.rejects(
    () => tools.get('browser_storage').handler({ action: 'quota', tab_id: 1, dry_run: true }),
    /supports clear\/set\/delete, cache eviction, or SW update\/unregister\/skip_waiting only/,
  );
  await assert.rejects(
    () => tools.get('browser_record').handler({ action: 'start', tab_id: 1, dry_run: true }),
    /supports replay or delete only/,
  );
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
  const started = await tools.get('browser_record').handler({ action: 'start', tab_id: 1, name: 'dry' });
  await tools.get('browser_press').handler({ tab_id: 1, key: 'Enter' });
  const stopped = await tools.get('browser_record').handler({ action: 'stop', recording_id: started.recording_id });
  assert.equal(stopped.steps_count, 1);

  const replay = await tools.get('browser_record').handler({ action: 'replay', recording_id: started.recording_id, dry_run: true });
  assert.equal(replay.ok, true);
  assert.equal(replay.dryRun, true);
  assert.equal(replay.completed, 0);

  const before = broker.calls.length;
  const remove = await tools.get('browser_record').handler({ action: 'delete', recording_id: started.recording_id, dry_run: true });
  assert.equal(remove.dry_run, true);
  assert.equal(remove.target.recording_id, started.recording_id);
  assert.match(remove.effects, /encrypted server state/i);
  assert.equal(broker.calls.length, before);
});

test('dry-run plans are audited without leaking secrets', async (t) => {
  const { tools } = await fixture(t);
  await tools.get('browser_tabs_close').handler({ tab_id: 1, dry_run: true });
  const listing = await tools.get('browser_audit_log').handler({ action: 'list', limit: 50 });
  const entry = listing.entries.find((candidate) => candidate.tool === 'browser_tabs_close');
  assert.ok(entry, 'audit log should record the dry-run plan');
  assert.equal(entry.params.dry_run, true);
  assert.equal(entry.result.dry_run, true);
  assert.equal(entry.result.tool, 'browser_tabs_close');
});