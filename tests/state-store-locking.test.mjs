import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createStateStore } from '../src/state-store.mjs';
import { testPosix } from './platform-boundary.mjs';

const TEST_KEY = Buffer.alloc(32, 0x42).toString('base64');
const STORE_URL = new URL('../src/state-store.mjs', import.meta.url).href;
const LOCK_NAME = 'state.lock';

const CHILD_PROGRAM = `
import { createStateStore } from ${JSON.stringify(STORE_URL)};
const options = {
  dir: process.env.HERMES_TEST_STATE_DIR,
  env: { HERMES_BROWSER_STATE_KEY: process.env.HERMES_TEST_STATE_KEY },
};
const action = process.env.HERMES_TEST_ACTION;
const disconnect = () => { if (process.connected) process.disconnect(); };
const send = (message, callback = () => {}) => {
  if (process.connected) process.send(message, callback);
  else callback();
};
const errorMessage = (error) => ({ type: 'error', code: error?.code, message: error?.message });
const closeAndDisconnect = async (store) => {
  try { await store.close?.(); } catch { /* Best-effort child cleanup. */ }
  disconnect();
};

if (action === 'acquire' || action === 'acquire-hold') {
  let store;
  try {
    store = createStateStore(options);
    await store.ready;
    if (action === 'acquire-hold') {
      process.on('message', (message) => {
        if (message.type === 'close') void closeAndDisconnect(store);
      });
      send({ type: 'acquired', pid: process.pid });
    } else {
      send({ type: 'acquired', pid: process.pid }, () => { void closeAndDisconnect(store); });
    }
  } catch (error) {
    send(errorMessage(error), disconnect);
  }
} else if (action === 'exit-many') {
  try {
    const baseline = process.listenerCount('exit');
    const stores = Array.from({ length: 20 }, () => createStateStore(options));
    await Promise.all(stores.map((store) => store.ready));
    send({
      type: 'ready',
      listeners: process.listenerCount('exit') - baseline,
      baseline,
      count: stores.length,
    }, () => process.exit(0));
  } catch (error) {
    send(errorMessage(error), disconnect);
  }
} else {
  let store;
  try {
    store = createStateStore(options);
    await store.ready;
    process.on('message', (message) => {
      if (message.type === 'close') void closeAndDisconnect(store);
    });
    send({ type: 'ready', pid: process.pid, listeners: process.listenerCount('exit') });
  } catch (error) {
    send(errorMessage(error), disconnect);
  }
}
`;

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'hermes-state-lock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function optionsFor(dir) {
  return { dir, env: { HERMES_BROWSER_STATE_KEY: TEST_KEY } };
}

function lockPath(dir) {
  return path.join(dir, LOCK_NAME);
}

function track(t, store) {
  t.after(async () => { await store.close?.(); });
  return store;
}

async function open(t, dir) {
  const store = track(t, createStateStore(optionsFor(dir)));
  await store.ready;
  return store;
}

function launchChild(dir, action) {
  const child = spawn(process.execPath, ['--input-type=module', '--eval', CHILD_PROGRAM], {
    env: {
      ...process.env,
      HERMES_TEST_STATE_DIR: dir,
      HERMES_TEST_STATE_KEY: TEST_KEY,
      HERMES_TEST_ACTION: action,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  let settled = false;
  let resolveMessage;
  let rejectMessage;
  const firstMessage = new Promise((resolve, reject) => {
    resolveMessage = resolve;
    rejectMessage = reject;
  });
  child.on('message', (message) => {
    if (settled) return;
    settled = true;
    resolveMessage(message);
  });
  child.once('error', (error) => {
    if (settled) return;
    settled = true;
    rejectMessage(error);
  });
  const exit = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      if (!settled) {
        settled = true;
        rejectMessage(new Error(`child exited before messaging (code=${code}, signal=${signal}): ${stderr}`));
      }
      resolve({ code, signal });
    });
  });
  return { child, firstMessage, exit, stderr: () => stderr };
}

function running(handle) {
  return handle.child.exitCode === null && handle.child.signalCode === null;
}

