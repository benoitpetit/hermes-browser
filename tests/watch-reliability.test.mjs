import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const watchModule = await import('../src/watch.mjs');
const { createWatcherManager } = watchModule;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, message, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(10);
  }
  assert.fail(message);
}

function memoryStore(initial = []) {
  return {
    items: JSON.parse(JSON.stringify(initial)),
    read() {
      return JSON.parse(JSON.stringify(this.items));
    },
    write(items) {
      this.items = JSON.parse(JSON.stringify(items));
      return items;
    },
  };
}

function eventBroker() {
  const listeners = new Set();
  const calls = [];
  return {
    listeners,
    calls,
    on(event, listener) {
      if (event === 'browser_event') listeners.add(listener);
    },
    off(event, listener) {
      if (event === 'browser_event') listeners.delete(listener);
    },
    async request(method, params) {
      calls.push({ method, params });
      return {};
    },
    emit(message) {
      for (const listener of [...listeners]) listener(message);
    },
    count(method) {
      return calls.filter((call) => call.method === method).length;
    },
  };
}

async function cleanup(t, manager) {
  t.after(async () => {
    if (typeof manager.stopAll === 'function') {
      await manager.stopAll('test_cleanup');
      return;
    }
    for (const watcher of await manager.list()) await manager.stop(watcher.watcher_id);
  });
}

const pollingOptions = (source, overrides = {}) => ({
  tab_id: 1,
  interval_ms: 250,
  include_dom: source === 'dom',
  include_network: source === 'network',
  include_console: source === 'console',
  include_screenshots: source === 'screenshot',
  max_events: 10000,
  ...overrides,
});

for (const [source, method] of [
  ['dom', 'browser.snapshot'],
  ['network', 'browser.network.list'],
  ['console', 'browser.console'],
  ['screenshot', 'browser.screenshot'],
]) {
  test(`REL-08: five consecutive failed ${source} polls auto-stop with cumulative counters`, async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), `hermes-watch-${source}-`));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const store = memoryStore();
    const broker = {
      async request(requestMethod) {
        if (requestMethod === method) throw new Error(`permanent-${source}-failure`);
        if (requestMethod === 'browser.snapshot') return { text: 'ok' };
        return [];
      },
    };
    const manager = createWatcherManager({ broker, watchers: store, outputRoot: dir, allowedRoots: [dir] });
    await cleanup(t, manager);
    const started = await manager.start(pollingOptions(source, {
      output_dir: source === 'screenshot' ? dir : undefined,
    }));

    await waitFor(
      async () => (await manager.status(started.watcher_id)).reason === 'errors',
      `${source} watcher did not stop after five consecutive failed polls`,
    );
    const stopped = await manager.status(started.watcher_id);
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.consecutive_errors, 5);
    assert.equal(stopped.total_errors, 5);
    assert.equal(stopped.last_error, `permanent-${source}-failure`);
    assert.ok(stopped.stopped_at);
    await waitFor(
      () => store.items[0]?.reason === 'errors',
      `${source} auto-stop reason was not persisted`,
    );
    assert.equal(store.items[0].consecutiveErrors, 5);
    assert.equal(store.items[0].totalErrors, 5);
    assert.equal(store.items[0].stoppedAt > 0, true);
  });
}

test('REL-08: a successful poll resets consecutive failures but retains total failures', async (t) => {
  const outcomes = [false, false, true, false, false, false, false, false];
  let polls = 0;
  const broker = {
    async request(method) {
      if (method !== 'browser.snapshot') return [];
      const index = polls++;
      if (!outcomes[index]) throw new Error(`failure-${index}`);
      return { text: `recovered-${index}` };
    },
  };
  const manager = createWatcherManager({ broker });
  await cleanup(t, manager);
  const started = await manager.start(pollingOptions('dom'));

  await waitFor(
    async () => {
      const status = await manager.status(started.watcher_id);
      return status.total_errors === 2 && status.consecutive_errors === 0;
    },
    'successful third poll did not reset only the consecutive counter',
  );
  await waitFor(
    async () => {
      const status = await manager.status(started.watcher_id);
      return status.total_errors === 6 && status.consecutive_errors === 4;
    },
    'four failures after recovery did not leave the watcher running at 4/5',
  );
  assert.equal((await manager.status(started.watcher_id)).status, 'running');

  await waitFor(
    async () => (await manager.status(started.watcher_id)).reason === 'errors',
    'watcher did not stop on the fifth consecutive failure after recovery',
  );
  const stopped = await manager.status(started.watcher_id);
  assert.equal(stopped.consecutive_errors, 5);
  assert.equal(stopped.total_errors, 7);
  assert.equal(polls, 8);
});

