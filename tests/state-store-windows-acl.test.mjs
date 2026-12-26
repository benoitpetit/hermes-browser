import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, statSync } from 'node:fs';
import {
  chmod,
  link,
  lstat,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createLockFile, createStateStore } from '../src/state-store.mjs';
import { testPosix } from './platform-boundary.mjs';

const OWNER = 'DOMAIN\\alice';
const SYSTEM = 'NT AUTHORITY\\SYSTEM';

function aclOutput(target, kind) {
  const flags = kind === 'directory' ? '(OI)(CI)(F)' : '(F)';
  return `${target} ${SYSTEM}:${flags}\r\n  ${OWNER}:${flags}\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n`;
}

function aclExec(calls, events = null) {
  return async (file, args, options) => {
    const target = args[0];
    const operation = args.length === 1 ? 'query' : args[1];
    const info = statSync(target);
    calls.push({
      file,
      args: [...args],
      options: { ...options },
      identity: `${info.dev}:${info.ino}`,
    });
    events?.push(`${operation}:${path.basename(target)}`);
    return {
      stdout: args.length === 1 ? aclOutput(target, info.isDirectory() ? 'directory' : 'file') : '',
      stderr: '',
    };
  };
}

async function fixture(t, prefix) {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('CI-03 state store applies and verifies Windows ACLs for directory, key, lock, and collection', async (t) => {
  const root = await fixture(t, 'hermes-state-windows-acl-');
  const dir = path.join(root, 'state');
  const calls = [];
  const store = createStateStore({
    dir,
    env: {},
    security: {
      platform: 'win32',
      owner: OWNER,
      execFile: aclExec(calls),
      lstat,
      stat,
    },
  });
  t.after(() => store.close?.());
  await store.ready;
  await store.jobs.write([{ id: 'sched_1', secret: 'TOP-SECRET-STATE-VALUE' }]);
  assert.deepEqual(await store.jobs.read(), [{ id: 'sched_1', secret: 'TOP-SECRET-STATE-VALUE' }]);
  await store.close();

  assert.ok(calls.length > 0, 'the injected Windows platform must reach the ACL boundary');
  const targets = new Set(calls.map((call) => call.args[0]));
  for (const required of [dir, path.join(dir, 'state.key'), path.join(dir, 'state.lock'), path.join(dir, 'jobs.json')]) {
    assert.ok(targets.has(required), `missing ACL evidence for ${required}`);
  }
  // Atomic publication changes the path but not the inode. Group evidence by
  // dev:ino so the temporary file's pre-write apply and the published path's
  // readback are proved together; requiring a second apply at the destination
  // would violate the no-reapply-after-sensitive-bytes rule.
  for (const required of [dir, path.join(dir, 'state.key'), path.join(dir, 'state.lock'), path.join(dir, 'jobs.json')]) {
    const publishedCall = calls.find((call) => call.args[0] === required);
    assert.ok(publishedCall, `missing published-path evidence for ${required}`);
    const targetCalls = calls.filter((call) => call.identity === publishedCall.identity);
    assert.equal(targetCalls[0]?.args[1], '/inheritancelevel:r', required);
    assert.equal(targetCalls[1]?.args[1], '/inheritancelevel:d', required);
    assert.ok(targetCalls.some((call) => call.args.length === 1), `missing readback for ${required}`);
  }
  for (const call of calls) {
    assert.equal(call.options.shell, false);
    assert.equal(call.options.windowsVerbatimArguments, false);
    assert.equal(call.options.windowsHide, true);
  }
  assert.equal(JSON.stringify(calls).includes('TOP-SECRET-STATE-VALUE'), false);
});

test('CI-03 lock publication applies ACL before metadata write and verifies the published inode', async (t) => {
  const dir = await fixture(t, 'hermes-lock-windows-acl-');
  const lockFile = path.join(dir, 'state.lock');
  const calls = [];
  const events = [];
  const execFile = aclExec(calls, events);
  const io = {
    async open(file, options) {
      events.push(`open:${path.basename(file)}`);
      const handle = await open(file, options);
      return {
        async writeFile(...args) {
          events.push(`write:${path.basename(file)}`);
          return handle.writeFile(...args);
        },
        async close() {
          events.push(`close:${path.basename(file)}`);
          return handle.close();
        },
      };
    },
    async chmod() {
      throw new Error('POSIX chmod must not be used for the injected win32 path');
    },
    async link(temp, target) {
      events.push(`link:${path.basename(target)}`);
      return link(temp, target);
    },
    async unlink(target) {
      events.push(`unlink:${path.basename(target)}`);
      return unlink(target);
    },
    readFile,
  };
  const metadata = {
    pid: process.pid,
    ownerToken: 'a'.repeat(32),
    createdAt: new Date(1700000000000).toISOString(),
  };
  const result = await createLockFile(lockFile, metadata, io, {
    platform: 'win32',
    owner: OWNER,
    execFile,
    lstat,
    stat,
  });
  assert.equal(result, true);
  assert.deepEqual(JSON.parse(await readFile(lockFile, 'utf8')), metadata);

  const temporary = events.find((event) => event.startsWith('open:.state.lock.')).slice('open:'.length);
  const firstAcl = events.findIndex((event) => event === `/inheritancelevel:r:${temporary}`);
  const write = events.findIndex((event) => event === `write:${temporary}`);
  const published = events.findIndex((event) => event === 'link:state.lock');
  const publishedQuery = events.findIndex((event, index) => index > published && event === 'query:state.lock');
  assert.ok(firstAcl > events.findIndex((event) => event === `open:${temporary}`), events.join('\n'));
  assert.ok(write > firstAcl, events.join('\n'));
  assert.ok(published > write, events.join('\n'));
  assert.ok(publishedQuery > published, events.join('\n'));
  assert.equal(events.some((event) => event.startsWith('chmod')), false);
});

test('CI-03 failed lock readback uses inode ownership without reading lock bytes or deleting a replacement', async (t) => {
  const dir = await fixture(t, 'hermes-lock-windows-failed-readback-');
  const lockFile = path.join(dir, 'state.lock');
  const replacement = {
    pid: process.pid + 1,
    ownerToken: 'b'.repeat(32),
    createdAt: new Date(1700000000000).toISOString(),
  };
  const replacementRaw = JSON.stringify(replacement);
  let reads = 0;
  const io = {
    open,
    async chmod() { throw new Error('POSIX chmod must not be used'); },
    async link(temporary, target) {
      await link(temporary, target);
      await unlink(target);
      await writeFile(target, replacementRaw, { mode: 0o600 });
    },
    unlink,
    async readFile(...args) {
      reads += 1;
      return readFile(...args);
    },
  };
  const metadata = {
    pid: process.pid,
    ownerToken: 'a'.repeat(32),
    createdAt: new Date(1700000000000).toISOString(),
  };
  await assert.rejects(createLockFile(lockFile, metadata, io, {
    platform: 'win32',
    owner: OWNER,
    execFile: aclExec([]),
    lstat,
    stat,
  }), /Windows ACL|private/i);
  assert.equal(reads, 0, 'failed ACL readback must not be followed by lock-byte reads');
  assert.equal(await readFile(lockFile, 'utf8'), replacementRaw);
});

test('CI-03 state store does not install an unawaited Windows exit cleanup hook', async (t) => {
  const root = await fixture(t, 'hermes-state-windows-exit-');
  const dir = path.join(root, 'state');
  const before = process.listenerCount('exit');
  const store = createStateStore({
    dir,
    env: { HERMES_BROWSER_STATE_KEY: Buffer.alloc(32, 0x42).toString('base64') },
    security: { platform: 'win32', owner: OWNER, execFile: aclExec([]), lstat, stat },
  });
  t.after(() => store.close?.());
  await store.ready;
  assert.equal(process.listenerCount('exit'), before);
  await store.close();
});

test('CI-03 state store refuses to reuse a writer with a different security policy', async (t) => {
  const dir = await fixture(t, 'hermes-state-windows-policy-');
  const env = { HERMES_BROWSER_STATE_KEY: Buffer.alloc(32, 0x42).toString('base64') };
  const first = createStateStore({ dir, env, security: { platform: 'linux' } });
  t.after(() => first.close?.());
  await first.ready;
  const second = createStateStore({
    dir,
    env,
    security: { platform: 'win32', owner: OWNER, execFile: aclExec([]), lstat, stat },
  });
  t.after(() => second.close?.());
  await assert.rejects(second.ready, { code: 'STATE_LOCKED' });
  await first.jobs.write([{ id: 'still-owned-by-first' }]);
  assert.deepEqual(await first.jobs.read(), [{ id: 'still-owned-by-first' }]);
  await second.close();
  await first.close();
});

test('CI-03 lock and collection reads verify ACLs before and after reading bytes', async (t) => {
  const root = await fixture(t, 'hermes-state-windows-read-order-');
  const dir = path.join(root, 'state');
  const events = [];
  const store = createStateStore({
    dir,
    env: { HERMES_BROWSER_STATE_KEY: Buffer.alloc(32, 0x42).toString('base64') },
    security: {
      platform: 'win32',
      owner: OWNER,
      execFile: aclExec([], events),
      lstat,
      stat,
      readFile: async (...args) => {
        events.push(`read:${path.basename(args[0])}`);
        return readFile(...args);
      },
    },
  });
  t.after(() => store.close?.());
  await store.ready;
  await store.jobs.write([{ id: 'read-order' }]);
  events.length = 0;

  assert.deepEqual(await store.jobs.read(), [{ id: 'read-order' }]);
  for (const name of ['state.lock', 'jobs.json']) {
    const query = events.findIndex((event) => event === `query:${name}`);
    const read = events.findIndex((event) => event === `read:${name}`);
    const laterQuery = events.findIndex((event, index) => index > read && event === `query:${name}`);
    assert.ok(query >= 0 && read > query, `${name}: ${events.join('\n')}`);
    assert.ok(laterQuery > read, `${name}: missing post-read readback: ${events.join('\n')}`);
  }
  await store.close();
});

test('CI-03 post-rename ACL failure restores the previous collection bytes', async (t) => {
  const root = await fixture(t, 'hermes-state-windows-rollback-');
  const dir = path.join(root, 'state');
  const jobsFile = path.join(dir, 'jobs.json');
  const calls = [];
  const baseExec = aclExec(calls);
  let previousRaw = null;
  let failOnReplacement = false;
  const execFile = async (file, args, options) => {
    if (failOnReplacement && args.length === 1 && args[0] === jobsFile) {
      const current = await readFile(jobsFile, 'utf8');
      if (current !== previousRaw) {
        failOnReplacement = false;
        throw Object.assign(new Error('synthetic post-rename readback failure'), { code: 'EIO' });
      }
    }
    return baseExec(file, args, options);
  };
  const store = createStateStore({
    dir,
    env: { HERMES_BROWSER_STATE_KEY: Buffer.alloc(32, 0x42).toString('base64') },
    security: { platform: 'win32', owner: OWNER, execFile, lstat, stat },
  });
  t.after(() => store.close?.());
  await store.ready;
  await store.jobs.write([{ id: 'original', secret: 'ORIGINAL-STATE-VALUE' }]);
  previousRaw = await readFile(jobsFile, 'utf8');
  failOnReplacement = true;

  await assert.rejects(store.jobs.write([{ id: 'replacement', secret: 'REPLACEMENT-STATE-VALUE' }]));
  assert.equal(await readFile(jobsFile, 'utf8'), previousRaw);
  assert.deepEqual(await store.jobs.read(), [{ id: 'original', secret: 'ORIGINAL-STATE-VALUE' }]);
  assert.equal(JSON.stringify(calls).includes('REPLACEMENT-STATE-VALUE'), false);
  await store.close();
});

test('CI-03 recovery rolls back failed publication and retains the original after success', async (t) => {
  const root = await fixture(t, 'hermes-state-windows-recovery-rollback-');
  const dir = path.join(root, 'state');
  const jobsFile = path.join(dir, 'jobs.json');
  const calls = [];
  const baseExec = aclExec(calls);
  const corrupt = '{not json';
  let failOnReplacement = false;
  const execFile = async (file, args, options) => {
    if (failOnReplacement && args.length === 1 && args[0] === jobsFile) {
      const current = await readFile(jobsFile, 'utf8');
      if (current !== corrupt) {
        failOnReplacement = false;
        throw Object.assign(new Error('synthetic recovery readback failure'), { code: 'EIO' });
      }
    }
    return baseExec(file, args, options);
  };
  const store = createStateStore({
    dir,
    env: { HERMES_BROWSER_STATE_KEY: Buffer.alloc(32, 0x42).toString('base64') },
    security: { platform: 'win32', owner: OWNER, execFile, lstat, stat },
  });
  t.after(() => store.close?.());
  await store.ready;
  await store.jobs.write([{ id: 'original' }]);
  await writeFile(jobsFile, corrupt, 'utf8');
  await assert.rejects(store.jobs.read(), { code: 'STATE_MALFORMED_JSON' });

  failOnReplacement = true;
  await assert.rejects(store.recover('jobs', { acceptDataLoss: true }));
  assert.equal(await readFile(jobsFile, 'utf8'), corrupt,
    'a failed recovery publication must restore the original bytes');
  await assert.rejects(store.jobs.read(), 'a latched issue must not become a healthy empty read');
  assert.equal((await store.health()).status, 'degraded');

  await store.recover('jobs', { acceptDataLoss: true });
  assert.deepEqual(await store.jobs.read(), []);
  const backups = (await readdir(dir)).filter((name) => name.includes('.corrupt-'));
  assert.equal(backups.length, 1);
  assert.equal(await readFile(path.join(dir, backups[0]), 'utf8'), corrupt);
  await store.close();
});

testPosix('CI-03 POSIX rollback failure never presents a missing collection as healthy empty state', async (t) => {
  const dir = await fixture(t, 'hermes-state-posix-rollback-failure-');
  const jobsFile = path.join(dir, 'jobs.json');
  let failPublication = false;
  let failRollback = false;
  const store = createStateStore({
    dir,
    env: { HERMES_BROWSER_STATE_KEY: Buffer.alloc(32, 0x42).toString('base64') },
    security: {
      platform: 'linux',
      chmod: async (...args) => {
        if (failPublication && args[0] === jobsFile) {
          throw Object.assign(new Error('synthetic post-publication chmod failure'), { code: 'EIO' });
        }
        return chmod(...args);
      },
      rename: async (...args) => {
        if (failRollback && String(args[0]).includes('.corrupt-') && args[1] === jobsFile) {
          throw Object.assign(new Error('synthetic rollback rename failure'), { code: 'EIO' });
        }
        return rename(...args);
      },
    },
  });
  t.after(() => store.close?.());
  await store.ready;
  await store.jobs.write([{ id: 'original' }]);
  const original = await readFile(jobsFile, 'utf8');

  failPublication = true;
  failRollback = true;
  await assert.rejects(store.recover('jobs', { acceptDataLoss: true }));
  failPublication = false;
  failRollback = false;

  const current = await readFile(jobsFile, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (current === null) {
    const backups = (await readdir(dir)).filter((name) => name.includes('.corrupt-'));
    assert.equal(backups.length, 1, 'the original backup must survive a failed rollback');
    assert.equal(await readFile(path.join(dir, backups[0]), 'utf8'), original);
    await assert.rejects(store.jobs.read(), 'a missing collection after failed rollback must be latched');
    assert.equal((await store.health()).status, 'degraded');
  } else {
    assert.equal(current, original, 'the original bytes must be restored when rollback succeeds');
  }
  await store.close();
});

testPosix('CI-03 POSIX key permissions are enforced and read back before key bytes are read', async (t) => {
  const dir = await fixture(t, 'hermes-state-posix-key-order-');
  const keyFile = path.join(dir, 'state.key');
  const key = Buffer.alloc(32, 0x42);
  await writeFile(keyFile, key, { mode: 0o644 });
  await chmod(keyFile, 0o644);
  const events = [];
  const store = createStateStore({
    dir,
    env: {},
    security: {
      platform: 'linux',
      chmod: async (...args) => {
        events.push(`chmod:${path.basename(args[0])}`);
        return chmod(...args);
      },
      stat: async (...args) => {
        events.push(`stat:${path.basename(args[0])}`);
        return stat(...args);
      },
      readFile: async (...args) => {
        events.push(`read:${path.basename(args[0])}`);
        return readFile(...args);
      },
    },
  });
  t.after(() => store.close?.());
  await store.ready;
  const keyEvents = events.filter((event) => event.endsWith(':state.key'));
  assert.deepEqual(keyEvents, [
    'chmod:state.key',
    'stat:state.key',
    'read:state.key',
    'stat:state.key',
  ]);
  assert.deepEqual(await readFile(keyFile), key);
  assert.equal((await stat(keyFile)).mode & 0o777, 0o600);
  await store.close();
});

testPosix('CI-03 exit cleanup is armed immediately after lock acquisition before worker readiness', async (t) => {
  const root = await fixture(t, 'hermes-state-exit-window-');
  const dir = path.join(root, 'state');
  const before = process.listenerCount('exit');
  let worker = null;
  let released = false;
  class FakeWorker extends EventEmitter {
    constructor() {
      super();
      worker = this;
    }
    ref() { return this; }
    unref() { return this; }
    postMessage() { throw new Error('no worker request was expected in this test'); }
    async terminate() { this.emit('exit', 0); return 0; }
  }
  const release = () => {
    if (released) return;
    released = true;
    worker?.emit('message', { type: 'ready', ok: true });
  };
  const store = createStateStore({
    dir,
    env: { HERMES_BROWSER_STATE_KEY: Buffer.alloc(32, 0x42).toString('base64') },
    security: { platform: 'linux', workerImpl: FakeWorker },
  });
  t.after(async () => { release(); await store.close?.(); });
  const deadline = Date.now() + 2000;
  while ((!worker || !existsSync(path.join(dir, 'state.lock'))) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(worker && existsSync(path.join(dir, 'state.lock')), 'the lock/worker window was not reached');
  assert.equal(process.listenerCount('exit'), before + 1,
    'the exit hook must be armed before the worker handshake can block');
  release();
  await store.ready;
  await store.close();
  assert.equal(process.listenerCount('exit'), before);
});

test('CI-03 state key is written under a temporary name and published by no-replace link', async (t) => {
  const root = await fixture(t, 'hermes-state-windows-key-publication-');
  const dir = path.join(root, 'state');
  const events = [];
  const security = {
    platform: 'win32',
    owner: OWNER,
    execFile: aclExec([], events),
    lstat,
    stat,
    open: async (file, flags, mode) => {
      events.push(`open:${path.basename(file)}`);
      const handle = await open(file, flags, mode);
      return {
        async writeFile(...args) {
          events.push(`write:${path.basename(file)}`);
          return handle.writeFile(...args);
        },
        async close() {
          events.push(`close:${path.basename(file)}`);
          return handle.close();
        },
      };
    },
    link: async (temporary, target) => {
      events.push(`link:${path.basename(target)}`);
      return link(temporary, target);
    },
    unlink: async (target) => {
      events.push(`unlink:${path.basename(target)}`);
      return unlink(target);
    },
  };
  const store = createStateStore({ dir, env: {}, security });
  t.after(() => store.close?.());
  await store.ready;
  assert.ok(events.length > 0, 'the key writer must use the injected publication adapters');
  const temporaryEvent = events.find((event) => event.startsWith('open:.state.key.'));
  assert.ok(temporaryEvent, events.join('\n'));
  const temporary = temporaryEvent.slice('open:'.length);
  const opened = events.indexOf(temporaryEvent);
  const firstAcl = events.indexOf(`/inheritancelevel:r:${temporary}`);
  const write = events.indexOf(`write:${temporary}`);
  const published = events.indexOf('link:state.key');
  const publishedQuery = events.findIndex((event, index) => index > published && event === 'query:state.key');
  assert.ok(firstAcl > opened && write > firstAcl, events.join('\n'));
  assert.ok(published > write && publishedQuery > published, events.join('\n'));
  assert.equal(events.includes('open:state.key'), false, events.join('\n'));
  assert.equal((await readFile(path.join(dir, 'state.key'))).length, 32);
  await store.close();
});

test('CI-03 reopen never reapplies ACLs or reads existing secrets without fresh evidence', async (t) => {
  const root = await fixture(t, 'hermes-state-windows-reopen-');
  const dir = path.join(root, 'state');
  const first = createStateStore({
    dir,
    env: {},
    security: { platform: 'win32', owner: OWNER, execFile: aclExec([]), lstat, stat },
  });
  t.after(() => first.close?.());
  await first.ready;
  await first.jobs.write([{ id: 'persisted', secret: 'REOPEN-SECRET-VALUE' }]);
  await first.close();
  const keyBefore = await readFile(path.join(dir, 'state.key'));
  const jobsBefore = await readFile(path.join(dir, 'jobs.json'), 'utf8');

  const calls = [];
  const reads = [];
  const second = createStateStore({
    dir,
    env: {},
    security: {
      platform: 'win32',
      owner: OWNER,
      execFile: aclExec(calls),
      lstat,
      stat,
      readFile: async (...args) => {
        reads.push(path.basename(args[0]));
        return readFile(...args);
      },
    },
  });
  t.after(() => second.close?.());
  await assert.rejects(second.ready, /ACL|private|directory|key|inherit/i);
  assert.equal(calls.filter((call) => call.args.length > 1).length, 0,
    'an existing directory or file must never be reapply-healed');
  assert.deepEqual(reads, [], 'no existing key or collection bytes may be read without evidence');
  assert.deepEqual(await readFile(path.join(dir, 'state.key')), keyBefore);
  assert.equal(await readFile(path.join(dir, 'jobs.json'), 'utf8'), jobsBefore);
  await second.close();
});

test('CI-03 state store fails closed before key or collection writes when icacls is missing', async (t) => {
  const dir = await fixture(t, 'hermes-state-windows-acl-missing-');
  const missing = Object.assign(new Error('synthetic missing icacls'), { code: 'ENOENT' });
  const store = createStateStore({
    dir,
    env: {},
    security: {
      platform: 'win32',
      owner: OWNER,
      execFile: async () => { throw missing; },
      lstat,
      stat,
    },
  });
  t.after(() => store.close?.());
  await assert.rejects(store.ready, /icacls|ACL|private|directory/i);
  assert.equal(existsSync(path.join(dir, 'state.key')), false);
  assert.equal(existsSync(path.join(dir, 'state.lock')), false);
  assert.equal(existsSync(path.join(dir, 'jobs.json')), false);
  assert.deepEqual(await readdir(dir), []);
});
