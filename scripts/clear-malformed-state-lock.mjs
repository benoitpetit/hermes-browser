#!/usr/bin/env node
// Explicit migration helper for LEGACY malformed/zero-byte state.lock files
// (REL-10-LOCK-LEGACY-01). New locks are published atomically and never look
// like this; an old malformed lock is left untouched by the store because its
// ownership cannot be proven. This operator-invoked helper preserves the exact
// original bytes in a private 0600 backup and removes only the exact lock path
// after explicit --confirm. Well-formed locks (live or stale) are refused:
// normal store open handles live-owner errors and stale reclamation itself.

import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, open, unlink } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveStateDir } from '../src/state-store.mjs';

const LOCK_FILENAME = 'state.lock';
const MAX_MALFORMED_LOCK_BYTES = 65536;

const usage = [
  'Usage: node scripts/clear-malformed-state-lock.mjs --confirm [--state-dir <dir>]',
  '',
  'Clears a legacy zero-byte or malformed state.lock left by an older build',
  'after you have confirmed that no live Hermes/MCP/browser store owner exists.',
  'Well-formed locks (live or stale) are refused; stop the owner normally or',
  'open the store once to reclaim a stale lock. The original malformed bytes',
  'are preserved in a private 0600 backup in the state directory.',
].join('\n');

const sameIdentity = (left, right) => {
  if (!left || !right) return false;
  if (left.dev === undefined || left.ino === undefined
    || right.dev === undefined || right.ino === undefined) return false;
  if ((Number(left.dev) === 0 && Number(left.ino) === 0)
    || (Number(right.dev) === 0 && Number(right.ino) === 0)) return false;
  return String(left.dev) === String(right.dev) && String(left.ino) === String(right.ino);
};

const processIsAlive = (pid) => {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
};

const looksLikeValidLockMetadata = (raw) => {
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const ownerToken = value.ownerToken ?? value.token;
    if (!Number.isInteger(value.pid) || value.pid <= 0) return null;
    if (typeof ownerToken !== 'string' || ownerToken.length < 1 || ownerToken.length > 128) return null;
    if (typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt))) return null;
    return { pid: value.pid };
  } catch {
    return null;
  }
};