test('REL-08: multiple source failures in one poll count as one failed poll and file errors stay distinct', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hermes-watch-file-error-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'watch.jsonl'));
  let snapshotPolls = 0;
  const broker = {
    async request(method) {
      if (method === 'browser.snapshot') {
        snapshotPolls += 1;
        return { text: 'stable' };
      }
      if (method === 'browser.network.list') {
        if (snapshotPolls === 1) throw new Error('network-failed');
        return [];
      }
      if (method === 'browser.console') {
        if (snapshotPolls === 1) throw new Error('console-failed');
        return [];
      }
      return {};
    },
  };
  const manager = createWatcherManager({ broker, outputRoot: dir, allowedRoots: [dir] });
  await cleanup(t, manager);
  const started = await manager.start(pollingOptions('dom', {
    include_network: true,
    include_console: true,
    output_dir: dir,
  }));

  await waitFor(
    async () => (await manager.status(started.watcher_id)).total_errors === 1,
    'one poll with two source failures was not counted exactly once',
  );
  const stopped = await manager.stop(started.watcher_id);
  assert.equal(stopped.consecutive_errors, 1);
  assert.equal(stopped.total_errors, 1);
  assert.equal(stopped.last_error, 'console-failed');
  assert.ok(stopped.file_error, 'synthetic watch.jsonl append failure was not exposed as file_error');
  assert.notEqual(stopped.file_error, stopped.last_error);
  assert.equal(stopped.consecutive_errors, 1, 'file_error must not increment consecutive_errors');
  assert.equal(stopped.total_errors, 1, 'file_error must not increment total_errors');
});

test('SEC-05: watch.jsonl append failure stays fileError without counting a failed poll', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hermes-watch-append-only-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'watch.jsonl'));
  let snapshots = 0;
  let releaseSecond;
  const broker = {
    async request(method) {
      if (method === 'browser.snapshot') {
        snapshots += 1;
        if (snapshots === 2) await new Promise((resolve) => { releaseSecond = resolve; });
        return { text: 'stable' };
      }
      return [];
    },
  };
  const manager = createWatcherManager({ broker, outputRoot: dir, allowedRoots: [dir] });
  await cleanup(t, manager);
  t.after(() => releaseSecond?.());
  const started = await manager.start(pollingOptions('dom', { output_dir: dir }));

  await waitFor(
    async () => releaseSecond && (await manager.status(started.watcher_id)).file_error,
    'watch.jsonl append failure was not processed',
  );
  const stopped = await manager.stop(started.watcher_id);
  releaseSecond?.();
  assert.ok(stopped.file_error);
  assert.equal(stopped.last_error, null);
  assert.equal(stopped.consecutive_errors, 0);
  assert.equal(stopped.total_errors, 0);
});

test('SEC-05: screenshot write failure sets lastError and counts as a failed poll source', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hermes-watch-screenshot-write-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'screenshots', 'watch_1-1.png'), { recursive: true });
  let screenshots = 0;
  const broker = {
    async request(method) {
      if (method === 'browser.screenshot') {
        screenshots += 1;
        return { data: Buffer.from('png').toString('base64'), mimeType: 'image/png' };
      }
      return [];
    },
  };
  const manager = createWatcherManager({ broker, outputRoot: dir, allowedRoots: [dir] });
  await cleanup(t, manager);
  const started = await manager.start(pollingOptions('screenshot', { output_dir: dir }));

  await waitFor(
    async () => {
      const status = await manager.status(started.watcher_id);
      return status.total_errors === 1 || Boolean(status.file_error);
    },
    'screenshot write failure was not processed',
  );
  const stopped = await manager.stop(started.watcher_id);
  assert.match(String(stopped.last_error ?? ''), /EISDIR|directory|file/i);
  assert.equal(stopped.file_error, null, 'no JSONL append was attempted for the failed screenshot');
  assert.equal(stopped.consecutive_errors, 1);
  assert.equal(stopped.total_errors, 1);
  assert.equal(screenshots, 1);
});

