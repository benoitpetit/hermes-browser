// State-integrity review finding regression tests.
//
// REVIEW-1: recorder restore used to silently drop invalid persisted entries
//   and rewrite only the survivors. Invalid entries must now be quarantined
//   in place: raw bytes preserved, valid entries read-only, the invalid count
//   visible as additive health metadata (quarantined_records), and every
//   mutation failing closed with STATE_RECOVERY_REQUIRED.
// REVIEW-2: one-shot/transient collection read I/O errors (EMFILE/EACCES
//   class) used to be latched as corruption with destructive recovery
//   prescribed. They must be classified as transient I/O, never latched as
//   corruption, and never answered with destructive recovery.
// REVIEW-3: state ciphertext was not bound to its collection. New writes must
//   use a versioned envelope with real cryptographic collection binding
//   (AES-GCM AAD) while legacy v1 fixtures keep decrypting.
//
// All filesystem touchpoints use the synthetic isolation fixture; no real
// ~/.hermes or browser profile is ever read or written.

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { createCipheriv } from 'node:crypto';
import { createRecorder } from '../src/recorder.mjs';
import { createScheduler } from '../src/scheduler.mjs';
import { createStateStore } from '../src/state-store.mjs';
import { createWatcherManager } from '../src/watch.mjs';
import { registerIsolation } from './test-isolation.mjs';
import { testPosix } from './platform-boundary.mjs';

const TEST_KEY = Buffer.alloc(32, 0x42);

async function openStore(t, iso, key = TEST_KEY) {
  const store = createStateStore({ dir: iso.stateDir, env: iso.env, key });
  t.after(async () => { await store.close?.(); });
  await store.ready;
  return store;
}

async function captureError(fn) {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  assert.fail('Expected the operation to throw');
}

function validRecording(overrides = {}) {
  return {
    id: 'rec_9',
    tab_id: 1,
    name: 'kept',
    steps: [{ action: 'browser_wait', params: {} }],
    overflow: false,
    startedAt: 1,
    stoppedAt: 2,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// REVIEW-1: recorder restore quarantine
// ---------------------------------------------------------------------------

test('REVIEW-1 recorder restore quarantines invalid persisted entries without rewriting raw bytes', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-review1-quarantine-' });
  const store = await openStore(t, iso);
  await store.recordings.write([null, { id: 'bad' }, validRecording()]);
  const filePath = path.join(iso.stateDir, 'recordings.json');
  const before = await readFile(filePath, 'utf8');

  const recorder = createRecorder({ recordings: store.recordings });
  t.after(() => recorder.dispose());
  await recorder.ready;

  // Valid entries remain available read-only.
  const listed = await recorder.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].recording_id, 'rec_9');

  // The invalid count is visible as additive health quarantine metadata.
  const health = await recorder.health();
  assert.equal(health.ok, false);
  assert.equal(health.quarantined_records, 2);
  assert.equal(health.recovery_required, true);
  assert.equal(health.restart_required, true);
  assert.equal(health.restore_error.code, 'STATE_QUARANTINED_RECORDS');

  // Every mutation fails closed with STATE_RECOVERY_REQUIRED.
  for (const mutate of [
    () => recorder.start({ tab_id: 2 }),
    () => recorder.stop({ recording_id: 'rec_9' }),
    () => recorder.remove({ recording_id: 'rec_9' }),
    () => recorder.record({ tab_id: 1, action: 'browser_click', params: { ref: 'e1' } }),
  ]) {
    await assert.rejects(mutate, (error) => error.code === 'STATE_RECOVERY_REQUIRED');
  }

  // No restore rewrite occurred: the raw bytes are preserved byte-for-byte
  // and the store still holds every original entry, invalid ones included.
  assert.equal(await readFile(filePath, 'utf8'), before);
  assert.equal((await store.recordings.read()).length, 3);
});

test('REVIEW-1 quarantined restore performs zero store writes and keeps valid entries read-only', async (t) => {
  const original = [null, { id: 'bad' }, validRecording()];
  const store = {
    items: original,
    reads: 0,
    writes: 0,
    async read() {
      store.reads += 1;
      return store.items;
    },
    async write(items) {
      store.writes += 1;
      store.items = items;
      return items;
    },
  };
  const recorder = createRecorder({ recordings: store });
  t.after(() => recorder.dispose());
  await recorder.ready;

  assert.equal(store.writes, 0, 'a quarantined restore must not rewrite the store');
  assert.deepEqual(store.items, original, 'raw entries are retained untouched');
  assert.equal((await recorder.list()).length, 1);
  assert.equal((await recorder.status({ recording_id: 'rec_9' })).recording_id, 'rec_9');
  assert.equal((await recorder.get('rec_9')).id, 'rec_9');
  assert.equal((await recorder.health()).quarantined_records, 2);

  await assert.rejects(
    () => recorder.start({ tab_id: 1 }),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED',
  );
  assert.equal(store.writes, 0, 'blocked mutations must not write to the store');
});

// ---------------------------------------------------------------------------
// REVIEW-2: transient read I/O classification (store + recorder consumer)
// ---------------------------------------------------------------------------

// Real one-shot I/O fault: mode 000 makes readFile fail with EACCES for this
// non-root test process; restoring mode 0600 heals it. The classification is
// by error origin (filesystem read failure vs content validation), so EMFILE,
// EACCES, EIO and friends all share this single transient path.
testPosix('REVIEW-2 store treats a one-shot read I/O error as transient: healed read/write need no recover or restart', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-review2-one-shot-' });
  const store = await openStore(t, iso);
  await store.jobs.write([{ id: 'sched_1' }]);
  const filePath = path.join(iso.stateDir, 'jobs.json');
  await chmod(filePath, 0o000);
  t.after(() => chmod(filePath, 0o600).catch(() => {}));

  const error = await captureError(() => store.jobs.read());
  assert.equal(error.code, 'STATE_READ_FAILED');
  assert.equal(error.recoveryRequired, false, 'transient I/O must not require recovery');
  assert.equal(error.transient, true, 'transient I/O must be explicitly classified');
  assert.doesNotMatch(error.message, /recover/i, 'transient I/O must not prescribe recovery');

  // The failure is not latched as corruption; health reports it as I/O.
  let health = await store.health();
  assert.equal(health.corruptions.length, 0, 'transient I/O must not latch as corruption');
  assert.equal(health.io_errors.length, 1);
  assert.equal(health.io_errors[0].collection, 'jobs');
  assert.equal(health.io_errors[0].recoveryRequired, false);
  assert.equal(health.io_errors[0].transient, true);
  assert.equal(health.ok, false);

  // Healing permits subsequent read/write on the SAME store instance: no
  // recover() call and no restart were needed.
  await chmod(filePath, 0o600);
  assert.deepEqual(await store.jobs.read(), [{ id: 'sched_1' }]);
  await store.jobs.write([{ id: 'sched_2' }]);
  assert.deepEqual(await store.jobs.read(), [{ id: 'sched_2' }]);
  health = await store.health();
  assert.equal(health.ok, true);
  assert.equal(health.io_errors.length, 0);
  assert.equal(health.corruptions.length, 0);
});

