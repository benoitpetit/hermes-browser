import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createWatcherManager } from '../src/watch.mjs';
import { createStateStore } from '../src/state-store.mjs';
import { linkDirectory } from './fake-bin.mjs';
import { testPosix } from './platform-boundary.mjs';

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
      for (const watcher of await manager.list()) await manager.stop(watcher.watcher_id);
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
  const listed = await restored.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].watcher_id, started.watcher_id);
  assert.equal(listed[0].status, 'stopped');
  assert.equal(listed[0].reason, 'stopped');
  assert.equal(listed[0].event_count, stopped.event_count);
  const events = await restored.events(started.watcher_id, 10);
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
  const listed = await restarted.list();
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
  assert.deepEqual(await restarted.list(), []);
  await manager.stop(started.watcher_id);
  await restarted.stop(started.watcher_id).catch(() => {});
});

test('SEC-05 watcher screenshot files are written inside the allowed roots', async (t) => {
  const { dir, makeManager, stopAll } = await fixture(t);
  const manager = makeManager();
  const started = await manager.start({
    tab_id: 1,
    output_dir: path.join(dir, 'out'),
    interval_ms: 250,
    include_network: false,
    include_console: false,
    include_screenshots: true,
    max_events: 10,
  });
  await sleep(120);
  await manager.stop(started.watcher_id);
  const shotDir = path.join(dir, 'out', 'screenshots');
  const shots = await readdir(shotDir);
  assert.ok(shots.length >= 1, 'watcher did not write a screenshot');
  for (const shot of shots) {
    assert.equal(await readFile(path.join(shotDir, shot), 'utf8'), 'png');
  }
  await stopAll(manager);
});

testPosix('SEC-05 watcher screenshot files use private 0600 permissions', async (t) => {
  const { dir, makeManager, stopAll } = await fixture(t);
  const manager = makeManager();
  const started = await manager.start({
    tab_id: 1,
    output_dir: path.join(dir, 'out'),
    interval_ms: 250,
    include_network: false,
    include_console: false,
    include_screenshots: true,
    max_events: 10,
  });
  await sleep(120);
  await manager.stop(started.watcher_id);
  const shotDir = path.join(dir, 'out', 'screenshots');
  const shots = await readdir(shotDir);
  assert.ok(shots.length >= 1, 'watcher did not write a screenshot');
  for (const shot of shots) {
    assert.equal((await stat(path.join(shotDir, shot))).mode & 0o777, 0o600, `${shot} is not private`);
  }
  await stopAll(manager);
});

test('SEC-05 watcher screenshot write is blocked when the screenshots directory is swapped to a symlink outside the allowed roots', async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), 'hermes-watch-swap-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'root');
  const outside = path.join(base, 'outside');
  await mkdir(root);
  await mkdir(outside);
  const outputDir = path.join(root, 'out');
  const broker = {
    async request(method, params = {}) {
      if (method === 'browser.snapshot') return { text: 'dom', title: 'Test', url: 'https://example.test/' };
      if (method === 'browser.network.list') return [];
      if (method === 'browser.console') return [];
      if (method === 'browser.screenshot') {
        await rm(path.join(outputDir, 'screenshots'), { recursive: true, force: true });
        await linkDirectory(outside, path.join(outputDir, 'screenshots'));
        return { data: Buffer.from('png').toString('base64'), mimeType: 'image/png' };
      }
      return {};
    },
  };
  const manager = createWatcherManager({ broker, outputRoot: root, allowedRoots: [root] });
  const started = await manager.start({
    tab_id: 1,
    output_dir: outputDir,
    interval_ms: 250,
    include_network: false,
    include_console: false,
    include_screenshots: true,
    max_events: 10,
  });
  await sleep(120);
  const stopped = await manager.stop(started.watcher_id);
  assert.deepEqual(await readdir(outside), [], 'screenshot escaped through the swapped symlink');
  assert.match(String(stopped.last_error ?? ''), /outside the allowed output roots/);
  assert.equal(stopped.file_error, null);
});

