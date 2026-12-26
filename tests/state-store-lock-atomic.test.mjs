import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createStateStore } from '../src/state-store.mjs';
import { testPosix } from './platform-boundary.mjs';

const TEST_KEY = Buffer.alloc(32, 0x42).toString('base64');
const STORE_URL = new URL('../src/state-store.mjs', import.meta.url).href;
const LOCK_NAME = 'state.lock';
const TEMP_NAME_PATTERN = /^\.state\.lock\..+\.tmp$/;

// REL-10: lock publication must be atomic. With isolated synthetic
// HOME/HERMES_BROWSER_STATE_DIR fixtures and deterministic fault injection,
// these tests prove that serialization/write/link failures leave neither a
// visible partial state.lock nor temporary debris, and that concurrent
// publishers cannot both succeed.

const CHILD_PROGRAM = `
import { createStateStore } from ${JSON.stringify(STORE_URL)};
const action = process.env.HERMES_TEST_ACTION;
const send = (message, callback = () => {}) => {
  if (process.connected) process.send(message, callback);
  else callback();
};
const disconnect = () => { if (process.connected) process.disconnect(); };
const errorMessage = (error) => ({ type: 'error', code: error?.code, message: error?.message });
const closeAndDisconnect = async (store) => {
  try { await store.close?.(); } catch { /* Best-effort child cleanup. */ }
  disconnect();
};
// No explicit dir or env: the child must resolve the synthetic
// HERMES_BROWSER_STATE_DIR and HOME supplied by the parent, never the real
// ~/.hermes or a real browser profile.
const store = createStateStore();
if (action === 'acquire-hold') {
  try {
    await store.ready;
    process.on('message', (message) => {
      if (message.type === 'close') void closeAndDisconnect(store);
    });
    send({ type: 'acquired', pid: process.pid });
  } catch (error) {
    send(errorMessage(error), disconnect);
  }
} else {
  try {
    await store.ready;
    send({ type: 'acquired', pid: process.pid }, () => { void closeAndDisconnect(store); });
  } catch (error) {
    send(errorMessage(error), disconnect);
  }
}
`;