test('REL-08: counters persist and old watcher state defaults both counters to zero', async (t) => {
  const store = memoryStore();
  let fail = true;
  const broker = {
    async request(method) {
      if (method === 'browser.snapshot' && fail) throw new Error('transient');
      if (method === 'browser.snapshot') return { text: 'ok' };
      return [];
    },
  };
  const manager = createWatcherManager({ broker, watchers: store });
  await cleanup(t, manager);
  const started = await manager.start(pollingOptions('dom'));
  await waitFor(
    async () => (await manager.status(started.watcher_id)).total_errors === 1,
    'transient failure was not counted',
  );
  fail = false;
  await manager.stop(started.watcher_id);
  assert.equal(store.items[0].consecutiveErrors, 1);
  assert.equal(store.items[0].totalErrors, 1);

  const restored = createWatcherManager({ broker, watchers: store });
  await cleanup(t, restored);
  const restoredStatus = await restored.status(started.watcher_id);
  assert.equal(restoredStatus.consecutive_errors, 1);
  assert.equal(restoredStatus.total_errors, 1);
  assert.equal(restoredStatus.reason, 'stopped');

  const oldStore = memoryStore([{
    id: 'watch_41',
    mode: 'polling',
    tab_id: 1,
    intervalMs: 1000,
    durationMs: 0,
    startedAt: 1000,
    stoppedAt: 2000,
    reason: 'stopped',
    eventSeq: 0,
    events: [],
  }]);
  const oldManager = createWatcherManager({ broker, watchers: oldStore });
  await cleanup(t, oldManager);
  const oldStatus = await oldManager.status('watch_41');
  assert.equal(oldStatus.consecutive_errors, 0);
  assert.equal(oldStatus.total_errors, 0);
  assert.equal(oldStore.items[0].consecutiveErrors, 0);
  assert.equal(oldStore.items[0].totalErrors, 0);
});

test('REL-09: restored event watchers do not send events_stop without a local events_start', async (t) => {
  const store = memoryStore([{
    id: 'watch_73',
    mode: 'events',
    tab_id: 73,
    intervalMs: 1000,
    durationMs: 0,
    includeDom: true,
    includeNetwork: true,
    includeConsole: true,
    includeScreenshots: false,
    outputDir: null,
    maxEvents: 1000,
    startedAt: 1000,
    stoppedAt: 2000,
    reason: 'stopped',
    lastError: null,
    fileError: null,
    consecutiveErrors: 0,
    totalErrors: 0,
    eventSeq: 0,
    events: [],
    persist: true,
  }]);
  const broker = eventBroker();
  const manager = createWatcherManager({ broker, watchers: store });
  await cleanup(t, manager);
  assert.equal((await manager.status('watch_73')).mode, 'events');
  assert.equal((await manager.status('watch_73')).status, 'stopped');

  await manager.stop('watch_73');
  await manager.stopAll('server_shutdown');
  assert.equal(broker.count('browser.watch.events_start'), 0);
  assert.equal(broker.count('browser.watch.events_stop'), 0, 'restore must not claim a local events_start attempt');
});

test('REL-09: duration, repeated stop, and stopAll finalize an event watcher exactly once', async (t) => {
  const broker = eventBroker();
  const manager = createWatcherManager({ broker });
  await cleanup(t, manager);
  const started = await manager.start({ tab_id: 7, mode: 'events', duration_ms: 30, max_events: 100 });
  // One watcher listener plus the conditional tab-detach lifecycle listener.
  assert.equal(broker.listeners.size, 2);

  await waitFor(
    async () => (await manager.status(started.watcher_id)).reason === 'duration' && broker.count('browser.watch.events_stop') === 1,
    'duration did not finalize the event stream',
  );
  assert.equal(broker.listeners.size, 0);
  assert.ok((await manager.status(started.watcher_id)).stopped_at);
  const stoppedAt = (await manager.status(started.watcher_id)).stopped_at;

  await manager.stop(started.watcher_id);
  await manager.stop(started.watcher_id);
  await manager.stopAll('server_shutdown');
  assert.equal(broker.count('browser.watch.events_stop'), 1);
  assert.equal(broker.listeners.size, 0);
  assert.equal((await manager.status(started.watcher_id)).reason, 'duration');
  assert.equal((await manager.status(started.watcher_id)).stopped_at, stoppedAt);
});

