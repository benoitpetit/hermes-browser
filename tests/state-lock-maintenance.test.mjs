import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { lstat, stat, symlink } from 'node:fs/promises';
import path from 'node:path';
import { clearMalformedStateLock } from '../scripts/clear-malformed-state-lock.mjs';
import { registerIsolation } from './test-isolation.mjs';

const LOCK = 'state.lock';

function stateDirFor(t) {
  const iso = registerIsolation(t, { prefix: 'hermes-state-lock-maint-' });
  const stateDir = path.join(iso.root, 'state');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  return { iso, stateDir };
}

test('LOCK-LEGACY helper refuses without explicit confirmation and leaves bytes untouched', async (t) => {
  const { stateDir } = stateDirFor(t);
  const lockFile = path.join(stateDir, LOCK);
  writeFileSync(lockFile, '', { mode: 0o600 });
  const result = await clearMalformedStateLock({ stateDir });
  assert.deepEqual(result, { ok: false, cleared: false, reason: 'confirmation-required' });
  assert.equal(existsSync(lockFile), true);
});

test('LOCK-LEGACY helper clears a malformed lock into a private 0600 backup', async (t) => {
  const { stateDir } = stateDirFor(t);
  const lockFile = path.join(stateDir, LOCK);
  const malformed = '{"pid":17,"ownerToken":';
  writeFileSync(lockFile, malformed, { mode: 0o600 });

  const result = await clearMalformedStateLock({ stateDir, confirm: true, randomHex: () => 'abcd1234' });
  assert.equal(result.ok, true);
  assert.equal(result.cleared, true);
  assert.equal(result.reason, 'cleared');
  assert.equal(result.backup, `${LOCK}.malformed-abcd1234.bak`);
  assert.equal(existsSync(lockFile), false);
  const backupPath = path.join(stateDir, result.backup);
  assert.equal(readFileSync(backupPath, 'utf8'), malformed, 'original malformed bytes must be preserved');
  assert.equal((await stat(backupPath)).mode & 0o777, 0o600);
});

test('LOCK-LEGACY helper clears a legacy zero-byte lock', async (t) => {
  const { stateDir } = stateDirFor(t);
  const lockFile = path.join(stateDir, LOCK);
  writeFileSync(lockFile, '', { mode: 0o600 });
  const result = await clearMalformedStateLock({ stateDir, confirm: true });
  assert.equal(result.cleared, true);
  assert.equal(existsSync(lockFile), false);
  const backups = readdirSync(stateDir).filter((name) => name.startsWith(`${LOCK}.malformed-`));
  assert.equal(backups.length, 1);
  assert.equal(readFileSync(path.join(stateDir, backups[0]), 'utf8'), '');
});

test('LOCK-LEGACY helper refuses a valid live or stale lock metadata without changing it', async (t) => {
  const { stateDir } = stateDirFor(t);
  const lockFile = path.join(stateDir, LOCK);
  const token = 'a'.repeat(32);
  const live = JSON.stringify({ pid: process.pid, ownerToken: token, createdAt: new Date().toISOString() });
  writeFileSync(lockFile, live, { mode: 0o600 });

  const liveResult = await clearMalformedStateLock({ stateDir, confirm: true });
  assert.deepEqual(liveResult, { ok: false, cleared: false, reason: 'lock-metadata-valid', live: true });
  assert.equal(readFileSync(lockFile, 'utf8'), live);

  const stale = JSON.stringify({ pid: 99999999, ownerToken: token, createdAt: new Date().toISOString() });
  writeFileSync(lockFile, stale, { mode: 0o600 });
  const staleResult = await clearMalformedStateLock({ stateDir, confirm: true });
  assert.equal(staleResult.ok, false);
  assert.equal(staleResult.reason, 'lock-metadata-valid');
  assert.equal(readFileSync(lockFile, 'utf8'), stale);
});

test('LOCK-LEGACY helper refuses symlink locks and missing locks safely', async (t) => {
  const { iso, stateDir } = stateDirFor(t);
  const target = path.join(iso.root, 'target.txt');
  writeFileSync(target, 'preserve-target');
  const lockFile = path.join(stateDir, LOCK);
  await symlink(target, lockFile);

  const linkResult = await clearMalformedStateLock({ stateDir, confirm: true });
  assert.equal(linkResult.ok, false);
  assert.equal(linkResult.reason, 'lock-not-regular-file');
  assert.equal(readFileSync(target, 'utf8'), 'preserve-target');

  await lstat(target);
  const missingResult = await clearMalformedStateLock({ stateDir: path.join(iso.root, 'missing'), confirm: true });
  assert.equal(missingResult.ok, true);
  assert.equal(missingResult.reason, 'state-directory-missing');
  await lstat(target);
});