export async function clearMalformedStateLock({
  stateDir = undefined,
  env = process.env,
  homeDirectory = undefined,
  confirm = false,
  platform = process.platform,
  lstatImpl = lstat,
  openImpl = open,
  unlinkImpl = unlink,
  chmodImpl = chmod,
  randomHex = () => randomBytes(8).toString('hex'),
} = {}) {
  if (platform === 'win32') return { ok: false, cleared: false, reason: 'unsupported-platform' };
  const dir = resolveStateDir({ env, homeDirectory, stateDir });
  if (confirm !== true) return { ok: false, cleared: false, reason: 'confirmation-required' };

  let dirInfo;
  try {
    dirInfo = await lstatImpl(dir);
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, cleared: false, reason: 'state-directory-missing' };
    return { ok: false, cleared: false, reason: 'state-directory-unreadable' };
  }
  if (!dirInfo || dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    return { ok: false, cleared: false, reason: 'state-directory-unsafe' };
  }

  const lockFile = path.join(dir, LOCK_FILENAME);
  let lockInfo;
  try {
    lockInfo = await lstatImpl(lockFile);
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, cleared: false, reason: 'lock-missing' };
    return { ok: false, cleared: false, reason: 'lock-unreadable' };
  }
  if (!lockInfo || lockInfo.isSymbolicLink() || !lockInfo.isFile()) {
    return { ok: false, cleared: false, reason: 'lock-not-regular-file' };
  }
  if (typeof lockInfo.size === 'number' && lockInfo.size > MAX_MALFORMED_LOCK_BYTES) {
    return { ok: false, cleared: false, reason: 'lock-too-large' };
  }

  let handle = null;
  let bytes;
  let openedInfo;
  try {
    handle = await openImpl(lockFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    openedInfo = await handle.stat();
    if (!openedInfo || !openedInfo.isFile() || !sameIdentity(lockInfo, openedInfo)) {
      return { ok: false, cleared: false, reason: 'lock-identity-changed' };
    }
    if (typeof openedInfo.size === 'number' && openedInfo.size > MAX_MALFORMED_LOCK_BYTES) {
      return { ok: false, cleared: false, reason: 'lock-too-large' };
    }
    bytes = await handle.readFile();
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, cleared: false, reason: 'lock-missing' };
    return { ok: false, cleared: false, reason: 'lock-unreadable' };
  } finally {
    if (handle) {
      try { await handle.close(); } catch { /* Best-effort close. */ }
    }
  }

  const metadata = looksLikeValidLockMetadata(bytes.toString('utf8'));
  if (metadata) {
    return {
      ok: false,
      cleared: false,
      reason: 'lock-metadata-valid',
      live: processIsAlive(metadata.pid),
    };
  }

  const backupFile = path.join(dir, `${LOCK_FILENAME}.malformed-${randomHex()}.bak`);
  let backupHandle = null;
  try {
    backupHandle = await openImpl(backupFile, 'wx', 0o600);
    await backupHandle.writeFile(bytes);
    await backupHandle.chmod?.(0o600);
    await backupHandle.close();
    backupHandle = null;
    await chmodImpl(backupFile, 0o600);
  } catch {
    if (backupHandle) {
      try { await backupHandle.close(); } catch { /* Best-effort close. */ }
    }
    try { await unlinkImpl(backupFile); } catch { /* Best-effort debris cleanup. */ }
    return { ok: false, cleared: false, reason: 'backup-failed' };
  }

  let currentInfo;
  try {
    currentInfo = await lstatImpl(lockFile);
  } catch {
    currentInfo = null;
  }
  if (!currentInfo || !sameIdentity(openedInfo, currentInfo)) {
    try { await unlinkImpl(backupFile); } catch { /* Preserve the refusal outcome. */ }
    return { ok: false, cleared: false, reason: 'lock-identity-changed' };
  }

  try {
    await unlinkImpl(lockFile);
  } catch {
    try { await unlinkImpl(backupFile); } catch { /* Best-effort restore of untouched state. */ }
    return { ok: false, cleared: false, reason: 'lock-unlink-failed' };
  }
  return { ok: true, cleared: true, reason: 'cleared', backup: path.basename(backupFile) };
}

function parseArgs(argv) {
  let confirm = false;
  let stateDir;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--confirm') confirm = true;
    else if (arg === '--state-dir') {
      stateDir = argv[index + 1];
      index += 1;
      if (!stateDir) throw new Error('--state-dir requires a directory argument');
    } else if (arg === '--help' || arg === '-h') return { help: true };
    else throw new Error(`unknown option: ${arg}`);
  }
  return { confirm, stateDir };
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    console.error('');
    console.error(usage);
    return 2;
  }
  if (parsed.help) {
    console.log(usage);
    return 0;
  }
  const result = await clearMalformedStateLock({ stateDir: parsed.stateDir, confirm: parsed.confirm });
  if (result.ok && result.cleared) {
    console.log(`Malformed state lock cleared; original bytes preserved in private backup ${result.backup}.`);
    return 0;
  }
  if (result.ok) {
    console.log('No malformed state.lock was found; nothing was changed.');
    return 0;
  }
  if (result.reason === 'confirmation-required') {
    console.error('Refusing to clear a malformed state.lock without --confirm; confirm no live owner exists first.');
    return 2;
  }
  if (result.reason === 'lock-metadata-valid') {
    console.error('Refusing: state.lock has well-formed metadata. Stop the live owner normally, or open the store once to reclaim a stale lock.');
    return 1;
  }
  console.error(`Refusing to clear state.lock (${result.reason}). No malformed lock bytes were removed.`);
  return 1;
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) {
  main().then((code) => { process.exitCode = code; }).catch(() => {
    console.error('Refusing to clear state.lock; the migration helper failed closed.');
    process.exitCode = 1;
  });
}

export { usage as CLEAR_MALFORMED_LOCK_USAGE };