testPosix('REVIEW-2 persistent read I/O failure never instructs destructive recovery', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-review2-persistent-' });
  const store = await openStore(t, iso);
  await store.jobs.write([{ id: 'sched_1', secret: 'keep-me' }]);
  const filePath = path.join(iso.stateDir, 'jobs.json');
  const before = await readFile(filePath, 'utf8');
  await chmod(filePath, 0o000);
  t.after(() => chmod(filePath, 0o600).catch(() => {}));

  const readError = await captureError(() => store.jobs.read());
  assert.equal(readError.code, 'STATE_READ_FAILED');
  assert.equal(readError.transient, true);

  // Mutations fail closed for this operation but without prescribing
  // destructive recovery, and without latching the collection as corrupt.
  for (const op of [
    () => store.jobs.write([{ id: 'replacement' }]),
    () => store.jobs.clear(),
    () => store.jobs.update((items) => items),
  ]) {
    const error = await captureError(op);
    assert.equal(error.code, 'STATE_READ_FAILED');
    assert.equal(error.recoveryRequired, false);
    assert.doesNotMatch(error.message, /recover|acceptDataLoss/i);
  }

  // Explicit destructive recovery is refused for I/O-only failures: the
  // bytes were never read, so corruption is not proven.
  const recoverError = await captureError(() => store.recover('jobs', { acceptDataLoss: true }));
  assert.equal(recoverError.code, 'STATE_READ_FAILED');
  assert.equal(recoverError.transient, true);

  const health = await store.health();
  assert.equal(health.corruptions.length, 0);
  assert.equal(health.io_errors.length, 1);
  assert.equal(health.io_errors[0].recoveryRequired, false);

  // The original bytes are untouched throughout.
  await chmod(filePath, 0o600);
  assert.equal(await readFile(filePath, 'utf8'), before);
  assert.deepEqual(await store.jobs.read(), [{ id: 'sched_1', secret: 'keep-me' }]);
});

testPosix('REVIEW-2 store classifies a pre-publication write I/O failure as transient and preserves the original', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-review2-write-transient-' });
  let failWrites = false;
  const security = {
    chmod: async (target, mode) => {
      if (failWrites && path.basename(String(target)).startsWith('.jobs.')) {
        throw Object.assign(new Error('synthetic ENOSPC'), { code: 'ENOSPC' });
      }
      return chmod(target, mode);
    },
  };
  const store = createStateStore({ dir: iso.stateDir, env: iso.env, key: TEST_KEY, security });
  t.after(async () => { await store.close?.(); });
  await store.ready;
  await store.jobs.write([{ id: 'sched_keep', secret: 'keep-me' }]);
  const jobsPath = path.join(iso.stateDir, 'jobs.json');
  const before = await readFile(jobsPath, 'utf8');

  failWrites = true;
  const error = await captureError(() => store.jobs.write([{ id: 'sched_replacement' }]));
  assert.equal(error.code, 'STATE_WRITE_FAILED');
  assert.equal(error.transient, true, 'pre-publication write I/O must be classified transient');
  assert.equal(error.recoveryRequired, false, 'transient write I/O must not require destructive recovery');
  assert.equal(error.causeCode, 'ENOSPC');
  assert.match(error.message, /ENOSPC/);
  assert.doesNotMatch(error.message, /recover|acceptDataLoss/i);
  assert.equal(await readFile(jobsPath, 'utf8'), before, 'the previous state bytes are untouched');
  let health = await store.health();
  assert.equal(health.corruptions.length, 0);
  assert.equal(health.ok, true);

  failWrites = false;
  await store.jobs.write([{ id: 'sched_retry' }]);
  assert.deepEqual(await store.jobs.read(), [{ id: 'sched_retry' }]);
  health = await store.health();
  assert.equal(health.ok, true);
});

testPosix('REVIEW-2 post-publication write failure is not falsely classified transient', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-review2-write-postpublish-' });
  let failPublished = false;
  const security = {
    chmod: async (target, mode) => {
      if (failPublished && path.basename(String(target)) === 'jobs.json') {
        throw Object.assign(new Error('synthetic EIO'), { code: 'EIO' });
      }
      return chmod(target, mode);
    },
  };
  const store = createStateStore({ dir: iso.stateDir, env: iso.env, key: TEST_KEY, security });
  t.after(async () => { await store.close?.(); });
  await store.ready;
  await store.jobs.write([{ id: 'sched_initial' }]);
  failPublished = true;
  const error = await captureError(() => store.jobs.write([{ id: 'sched_published' }]));
  assert.equal(error.code, 'STATE_WRITE_FAILED');
  assert.equal(error.transient, false, 'a failure after rename publication must not claim a retryable pre-publication outcome');
  failPublished = false;
});

test('REVIEW-2 recorder retries a one-shot transient restore read and then operates normally', async (t) => {
  const store = {
    items: [validRecording()],
    reads: 0,
    writes: 0,
    async read() {
      store.reads += 1;
      if (store.reads === 1) {
        // Synthetic one-shot transient I/O failure (EMFILE/EACCES class).
        const error = new Error('synthetic one-shot I/O failure with /home/ben canary');
        error.code = 'STATE_READ_FAILED';
        error.transient = true;
        error.recoveryRequired = false;
        throw error;
      }
      return store.items;
    },
    async write(items) {
      store.writes += 1;
      store.items = items;
      return items;
    },
  };
  const recorder = createRecorder({ recordings: store });
  t.after(() => recorder.dispose());
  await recorder.ready;

  assert.equal(store.reads, 2, 'the transient restore failure must be retried once');
  assert.equal((await recorder.list()).length, 1, 'the restore succeeded on retry');
  const health = await recorder.health();
  assert.equal(health.ok, true);
  assert.equal(health.recovery_required, false);
  assert.equal(health.restart_required, false);
  assert.equal(health.quarantined_records, 0);
  assert.doesNotMatch(JSON.stringify(health), /\/home\/ben/, 'health must not leak raw error messages');

  const started = await recorder.start({ tab_id: 2 });
  assert.equal(started.status, 'recording');
  assert.equal(store.writes > 0, true, 'mutations persist after the healed restore');
});

