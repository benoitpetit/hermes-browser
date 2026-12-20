import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createStateStore, resolveStateDir } from '../src/state-store.mjs';

async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), 'hermes-state-'));
  return {
    dir,
    cleanup: () => rm(dir, { recursive: true, force: true }),
    mode: (target) => statSync(target).mode & 0o777,
  };
}

test('state store encrypts files, uses private permissions, and round-trips', async () => {
  const { dir, cleanup, mode } = await fixture();
  try {
    const store = createStateStore({ dir });
    const secret = 'top-secret-value';
    store.jobs.write([{ id: 'sched_1', name: 'job', secret }]);

    const raw = await readFile(path.join(dir, 'jobs.json'), 'utf8');
    assert.doesNotMatch(raw, new RegExp(secret));
    assert.deepEqual(store.jobs.read(), [{ id: 'sched_1', name: 'job', secret }]);
    assert.equal(mode(dir), 0o700);
    assert.equal(mode(path.join(dir, 'state.key')), 0o600);
    assert.equal(mode(path.join(dir, 'jobs.json')), 0o600);
  } finally {
    await cleanup();
  }
});

test('state store supports update, clear, and multiple collections', async () => {
  const { dir, cleanup } = await fixture();
  try {
    const store = createStateStore({ dir });
    store.jobs.write([{ id: 'sched_1' }, { id: 'sched_2' }]);
    const updated = store.jobs.update((items) => items.map((item) => (item.id === 'sched_1' ? { ...item, status: 'running' } : item)));
    assert.deepEqual(updated, [{ id: 'sched_1', status: 'running' }, { id: 'sched_2' }]);
    store.recordings.write([{ id: 'rec_1' }]);
    store.watchers.write([{ id: 'watch_1' }]);
    assert.equal(store.recordings.read().length, 1);
    assert.equal(store.watchers.read().length, 1);
    store.jobs.clear();
    assert.deepEqual(store.jobs.read(), []);
  } finally {
    await cleanup();
  }
});

test('state store backs up corrupted files and continues with an empty collection', async () => {
  const { dir, cleanup } = await fixture();
  try {
    const store = createStateStore({ dir });
    store.jobs.write([{ id: 'sched_1' }]);
    await writeFile(path.join(dir, 'jobs.json'), '{not json');
    assert.deepEqual(store.jobs.read(), []);
    assert.equal(store.health().corruptions.length, 1);
    const backups = (await readdir(dir)).filter((entry) => entry.includes('.corrupt-'));
    assert.equal(backups.length, 1);
  } finally {
    await cleanup();
  }
});

test('state store rejects unsupported versions instead of guessing', async () => {
  const { dir, cleanup } = await fixture();
  try {
    const store = createStateStore({ dir });
    await writeFile(path.join(dir, 'jobs.json'), JSON.stringify({ version: 2, collection: 'jobs' }));
    assert.throws(() => store.jobs.read(), /Unsupported state version 2/);
  } finally {
    await cleanup();
  }
});

test('state store can use an explicit key and does not leak it to a different key', async () => {
  const { dir, cleanup } = await fixture();
  try {
    const key = randomBytes(32).toString('base64');
    const other = randomBytes(32).toString('base64');
    const env = { ...process.env, HERMES_BROWSER_STATE_KEY: key };
    const store = createStateStore({ dir, env });
    store.recordings.write([{ id: 'rec_1', secret: 'encrypted-recording' }]);

    const restored = createStateStore({ dir, env });
    assert.deepEqual(restored.recordings.read(), [{ id: 'rec_1', secret: 'encrypted-recording' }]);

    const wrong = createStateStore({ dir, env: { ...process.env, HERMES_BROWSER_STATE_KEY: other } });
    assert.deepEqual(wrong.recordings.read(), []);
    assert.equal(wrong.health().corruptions.length, 1);
  } finally {
    await cleanup();
  }
});

test('resolveStateDir honors the explicit directory and env override', () => {
  assert.equal(resolveStateDir({ env: {}, homeDirectory: '/home/user' }), '/home/user/.hermes/hermes-browser/state');
  assert.equal(resolveStateDir({ env: { HERMES_BROWSER_STATE_DIR: '/tmp/hermes-state' }, homeDirectory: '/home/user' }), '/tmp/hermes-state');
  assert.equal(resolveStateDir({ stateDir: '/tmp/custom-state', env: {}, homeDirectory: '/home/user' }), '/tmp/custom-state');
});