test('REL-09: max-events auto-stop removes the listener and sends events_stop once', async (t) => {
  const broker = eventBroker();
  const manager = createWatcherManager({ broker });
  await cleanup(t, manager);
  const started = await manager.start({ tab_id: 8, mode: 'events', max_events: 10 });

  for (let index = 0; index < 11; index += 1) {
    broker.emit({ tab_id: 8, method: 'Runtime.consoleAPICalled', event: { text: `event-${index}` } });
  }
  await waitFor(
    async () => (await manager.status(started.watcher_id)).reason === 'max_events' && broker.count('browser.watch.events_stop') === 1,
    'max-events did not finalize the event stream',
  );
  const stopped = await manager.status(started.watcher_id);
  assert.equal(stopped.event_count, 10);
  assert.equal(stopped.status, 'stopped');
  assert.ok(stopped.stopped_at);
  assert.equal(broker.listeners.size, 0);
  await manager.stop(started.watcher_id);
  assert.equal(broker.count('browser.watch.events_stop'), 1);
});

test('REL-09: explicit stop clears polling sleep and preserves the first stoppedAt', async (t) => {
  let requests = 0;
  const broker = {
    async request(method) {
      if (method === 'browser.snapshot') {
        requests += 1;
        return { text: 'stable' };
      }
      return [];
    },
  };
  const manager = createWatcherManager({ broker });
  await cleanup(t, manager);
  const started = await manager.start(pollingOptions('dom'));
  await waitFor(() => requests === 1, 'initial poll did not run');
  await sleep(50); // Let the first poll finish and the loop enter its interval sleep.
  const stopped = await manager.stop(started.watcher_id);
  const requestCount = requests;
  await sleep(325);
  const later = await manager.status(started.watcher_id);
  assert.equal(requests, requestCount, 'polling restarted after explicit stop');
  assert.equal(later.stopped_at, stopped.stopped_at, 'loop overwrote the explicit stoppedAt');
  assert.equal(later.reason, 'stopped');
});

test('REL-09: event startup failures roll back insertion and clean up attempted streams', async (t) => {
  for (const failure of ['events_start', 'listener_registration']) {
    const broker = eventBroker();
    const store = memoryStore();
    const originalRequest = broker.request;
    broker.request = async function (method, params) {
      if (method === 'browser.watch.events_start' && failure === 'events_start') {
        this.calls.push({ method, params });
        throw new Error('start failed');
      }
      return originalRequest.call(this, method, params);
    };
    if (failure === 'listener_registration') {
      broker.on = () => { throw new Error('listener failed'); };
    }
    const manager = createWatcherManager({ broker, watchers: store });
    await cleanup(t, manager);

    await assert.rejects(
      () => manager.start({ tab_id: 9, mode: 'events' }),
      failure === 'events_start' ? /start failed/ : /listener failed/,
    );
    assert.deepEqual(await manager.list(), [], `${failure} left a dead watcher inserted`);
    assert.deepEqual(store.items, [], `${failure} persisted a dead watcher`);
    assert.equal(broker.listeners.size, 0);
    assert.equal(broker.count('browser.watch.events_stop'), 1, `${failure} did not clean up its attempted stream exactly once`);
  }
});

test('REL-09: stopAll during pending events_start cannot register a leaked listener', async (t) => {
  const broker = eventBroker();
  const store = memoryStore();
  const originalRequest = broker.request;
  let releaseStart;
  let notifyStart;
  const startRequested = new Promise((resolve) => { notifyStart = resolve; });
  broker.request = async function (method, params) {
    if (method === 'browser.watch.events_start') {
      this.calls.push({ method, params });
      notifyStart();
      await new Promise((resolve) => { releaseStart = resolve; });
      return {};
    }
    return originalRequest.call(this, method, params);
  };
  const manager = createWatcherManager({ broker, watchers: store });
  await cleanup(t, manager);
  const starting = manager.start({ tab_id: 10, mode: 'events' });
  await startRequested;
  const stopping = manager.stopAll('server_shutdown');

  try {
    await sleep(20);
    assert.equal(broker.count('browser.watch.events_stop'), 0, 'events_stop raced ahead of events_start');
  } finally {
    releaseStart();
    await Promise.allSettled([starting, stopping]);
  }
  assert.equal(broker.listeners.size, 0, 'startup registered a listener after finalization');
  assert.equal((await manager.list()).some((watcher) => watcher.status === 'running'), false);
  assert.equal(broker.count('browser.watch.events_stop'), 1);
  assert.deepEqual(store.items, [], 'cancelled startup left persisted state behind');
});