test('REVIEW-2 recorder latches a persistent transient restore failure without prescribing destructive recovery', async (t) => {
  const store = {
    items: [],
    reads: 0,
    writes: 0,
    async read() {
      store.reads += 1;
      const error = new Error('synthetic persistent I/O failure with /home/ben canary');
      error.code = 'STATE_READ_FAILED';
      error.transient = true;
      error.recoveryRequired = false;
      throw error;
    },
    async write(items) {
      store.writes += 1;
      store.items = items;
      return items;
    },
  };
  const recorder = createRecorder({ recordings: store });
  t.after(() => recorder.dispose());
  await recorder.ready;

  assert.equal(store.reads, 3, 'transient restore retries are bounded');
  const health = await recorder.health();
  assert.equal(health.ok, false);
  assert.equal(health.recovery_required, false, 'transient I/O must not prescribe destructive recovery');
  assert.equal(health.restart_required, true, 'a restart retries the restore');
  assert.equal(health.restore_error.code, 'STATE_READ_FAILED');
  assert.match(health.restore_error.message, /retry|restart/i, 'fixed restart/retry message');
  assert.doesNotMatch(health.restore_error.message, /recover/i, 'never instructions to destructively recover');
  assert.doesNotMatch(JSON.stringify(health), /\/home\/ben/, 'health must not leak raw error messages');

  // REVIEW-4: mutations still fail closed (the restore never succeeded, so
  // writing would clobber persisted state that was never read), but with the
  // accurate transient contract: never STATE_RECOVERY_REQUIRED and never
  // destructive-recovery instructions.
  for (const mutate of [
    () => recorder.start({ tab_id: 1 }),
    () => recorder.stop({ recording_id: 'rec_9' }),
    () => recorder.remove({ recording_id: 'rec_9' }),
    () => recorder.record({ tab_id: 1, action: 'browser_click', params: { ref: 'e1' } }),
  ]) {
    await assert.rejects(mutate, (error) => {
      assert.equal(error.code, 'STATE_READ_FAILED', 'transient latch must throw the accurate transient code');
      assert.equal(error.transient, true);
      assert.equal(error.recoveryRequired, false);
      assert.match(error.message, /retry|restart/i);
      assert.doesNotMatch(error.message, /recover/i);
      return true;
    });
  }
  assert.equal(store.writes, 0, 'a transient-latched recorder must not write to the store');
});

// ---------------------------------------------------------------------------
// REVIEW-3: cryptographic collection binding (versioned envelope)
// ---------------------------------------------------------------------------

// Legacy v1 envelope: AES-256-GCM WITHOUT any collection binding (no AAD).
// This mirrors the pre-review on-disk format that must keep decrypting.
function legacyEnvelope(name, plaintext, key = TEST_KEY) {
  const iv = Buffer.alloc(12, 0x19);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return JSON.stringify({
    version: 1,
    collection: name,
    updatedAt: '2024-01-01T00:00:00.000Z',
    algorithm: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  });
}

test('REVIEW-3 new writes bind ciphertext to the collection: jobs/recordings/watchers swaps fail closed', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-review3-swap-' });
  const store = await openStore(t, iso);
  await store.jobs.write([{ id: 'sched_1', secret: 'jobs-only' }]);
  await store.recordings.write([{ id: 'rec_1', secret: 'recordings-only' }]);
  await store.watchers.write([{ id: 'watch_1', secret: 'watchers-only' }]);

  const paths = {
    jobs: path.join(iso.stateDir, 'jobs.json'),
    recordings: path.join(iso.stateDir, 'recordings.json'),
    watchers: path.join(iso.stateDir, 'watchers.json'),
  };
  const original = {
    jobs: await readFile(paths.jobs, 'utf8'),
    recordings: await readFile(paths.recordings, 'utf8'),
    watchers: await readFile(paths.watchers, 'utf8'),
  };
  // New writes must produce the versioned (v2) bound envelope.
  for (const name of ['jobs', 'recordings', 'watchers']) {
    assert.equal(JSON.parse(original[name]).version, 2, `${name} must be written as a v2 envelope`);
  }

  // Rotate every collection file into the next collection's name.
  await writeFile(paths.jobs, original.watchers, { mode: 0o600 });
  await writeFile(paths.recordings, original.jobs, { mode: 0o600 });
  await writeFile(paths.watchers, original.recordings, { mode: 0o600 });

  for (const name of ['jobs', 'recordings', 'watchers']) {
    const error = await captureError(() => store[name].read());
    assert.equal(error.code, 'STATE_DECRYPT_FAILED', `${name} swap must fail closed`);
  }
  // Fail closed means the swapped bytes are preserved, never rewritten.
  assert.equal(await readFile(paths.jobs, 'utf8'), original.watchers);
  assert.equal(await readFile(paths.recordings, 'utf8'), original.jobs);
  assert.equal(await readFile(paths.watchers, 'utf8'), original.recordings);

  // Restoring the legitimate bytes lets a fresh store read everything again:
  // the swap, not the key or the data, caused the failures.
  await writeFile(paths.jobs, original.jobs, { mode: 0o600 });
  await writeFile(paths.recordings, original.recordings, { mode: 0o600 });
  await writeFile(paths.watchers, original.watchers, { mode: 0o600 });
  const reopened = await openStore(t, iso);
  assert.deepEqual(await reopened.jobs.read(), [{ id: 'sched_1', secret: 'jobs-only' }]);
  assert.deepEqual(await reopened.recordings.read(), [{ id: 'rec_1', secret: 'recordings-only' }]);
  assert.deepEqual(await reopened.watchers.read(), [{ id: 'watch_1', secret: 'watchers-only' }]);
});

test('REVIEW-3 tampering with the envelope collection field fails closed with STATE_DECRYPT_FAILED', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-review3-tamper-' });
  const store = await openStore(t, iso);
  await store.jobs.write([{ id: 'sched_1' }]);
  const jobsPath = path.join(iso.stateDir, 'jobs.json');
  const envelope = JSON.parse(await readFile(jobsPath, 'utf8'));
  assert.equal(envelope.version, 2);
  assert.equal(envelope.collection, 'jobs');

  // Tamper the collection field in place (same file, same ciphertext).
  envelope.collection = 'recordings';
  const tampered = JSON.stringify(envelope);
  await writeFile(jobsPath, tampered, { mode: 0o600 });
  const error = await captureError(() => store.jobs.read());
  assert.equal(error.code, 'STATE_DECRYPT_FAILED');
  assert.equal(await readFile(jobsPath, 'utf8'), tampered, 'tampered bytes are preserved');

  // Removing the field entirely is also rejected. A fresh store instance is
  // used because the first failure latched in the original store's issue map.
  const fresh = await openStore(t, iso);
  const removed = JSON.parse(await readFile(jobsPath, 'utf8'));
  delete removed.collection;
  await writeFile(jobsPath, JSON.stringify(removed), { mode: 0o600 });
  const removedError = await captureError(() => fresh.jobs.read());
  assert.equal(removedError.code, 'STATE_DECRYPT_FAILED');
});

