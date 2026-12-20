import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createBrowserTools } from '../src/browser-tools.mjs';

function fakeBroker(status = { connected: false, attachedTabs: [] }) {
  return {
    agentTabIds: new Set(),
    calls: [],
    status: () => status,
    request(method, params) {
      this.calls.push({ method, params });
      return Promise.resolve({ method, params });
    },
  };
}

async function fixture(t) {
  const home = await mkdtemp(path.join(tmpdir(), 'hermes-scheduler-tools-'));
  const stateDir = path.join(home, 'state');
  const env = { ...process.env, HERMES_BROWSER_STATE_DIR: stateDir };
  delete env.HERMES_BROWSER_STATE_KEY;
  const makeTools = () => createBrowserTools(fakeBroker(), {
    homeDirectory: home,
    env,
    stateDir,
    tokenConfigured: false,
  });
  t.after(() => rm(home, { recursive: true, force: true }));
  return { home, stateDir, makeTools, schedule: (tools, args) => tools.get('browser_schedule').handler(args) };
}

test('browser_schedule persists and restores jobs, and purge requires confirmation', async (t) => {
  const { makeTools, schedule, stateDir } = await fixture(t);
  const first = makeTools();
  const created = await schedule(first, {
    action: 'create',
    tab_id: 1,
    name: 'persisted via tool',
    delay_ms: 60000,
    max_runs: 1,
    steps: [{ action: 'browser_wait', params: { condition: 'load' } }],
  });
  assert.equal(created.persisted, true);
  assert.equal((await schedule(first, { action: 'list' })).jobs.length, 1);

  const raw = await readFile(path.join(stateDir, 'jobs.json'), 'utf8');
  assert.doesNotMatch(raw, /persisted via tool/);

  await assert.rejects(
    () => schedule(first, { action: 'purge' }),
    /requires confirm: true/,
  );
  assert.equal((await schedule(first, { action: 'purge', confirm: true })).purged, 1);
  assert.deepEqual((await schedule(first, { action: 'list' })).jobs, []);

  const second = makeTools();
  const restored = await schedule(second, { action: 'create', tab_id: 2, delay_ms: 60000, steps: [{ action: 'browser_wait', params: { condition: 'load' } }] });
  const restoredList = await schedule(makeTools(), { action: 'list' });
  assert.equal(restoredList.jobs.length, 1);
  assert.equal(restoredList.jobs[0].job_id, restored.job_id);
  assert.equal(restoredList.jobs[0].status, 'scheduled');
});

test('browser_schedule persist:false is ephemeral and not restored', async (t) => {
  const { makeTools, schedule, stateDir } = await fixture(t);
  const first = makeTools();
  const ephemeral = await schedule(first, {
    action: 'create',
    tab_id: 1,
    delay_ms: 60000,
    persist: false,
    steps: [{ action: 'browser_wait', params: { condition: 'load' } }],
  });
  assert.equal(ephemeral.persisted, false);

  const second = makeTools();
  const listed = await schedule(second, { action: 'list' });
  assert.deepEqual(listed.jobs, []);
});