import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCipheriv } from 'node:crypto';
import { createStateStore, resolveStateDir } from '../src/state-store.mjs';
// Namespace alias so the REVIEW-6 tests fail cleanly per-test (instead of a
// module-load error) while the exported helper does not exist yet (RED phase).
import * as stateStoreModule from '../src/state-store.mjs';
import { testPosix } from './platform-boundary.mjs';

const TEST_KEY = Buffer.alloc(32, 0x42);
const OTHER_KEY = Buffer.alloc(32, 0x24);

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'hermes-state-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return {
    dir,
    mode: (target) => statSync(target).mode & 0o777,
  };
}

function envFor(key) {
  return { HERMES_BROWSER_STATE_KEY: key.toString('base64') };
}

function track(t, store) {
  t.after(async () => { await store.close?.(); });
  return store;
}

async function open(t, options) {
  const store = track(t, createStateStore(options));
  await store.ready;
  return store;
}

async function storeWithKey(t, dir, key = TEST_KEY) {
  return open(t, { dir, env: envFor(key) });
}

async function captureError(fn) {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  assert.fail('Expected the operation to throw');
}

async function assertErrorCode(fn, code) {
  const error = await captureError(fn);
  assert.equal(error.code, code);
  return error;
}

function encryptedFixture(name, plaintext, key = TEST_KEY) {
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

async function assertUnchangedWithoutBackup(dir, name, expected) {
  assert.equal(await readFile(path.join(dir, `${name}.json`), 'utf8'), expected);
  const entries = await readdir(dir);
  assert.equal(entries.some((entry) => entry.includes('.corrupt-')), false, 'a read must not quarantine or rename state');
}

test('state store encrypts files and restarts with the same key', async (t) => {
  const { dir } = await fixture(t);
  const store = await open(t, { dir, env: {} });
  const secret = 'top-secret-value';
  await store.jobs.write([{ id: 'sched_1', name: 'job', secret }]);

  const stateFile = path.join(dir, 'jobs.json');
  const raw = await readFile(stateFile, 'utf8');
  assert.doesNotMatch(raw, new RegExp(secret));
  assert.deepEqual(await store.jobs.read(), [{ id: 'sched_1', name: 'job', secret }]);

  const restarted = await open(t, { dir, env: {} });
  assert.deepEqual(await restarted.jobs.read(), [{ id: 'sched_1', name: 'job', secret }]);
});

testPosix('state store enforces private directory, key, and collection modes', async (t) => {
  const { dir, mode } = await fixture(t);
  const store = await open(t, { dir, env: {} });
  await store.jobs.write([{ id: 'sched_1' }]);
  assert.equal(mode(dir), 0o700);
  assert.equal(mode(path.join(dir, 'state.key')), 0o600);
  assert.equal(mode(path.join(dir, 'jobs.json')), 0o600);
});

test('state store supports update, clear, and multiple collections', async (t) => {
  const { dir } = await fixture(t);
  const store = await storeWithKey(t, dir);
  await store.jobs.write([{ id: 'sched_1' }, { id: 'sched_2' }]);
  const updated = await store.jobs.update((items) => items.map((item) => (item.id === 'sched_1' ? { ...item, status: 'running' } : item)));
  assert.deepEqual(updated, [{ id: 'sched_1', status: 'running' }, { id: 'sched_2' }]);
  await store.recordings.write([{ id: 'rec_1' }]);
  await store.watchers.write([{ id: 'watch_1' }]);
  assert.equal((await store.recordings.read()).length, 1);
  assert.equal((await store.watchers.read()).length, 1);
  await store.jobs.clear();
  assert.deepEqual(await store.jobs.read(), []);
});

testPosix('state store enforces private permissions on overwrite', async (t) => {
  const { dir, mode } = await fixture(t);
  const store = await open(t, { dir, env: {} });
  await store.jobs.write([{ id: 'sched_1' }]);
  const stateFile = path.join(dir, 'jobs.json');
  const keyFile = path.join(dir, 'state.key');
  await chmod(dir, 0o755);
  await chmod(keyFile, 0o644);
  await chmod(stateFile, 0o644);

  const reopened = await open(t, { dir, env: {} });
  await reopened.jobs.write([{ id: 'sched_2' }]);
  assert.equal(mode(dir), 0o700);
  assert.equal(mode(keyFile), 0o600);
  assert.equal(mode(stateFile), 0o600);
  assert.deepEqual(await reopened.jobs.read(), [{ id: 'sched_2' }]);
});

test('wrong keys fail closed with STATE_DECRYPT_FAILED and preserve the original file', async (t) => {
  const { dir } = await fixture(t);
  const store = await storeWithKey(t, dir);
  await store.recordings.write([{ id: 'rec_1', secret: 'encrypted-recording' }]);
  const stateFile = path.join(dir, 'recordings.json');
  const before = await readFile(stateFile, 'utf8');

  const wrong = await storeWithKey(t, dir, OTHER_KEY);
  const error = await assertErrorCode(() => wrong.recordings.read(), 'STATE_DECRYPT_FAILED');
  assert.match(error.message, /decrypt|authenticate|key/i);
  await assertUnchangedWithoutBackup(dir, 'recordings', before);

  const health = await wrong.health();
  assert.equal(health.status, 'degraded');
  assert.equal(health.corruptions.length, 1);
  assert.equal(health.corruptions[0].code, 'STATE_DECRYPT_FAILED');
  const serialized = JSON.stringify(health);
  assert.doesNotMatch(serialized, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(serialized, new RegExp(TEST_KEY.toString('base64')));
  assert.doesNotMatch(serialized, new RegExp(OTHER_KEY.toString('base64')));
  assert.doesNotMatch(serialized, /encrypted-recording/);
});

test('a tampered authentication tag fails closed without replacing ciphertext', async (t) => {
  const { dir } = await fixture(t);
  const store = await storeWithKey(t, dir);
  await store.jobs.write([{ id: 'sched_1', secret: 'authenticated' }]);
  const stateFile = path.join(dir, 'jobs.json');
  const envelope = JSON.parse(await readFile(stateFile, 'utf8'));
  const tag = Buffer.from(envelope.tag, 'base64');
  tag[0] ^= 0x01;
  envelope.tag = tag.toString('base64');
  const tampered = JSON.stringify(envelope);
  await writeFile(stateFile, tampered, { mode: 0o600 });

  await assertErrorCode(() => store.jobs.read(), 'STATE_DECRYPT_FAILED');
  await assertUnchangedWithoutBackup(dir, 'jobs', tampered);
});

test('malformed JSON has a distinct typed error and is not returned as an empty collection', async (t) => {
  const { dir } = await fixture(t);
  const store = await storeWithKey(t, dir);
  const stateFile = path.join(dir, 'jobs.json');
  const malformed = '{not json';
  await writeFile(stateFile, malformed, { mode: 0o600 });

  await assertErrorCode(() => store.jobs.read(), 'STATE_MALFORMED_JSON');
  await assertUnchangedWithoutBackup(dir, 'jobs', malformed);
});

test('authenticated malformed plaintext is distinguished from decryption failure', async (t) => {
  const { dir } = await fixture(t);
  const store = await storeWithKey(t, dir);
  const stateFile = path.join(dir, 'jobs.json');
  const malformed = encryptedFixture('jobs', '{not json');
  await writeFile(stateFile, malformed, { mode: 0o600 });

  await assertErrorCode(() => store.jobs.read(), 'STATE_MALFORMED_JSON');
  await assertUnchangedWithoutBackup(dir, 'jobs', malformed);
});

// REVIEW-3 migration: envelope version 2 is now a SUPPORTED version (bound
// envelopes), so the unsupported-version fixture uses a genuinely
// unsupported version instead of 2.
test('unsupported versions have a distinct typed error and preserve the file', async (t) => {
  const { dir } = await fixture(t);
  const store = await storeWithKey(t, dir);
  const stateFile = path.join(dir, 'jobs.json');
  const unsupported = JSON.stringify({ version: 99, collection: 'jobs' });
  await writeFile(stateFile, unsupported, { mode: 0o600 });

  const error = await assertErrorCode(() => store.jobs.read(), 'STATE_UNSUPPORTED_VERSION');
  assert.match(error.message, /unsupported state version 99/i);
  await assertUnchangedWithoutBackup(dir, 'jobs', unsupported);
});

test('non-array plaintext has a distinct typed error and is never converted to []', async (t) => {
  const { dir } = await fixture(t);
  const store = await storeWithKey(t, dir);
  const stateFile = path.join(dir, 'jobs.json');
  const nonArray = encryptedFixture('jobs', JSON.stringify({ id: 'sched_1' }));
  await writeFile(stateFile, nonArray, { mode: 0o600 });

  await assertErrorCode(() => store.jobs.read(), 'STATE_NON_ARRAY_PLAINTEXT');
  await assertUnchangedWithoutBackup(dir, 'jobs', nonArray);
});

test('corrupt state requires confirmed explicit recovery before replacement or clearing', async (t) => {
  const { dir } = await fixture(t);
  const store = await open(t, { dir, env: {} });
  await store.jobs.write([{ id: 'sched_1', secret: 'do-not-silently-discard' }]);
  const stateFile = path.join(dir, 'jobs.json');
  const corrupt = '{not json';
  await writeFile(stateFile, corrupt, { mode: 0o600 });

  await assertErrorCode(() => store.jobs.read(), 'STATE_MALFORMED_JSON');
  await assertErrorCode(() => store.jobs.write([{ id: 'replacement' }]), 'STATE_RECOVERY_REQUIRED');
  await assertErrorCode(() => store.jobs.clear(), 'STATE_RECOVERY_REQUIRED');
  await assertErrorCode(() => store.recover('jobs'), 'STATE_RECOVERY_CONFIRMATION_REQUIRED');
  await assertErrorCode(() => store.recover('jobs', { acceptDataLoss: false }), 'STATE_RECOVERY_CONFIRMATION_REQUIRED');
  await assertUnchangedWithoutBackup(dir, 'jobs', corrupt);

  const health = await store.health();
  assert.equal(health.status, 'degraded');
  assert.equal(health.corruptions[0].collection, 'jobs');
  assert.equal(health.corruptions[0].recoveryRequired, true);
  assert.doesNotMatch(JSON.stringify(health), new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  await store.recover('jobs', { acceptDataLoss: true });
  assert.deepEqual(await store.jobs.read(), []);

  const backups = (await readdir(dir)).filter((entry) => entry.includes('.corrupt-'));
  assert.equal(backups.length, 1, 'explicit recovery should retain the original bytes');
  const backupFile = path.join(dir, backups[0]);
  assert.equal(await readFile(backupFile, 'utf8'), corrupt);
  assert.equal((await store.health()).status, 'ok');
});

testPosix('state recovery preserves private modes on collection, key, directory, and backup', async (t) => {
  const { dir, mode } = await fixture(t);
  const store = await open(t, { dir, env: {} });
  await store.jobs.write([{ id: 'sched_1' }]);
  const stateFile = path.join(dir, 'jobs.json');
  await writeFile(stateFile, '{not json', { mode: 0o600 });
  await assertErrorCode(() => store.jobs.read(), 'STATE_MALFORMED_JSON');
  await store.recover('jobs', { acceptDataLoss: true });
  const backups = (await readdir(dir)).filter((entry) => entry.includes('.corrupt-'));
  assert.equal(backups.length, 1);
  assert.equal(mode(dir), 0o700);
  assert.equal(mode(stateFile), 0o600);
  assert.equal(mode(path.join(dir, 'state.key')), 0o600);
  assert.equal(mode(path.join(dir, backups[0])), 0o600);
});

test('recovery also works when the first operation after restart is recover', async (t) => {
  const { dir } = await fixture(t);
  const store = await storeWithKey(t, dir);
  await store.watchers.write([{ id: 'watch_1' }]);
  const stateFile = path.join(dir, 'watchers.json');
  const corrupt = encryptedFixture('watchers', JSON.stringify({ not: 'an array' }));
  await writeFile(stateFile, corrupt, { mode: 0o600 });

  const restarted = await storeWithKey(t, dir);
  await restarted.recover('watchers', { acceptDataLoss: true });
  assert.deepEqual(await restarted.watchers.read(), []);
});

test('resolveStateDir honors the explicit directory and env override', () => {
  assert.equal(resolveStateDir({ env: {}, homeDirectory: '/home/user' }), '/home/user/.hermes/hermes-browser/state');
  assert.equal(resolveStateDir({ env: { HERMES_BROWSER_STATE_DIR: '/tmp/hermes-state' }, homeDirectory: '/home/user' }), '/tmp/hermes-state');
  assert.equal(resolveStateDir({ stateDir: '/tmp/custom-state', env: {}, homeDirectory: '/home/user' }), '/tmp/custom-state');
});

// REVIEW-6a: transient I/O errors must only surface strictly validated
// machine-readable errno codes in messages/metadata — never arbitrary raw
// error text, paths, or injected strings.
test('transient I/O errors only surface strictly validated machine-readable errno codes', () => {
  const sanitize = stateStoreModule.sanitizeErrnoCode;
  assert.equal(typeof sanitize, 'function', 'sanitizeErrnoCode must be exported for deterministic validation tests');

  for (const code of ['EACCES', 'EMFILE', 'EIO', 'ENOSPC', 'ENOENT', 'EEXIST', 'ENAMETOOLONG', 'EPERM', 'EROFS']) {
    assert.equal(sanitize(code), code, `${code} is a canonical errno and must surface`);
  }
  for (const value of [
    'eacces',                  // lowercase is not a canonical errno shape
    'E',                       // too short
    'EACCES; rm -rf /',        // injected shell text
    '/home/ben/.hermes/state', // an absolute path
    '../../etc/passwd',        // a relative path
    'SECRET-KEY-MATERIAL',     // arbitrary raw text
    'EACCES\ninjected',        // embedded newline
    'EACCES\n',                // trailing newline
    ' EACCES',                 // leading space
    'EACCES ',                 // trailing space
    'E'.repeat(64),            // over-long
    '', null, undefined, 42, {}, ['EACCES'],
  ]) {
    assert.equal(sanitize(value), null, `${JSON.stringify(value)} must never surface in messages or metadata`);
  }
});

testPosix('real EACCES flows through validated errno metadata and heals without recovery', async (t) => {
  const { dir } = await fixture(t);
  const store = await storeWithKey(t, dir);
  await store.jobs.write([{ id: 'sched_1' }]);
  const stateFile = path.join(dir, 'jobs.json');
  await chmod(stateFile, 0o000);
  t.after(() => chmod(stateFile, 0o600).catch(() => {}));

  const error = await captureError(() => store.jobs.read());
  assert.equal(error.code, 'STATE_READ_FAILED');
  assert.equal(error.transient, true);
  assert.equal(error.recoveryRequired, false);
  assert.equal(error.causeCode, 'EACCES');
  assert.match(error.message, /EACCES/);
  assert.doesNotMatch(error.message, /\/home\/ben|SECRET/);

  await chmod(stateFile, 0o600);
  assert.deepEqual(await store.jobs.read(), [{ id: 'sched_1' }], 'healing still permits reads');
});

// REVIEW-6b: health.legacy_collections must not remain stale after a
// collection file is deleted — ENOENT clears the legacy marker.
test('legacy collection markers are cleared when the collection file is deleted', async (t) => {
  const { dir } = await fixture(t);
  const store = await storeWithKey(t, dir);
  const stateFile = path.join(dir, 'jobs.json');
  const legacy = encryptedFixture('jobs', JSON.stringify([{ id: 'sched_legacy' }]));
  await writeFile(stateFile, legacy, { mode: 0o600 });

  assert.deepEqual(await store.jobs.read(), [{ id: 'sched_legacy' }]);
  let health = await store.health();
  assert.deepEqual(health.legacy_collections, ['jobs'], 'the v1 envelope marks the collection as legacy');

  await rm(stateFile);
  assert.deepEqual(await store.jobs.read(), [], 'a deleted collection reads as empty');
  health = await store.health();
  assert.deepEqual(health.legacy_collections, [], 'ENOENT must clear the stale legacy marker');

  // Recreating the collection as a bound v2 envelope keeps it non-legacy.
  await store.jobs.write([{ id: 'sched_2' }]);
  health = await store.health();
  assert.deepEqual(health.legacy_collections, []);
  assert.deepEqual(await store.jobs.read(), [{ id: 'sched_2' }]);
});