test('REVIEW-3 a swap with a forged collection field still fails: the binding is cryptographic (AAD), not field comparison', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-review3-forged-' });
  const store = await openStore(t, iso);
  await store.jobs.write([{ id: 'sched_1', secret: 'jobs-only' }]);
  const jobsPath = path.join(iso.stateDir, 'jobs.json');
  const recordingsPath = path.join(iso.stateDir, 'recordings.json');

  // An attacker swaps jobs.json into recordings.json AND rewrites the
  // envelope collection field to match the target, defeating any plain
  // field comparison. Only real cryptographic binding (AES-GCM AAD over the
  // collection name) can still detect this, because the auth tag was
  // computed under the jobs collection and cannot be re-forged without the key.
  const forged = JSON.parse(await readFile(jobsPath, 'utf8'));
  forged.collection = 'recordings';
  await writeFile(recordingsPath, JSON.stringify(forged), { mode: 0o600 });

  const error = await captureError(() => store.recordings.read());
  assert.equal(error.code, 'STATE_DECRYPT_FAILED', 'forged-field swap must fail closed via AAD binding');
  assert.equal((await store.jobs.read())[0].id, 'sched_1', 'the source collection still reads cleanly');
});

test('REVIEW-3 legacy v1 envelopes still decrypt and migrate to the bound v2 envelope on the next write', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-review3-legacy-' });
  const store = await openStore(t, iso);
  const jobsPath = path.join(iso.stateDir, 'jobs.json');
  await writeFile(jobsPath, legacyEnvelope('jobs', JSON.stringify([{ id: 'sched_legacy' }])), { mode: 0o600 });

  // Backward compatible: the pre-review v1 fixture is not destroyed.
  assert.deepEqual(await store.jobs.read(), [{ id: 'sched_legacy' }]);
  let health = await store.health();
  assert.deepEqual(health.legacy_collections, ['jobs'], 'pending legacy migration is visible in health');

  // Migration: the next write re-encrypts as the bound v2 envelope.
  await store.jobs.write([{ id: 'sched_2' }]);
  assert.equal(JSON.parse(await readFile(jobsPath, 'utf8')).version, 2);
  assert.deepEqual(await store.jobs.read(), [{ id: 'sched_2' }]);
  health = await store.health();
  assert.deepEqual(health.legacy_collections, []);

  // The migrated data survives a restart.
  const reopened = await openStore(t, iso);
  assert.deepEqual(await reopened.jobs.read(), [{ id: 'sched_2' }]);
});

test('REVIEW-3 legacy v1 collections present at open migrate to bound v2 before ready', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-review3-auto-migrate-' });
  const seedStore = createStateStore({ dir: iso.stateDir, env: iso.env, key: TEST_KEY });
  await seedStore.ready;
  await seedStore.recordings.write([{ id: 'rec_keep' }]);
  await seedStore.close();

  const recordingsPath = path.join(iso.stateDir, 'recordings.json');
  await writeFile(recordingsPath, legacyEnvelope('recordings', JSON.stringify([{ id: 'legacy_auto' }])), { mode: 0o600 });

  const store = createStateStore({ dir: iso.stateDir, env: iso.env, key: TEST_KEY });
  t.after(async () => { await store.close?.(); });
  await store.ready;

  assert.equal(JSON.parse(await readFile(recordingsPath, 'utf8')).version, 2, 'a v1 collection must be migrated during open');
  assert.deepEqual(await store.recordings.read(), [{ id: 'legacy_auto' }]);
  assert.deepEqual((await store.health()).legacy_collections, []);
});

test('REVIEW-3 failed startup migration keeps legacy bytes and retries on a later write', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-review3-auto-migrate-fail-' });
  const seedStore = createStateStore({ dir: iso.stateDir, env: iso.env, key: TEST_KEY });
  await seedStore.ready;
  await seedStore.jobs.write([{ id: 'seed' }]);
  await seedStore.close();

  const jobsPath = path.join(iso.stateDir, 'jobs.json');
  const legacyBytes = legacyEnvelope('jobs', JSON.stringify([{ id: 'legacy_fail' }]));
  await writeFile(jobsPath, legacyBytes, { mode: 0o600 });
  let failMigration = true;
  const security = {
    chmod: async (target, mode) => {
      if (failMigration && path.basename(String(target)).startsWith('.jobs.')) {
        throw Object.assign(new Error('synthetic EACCES'), { code: 'EACCES' });
      }
      return chmod(target, mode);
    },
  };
  const store = createStateStore({ dir: iso.stateDir, env: iso.env, key: TEST_KEY, security });
  t.after(async () => { await store.close?.(); });
  await store.ready;

  assert.equal(await readFile(jobsPath, 'utf8'), legacyBytes, 'failed migration must leave the v1 bytes untouched');
  assert.deepEqual((await store.health()).legacy_collections, ['jobs']);
  failMigration = false;
  await store.jobs.write([{ id: 'migrated_now' }]);
  assert.equal(JSON.parse(await readFile(jobsPath, 'utf8')).version, 2);
  assert.deepEqual((await store.health()).legacy_collections, []);
  assert.deepEqual(await store.jobs.read(), [{ id: 'migrated_now' }]);
});

test('REVIEW-3 documented legacy limitation: v1 envelopes predate collection binding until migrated', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-review3-legacy-limit-' });
  const store = await openStore(t, iso);
  const recordingsPath = path.join(iso.stateDir, 'recordings.json');

  // A legacy v1 envelope carries no cryptographic collection binding, so a
  // naive file swap of v1-era files is not detectable. This test pins the
  // documented limitation honestly instead of claiming it is accepted: new
  // writes are always v2 (bound), and any v1 collection migrates on its next
  // write. See the review report for the full limitation statement.
  await writeFile(recordingsPath, legacyEnvelope('jobs', JSON.stringify([{ id: 'sched_legacy' }])), { mode: 0o600 });
  assert.deepEqual(await store.recordings.read(), [{ id: 'sched_legacy' }], 'legacy v1 decrypt has no collection binding (documented limitation)');

  // Once the collection is written, it is bound: the same swap now fails.
  await store.recordings.write([{ id: 'rec_1' }]);
  const bound = JSON.parse(await readFile(recordingsPath, 'utf8'));
  assert.equal(bound.version, 2);
  await writeFile(recordingsPath, legacyEnvelope('jobs', JSON.stringify([{ id: 'sched_legacy' }])), { mode: 0o600 });
  const jobsPath = path.join(iso.stateDir, 'jobs.json');
  await writeFile(jobsPath, JSON.stringify(bound), { mode: 0o600 });
  const error = await captureError(() => store.jobs.read());
  assert.equal(error.code, 'STATE_DECRYPT_FAILED', 'bound v2 ciphertext cannot be swapped even after migration');
});

