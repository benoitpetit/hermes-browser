// State-store exposure of the additive encrypted 'artifacts' collection
// (USER-RATIFIED prudent capture artifact registry). Pins:
//   - store.artifacts exists alongside jobs/recordings/watchers;
//   - a missing artifacts.json reads [] (additive; older versions ignore it);
//   - artifacts round-trips through the collection-bound envelope v2;
//   - artifacts appears in health() collection coverage without degrading it.
//
// All fixtures are synthetic (temp dir + synthetic key). No real ~/.hermes.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createStateStore } from '../src/state-store.mjs';

const TEST_KEY = Buffer.alloc(32, 0x42).toString('base64');

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'hermes-state-artifacts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function open(t, dir) {
  const store = createStateStore({ dir, env: { HERMES_BROWSER_STATE_KEY: TEST_KEY } });
  t.after(() => store.close().catch(() => {}));
  await store.ready;
  return store;
}

test('ARTIFACTS collection: store exposes artifacts; missing artifacts.json reads []', async (t) => {
  const dir = await fixture(t);
  const store = await open(t, dir);
  assert.ok(store.artifacts, 'store.artifacts is exposed');
  assert.equal(typeof store.artifacts.read, 'function');
  assert.equal(typeof store.artifacts.write, 'function');
  assert.equal(typeof store.artifacts.update, 'function');
  assert.equal(existsSync(path.join(dir, 'artifacts.json')), false, 'no artifacts.json before first write');
  assert.deepEqual(await store.artifacts.read(), [], 'a missing artifacts.json reads as an empty collection');
});

test('ARTIFACTS collection: round-trips records through the bound v2 envelope and is additive', async (t) => {
  const dir = await fixture(t);
  const store = await open(t, dir);
  const record = {
    schema: 'hermes-browser-artifact/1',
    id: 'case-1',
    kind: 'capture',
    status: 'committed',
    committedAt: '2025-06-01T00:00:00.000Z',
    root: { path: '/tmp/case-1', dev: 1, ino: 100 },
    files: [{ path: 'manifest.json', dev: 1, ino: 101, sha256: 'a'.repeat(64), size: 10 }],
  };
  await store.artifacts.write([record]);
  assert.deepEqual(await store.artifacts.read(), [record]);

  // Additive: the other collections are unaffected.
  assert.deepEqual(await store.jobs.read(), []);
  assert.deepEqual(await store.recordings.read(), []);
  assert.deepEqual(await store.watchers.read(), []);

  // update() serializes read-modify-write for the registry.
  const updated = await store.artifacts.update((items) => [...items, { ...record, id: 'case-2' }]);
  assert.equal(updated.length, 2);
  assert.deepEqual((await store.artifacts.read()).map((item) => item.id), ['case-1', 'case-2']);
});

test('ARTIFACTS collection: health() covers artifacts without degrading a clean store', async (t) => {
  const dir = await fixture(t);
  const store = await open(t, dir);
  await store.artifacts.write([{ schema: 'hermes-browser-artifact/1', id: 'case-1' }]);
  const health = await store.health();
  assert.equal(health.ok, true, 'a clean artifacts collection does not degrade health');
  assert.equal(health.status, 'ok');
  assert.deepEqual(health.corruptions, []);
});