async function waitForExit(handle, timeoutMs = 10000) {
  let timer;
  try {
    return await Promise.race([
      handle.exit,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`child did not exit: ${handle.stderr()}`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function stopChild(handle) {
  if (!running(handle)) {
    await handle.exit;
    return;
  }
  try {
    handle.child.send({ type: 'close' }, () => {});
  } catch {
    handle.child.kill('SIGKILL');
  }
  let timer;
  try {
    await Promise.race([
      handle.exit,
      new Promise((resolve) => {
        timer = setTimeout(() => {
          handle.child.kill('SIGKILL');
          resolve();
        }, 2000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  await handle.exit;
}

function trackChild(t, handle) {
  t.after(() => stopChild(handle));
  return handle;
}

async function runChild(dir, action) {
  const handle = launchChild(dir, action);
  try {
    const message = await handle.firstMessage;
    const exit = await waitForExit(handle);
    return { message, exit, stderr: handle.stderr() };
  } finally {
    await stopChild(handle);
  }
}

async function readLock(dir) {
  return JSON.parse(await readFile(lockPath(dir), 'utf8'));
}

async function captureError(fn) {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  assert.fail('Expected the operation to throw');
}

test('lock metadata and same-process stores share a refcounted closeable lease', async (t) => {
  const dir = await fixture(t);
  const listenerBaseline = process.listenerCount('exit');
  const first = track(t, createStateStore(optionsFor(dir)));
  const second = track(t, createStateStore(optionsFor(dir)));
  await Promise.all([first.ready, second.ready]);

  const metadata = await readLock(dir);
  assert.equal(metadata.pid, process.pid);
  assert.match(metadata.ownerToken, /^[0-9a-f]{32}$/);
  assert.ok(Number.isFinite(Date.parse(metadata.createdAt)));
  const originalRaw = await readFile(lockPath(dir), 'utf8');
  assert.equal(await readFile(lockPath(dir), 'utf8'), originalRaw);
  assert.ok(process.listenerCount('exit') - listenerBaseline <= 1, 'each store must not add an exit listener');

  await first.close();
  assert.equal(await readFile(lockPath(dir), 'utf8'), originalRaw, 'one close must not release a shared lock');
  await second.jobs.write([{ id: 'sched_after_first_close' }]);
  assert.deepEqual(await second.jobs.read(), [{ id: 'sched_after_first_close' }]);
  await second.close();
  await assert.rejects(readFile(lockPath(dir), 'utf8'), { code: 'ENOENT' });

  const third = track(t, createStateStore(optionsFor(dir)));
  await third.ready;
  assert.notEqual((await readLock(dir)).ownerToken, metadata.ownerToken);
  await third.close();
  await assert.rejects(readFile(lockPath(dir), 'utf8'), { code: 'ENOENT' });
  assert.equal(process.listenerCount('exit'), listenerBaseline, 'the idle shared exit hook must be removed');
});

testPosix('lock publication enforces private 0600 file and 0700 directory modes', async (t) => {
  const dir = await fixture(t);
  const store = track(t, createStateStore(optionsFor(dir)));
  await store.ready;
  assert.equal((await stat(lockPath(dir))).mode & 0o777, 0o600);
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  await store.close();
});

test('a second process fails with STATE_LOCKED and preserves the live owner lock and error redaction', async (t) => {
  const dir = await fixture(t);
  const owner = await open(t, dir);
  const before = await readFile(lockPath(dir), 'utf8').catch(() => null);

  const result = await runChild(dir, 'acquire');
  assert.equal(result.message.type, 'error');
  assert.equal(result.message.code, 'STATE_LOCKED');
  assert.ok(before, 'the owner must have created a lock file');
  assert.equal(await readFile(lockPath(dir), 'utf8'), before);
  assert.doesNotMatch(result.message.message, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(result.message.message, new RegExp(TEST_KEY));
  await owner.jobs.write([{ id: 'sched_owner_still_active' }]);
  assert.deepEqual(await owner.jobs.read(), [{ id: 'sched_owner_still_active' }]);

  await owner.close();
  const afterClose = await runChild(dir, 'acquire');
  assert.equal(afterClose.message.type, 'acquired', 'close must release the lock to another process');
  await assert.rejects(readFile(lockPath(dir), 'utf8'), { code: 'ENOENT' });
});

test('simultaneous process acquisition has one winner and one typed lock failure', async (t) => {
  const dir = await fixture(t);
  const first = trackChild(t, launchChild(dir, 'acquire-hold'));
  const second = trackChild(t, launchChild(dir, 'acquire-hold'));
  try {
    const messages = await Promise.all([first.firstMessage, second.firstMessage]);
    const acquired = messages.filter((message) => message.type === 'acquired');
    const rejected = messages.filter((message) => message.type === 'error');
    assert.equal(acquired.length, 1, JSON.stringify(messages));
    assert.equal(rejected.length, 1, JSON.stringify(messages));
    assert.equal(rejected[0].code, 'STATE_LOCKED');
  } finally {
    await Promise.all([stopChild(first), stopChild(second)]);
  }
  await assert.rejects(readFile(lockPath(dir), 'utf8'), { code: 'ENOENT' });
});

testPosix('a SIGKILLed owner lock is recoverable and the new owner gets a new token', async (t) => {
  const dir = await fixture(t);
  const handle = trackChild(t, launchChild(dir, 'hold'));
  const ready = await handle.firstMessage;
  assert.equal(ready.type, 'ready');
  const before = await readFile(lockPath(dir), 'utf8').catch(() => null);
  handle.child.kill('SIGKILL');
  await waitForExit(handle);
  if (before) assert.equal(await readFile(lockPath(dir), 'utf8'), before, 'SIGKILL must leave stale metadata for recovery');

  const recovered = track(t, createStateStore(optionsFor(dir)));
  await recovered.ready;
  const metadata = await readLock(dir);
  assert.equal(metadata.pid, process.pid);
  assert.ok(before, 'the crashed child must have left a lock file');
  assert.notEqual(metadata.ownerToken, JSON.parse(before).ownerToken);
  assert.equal((await stat(lockPath(dir))).mode & 0o777, 0o600);
  await recovered.jobs.write([{ id: 'sched_recovered' }]);
  assert.deepEqual(await recovered.jobs.read(), [{ id: 'sched_recovered' }]);
  await recovered.close();
  await assert.rejects(readFile(lockPath(dir), 'utf8'), { code: 'ENOENT' });
});

test('a live PID lock is never treated as stale or deleted', async (t) => {
  const dir = await fixture(t);
  const live = {
    pid: process.pid,
    ownerToken: 'live-owner-token-that-must-survive',
    createdAt: new Date().toISOString(),
  };
  await writeFile(lockPath(dir), JSON.stringify(live), { mode: 0o600 });
  const before = await readFile(lockPath(dir), 'utf8');
  const store = track(t, createStateStore(optionsFor(dir)));
  const error = await captureError(() => store.ready);
  assert.equal(error.code, 'STATE_LOCKED');
  assert.equal(await readFile(lockPath(dir), 'utf8'), before);
  await store.close();
});

test('process exit cleanup has one shared listener and removes only the owned lock', async (t) => {
  const dir = await fixture(t);
  const result = await runChild(dir, 'exit-many');
  assert.equal(result.message.type, 'ready');
  assert.equal(result.message.count, 20);
  assert.equal(result.message.listeners, 1, 'twenty stores must share one process exit listener');
  assert.equal(result.exit.code, 0);
  await assert.rejects(readFile(lockPath(dir), 'utf8'), { code: 'ENOENT' });
});

test('failed initialization releases a newly acquired lock', async (t) => {
  const dir = await fixture(t);
  const invalidStore = track(t, createStateStore({
    dir,
    env: { HERMES_BROWSER_STATE_KEY: 'not-a-valid-key' },
  }));
  const invalid = await captureError(() => invalidStore.ready);
  assert.equal(invalid.code, 'STATE_KEY_INVALID');
  await invalidStore.close();
  await assert.rejects(readFile(lockPath(dir), 'utf8'), { code: 'ENOENT' });
  const store = await open(t, dir);
  assert.equal((await readLock(dir)).pid, process.pid);
  await store.close();
});