// ---------------------------------------------------------------------------
// REVIEW-4: coherent transient I/O contract across recorder, scheduler, watcher
//
// Contract pinned here for all three managers:
//  - bounded retry (3 attempts) for transient restore reads; a one-shot healed
//    blip restores without restart;
//  - a persistent transient latch fails closed until restart but reports
//    recovery_required:false and throws the accurate transient code
//    (STATE_READ_FAILED) with transient:true / recoveryRequired:false and a
//    fixed retry/restart message — never STATE_RECOVERY_REQUIRED and never
//    destructive-recovery instructions;
//  - proven corruption and quarantine keep STATE_RECOVERY_REQUIRED.
// ---------------------------------------------------------------------------

function transientReadError(message = 'synthetic transient I/O failure with /home/ben canary') {
  const error = new Error(message);
  error.code = 'STATE_READ_FAILED';
  error.transient = true;
  error.recoveryRequired = false;
  return error;
}

function corruptionReadError(target) {
  const error = new Error(`decrypt failed for /home/ben/.hermes/state/${target}.json key=SECRET-KEY-MATERIAL`);
  error.code = 'STATE_DECRYPT_FAILED';
  return error;
}

function assertTransientMutationError(error) {
  assert.equal(error.code, 'STATE_READ_FAILED', 'transient latch must never throw STATE_RECOVERY_REQUIRED');
  assert.equal(error.transient, true);
  assert.equal(error.recoveryRequired, false);
  assert.match(error.message, /retry|restart/i, 'fixed restart/retry message');
  assert.doesNotMatch(error.message, /recover/i, 'never instructions to destructively recover');
  return true;
}

// --- scheduler fixtures (mirror tests/scheduler-health.test.mjs conventions) ---

const validJob = (overrides = {}) => ({
  id: 'sched_1',
  name: 'stored job',
  tab_id: 1,
  steps: [{ action: 'browser_wait', params: {} }],
  status: 'scheduled',
  runs: 0,
  maxRuns: 1,
  intervalMs: 0,
  createdAt: Date.now() - 10000,
  nextRunAt: Date.now() + 60000,
  persist: true,
  ...overrides,
});

const createArgs = { tab_id: 1, delayMs: 60000, steps: [{ action: 'browser_wait', params: {} }] };

function makeScheduler(store) {
  return createScheduler({
    jobsStore: store,
    runWorkflow: async (job) => ({ ok: true, completed: job.steps.length, total: job.steps.length }),
  });
}

function schedulerStore(overrides = {}) {
  const store = {
    items: [],
    reads: 0,
    writes: 0,
    async read() {
      store.reads += 1;
      return store.items;
    },
    async write(items) {
      store.writes += 1;
      store.items = items;
      return items;
    },
    async clear() {
      store.writes += 1;
      store.items = [];
    },
    ...overrides,
  };
  return store;
}

// --- watcher fixtures (mirror tests/watch-health.test.mjs conventions) ---

function fakeBroker() {
  const listeners = new Set();
  const calls = [];
  const broker = {
    listeners,
    calls,
    on(event, listener) {
      if (event === 'browser_event') listeners.add(listener);
    },
    off(event, listener) {
      if (event === 'browser_event') listeners.delete(listener);
    },
    count(method) {
      return calls.filter((call) => call.method === method).length;
    },
    async request(method, params) {
      calls.push({ method, params });
      if (method === 'browser.snapshot') return { text: 'dom', title: 'Test', url: 'https://example.test/' };
      if (method === 'browser.network.list') return [];
      if (method === 'browser.console') return [];
      return {};
    },
  };
  return broker;
}

const storedWatcher = (overrides = {}) => ({
  id: 'watch_1',
  mode: 'polling',
  tab_id: 1,
  intervalMs: 1000,
  durationMs: 0,
  includeDom: true,
  includeNetwork: false,
  includeConsole: false,
  includeScreenshots: false,
  outputDir: null,
  maxEvents: 1000,
  startedAt: Date.now() - 10000,
  stoppedAt: Date.now() - 5000,
  reason: 'stopped',
  lastError: null,
  fileError: null,
  consecutiveErrors: 0,
  totalErrors: 0,
  overflow: false,
  eventSeq: 0,
  events: [],
  persist: true,
  ...overrides,
});

const pollingOptions = (overrides = {}) => ({
  tab_id: 1,
  interval_ms: 250,
  include_network: false,
  include_console: false,
  ...overrides,
});

function watcherStore(overrides = {}) {
  const store = {
    items: [],
    reads: 0,
    writes: 0,
    async read() {
      store.reads += 1;
      return store.items;
    },
    async write(items) {
      store.writes += 1;
      store.items = items;
      return items;
    },
    ...overrides,
  };
  return store;
}

test('REVIEW-4 scheduler retries a one-shot transient restore read and then operates normally', async (t) => {
  const store = schedulerStore({
    items: [validJob()],
    async read() {
      store.reads += 1;
      if (store.reads === 1) throw transientReadError();
      return store.items;
    },
  });
  const scheduler = makeScheduler(store);
  t.after(() => scheduler.dispose());
  await scheduler.ready;

  assert.equal(store.reads, 2, 'the transient restore failure must be retried once');
  const listed = await scheduler.list();
  assert.equal(listed.length, 1, 'the restore succeeded on retry');
  assert.equal(listed[0].job_id, 'sched_1');
  assert.equal(listed[0].status, 'paused');
  assert.deepEqual(await scheduler.health(), { ok: true, restore_error: null, recovery_required: false, restart_required: false });

  const created = await scheduler.create(createArgs);
  assert.equal(created.persisted, true, 'mutations persist after the healed restore');
  assert.equal(store.writes > 0, true);
});

