import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { createBrowserTools } from '../src/browser-tools.mjs';
import { createStateStore } from '../src/state-store.mjs';
import { registerIsolation } from './test-isolation.mjs';

test('REL-10 tools.dispose persists consumer finalization before closing the state store', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-tools-async-dispose-' });
  const stateDir = iso.stateDir;
  const env = iso.env;
  const broker = new EventEmitter();
  broker.status = () => ({ connected: true, attachedTabs: [{ id: 7 }] });
  broker.request = async () => ({ ok: true });
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));

  await tools.ready;
  await tools.get('browser_watch_start').handler({ tab_id: 7, mode: 'events', persist: true, confirm: true });
  await tools.dispose();

  // Re-open the same store with the same synthetic key to verify the final
  // watcher state was persisted before the tools' state store closed.
  const store = createStateStore({ dir: stateDir, env });
  try {
    await store.ready;
    const watchers = await store.watchers.read();
    assert.equal(watchers.length, 1);
    assert.equal(watchers[0].reason, 'server_shutdown', 'dispose must persist the final watcher state before state.close');
    assert.equal(typeof watchers[0].stoppedAt, 'number');
  } finally {
    await store.close();
  }
});