test('REL-09: stopForTab and stopAll expose parent cleanup wiring with stable reasons', async (t) => {
  const broker = eventBroker();
  const manager = createWatcherManager({ broker });
  await cleanup(t, manager);
  assert.equal(typeof manager.stopForTab, 'function');
  assert.equal(typeof manager.stopAll, 'function');
  const first = await manager.start({ tab_id: 11, mode: 'events' });
  const second = await manager.start({ tab_id: 12, mode: 'events' });

  const detached = await manager.stopForTab(11, 'tab_detached');
  assert.equal(detached.length, 1);
  assert.equal(detached[0].watcher_id, first.watcher_id);
  assert.equal(detached[0].reason, 'tab_detached');
  assert.equal((await manager.status(second.watcher_id)).status, 'running');
  assert.equal(broker.count('browser.watch.events_stop'), 1);

  const stopped = await manager.stopAll('server_shutdown');
  assert.equal(stopped.length, 2);
  assert.equal((await manager.status(first.watcher_id)).reason, 'tab_detached');
  assert.equal((await manager.status(second.watcher_id)).reason, 'server_shutdown');
  assert.equal(broker.listeners.size, 0);
  assert.equal(broker.count('browser.watch.events_stop'), 2);
});

test('REL-09: deduplication keys use a 10,000-key LRU and evict the least recently used key', () => {
  assert.equal(typeof watchModule.createBoundedKeySet, 'function');
  const keys = watchModule.createBoundedKeySet();
  for (let index = 0; index < 10000; index += 1) keys.add(`key-${index}`);
  assert.equal(keys.size, 10000);
  keys.add('key-10000');
  assert.equal(keys.size, 10000);
  assert.equal(keys.has('key-0'), false, 'oldest key was not evicted');
  assert.equal(keys.has('key-1'), true); // Refresh key-1 before the next insertion.
  keys.add('key-10001');
  assert.equal(keys.size, 10000);
  assert.equal(keys.has('key-2'), false, 'LRU recency was not respected');
  assert.equal(keys.has('key-1'), true, 'recently used key was evicted');
  assert.equal(keys.has('key-10001'), true);
});

test('REL-09: 100 start/stop/auto-stop/start-failure cycles leave no listeners or duplicate stream stops', async (t) => {
  const broker = eventBroker();
  let failNextStart = false;
  const originalRequest = broker.request;
  broker.request = async function (method, params) {
    if (method === 'browser.watch.events_start' && failNextStart) {
      failNextStart = false;
      this.calls.push({ method, params });
      throw new Error('synthetic start failure');
    }
    return originalRequest.call(this, method, params);
  };
  const manager = createWatcherManager({ broker });
  await cleanup(t, manager);
  let attemptedStarts = 0;

  for (let cycle = 0; cycle < 100; cycle += 1) {
    const behavior = cycle % 4;
    attemptedStarts += 1;
    if (behavior === 3) {
      failNextStart = true;
      await assert.rejects(() => manager.start({ tab_id: 20, mode: 'events' }), /synthetic start failure/);
    } else {
      const started = await manager.start({
        tab_id: 20,
        mode: 'events',
        duration_ms: behavior === 1 ? 2 : 0,
        max_events: 10,
      });
      if (behavior === 0) {
        await manager.stop(started.watcher_id);
        await manager.stop(started.watcher_id);
      } else if (behavior === 2) {
        for (let index = 0; index < 11; index += 1) {
          broker.emit({ tab_id: 20, method: 'Network.requestWillBeSent', event: { requestId: `${cycle}-${index}` } });
        }
      }
      await waitFor(
        async () => (await manager.status(started.watcher_id)).status === 'stopped'
          && broker.count('browser.watch.events_stop') === attemptedStarts,
        `cycle ${cycle} did not finish cleanup`,
      );
    }
    assert.equal(broker.listeners.size, 0, `cycle ${cycle} leaked a listener`);
    assert.equal(broker.count('browser.watch.events_stop'), attemptedStarts, `cycle ${cycle} duplicated or omitted events_stop`);
    assert.equal((await manager.list()).some((watcher) => watcher.status === 'running'), false, `cycle ${cycle} leaked a running watcher`);
  }
  assert.equal(attemptedStarts, 100);
});