test('REVIEW-4 scheduler latches a persistent transient restore failure with an accurate transient contract', async (t) => {
  const store = schedulerStore({
    async read() {
      store.reads += 1;
      throw transientReadError();
    },
  });
  const scheduler = makeScheduler(store);
  t.after(() => scheduler.dispose());
  await scheduler.ready;

  assert.equal(store.reads, 3, 'transient restore retries are bounded');
  const health = await scheduler.health();
  assert.equal(health.ok, false);
  assert.equal(health.recovery_required, false, 'transient I/O must not prescribe destructive recovery');
  assert.equal(health.restart_required, true, 'a restart retries the restore');
  assert.equal(health.restore_error.code, 'STATE_READ_FAILED');
  assert.match(health.restore_error.message, /retry|restart/i);
  assert.doesNotMatch(health.restore_error.message, /recover/i);
  assert.doesNotMatch(JSON.stringify(health), /\/home\/ben|SECRET-KEY-MATERIAL/, 'health must not leak raw error messages');

  assert.deepEqual(await scheduler.list(), [], 'read-only surfaces stay available');

  for (const mutate of [
    () => scheduler.create(createArgs),
    () => scheduler.create({ ...createArgs, persist: false }),
    () => scheduler.cancel('sched_1'),
    () => scheduler.resume('sched_1', { approvedBy: 'tester' }),
    () => scheduler.remove('sched_1'),
    () => scheduler.purge(),
  ]) {
    await assert.rejects(mutate, assertTransientMutationError);
  }
  assert.equal(store.writes, 0, 'a transient-latched scheduler must not write to the store');
});

test('REVIEW-4 scheduler proven corruption keeps STATE_RECOVERY_REQUIRED (contrasted with transient I/O)', async (t) => {
  const store = schedulerStore({
    async read() {
      store.reads += 1;
      throw corruptionReadError('jobs');
    },
  });
  const scheduler = makeScheduler(store);
  t.after(() => scheduler.dispose());
  await scheduler.ready;

  assert.equal(store.reads, 1, 'proven corruption is not retried');
  const health = await scheduler.health();
  assert.equal(health.ok, false);
  assert.equal(health.recovery_required, true);
  assert.equal(health.restart_required, true);
  assert.equal(health.restore_error.code, 'STATE_DECRYPT_FAILED');
  assert.doesNotMatch(JSON.stringify(health), /\/home\/ben|SECRET-KEY-MATERIAL/);

  await assert.rejects(() => scheduler.create(createArgs), (error) => error.code === 'STATE_RECOVERY_REQUIRED');
  await assert.rejects(() => scheduler.purge(), (error) => error.code === 'STATE_RECOVERY_REQUIRED');
  assert.equal(store.writes, 0);
});

test('REVIEW-4 recorder proven corruption keeps STATE_RECOVERY_REQUIRED (contrasted with transient I/O)', async (t) => {
  const store = {
    items: [],
    reads: 0,
    writes: 0,
    async read() {
      store.reads += 1;
      throw corruptionReadError('recordings');
    },
    async write(items) {
      store.writes += 1;
      store.items = items;
      return items;
    },
  };
  const recorder = createRecorder({ recordings: store });
  t.after(() => recorder.dispose());
  await recorder.ready;

  assert.equal(store.reads, 1, 'proven corruption is not retried');
  const health = await recorder.health();
  assert.equal(health.ok, false);
  assert.equal(health.recovery_required, true);
  assert.equal(health.restart_required, true);
  assert.equal(health.restore_error.code, 'STATE_DECRYPT_FAILED');
  assert.doesNotMatch(JSON.stringify(health), /\/home\/ben|SECRET-KEY-MATERIAL/);

  await assert.rejects(() => recorder.start({ tab_id: 1 }), (error) => error.code === 'STATE_RECOVERY_REQUIRED');
  assert.equal(store.writes, 0);
});

test('REVIEW-4 watcher retries a one-shot transient restore read and then operates normally', async (t) => {
  const store = watcherStore({
    items: [storedWatcher()],
    async read() {
      store.reads += 1;
      if (store.reads === 1) throw transientReadError();
      return store.items;
    },
  });
  const broker = fakeBroker();
  const manager = createWatcherManager({ broker, watchers: store });
  t.after(() => manager.dispose());
  await manager.ready;

  assert.equal(store.reads, 2, 'the transient restore failure must be retried once');
  const listed = await manager.list();
  assert.equal(listed.length, 1, 'the restore succeeded on retry');
  assert.equal(listed[0].watcher_id, 'watch_1');
  assert.equal(listed[0].status, 'stopped');
  // REVIEW-5: watcher health gained the additive quarantined_records field.
  // DESIGN-REVIEW-3 (turn 3): and the additive retention_overflow_records
  // field (runtime inventory-overflow evidence; 0 when healthy).
  assert.deepEqual(await manager.health(), { ok: true, restore_error: null, recovery_required: false, restart_required: false, quarantined_records: 0, retention_overflow_records: 0 });

  const started = await manager.start(pollingOptions({ tab_id: 2 }));
  assert.equal(started.status, 'running', 'mutations work after the healed restore');
  await manager.dispose();
});

test('REVIEW-4 watcher latches a persistent transient restore failure with an accurate transient contract', async (t) => {
  const store = watcherStore({
    async read() {
      store.reads += 1;
      throw transientReadError();
    },
  });
  const broker = fakeBroker();
  const manager = createWatcherManager({ broker, watchers: store });
  t.after(() => manager.dispose());
  await manager.ready;

  assert.equal(store.reads, 3, 'transient restore retries are bounded');
  const health = await manager.health();
  assert.equal(health.ok, false);
  assert.equal(health.recovery_required, false, 'transient I/O must not prescribe destructive recovery');
  assert.equal(health.restart_required, true, 'a restart retries the restore');
  assert.equal(health.restore_error.code, 'STATE_READ_FAILED');
  assert.match(health.restore_error.message, /retry|restart/i);
  assert.doesNotMatch(health.restore_error.message, /recover/i);
  assert.doesNotMatch(JSON.stringify(health), /\/home\/ben|SECRET-KEY-MATERIAL/, 'health must not leak raw error messages');

  assert.deepEqual(await manager.list(), [], 'read-only surfaces stay available');
  await assert.rejects(() => manager.status('watch_1'), /unknown watcher/i);

  for (const options of [pollingOptions(), pollingOptions({ persist: false })]) {
    await assert.rejects(() => manager.start(options), assertTransientMutationError);
  }
  assert.equal(store.writes, 0, 'a transient-latched watcher manager must not write to the store');
  assert.equal(broker.count('browser.snapshot'), 0, 'no polling may start while latched');
});

