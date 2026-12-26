import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createStateStore } from '../src/state-store.mjs';

const KEY = Buffer.alloc(32, 0x42).toString('base64');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fixture(t) {
  const base = await mkdtemp(path.join(tmpdir(), 'hermes-state-async-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  return path.join(base, 'nested', 'state');
}

function options(dir, key = KEY) {
  return { dir, env: { HERMES_BROWSER_STATE_KEY: key } };
}

test('factory performs no I/O and operations are Promises that await ready', async (t) => {
  const dir = await fixture(t);
  const store = createStateStore(options(dir));
  t.after(async () => { await store.close?.(); });

  assert.equal(existsSync(dir), false, 'createStateStore must not create the directory before ready');
  assert.ok(store.ready instanceof Promise, 'store.ready must be a Promise');
  const pendingWrite = store.jobs.write([{ id: 'sched_1' }]);
  assert.ok(pendingWrite instanceof Promise, 'write must return a Promise even before ready');
  await store.ready;
  await pendingWrite;

  const pendingRead = store.jobs.read();
  assert.ok(pendingRead instanceof Promise, 'read must return a Promise');
  assert.deepEqual(await pendingRead, [{ id: 'sched_1' }]);
  await store.close();
});

test('initialization failures are delivered through ready rather than thrown by the factory', async (t) => {
  const dir = await fixture(t);
  const store = createStateStore(options(dir, 'not-a-valid-key'));
  t.after(async () => { await store.close?.(); });
  assert.ok(store.ready instanceof Promise);
  await assert.rejects(store.ready, { code: 'STATE_KEY_INVALID' });
  await store.close();
});

test('close drains accepted work and rejects later operations', async (t) => {
  const dir = await fixture(t);
  const store = createStateStore(options(dir));
  t.after(async () => { await store.close?.(); });
  await store.ready;
  await store.jobs.write([{ id: 'sched_1', value: 0 }]);

  const updating = store.jobs.update(async (items) => {
    await delay(40);
    return [{ ...items[0], value: 1 }];
  });
  await delay(5);
  const closing = store.close();
  await Promise.all([updating, closing]);
  await assert.rejects(store.jobs.read(), { code: 'STATE_LOCKED' });

  const reopened = createStateStore(options(dir));
  t.after(async () => { await reopened.close?.(); });
  await reopened.ready;
  assert.deepEqual(await reopened.jobs.read(), [{ id: 'sched_1', value: 1 }]);
  await reopened.close();
});

test('same-process async updates share one transaction queue', async (t) => {
  const dir = await fixture(t);
  const first = createStateStore(options(dir));
  const second = createStateStore(options(dir));
  t.after(async () => { await first.close?.(); await second.close?.(); });
  await Promise.all([first.ready, second.ready]);
  await first.jobs.write([{ id: 'sched_1', value: 0 }]);

  const firstUpdate = first.jobs.update(async (items) => {
    await delay(40);
    return [{ ...items[0], value: 1 }];
  });
  const secondUpdate = second.jobs.update(async (items) => {
    await delay(5);
    return [{ ...items[0], value: 2 }];
  });
  await Promise.all([firstUpdate, secondUpdate]);

  // Without a shared queue both updates read value 0; the slower first update
  // would overwrite the second update and leave value 1. A serialized queue
  // lets the second update read value 1 and leave value 2.
  assert.deepEqual(await second.jobs.read(), [{ id: 'sched_1', value: 2 }]);
  await first.close();
  await second.close();
});