async function fixture(t) {
  const base = await mkdtemp(path.join(tmpdir(), 'hermes-state-lock-atomic-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  const stateDir = path.join(base, 'state');
  await mkdir(home, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  return { base, home, stateDir, lockFile: path.join(stateDir, LOCK_NAME) };
}

function optionsFor(stateDir, home) {
  return {
    dir: stateDir,
    env: {
      HOME: home,
      HERMES_BROWSER_STATE_DIR: stateDir,
      HERMES_BROWSER_STATE_KEY: TEST_KEY,
    },
  };
}

async function loadCreateLockFile() {
  const mod = await import(STORE_URL);
  assert.equal(
    typeof mod.createLockFile,
    'function',
    'src/state-store.mjs must export the internal createLockFile(lockFile, metadata, io?) helper so lock publication faults are deterministically testable',
  );
  return mod.createLockFile;
}

function realIo() {
  return { open, chmod, link, unlink, readFile };
}

function recordingIo(overrides = {}) {
  const calls = [];
  const record = (op, args) => calls.push({ op, args });
  return {
    calls,
    async open(...args) {
      record('open', args);
      if (overrides.open) return overrides.open(...args);
      return open(...args);
    },
    async chmod(...args) {
      record('chmod', args);
      if (overrides.chmod) return overrides.chmod(...args);
      return chmod(...args);
    },
    async link(...args) {
      record('link', args);
      if (overrides.link) return overrides.link(...args);
      return link(...args);
    },
    async unlink(...args) {
      record('unlink', args);
      if (overrides.unlink) return overrides.unlink(...args);
      return unlink(...args);
    },
    async readFile(...args) {
      record('readFile', args);
      if (overrides.readFile) return overrides.readFile(...args);
      return readFile(...args);
    },
  };
}

function partialWriteIo() {
  // Writes only the first half of the metadata to the real temporary file,
  // verifies the partial bytes reached disk, then fails with EIO.
  const observations = {};
  return {
    observations,
    async open(file, flags, mode) {
      const handle = await open(file, flags, mode);
      observations.tempFile = file;
      return {
        async writeFile(data, encoding) {
          const half = data.slice(0, Math.floor(data.length / 2));
          await handle.writeFile(half, encoding);
          observations.partialBytes = (await stat(file)).size;
          observations.expectedHalf = half.length;
          throw Object.assign(new Error('injected mid-write failure'), { code: 'EIO' });
        },
        async close() {
          return handle.close();
        },
      };
    },
    chmod,
    link,
    unlink,
    readFile,
  };
}

function childEnv(stateDir, home, action) {
  return {
    ...process.env,
    HOME: home,
    HERMES_BROWSER_STATE_DIR: stateDir,
    HERMES_BROWSER_STATE_KEY: TEST_KEY,
    HERMES_TEST_ACTION: action,
  };
}

function launchChild({ stateDir, home, action, fileSizeLimit = false }) {
  const evalArgs = ['--input-type=module', '--eval', CHILD_PROGRAM];
  // fileSizeLimit runs the child under RLIMIT_FSIZE=0 so the first file write
  // (the lock metadata) fails deterministically, reproducing an interrupted
  // publication without touching the real home or any real browser profile.
  const child = fileSizeLimit
    ? spawn('sh', ['-c', 'ulimit -f 0; exec "$@"', 'sh', process.execPath, ...evalArgs], {
      env: childEnv(stateDir, home, action),
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })
    : spawn(process.execPath, evalArgs, {
      env: childEnv(stateDir, home, action),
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

async function captureError(fn) {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  assert.fail('Expected the operation to throw');
}

async function assertLockAbsentOrComplete(lockFile) {
  const raw = await readFile(lockFile, 'utf8').then(
    (value) => value,
    (error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    },
  );
  if (raw === null) return;
  const parsed = JSON.parse(raw);
  assert.ok(Number.isInteger(parsed.pid) && parsed.pid > 0, 'a visible lock must carry a valid pid');
  assert.equal(typeof parsed.ownerToken, 'string');
  assert.equal(typeof parsed.createdAt, 'string');
}

function metadataFor(label) {
  return {
    pid: process.pid,
    ownerToken: `token-${label}`,
    createdAt: new Date(1700000000000).toISOString(),
  };
}

testPosix('a writer whose lock metadata write fails leaves no partial state.lock and no debris', async (t) => {
  const { home, stateDir, lockFile } = await fixture(t);
  const handle = trackChild(t, launchChild({ stateDir, home, action: 'acquire-once', fileSizeLimit: true }));
  const outcome = await handle.firstMessage.then(
    (message) => ({ kind: 'message', message }),
    (error) => ({ kind: 'no-message', error }),
  );
  await waitForExit(handle);
  if (outcome.kind === 'message') {
    // Handled failure (e.g. EFBIG): the attempt must have cleaned up fully.
    assert.equal(outcome.message.type, 'error', JSON.stringify(outcome.message));
    assert.equal(outcome.message.code, 'STATE_LOCKED');
    assert.deepEqual(await readdir(stateDir), [], 'a failed publication must leave no partial state.lock and no temporary debris');
  } else {
    // Crash mid-publication (e.g. SIGXFSZ): the lock name must be absent or
    // complete; only dotfile temporary debris may remain, never a partial
    // state.lock.
    const entries = await readdir(stateDir);
    for (const entry of entries) {
      if (entry === LOCK_NAME) continue;
      assert.match(entry, TEMP_NAME_PATTERN, `crash debris must be a dotfile temporary, never the lock name: ${entry}`);
    }
    await assertLockAbsentOrComplete(lockFile);
  }
  assert.deepEqual(await readdir(home), [], 'the synthetic HOME must remain untouched');
});

test('concurrent child processes through the public API have exactly one winner and complete lock metadata', async (t) => {
  const { home, stateDir, lockFile } = await fixture(t);
  const children = Array.from({ length: 6 }, () => trackChild(t, launchChild({ stateDir, home, action: 'acquire-hold' })));
  try {
    const messages = await Promise.all(children.map((child) => child.firstMessage));
    const acquired = messages.filter((message) => message.type === 'acquired');
    const rejected = messages.filter((message) => message.type === 'error');
    assert.equal(acquired.length, 1, JSON.stringify(messages));
    assert.equal(rejected.length, messages.length - 1, JSON.stringify(messages));
    for (const message of rejected) assert.equal(message.code, 'STATE_LOCKED');
    const metadata = JSON.parse(await readFile(lockFile, 'utf8'));
    assert.equal(metadata.pid, acquired[0].pid, 'the published lock must be complete and belong to the winner');
    assert.match(metadata.ownerToken, /^[0-9a-f]{32}$/);
    assert.ok(Number.isFinite(Date.parse(metadata.createdAt)));
    assert.deepEqual(await readdir(stateDir), [LOCK_NAME], 'no temporary debris may remain while the lock is held');
    assert.deepEqual(await readdir(home), [], 'the synthetic HOME must remain untouched');
  } finally {
    await Promise.all(children.map((child) => stopChild(child)));
  }
  await assert.rejects(readFile(lockFile, 'utf8'), { code: 'ENOENT' });
  assert.deepEqual(await readdir(stateDir), [], 'close must remove the lock and leave no debris');
});

test('a legacy zero-byte or partial state.lock fails closed and is left byte-for-byte untouched', async (t) => {
  const { home, stateDir, lockFile } = await fixture(t);
  for (const corrupt of ['', '{"pid":', 'not json at all']) {
    await writeFile(lockFile, corrupt, { mode: 0o600 });
    const store = createStateStore(optionsFor(stateDir, home));
    t.after(async () => { await store.close?.(); });
    const error = await captureError(() => store.ready);
    assert.equal(error.code, 'STATE_LOCKED');
    assert.equal(await readFile(lockFile, 'utf8'), corrupt, 'a malformed lock must never be silently deleted or rewritten');
    await store.close();
    await rm(lockFile, { force: true });
  }
});

test('a serialization failure leaves no lock, no debris, and performs zero filesystem calls', async (t) => {
  const { stateDir, lockFile } = await fixture(t);
  const createLockFile = await loadCreateLockFile();
  const io = recordingIo();
  const metadata = { ...metadataFor('serialize'), unserializable: 10n };
  const error = await captureError(() => createLockFile(lockFile, metadata, io));
  assert.equal(error.code, 'STATE_LOCKED');
  assert.deepEqual(io.calls, [], 'serialization must fail before any filesystem call');
  assert.deepEqual(await readdir(stateDir), [], 'no lock or temporary file may exist');
});

test('a partial temporary-write failure leaves no visible state.lock and no temporary debris', async (t) => {
  const { stateDir, lockFile } = await fixture(t);
  const createLockFile = await loadCreateLockFile();
  const io = partialWriteIo();
  const error = await captureError(() => createLockFile(lockFile, metadataFor('partial-write'), io));
  assert.equal(error.code, 'STATE_LOCKED');
  assert.ok(io.observations.partialBytes > 0, 'the fault must inject a real partial write');
  assert.equal(io.observations.partialBytes, io.observations.expectedHalf);
  assert.equal(path.dirname(io.observations.tempFile), stateDir, 'the temporary file must be in the same directory');
  assert.match(path.basename(io.observations.tempFile), TEMP_NAME_PATTERN);
  await assert.rejects(readFile(lockFile, 'utf8'), { code: 'ENOENT' }, 'partial bytes must never become visible as state.lock');
  assert.deepEqual(await readdir(stateDir), [], 'the partially written temporary file must be cleaned up');
});

test('a temporary-file open failure leaves no lock and no debris', async (t) => {
  const { stateDir, lockFile } = await fixture(t);
  const createLockFile = await loadCreateLockFile();
  const io = recordingIo({
    open: async () => {
      throw Object.assign(new Error('injected open failure'), { code: 'EACCES' });
    },
  });
  const error = await captureError(() => createLockFile(lockFile, metadataFor('open'), io));
  assert.equal(error.code, 'STATE_LOCKED');
  assert.deepEqual(io.calls.map((call) => call.op), ['open', 'unlink']);
  await assert.rejects(readFile(lockFile, 'utf8'), { code: 'ENOENT' });
  assert.deepEqual(await readdir(stateDir), []);
});

test('a temporary-file chmod failure leaves no visible state.lock and no debris', async (t) => {
  const { stateDir, lockFile } = await fixture(t);
  const createLockFile = await loadCreateLockFile();
  const io = recordingIo({
    chmod: async () => {
      throw Object.assign(new Error('injected chmod failure'), { code: 'EIO' });
    },
  });
  const error = await captureError(() => createLockFile(lockFile, metadataFor('chmod'), io));
  assert.equal(error.code, 'STATE_LOCKED');
  assert.deepEqual(io.calls.map((call) => call.op), ['open', 'chmod', 'unlink']);
  await assert.rejects(readFile(lockFile, 'utf8'), { code: 'ENOENT' });
  assert.deepEqual(await readdir(stateDir), [], 'the written temporary file must be cleaned up');
});

test('a publication link failure leaves no visible state.lock, no debris, and a typed error', async (t) => {
  const { stateDir, lockFile } = await fixture(t);
  const createLockFile = await loadCreateLockFile();
  const io = recordingIo({
    link: async () => {
      throw Object.assign(new Error('injected link failure'), { code: 'EIO' });
    },
  });
  const error = await captureError(() => createLockFile(lockFile, metadataFor('link'), io));
  assert.equal(error.code, 'STATE_LOCKED');
  assert.deepEqual(io.calls.map((call) => call.op), ['open', 'chmod', 'link', 'unlink'], 'the temporary file must be cleaned up after a link failure');
  await assert.rejects(readFile(lockFile, 'utf8'), { code: 'ENOENT' });
  assert.deepEqual(await readdir(stateDir), []);
});

test('publication over an existing live lock returns false, preserves it byte-for-byte, and leaves no debris', async (t) => {
  const { stateDir, lockFile } = await fixture(t);
  const createLockFile = await loadCreateLockFile();
  const live = {
    pid: process.pid,
    ownerToken: 'live-owner-token-that-must-survive',
    createdAt: new Date().toISOString(),
  };
  await writeFile(lockFile, JSON.stringify(live), { mode: 0o600 });
  const before = await readFile(lockFile, 'utf8');
  const io = recordingIo();
  const result = await createLockFile(lockFile, metadataFor('contender'), io);
  assert.equal(result, false, 'an existing lock must be reported as contention, not overwritten');
  assert.equal(await readFile(lockFile, 'utf8'), before, 'the existing lock must be preserved byte-for-byte');
  assert.deepEqual(io.calls.map((call) => call.op), ['open', 'chmod', 'link', 'unlink']);
  assert.deepEqual(await readdir(stateDir), [LOCK_NAME], 'the losing attempt must leave no temporary debris');
});

test('an injected link EEXIST returns false and cleans the temporary file', async (t) => {
  const { stateDir, lockFile } = await fixture(t);
  const createLockFile = await loadCreateLockFile();
  const io = recordingIo({
    link: async () => {
      throw Object.assign(new Error('injected EEXIST'), { code: 'EEXIST' });
    },
  });
  const result = await createLockFile(lockFile, metadataFor('eexist'), io);
  assert.equal(result, false);
  assert.deepEqual(io.calls.map((call) => call.op), ['open', 'chmod', 'link', 'unlink']);
  await assert.rejects(readFile(lockFile, 'utf8'), { code: 'ENOENT' });
  assert.deepEqual(await readdir(stateDir), []);
});

test('publication exposes only complete metadata at the lock name', async (t) => {
  const { stateDir, lockFile } = await fixture(t);
  const createLockFile = await loadCreateLockFile();
  const metadata = metadataFor('observer');
  const observations = [];
  const io = {
    open,
    chmod,
    unlink,
    readFile,
    async link(tempFile, target) {
      const before = await readFile(target, 'utf8').then(
        () => 'visible',
        (error) => error.code,
      );
      await link(tempFile, target);
      observations.push({
        before,
        raw: await readFile(target, 'utf8'),
      });
    },
  };
  const result = await createLockFile(lockFile, metadata, io);
  assert.equal(result, true);
  assert.equal(observations.length, 1);
  assert.equal(observations[0].before, 'ENOENT', 'the lock name must not exist before publication');
  assert.deepEqual(JSON.parse(observations[0].raw), metadata, 'the lock name must be complete the moment it appears');
  assert.equal(await readFile(lockFile, 'utf8'), observations[0].raw);
  assert.deepEqual(await readdir(stateDir), [LOCK_NAME], 'no temporary debris may remain after success');
});

testPosix('successful publication leaves a complete 0600 lock and no temporary debris', async (t) => {
  const { stateDir, lockFile } = await fixture(t);
  const createLockFile = await loadCreateLockFile();
  const metadata = metadataFor('success');
  const result = await createLockFile(lockFile, metadata, realIo());
  assert.equal(result, true);
  assert.deepEqual(JSON.parse(await readFile(lockFile, 'utf8')), metadata);
  assert.equal((await stat(lockFile)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(stateDir), [LOCK_NAME]);
});

test('concurrent publishers in one process have exactly one winner, complete metadata, and no debris', async (t) => {
  const { base } = await fixture(t);
  const createLockFile = await loadCreateLockFile();
  const ROUNDS = 12;
  const PUBLISHERS = 10;
  for (let round = 0; round < ROUNDS; round += 1) {
    const stateDir = path.join(base, `round-${round}`);
    await mkdir(stateDir, { recursive: true });
    const lockFile = path.join(stateDir, LOCK_NAME);
    const metadataList = Array.from({ length: PUBLISHERS }, (_, index) => ({
      pid: process.pid,
      ownerToken: `round-${round}-token-${index}`,
      createdAt: new Date(1700000000000 + (round * 100) + index).toISOString(),
    }));
    const results = await Promise.all(metadataList.map((metadata) => createLockFile(lockFile, metadata, realIo())));
    assert.ok(results.every((result) => result === true || result === false), `round ${round}: losers must report contention, not throw: ${JSON.stringify(results)}`);
    const winners = results.map((result, index) => (result === true ? index : -1)).filter((index) => index >= 0);
    assert.equal(winners.length, 1, `round ${round}: exactly one publisher may win: ${JSON.stringify(results)}`);
    assert.deepEqual(
      JSON.parse(await readFile(lockFile, 'utf8')),
      metadataList[winners[0]],
      `round ${round}: the published lock must be the winner's complete metadata`,
    );
    assert.deepEqual(await readdir(stateDir), [LOCK_NAME], `round ${round}: no temporary debris may remain`);
  }
});

// Post-publication rollback races: after link(temp, lockFile) succeeds, the
// temporary-name unlink can fail, and a replacement lock may appear at the
// lock name before any rollback. Rollback must revalidate ownership and must
// never delete a replacement or leave an untracked published lock behind.

function replacementRaceIo(lockFile, replacementRaw) {
  // The first post-publication temp unlink simulates another owner replacing
  // the published lock (remove ours, publish theirs), then fails with EIO.
  // Later unlinks succeed so best-effort temp cleanup can be observed.
  let raced = false;
  return {
    open,
    chmod,
    link,
    readFile,
    async unlink(target) {
      if (!raced && target !== lockFile) {
        raced = true;
        await unlink(lockFile);
        await writeFile(lockFile, replacementRaw, { mode: 0o600 });
        throw Object.assign(new Error('injected temp-unlink failure'), { code: 'EIO' });
      }
      return unlink(target);
    },
  };
}

function flakyTempUnlinkIo(lockFile, { failLockUnlink = false, failReads = false } = {}) {
  // The first post-publication temp unlink fails with EIO; later temp
  // unlinks succeed. Optionally fail lock-name unlinks or lock-name reads.
  let tempUnlinkAttempts = 0;
  return {
    open,
    chmod,
    link,
    async readFile(...args) {
      if (failReads && args[0] === lockFile) {
        throw Object.assign(new Error('injected read failure'), { code: 'EIO' });
      }
      return readFile(...args);
    },
    async unlink(target) {
      if (target === lockFile) {
        if (failLockUnlink) throw Object.assign(new Error('injected lock-unlink failure'), { code: 'EIO' });
        return unlink(target);
      }
      tempUnlinkAttempts += 1;
      if (tempUnlinkAttempts === 1) {
        throw Object.assign(new Error('injected temp-unlink failure'), { code: 'EIO' });
      }
      return unlink(target);
    },
  };
}

test('rollback after a temp-unlink failure never deletes a replacement lock', async (t) => {
  const { stateDir, lockFile } = await fixture(t);
  const createLockFile = await loadCreateLockFile();
  const replacement = {
    pid: process.pid + 1,
    ownerToken: 'replacement-owner-token',
    createdAt: new Date(1700000099999).toISOString(),
  };
  const replacementRaw = JSON.stringify(replacement);
  const io = replacementRaceIo(lockFile, replacementRaw);
  const error = await captureError(() => createLockFile(lockFile, metadataFor('rollback-race'), io));
  assert.equal(error.code, 'STATE_LOCKED');
  assert.equal(
    await readFile(lockFile, 'utf8'),
    replacementRaw,
    'a replacement lock published between publication and rollback must survive',
  );
  assert.deepEqual(await readdir(stateDir), [LOCK_NAME], 'the temporary file must still be cleaned up');
});

test('a temp-unlink failure with the lock still ours rolls back without untracked locks or debris', async (t) => {
  const { stateDir, lockFile } = await fixture(t);
  const createLockFile = await loadCreateLockFile();
  const io = flakyTempUnlinkIo(lockFile);
  const error = await captureError(() => createLockFile(lockFile, metadataFor('rollback-ours'), io));
  assert.equal(error.code, 'STATE_LOCKED');
  await assert.rejects(
    readFile(lockFile, 'utf8'),
    { code: 'ENOENT' },
    'a failed acquisition must not leave an untracked published lock',
  );
  assert.deepEqual(await readdir(stateDir), [], 'no temporary debris may remain');
});

test('a temp-unlink failure with an unremovable published lock stays tracked instead of failing', async (t) => {
  const { stateDir, lockFile } = await fixture(t);
  const createLockFile = await loadCreateLockFile();
  const metadata = metadataFor('rollback-unremovable');
  const io = flakyTempUnlinkIo(lockFile, { failLockUnlink: true });
  const result = await createLockFile(lockFile, metadata, io);
  assert.equal(result, true, 'reporting failure would leave the published lock untracked');
  assert.equal(await readFile(lockFile, 'utf8'), JSON.stringify(metadata), 'the published lock must remain complete and tracked');
  assert.deepEqual(await readdir(stateDir), [LOCK_NAME], 'the temporary file must still be cleaned up');
});

test('a temp-unlink failure with uncertain ownership stays tracked and never deletes the lock', async (t) => {
  const { stateDir, lockFile } = await fixture(t);
  const createLockFile = await loadCreateLockFile();
  const metadata = metadataFor('rollback-uncertain');
  const io = flakyTempUnlinkIo(lockFile, { failReads: true });
  const result = await createLockFile(lockFile, metadata, io);
  assert.equal(result, true, 'uncertain ownership must not be reported as failure while the lock may be published');
  assert.equal(await readFile(lockFile, 'utf8'), JSON.stringify(metadata), 'the lock must be left untouched');
  assert.deepEqual(await readdir(stateDir), [LOCK_NAME], 'the temporary file must still be cleaned up');
});