testPosix('SEC-05 watcher event append refuses a watch.jsonl symlink outside the allowed roots', async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), 'hermes-watch-append-swap-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'root');
  const outside = path.join(base, 'outside');
  await mkdir(root);
  await mkdir(outside);
  const outputDir = path.join(root, 'out');
  const escaped = path.join(outside, 'escaped.jsonl');
  await writeFile(escaped, 'outside-original\n');
  const broker = {
    async request(method) {
      if (method === 'browser.snapshot') {
        await mkdir(outputDir, { recursive: true });
        const journal = path.join(outputDir, 'watch.jsonl');
        await writeFile(journal, 'original\n');
        await rm(journal);
        await symlink(escaped, journal);
        return { text: 'dom', title: 'Test', url: 'https://example.test/' };
      }
      if (method === 'browser.network.list' || method === 'browser.console') return [];
      return {};
    },
  };
  const manager = createWatcherManager({ broker, outputRoot: root, allowedRoots: [root] });
  const started = await manager.start({
    tab_id: 1,
    output_dir: outputDir,
    interval_ms: 250,
    include_network: false,
    include_console: false,
    max_events: 10,
  });
  await sleep(120);
  const stopped = await manager.stop(started.watcher_id);
  assert.equal(await readFile(escaped, 'utf8'), 'outside-original\n');
  assert.match(String(stopped.file_error ?? ''), /outside the allowed output roots/);
});

// REVIEW-7: duplicate watcher IDs are quarantined invalid records — the first
// valid occurrence is restored read-only/stopped, raw bytes are preserved with
// no restore rewrite, mutations are blocked with STATE_RECOVERY_REQUIRED, and
// recovery requires explicit out-of-band recovery plus a restart (REL-10).
test('duplicate watcher IDs quarantine the restore and recover only via explicit recovery plus restart', async (t) => {
  const { dir, state, makeManager, stopAll } = await fixture(t);
  await state.watchers.write([
    { id: 'watch_1', mode: 'polling', tab_id: 1, intervalMs: 1000, durationMs: 0, startedAt: 1000, stoppedAt: 2000, reason: 'stopped', eventSeq: 0, events: [] },
    { id: 'watch_1', mode: 'polling', tab_id: 9, intervalMs: 1000, durationMs: 0, startedAt: 1000, stoppedAt: 2000, reason: 'stopped', eventSeq: 0, events: [] },
    { id: 'watch_2', mode: 'polling', tab_id: 2, intervalMs: 1000, durationMs: 0, startedAt: 1000, stoppedAt: 2000, reason: 'stopped', eventSeq: 0, events: [] },
  ]);
  const filePath = path.join(dir, 'watchers.json');
  const before = await readFile(filePath, 'utf8');

  const manager = makeManager();
  t.after(() => manager.dispose());
  await manager.ready;

  const health = await manager.health();
  assert.equal(health.ok, false);
  assert.equal(health.quarantined_records, 1, 'the duplicate is counted as an invalid record');
  assert.equal(health.recovery_required, true);
  assert.equal(health.restart_required, true);
  assert.equal(health.restore_error.code, 'STATE_QUARANTINED_RECORDS');

  const listed = await manager.list();
  assert.equal(listed.length, 2, 'only valid unique watchers are restored');
  assert.equal(listed.find((w) => w.watcher_id === 'watch_1').tab_id, 1, 'first occurrence wins, not last-wins');
  assert.ok(listed.every((w) => w.status === 'stopped'));

  await assert.rejects(
    () => manager.start({ tab_id: 3, interval_ms: 250, include_network: false, include_console: false }),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED',
  );
  assert.equal(await readFile(filePath, 'utf8'), before, 'no restore rewrite while quarantined');
  assert.equal((await state.watchers.read()).length, 3, 'the duplicate raw record is preserved in the store');

  // Out-of-band recovery does not clear the latch; a fresh manager after
  // restart restores a working watcher manager (REL-10 central recovery).
  await state.watchers.recover({ acceptDataLoss: true });
  assert.equal((await manager.health()).ok, false, 'out-of-band recovery does not clear the latch');
  await assert.rejects(
    () => manager.start({ tab_id: 3, interval_ms: 250, include_network: false, include_console: false }),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED',
  );

  const restarted = makeManager();
  t.after(() => restarted.dispose());
  assert.equal((await restarted.health()).ok, true);
  assert.equal((await restarted.health()).quarantined_records, 0);
  const started = await restarted.start({ tab_id: 1, interval_ms: 250, include_network: false, include_console: false });
  assert.equal(started.status, 'running');
  await stopAll(restarted);
});