test('REVIEW-4 watcher proven corruption keeps STATE_RECOVERY_REQUIRED (contrasted with transient I/O)', async (t) => {
  const store = watcherStore({
    async read() {
      store.reads += 1;
      throw corruptionReadError('watchers');
    },
  });
  const broker = fakeBroker();
  const manager = createWatcherManager({ broker, watchers: store });
  t.after(() => manager.dispose());
  await manager.ready;

  assert.equal(store.reads, 1, 'proven corruption is not retried');
  const health = await manager.health();
  assert.equal(health.ok, false);
  assert.equal(health.recovery_required, true);
  assert.equal(health.restart_required, true);
  assert.equal(health.restore_error.code, 'STATE_DECRYPT_FAILED');
  assert.doesNotMatch(JSON.stringify(health), /\/home\/ben|SECRET-KEY-MATERIAL/);

  await assert.rejects(
    () => manager.start(pollingOptions()),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED' && /recovery/i.test(error.message),
  );
  assert.equal(store.writes, 0);
});

// ---------------------------------------------------------------------------
// REVIEW-5: watcher restore quarantine (same silent-data-loss class as the
// recorder fix): malformed persisted entries are quarantined in place — raw
// bytes preserved, no restore rewrite, valid watchers read-only/stopped, an
// additive health.quarantined_records count, and mutations blocked with
// STATE_RECOVERY_REQUIRED while quarantined.
// ---------------------------------------------------------------------------

test('REVIEW-5 watcher restore quarantines malformed persisted entries without rewriting raw bytes', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-review5-watch-quarantine-' });
  const store = await openStore(t, iso);
  await store.watchers.write([null, { id: '' }, storedWatcher()]);
  const filePath = path.join(iso.stateDir, 'watchers.json');
  const before = await readFile(filePath, 'utf8');

  const broker = fakeBroker();
  const manager = createWatcherManager({ broker, watchers: store.watchers });
  t.after(() => manager.dispose());
  await manager.ready;

  // Valid watchers remain available read-only and stopped.
  const listed = await manager.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].watcher_id, 'watch_1');
  assert.equal(listed[0].status, 'stopped');

  // Additive health quarantine metadata.
  const health = await manager.health();
  assert.equal(health.ok, false);
  assert.equal(health.quarantined_records, 2);
  assert.equal(health.recovery_required, true);
  assert.equal(health.restart_required, true);
  assert.equal(health.restore_error.code, 'STATE_QUARANTINED_RECORDS');
  assert.doesNotMatch(JSON.stringify(health), /\/home\/ben|SECRET-KEY-MATERIAL/);

  // Mutations are blocked with STATE_RECOVERY_REQUIRED while quarantined.
  await assert.rejects(
    () => manager.start(pollingOptions({ tab_id: 2 })),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED',
  );
  await assert.rejects(
    () => manager.start(pollingOptions({ tab_id: 2, persist: false })),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED',
  );

  // No restore rewrite occurred: raw bytes preserved byte-for-byte and the
  // store still holds every original entry, malformed ones included.
  assert.equal(await readFile(filePath, 'utf8'), before);
  assert.equal((await store.watchers.read()).length, 3);
  assert.equal(broker.count('browser.snapshot'), 0, 'no polling may start while quarantined');
});

test('REVIEW-5 quarantined watcher restore performs zero store writes and keeps cleanup paths working', async (t) => {
  const store = watcherStore({ items: [null, { id: '' }, storedWatcher()] });
  const broker = fakeBroker();
  const manager = createWatcherManager({ broker, watchers: store });
  t.after(() => manager.dispose());
  await manager.ready;

  assert.equal(store.writes, 0, 'a quarantined restore must not rewrite the store');
  assert.equal(store.items.length, 3, 'raw entries are retained untouched');
  assert.equal((await manager.list()).length, 1);
  assert.equal((await manager.status('watch_1')).watcher_id, 'watch_1');
  assert.equal((await manager.health()).quarantined_records, 2);

  // REL-08/09 cleanup paths still finalize while quarantined, without writes.
  const stopped = await manager.stop('watch_1');
  assert.equal(stopped.status, 'stopped');
  assert.equal(store.writes, 0, 'finalize must not write while quarantined');

  await assert.rejects(
    () => manager.start(pollingOptions()),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED',
  );
  assert.equal(store.writes, 0, 'blocked mutations must not write to the store');
});

// ---------------------------------------------------------------------------
// REVIEW-7: duplicate watcher IDs are quarantined invalid records too. The
// first valid occurrence is restored read-only/stopped; later duplicates would
// previously overwrite it last-wins and be silently discarded on the next
// rewrite. Raw bytes are preserved, the invalid/duplicate count is exposed via
// health.quarantined_records, mutations are blocked with STATE_RECOVERY_REQUIRED,
// and no restore rewrite occurs while quarantined.
// ---------------------------------------------------------------------------

test('REVIEW-7 duplicate watcher IDs are quarantined: first valid occurrence wins, zero writes while latched', async (t) => {
  const store = watcherStore({
    items: [
      null,                                             // malformed (REVIEW-5)
      storedWatcher({ id: 'watch_1', tab_id: 1 }),     // first valid occurrence wins
      storedWatcher({ id: 'watch_1', tab_id: 9 }),     // duplicate -> quarantined
      storedWatcher({ id: 'watch_2', tab_id: 2 }),     // valid unique
    ],
  });
  const broker = fakeBroker();
  const manager = createWatcherManager({ broker, watchers: store });
  t.after(() => manager.dispose());
  await manager.ready;

  // Combined invalid/duplicate count: 1 malformed + 1 duplicate.
  const health = await manager.health();
  assert.equal(health.ok, false);
  assert.equal(health.quarantined_records, 2);
  assert.equal(health.recovery_required, true);
  assert.equal(health.restart_required, true);
  assert.equal(health.restore_error.code, 'STATE_QUARANTINED_RECORDS');
  assert.doesNotMatch(JSON.stringify(health), /\/home\/ben|SECRET-KEY-MATERIAL/);

  // Only valid unique watchers are restored, read-only and stopped; the FIRST
  // occurrence wins (tab_id 1), not the old last-wins overwrite (tab_id 9).
  const listed = await manager.list();
  assert.deepEqual(listed.map((w) => w.watcher_id).sort(), ['watch_1', 'watch_2']);
  assert.equal(listed.find((w) => w.watcher_id === 'watch_1').tab_id, 1, 'first occurrence wins, not last-wins');
  assert.ok(listed.every((w) => w.status === 'stopped'));

  // Zero writes while latched; every raw record (duplicates included) retained.
  assert.equal(store.writes, 0, 'a quarantined restore must not rewrite the store');
  assert.equal(store.items.length, 4, 'all raw records retained, duplicates included');

  // Mutations blocked; cleanup paths still finalize without writes.
  await assert.rejects(
    () => manager.start(pollingOptions({ tab_id: 3 })),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED',
  );
  const stopped = await manager.stop('watch_1');
  assert.equal(stopped.status, 'stopped');
  assert.equal(store.writes, 0, 'cleanup must not write while quarantined');
  assert.equal(broker.count('browser.snapshot'), 0, 'no polling may start while quarantined');
});

