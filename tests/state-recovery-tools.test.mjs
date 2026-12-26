import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { createBrowserTools } from '../src/browser-tools.mjs';
import { createStateStore } from '../src/state-store.mjs';
import { registerIsolation } from './test-isolation.mjs';

function broker() {
  return {
    status: () => ({ connected: false, attachedTabs: [] }),
    request: async () => ({}),
  };
}

async function corruptedFixture(t) {
  const iso = registerIsolation(t, { prefix: 'hermes-state-recovery-tool-' });
  const stateDir = iso.stateDir;
  const env = iso.env;
  const store = createStateStore({ dir: stateDir, env });
  try {
    await store.ready;
    await store.jobs.write([]);
    await store.recordings.write([{
      id: 'rec_1',
      tab_id: 1,
      name: 'synthetic recovery recording',
      steps: [{ action: 'browser_wait', params: { condition: 'load' } }],
      startedAt: 1,
      stoppedAt: 2,
    }]);
  } finally {
    await store.close();
  }
  const original = '{not-json SECRET-CANARY';
  await writeFile(path.join(stateDir, 'jobs.json'), original);
  const tools = iso.trackTools(createBrowserTools(broker(), iso.toolOptions({ audit: false })));
  return { iso, root: iso.root, stateDir, original, tools, env };
}

test('REL-10 browser_status exposes degraded state and recovery requires confirmation', async (t) => {
  const { tools } = await corruptedFixture(t);
  const status = await tools.get('browser_status').handler();
  assert.equal(status.state.ok, false);
  assert.equal(status.state.corruptions[0].collection, 'jobs');
  assert.equal(status.consumers.scheduler.recovery_required, true);
  await assert.rejects(tools.get('browser_setup').handler({
    action: 'recover_state',
    collection: 'jobs',
    confirm: false,
  }), /confirm/i);
});

test('REL-10 confirmed recovery preserves original bytes and requires restart', async (t) => {
  const { iso, stateDir, original, tools } = await corruptedFixture(t);
  const result = await tools.get('browser_setup').handler({
    action: 'recover_state',
    collection: 'jobs',
    confirm: true,
  });
  assert.equal(result.recovered, true);
  assert.equal(result.collection, 'jobs');
  assert.equal(result.restart_required, true);
  assert.ok(!JSON.stringify(result).includes('SECRET-CANARY'));

  const names = await readdir(stateDir);
  const backup = names.find((name) => name.startsWith('jobs.json.corrupt-'));
  assert.ok(backup, 'original corrupt collection was not preserved');
  assert.equal(await readFile(path.join(stateDir, backup), 'utf8'), original);
  await assert.rejects(tools.get('browser_watch_start').handler({ tab_id: 1, persist: false, confirm: true }), /disposed|recovery/i);
  await assert.rejects(tools.get('browser_record').handler({ action: 'replay', recording_id: 'rec_1', dry_run: true }), /disposed|recovery/i);
  await assert.rejects(tools.get('browser_schedule').handler({
    action: 'create',
    tab_id: 1,
    steps: [{ action: 'browser_wait', params: { condition: 'load' } }],
    persist: false,
    confirm: true,
  }), /disposed|recovery/i);
  await tools.dispose();

  // Restart against the same state dir with a fresh audit dir, reusing the
  // same synthetic key so the recovered collections decrypt cleanly.
  const restarted = iso.trackTools(createBrowserTools(broker(), iso.toolOptions({
    audit: false,
    auditDir: path.join(iso.root, 'audit-restarted'),
  })));
  const status = await restarted.get('browser_status').handler();
  assert.equal(status.state.ok, true);
  assert.equal(status.consumers.scheduler.ok, true);
});
