import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createWatcherManager } from '../src/watch.mjs';
import { createStateStore } from '../src/state-store.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeBroker() {
  let snapshotCount = 0;
  return {
    requests: [],
    request(method, params) {
      this.requests.push({ method, params });
      if (method === 'browser.snapshot') {
        snapshotCount += 1;
        return { text: `dom-${snapshotCount}`, title: 'Test', url: 'https://example.test/' };
      }
      if (method === 'browser.network.list') return [];
      if (method === 'browser.console') return [];
      if (method === 'browser.screenshot') return { data: Buffer.from('png').toString('base64'), mimeType: 'image/png' };
      return {};
    },
  };
}

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'hermes-watcher-state-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = createStateStore({ dir });
  const makeManager = (overrides = {}) => createWatcherManager({
    broker: fakeBroker(),
    outputRoot: dir,
    watchers: state.watchers,
    ...overrides,
  });
  return {
    dir,
    state,
    makeManager,
    stopAll: async (manager) => {
      for (const watcher of manager.list()) await manager.stop(watcher.watcher_id);
    },
  };
}

test('watcher metadata and recent events persist and restore as stopped', async (t) => {
  const { dir, state, makeManager, stopAll } = await fixture(t);
  const manager = makeManager();
  const started = await manager.start({
    tab_id: 1,
    output_dir: path.join(dir, 'out'),
    interval_ms: 250,
    include_network: false,
    include_console: false,
    max_events: 10,
  });
  await sleep(120);
  const stopped = await manager.stop(started.watcher_id);
  assert.equal(stopped.status, 'stopped');
  assert.ok(stopped.event_count >= 1);

  const raw = await readFile(path.join(dir, 'watchers.json'), 'utf8');
  assert.doesNotMatch(raw, /example\.test/);

  const restored = makeManager();
  const listed = restored.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].watcher_id, started.watcher_id);
  assert.equal(listed[0].status, 'stopped');
  assert.equal(listed[0].reason, 'stopped');
  assert.equal(listed[0].event_count, stopped.event_count);
  const events = restored.events(started.watcher_id, 10);
  assert.ok(events.count >= 1);
  assert.equal(events.events[0].kind, 'dom');

  const next = await restored.start({
    tab_id: 1,
    interval_ms: 250,
    include_network: false,
    include_console: false,
    max_events: 10,
  });
  assert.equal(next.watcher_id, 'watch_2');
  await stopAll(restored);
});

test('an active watcher is restored as stopped with reason server_restart', async (t) => {
  const { makeManager, stopAll } = await fixture(t);
  const manager = makeManager();
  const active = await manager.start({
    tab_id: 2,
    interval_ms: 250,
    include_network: false,
    include_console: false,
    max_events: 10,
  });
  await sleep(80);

  const restarted = makeManager();
  const listed = restarted.list();
  const entry = listed.find((watcher) => watcher.watcher_id === active.watcher_id);
  assert.ok(entry);
  assert.equal(entry.status, 'stopped');
  assert.equal(entry.reason, 'server_restart');
  assert.ok(entry.stopped_at >= entry.started_at);

  await manager.stop(active.watcher_id);
  await restarted.stop(active.watcher_id);
});

test('watcher persist:false stays in memory only', async (t) => {
  const { makeManager } = await fixture(t);
  const manager = makeManager();
  const started = await manager.start({
    tab_id: 3,
    interval_ms: 250,
    include_network: false,
    include_console: false,
    max_events: 10,
    persist: false,
  });
  await sleep(60);
  const restarted = makeManager();
  assert.deepEqual(restarted.list(), []);
  await manager.stop(started.watcher_id);
  await restarted.stop(started.watcher_id).catch(() => {});
});