test('REVIEW-7 duplicate-ID quarantine preserves raw bytes and blocks mutations on a real store', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-review7-watch-duplicates-' });
  const store = await openStore(t, iso);
  await store.watchers.write([
    storedWatcher({ id: 'watch_1', tab_id: 1 }),
    storedWatcher({ id: 'watch_1', tab_id: 9 }),
    storedWatcher({ id: 'watch_2', tab_id: 2 }),
  ]);
  const filePath = path.join(iso.stateDir, 'watchers.json');
  const before = await readFile(filePath, 'utf8');

  const broker = fakeBroker();
  const manager = createWatcherManager({ broker, watchers: store.watchers });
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
  assert.equal(listed.find((w) => w.watcher_id === 'watch_1').tab_id, 1, 'first occurrence restored, duplicate quarantined');
  assert.ok(listed.every((w) => w.status === 'stopped'));

  await assert.rejects(
    () => manager.start(pollingOptions({ tab_id: 3 })),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED',
  );

  // No restore rewrite: raw bytes preserved byte-for-byte and every raw record
  // (including the duplicate) is still in the store.
  assert.equal(await readFile(filePath, 'utf8'), before);
  assert.equal((await store.watchers.read()).length, 3);
  assert.equal(broker.count('browser.snapshot'), 0, 'no polling may start while quarantined');
});

// ---------------------------------------------------------------------------
// REVIEW-8: duplicate recording IDs are quarantined invalid records too (same
// class as the watcher REVIEW-7 fix). The first valid occurrence wins; later
// duplicates would overwrite it last-wins in the recordings map and be silently
// discarded on the next rewrite. Raw bytes are preserved with zero restore
// writes, valid unique recordings remain read-only, the invalid/duplicate count
// is exposed via health.quarantined_records, and mutations fail with
// STATE_RECOVERY_REQUIRED until confirmed recovery plus restart.
// ---------------------------------------------------------------------------

test('REVIEW-8 duplicate recording IDs are quarantined: first valid occurrence wins, zero writes while latched', async (t) => {
  const store = {
    items: [
      null,                                                      // malformed (REVIEW-1)
      validRecording({ id: 'rec_1', tab_id: 1, name: 'first' }),  // first valid occurrence wins
      validRecording({ id: 'rec_1', tab_id: 9, name: 'second' }), // duplicate -> quarantined
      validRecording({ id: 'rec_2', tab_id: 2, name: 'unique' }), // valid unique
    ],
    reads: 0,
    writes: 0,
    async read() {
      store.reads += 1;
      return store.items;
    },
    async write(items) {
      store.writes += 1;
      store.items = items;
      return items;
    },
  };
  const recorder = createRecorder({ recordings: store });
  t.after(() => recorder.dispose());
  await recorder.ready;

  // Combined invalid/duplicate count: 1 malformed + 1 duplicate.
  const health = await recorder.health();
  assert.equal(health.ok, false);
  assert.equal(health.quarantined_records, 2);
  assert.equal(health.recovery_required, true);
  assert.equal(health.restart_required, true);
  assert.equal(health.restore_error.code, 'STATE_QUARANTINED_RECORDS');
  assert.doesNotMatch(JSON.stringify(health), /\/home\/ben|SECRET-KEY-MATERIAL/);

  // Only valid unique recordings are restored, read-only; the FIRST occurrence
  // wins (name 'first', tab_id 1), not the old last-wins overwrite ('second').
  const listed = await recorder.list();
  assert.deepEqual(listed.map((r) => r.recording_id).sort(), ['rec_1', 'rec_2']);
  const first = listed.find((r) => r.recording_id === 'rec_1');
  assert.equal(first.name, 'first', 'first occurrence wins, not last-wins');
  assert.equal(first.tab_id, 1);
  assert.ok(listed.every((r) => r.status === 'stopped'));
  assert.equal((await recorder.status({ recording_id: 'rec_1' })).name, 'first');
  assert.equal((await recorder.get('rec_1')).name, 'first');

  // Zero writes while latched; every raw record (duplicates included) retained.
  assert.equal(store.writes, 0, 'a quarantined restore must not rewrite the store');
  assert.equal(store.items.length, 4, 'all raw records retained, duplicates included');

  // Mutations fail with STATE_RECOVERY_REQUIRED while quarantined.
  for (const mutate of [
    () => recorder.start({ tab_id: 3 }),
    () => recorder.stop({ recording_id: 'rec_1' }),
    () => recorder.remove({ recording_id: 'rec_1' }),
    () => recorder.record({ tab_id: 1, action: 'browser_click', params: { ref: 'e1' } }),
  ]) {
    await assert.rejects(mutate, (error) => error.code === 'STATE_RECOVERY_REQUIRED');
  }
  assert.equal(store.writes, 0, 'blocked mutations must not write to the store');
});

test('REVIEW-8 duplicate-ID quarantine preserves raw bytes and blocks mutations on a real store', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-review8-rec-duplicates-' });
  const store = await openStore(t, iso);
  await store.recordings.write([
    validRecording({ id: 'rec_1', tab_id: 1, name: 'first' }),
    validRecording({ id: 'rec_1', tab_id: 9, name: 'second' }),
    validRecording({ id: 'rec_2', tab_id: 2, name: 'unique' }),
  ]);
  const filePath = path.join(iso.stateDir, 'recordings.json');
  const before = await readFile(filePath, 'utf8');

  const recorder = createRecorder({ recordings: store.recordings });
  t.after(() => recorder.dispose());
  await recorder.ready;

  const health = await recorder.health();
  assert.equal(health.ok, false);
  assert.equal(health.quarantined_records, 1, 'the duplicate is counted as an invalid record');
  assert.equal(health.recovery_required, true);
  assert.equal(health.restart_required, true);
  assert.equal(health.restore_error.code, 'STATE_QUARANTINED_RECORDS');

  const listed = await recorder.list();
  assert.equal(listed.length, 2, 'only valid unique recordings are restored');
  assert.equal(listed.find((r) => r.recording_id === 'rec_1').name, 'first', 'first occurrence restored, duplicate quarantined');
  assert.ok(listed.every((r) => r.status === 'stopped'));

  await assert.rejects(
    () => recorder.start({ tab_id: 3 }),
    (error) => error.code === 'STATE_RECOVERY_REQUIRED',
  );

  // No restore rewrite: raw bytes preserved byte-for-byte and every raw record
  // (including the duplicate) is still in the store.
  assert.equal(await readFile(filePath, 'utf8'), before);
  assert.equal((await store.recordings.read()).length, 3);
});
