import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { createWatcherManager } from '../src/watch.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for watcher lifecycle transition.');
}

test('REL-09 tab detach finalizes active watchers and dispose removes the last broker listener', async () => {
  const broker = new EventEmitter();
  const calls = [];
  broker.request = async (method, params) => {
    calls.push({ method, params });
    return { ok: true };
  };
  const watchers = createWatcherManager({ broker, restore: false });
  await watchers.start({
    tab_id: 7,
    mode: 'events',
    include_dom: false,
    include_network: false,
    include_console: false,
    persist: false,
  });
  const id = (await watchers.list())[0].watcher_id;
  assert.ok(broker.listenerCount('browser_event') >= 1);

  broker.emit('browser_event', { tab_id: 7, method: 'Hermes.tabDetached', event: {} });
  await waitFor(async () => (await watchers.status(id)).status === 'stopped');
  assert.equal((await watchers.status(id)).reason, 'tab_detached');
  await waitFor(() => calls.filter((call) => call.method === 'browser.watch.events_stop').length === 1);
  await waitFor(() => broker.listenerCount('browser_event') === 0);

  await watchers.start({ tab_id: 8, mode: 'events', persist: false });
  const second = (await watchers.list()).find((watcher) => watcher.tab_id === 8).watcher_id;
  assert.ok(broker.listenerCount('browser_event') >= 1);
  await watchers.dispose('server_shutdown');
  assert.equal((await watchers.status(second)).reason, 'server_shutdown');
  assert.equal(broker.listenerCount('browser_event'), 0);
  assert.equal(calls.filter((call) => call.method === 'browser.watch.events_stop').length, 2);
});

test('REL-09 browser_tabs_detach and tools.dispose clean tool-owned watchers', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-watch-tool-lifecycle-' });
  const broker = new EventEmitter();
  broker.status = () => ({ connected: true, attachedTabs: [{ id: 7 }] });
  broker.request = async (method) => {
    if (method === 'browser.detach') return { detached: true };
    return { ok: true };
  };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
  await tools.ready;
  await tools.get('browser_watch_start').handler({ tab_id: 7, mode: 'events', persist: false, confirm: true });
  const id = (await tools.get('browser_watch_status').handler({ watcher_id: 'watch_1' })).watcher_id;

  await tools.get('browser_tabs_detach').handler({ tab_id: 7, confirm: true });
  await waitFor(() => tools.get('browser_watch_status').handler({ watcher_id: id }).then((status) => status.status === 'stopped'));
  const stopped = await tools.get('browser_watch_status').handler({ watcher_id: id });
  assert.equal(stopped.reason, 'tab_detached');
  assert.equal(broker.listenerCount('browser_event'), 0);
  await tools.dispose();
});
