import { randomBytes } from 'node:crypto';
import { readFileSync, unlinkSync } from 'node:fs';
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { artifactHandshake } from './artifact-version.mjs';
import { applyWindowsAcl, verifyWindowsAcl, windowsAclOptions } from './windows-acl.mjs';

// REVIEW-3: envelope versions. v1 is the legacy unbound format (decrypt-only,
// migrates to v2 on the next write); v2 binds ciphertext to its collection
// with AES-GCM AAD. New writes are always v2.
const LEGACY_ENVELOPE_VERSION = 1;
const ENVELOPE_VERSION = 2;
const ALGORITHM = 'aes-256-gcm';
const COLLECTIONS = ['jobs', 'recordings', 'watchers', 'artifacts'];
const LOCK_FILENAME = 'state.lock';

export const STATE_STORE_ERROR_CODES = Object.freeze({
  GENERIC: 'STATE_STORE_ERROR',
  INVALID_COLLECTION: 'STATE_INVALID_COLLECTION',
  INVALID_KEY: 'STATE_KEY_INVALID',
  KEY_UNAVAILABLE: 'STATE_KEY_UNAVAILABLE',
  DIRECTORY_UNAVAILABLE: 'STATE_DIRECTORY_UNAVAILABLE',
  READ_FAILED: 'STATE_READ_FAILED',
  WRITE_FAILED: 'STATE_WRITE_FAILED',
  DECRYPT_FAILED: 'STATE_DECRYPT_FAILED',
  MALFORMED_JSON: 'STATE_MALFORMED_JSON',
  UNSUPPORTED_VERSION: 'STATE_UNSUPPORTED_VERSION',
  NON_ARRAY_PLAINTEXT: 'STATE_NON_ARRAY_PLAINTEXT',
  RECOVERY_REQUIRED: 'STATE_RECOVERY_REQUIRED',
  RECOVERY_CONFIRMATION_REQUIRED: 'STATE_RECOVERY_CONFIRMATION_REQUIRED',
  LOCKED: 'STATE_LOCKED',
  WORKER_UNAVAILABLE: 'STATE_WORKER_UNAVAILABLE',
  WORKER_FAILED: 'STATE_WORKER_FAILED',
  // P7: additive causeCode for an artifact family/version handshake refusal.
  // The surfaced error code stays STATE_WORKER_FAILED so the recorder /
  // scheduler / watcher allowlists are unchanged; the causeCode rides along
  // as safe additive metadata (it matches the strict SCREAMING_SNAKE_CASE
  // shape honored by toolErrorResult).
  WORKER_VERSION_MISMATCH: 'STATE_WORKER_VERSION_MISMATCH',
});

export class StateStoreError extends Error {
  constructor(message, code = STATE_STORE_ERROR_CODES.GENERIC, { collection, recoveryRequired = false, causeCode, transient = false } = {}) {
    super(message);
    this.name = 'StateStoreError';
    this.code = code;
    this.recoveryRequired = recoveryRequired;
    // REVIEW-2: transient marks retryable I/O failures (the bytes could not
    // be read at all) as distinct from proven corruption (the bytes were
    // read but failed validation). Transient failures are never latched as
    // corruption and never prescribe destructive recovery.
    this.transient = transient;
    if (collection !== undefined) this.collection = collection;
    if (causeCode !== undefined) this.causeCode = causeCode;
  }
}

export function resolveStateDir({ env = process.env, homeDirectory = os.homedir(), stateDir } = {}) {
  return path.resolve(stateDir ?? env.HERMES_BROWSER_STATE_DIR ?? path.join(homeDirectory, '.hermes', 'hermes-browser', 'state'));
}

function codedError(code, message, collection, recoveryRequired = false, causeCode, transient = false) {
  return new StateStoreError(message, code, { collection, recoveryRequired, causeCode, transient });
}

function decodeKey(value) {
  try {
    const text = String(value).trim();
    const buffer = /^[0-9a-fA-F]{64}$/.test(text) ? Buffer.from(text, 'hex') : Buffer.from(text, 'base64');
    if (buffer.length !== 32) throw new Error('invalid key length');
    return buffer;
  } catch {
    throw codedError(
      STATE_STORE_ERROR_CODES.INVALID_KEY,
      'HERMES_BROWSER_STATE_KEY must decode to 32 bytes (base64 or hex).',
    );
  }
}

function decodeExplicitKey(value) {
  try {
    if (typeof value === 'string' && Buffer.from(value).length !== 32) return decodeKey(value);
    const buffer = Buffer.from(value);
    if (buffer.length !== 32) throw new Error('invalid key length');
    return buffer;
  } catch (error) {
    if (error instanceof StateStoreError) throw error;
    throw codedError(STATE_STORE_ERROR_CODES.INVALID_KEY, 'State key must be 32 bytes.');
  }
}

function validCollectionName(name) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(name)) {
    throw codedError(STATE_STORE_ERROR_CODES.INVALID_COLLECTION, 'State collection name is invalid.');
  }
  return name;
}

function versionLabel(version) {
  if (typeof version === 'number' && Number.isFinite(version)) return String(version);
  if (typeof version === 'string' && /^[0-9]+$/.test(version)) return version;
  return 'unknown';
}

// Read only the envelope header needed to detect a legacy v1 collection at
// store open. The full file is not loaded here; authenticated decryption and
// atomic v2 re-encryption happen through the normal queue only when this
// restricted POSIX preflight sees version 1. Windows reopen stays governed by
// PRIV-04 and performs no automatic write without native ACL evidence.
async function legacyEnvelopeHeader(filePath, security = {}) {
  if (security.platform === 'win32') return false;
  let handle = null;
  try {
    const info = await lstat(filePath);
    if (!info || info.isSymbolicLink() || !info.isFile()) return false;
    handle = await open(filePath, 'r');
    const buffer = Buffer.alloc(512);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const head = buffer.subarray(0, bytesRead).toString('utf8');
    return /"version"\s*:\s*1(?=\s*[,}])/.test(head);
  } catch {
    return false;
  } finally {
    if (handle) {
      try { await handle.close(); } catch { /* Best-effort descriptor cleanup. */ }
    }
  }
}

function lockedError(message) {
  return codedError(STATE_STORE_ERROR_CODES.LOCKED, message);
}

// REVIEW-6a: strictly validated machine-readable errno for transient I/O
// messages/metadata. Only canonical Node.js errno shapes (E followed by
// uppercase letters/digits/underscores, at most 32 chars total) are surfaced;
// anything else — paths, raw error text, injected strings, embedded
// newlines — is reduced to null so it can never leak into error messages or
// metadata. The full-string comparison rejects trailing newlines that a
// $-anchored regex would otherwise allow.
// Exported so tests can exercise the validation deterministically (same
// testability precedent as createLockFile's injectable io adapter).
const ERRNO_PATTERN = /^E[A-Z0-9_]{1,31}/;
export function sanitizeErrnoCode(value) {
  if (typeof value !== 'string') return null;
  const match = ERRNO_PATTERN.exec(value);
  return match && match[0] === value ? value : null;
}

function workerUnavailableError(collection) {
  return codedError(
    STATE_STORE_ERROR_CODES.WORKER_UNAVAILABLE,
    'The state worker is unavailable; no state was changed.',
    collection,
  );
}

function decryptError(name) {
  return codedError(
    STATE_STORE_ERROR_CODES.DECRYPT_FAILED,
    `State collection "${name}" could not be decrypted or authenticated. The key may be wrong or the ciphertext may be tampered with; explicit recovery is required.`,
    name,
    true,
  );
}

function malformedJsonError(name) {
  return codedError(
    STATE_STORE_ERROR_CODES.MALFORMED_JSON,
    `State collection "${name}" contains malformed JSON. The original file was preserved; explicit recovery is required.`,
    name,
    true,
  );
}

function unsupportedVersionError(name, version) {
  return codedError(
    STATE_STORE_ERROR_CODES.UNSUPPORTED_VERSION,
    `Unsupported state version ${versionLabel(version)} for collection "${name}"; supported versions are ${LEGACY_ENVELOPE_VERSION} (legacy) and ${ENVELOPE_VERSION}. The original file was preserved; explicit recovery is required.`,
    name,
    true,
  );
}

function nonArrayError(name) {
  return codedError(
    STATE_STORE_ERROR_CODES.NON_ARRAY_PLAINTEXT,
    `State collection "${name}" contains non-array plaintext; expected an array. The original file was preserved; explicit recovery is required.`,
    name,
    true,
  );
}

function normalizeLockMetadata(value) {
  const ownerToken = value?.ownerToken ?? value?.token;
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !Number.isInteger(value.pid) || value.pid <= 0
    || typeof ownerToken !== 'string' || ownerToken.length < 1 || ownerToken.length > 128
    || typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt))) {
    throw lockedError('State writer lock metadata is invalid; the lock was left untouched.');
  }
  return { pid: value.pid, ownerToken, createdAt: value.createdAt };
}

function sameLockOwner(left, right) {
  return left.pid === right.pid
    && left.ownerToken === right.ownerToken
    && left.createdAt === right.createdAt;
}

function processIsAlive(pid) {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

async function readLockMetadata(lockFile, security = normalizeSecurity(), evidence = null) {
  let raw;
  try {
    raw = await readPrivateFile(lockFile, security, 'file', evidence, 'utf8');
  } catch (error) {
    if (missingStateFile(error) && error.stateMissingBeforeRead === true) return null;
    throw lockedError(security.platform === 'win32'
      ? 'State writer lock could not be read with private Windows ACL permissions; the lock was left untouched.'
      : 'State writer lock could not be read; the lock was left untouched.');
  }
  try {
    return normalizeLockMetadata(JSON.parse(raw));
  } catch (error) {
    if (error instanceof StateStoreError) throw error;
    throw lockedError('State writer lock metadata is invalid; the lock was left untouched.');
  }
}

async function removeLockIfOwner(lockFile, expected, {
  stale = false,
  security = normalizeSecurity(),
  evidence = null,
} = {}) {
  const current = await readLockMetadata(lockFile, security, evidence);
  if (!current || !sameLockOwner(current, expected)) return false;
  if (stale && processIsAlive(current.pid)) return false;
  try {
    await verifyStateAcl(lockFile, security, 'file', evidence);
    await unlink(lockFile);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw lockedError('State writer lock could not be removed safely; no replacement lock was touched.');
  }
}

const defaultLockFileIo = Object.freeze({ open, chmod, link, unlink, readFile });
const LOCK_ACL_EVIDENCE = new WeakMap();

function normalizeSecurity(security = {}, env = process.env) {
  const value = security ?? {};
  return {
    ...value,
    platform: value.platform ?? process.platform,
    env: value.env ?? env,
    owner: value.owner ?? value.ownerIdentity ?? value.approvedOwner,
    execFile: value.execFile ?? value.execFileImpl,
    spawnSync: value.spawnSync ?? value.spawnSyncImpl,
    lstat: value.lstat ?? lstat,
    stat: value.stat ?? stat,
    readFile: value.readFile ?? readFile,
    chmod: value.chmod ?? chmod,
    open: value.open ?? open,
    link: value.link ?? link,
    unlink: value.unlink ?? unlink,
    rename: value.rename ?? rename,
    workerImpl: value.workerImpl ?? Worker,
  };
}

function sameSecurityPolicy(left, right) {
  const keys = [
    'platform', 'owner', 'execFile', 'spawnSync', 'icaclsPath', 'lstat', 'lstatSync',
    'stat', 'readFile', 'chmod', 'open', 'link', 'unlink', 'rename', 'workerImpl', 'userInfo', 'timeoutMs', 'maxBuffer', 'execFileOptions',
  ];
  if (!keys.every((key) => Object.is(left?.[key], right?.[key]))) return false;
  const aliases = (value) => JSON.stringify(value?.equalOwnerIdentities ?? value?.ownerAliases ?? []);
  if (aliases(left) !== aliases(right)) return false;
  // Owner resolution can depend on these environment values when no explicit
  // owner was supplied. Other environment differences (including state keys)
  // retain the existing shared-writer behavior.
  return ['HERMES_BROWSER_WINDOWS_OWNER', 'USERNAME', 'USERDOMAIN']
    .every((key) => Object.is(left?.env?.[key], right?.env?.[key]));
}

function strictFileIdentity(info) {
  if (!info || info.dev === undefined || info.ino === undefined) return null;
  if (Number(info.dev) === 0 && Number(info.ino) === 0) return null;
  return `${String(info.dev)}:${String(info.ino)}`;
}

function stateWindowsOptions(security, kind) {
  return {
    ...windowsAclOptions(security, security.platform, security.lstat),
    kind,
  };
}

function missingStateFile(error) {
  return error?.code === 'ENOENT'
    || (error?.code === 'WINDOWS_ACL_LSTAT_FAILED' && error?.cause?.code === 'ENOENT');
}

async function assertPosixMode(target, security, expected) {
  const info = await security.stat(target);
  if (typeof info?.mode !== 'number' || (info.mode & 0o777) !== expected) {
    const error = new Error(`The private state path did not retain POSIX mode ${expected.toString(8)}.`);
    error.code = 'EACCES';
    throw error;
  }
  return info;
}

async function verifyStateAcl(target, security, kind, evidence = null) {
  if (security.platform !== 'win32') return null;
  return verifyWindowsAcl(target, {
    ...stateWindowsOptions(security, kind),
    inheritanceEvidence: evidence?.inheritanceEvidence,
  });
}

async function readPrivateFile(target, security, kind, evidence = null, encoding = null) {
  let confirmedPresent = false;
  let readStarted = false;
  try {
    await verifyStateAcl(target, security, kind, evidence);
    if (security.platform === 'win32') confirmedPresent = true;
    const before = security.platform === 'win32'
      ? strictFileIdentity(await security.lstat(target))
      : null;
    if (security.platform === 'win32') {
      if (!before) {
        const error = new Error('The private state file identity could not be verified.');
        error.code = 'WINDOWS_ACL_TARGET_CHANGED';
        throw error;
      }
    }
    readStarted = true;
    const raw = encoding === null
      ? await security.readFile(target)
      : await security.readFile(target, encoding);
    if (security.platform === 'win32') {
      const after = strictFileIdentity(await security.lstat(target));
      if (!after || after !== before) {
        const error = new Error('The private state file changed while its bytes were being read.');
        error.code = 'WINDOWS_ACL_TARGET_CHANGED';
        throw error;
      }
      await verifyStateAcl(target, security, kind, evidence);
    }
    return raw;
  } catch (error) {
    if (missingStateFile(error)) {
      // Only a target proven absent before any presence confirmation may be
      // treated as an initially empty file by the caller. Later disappearance
      // is an I/O/integrity failure and must never become a healthy empty read.
      error.stateMissingBeforeRead = security.platform === 'win32'
        ? !confirmedPresent
        : !readStarted || error?.code === 'ENOENT';
      error.stateReadStarted = readStarted;
    }
    throw error;
  }
}

function lockCreationError(security, cause) {
  const windows = security?.platform === 'win32';
  const error = lockedError(windows
    ? 'State writer lock could not be created with private Windows ACL permissions.'
    : 'State writer lock could not be created with private 0600 permissions.');
  if (cause?.code) error.causeCode = sanitizeErrnoCode(cause.code) ?? undefined;
  return error;
}

// Internal helper exported so tests can inject deterministic filesystem
// faults; production callers always use the default node:fs/promises adapter
// and the public createStateStore contract is unchanged. Publication is
// atomic: metadata is fully serialized and written to a unique same-directory
// temporary file (0600), then published with link(2), a no-replace primitive
// that either makes the complete file visible under the lock name or fails
// with EEXIST. A failed attempt therefore never exposes a partial state.lock,
// and the temporary file is removed on every path.
export async function createLockFile(lockFile, metadata, io = defaultLockFileIo, security = {}) {
  const normalizedSecurity = normalizeSecurity(security);
  const windows = normalizedSecurity.platform === 'win32';
  let serialized;
  try {
    // Serialize completely before any filesystem change so a serialization
    // failure cannot expose a lock or a temporary file.
    serialized = JSON.stringify(metadata);
  } catch {
    throw lockedError('State writer lock metadata could not be serialized; no lock was created.');
  }
  const tempFile = path.join(
    path.dirname(lockFile),
    `.${path.basename(lockFile)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`,
  );
  const removeTemp = async () => {
    try {
      await io.unlink(tempFile);
    } catch (error) {
      if (error.code !== 'ENOENT') { /* Best-effort temporary cleanup. */ }
    }
  };
  let handle = null;
  let windowsVerification = null;
  try {
    handle = await io.open(tempFile, 'wx', 0o600);
    if (windows) {
      // The temporary inode is secured before any lock metadata is written.
      windowsVerification = await applyWindowsAcl(tempFile, stateWindowsOptions(normalizedSecurity, 'file'));
    }
    await handle.writeFile(serialized, 'utf8');
    await handle.close();
    handle = null;
    if (windows) {
      // Read back only after writing; never reapply an ACL to sensitive bytes.
      await verifyWindowsAcl(tempFile, {
        ...stateWindowsOptions(normalizedSecurity, 'file'),
        inheritanceEvidence: windowsVerification?.inheritanceEvidence,
      });
    } else {
      await io.chmod(tempFile, 0o600);
    }
  } catch (error) {
    if (handle) {
      try { await handle.close(); } catch { /* Best-effort descriptor cleanup. */ }
    }
    await removeTemp();
    throw lockCreationError(normalizedSecurity, error);
  }
  const publishedIdentity = windows
    ? strictFileIdentity(windowsVerification?.inheritanceEvidence)
    : null;
  const ownershipAtLock = async () => {
    if (!windows) {
      try {
        return (await io.readFile(lockFile, 'utf8')) === serialized ? 'ours' : 'replaced';
      } catch (error) {
        return error.code === 'ENOENT' ? 'gone' : 'uncertain';
      }
    }
    try {
      // Never read lock bytes after an ACL failure. The apply capability
      // carries the temporary inode identity; only that exact inode may be
      // rolled back, while replacements and unknown identities are preserved.
      const current = strictFileIdentity(await normalizedSecurity.lstat(lockFile));
      if (!publishedIdentity || !current) return 'uncertain';
      return current === publishedIdentity ? 'ours' : 'replaced';
    } catch (error) {
      return error.code === 'ENOENT' ? 'gone' : 'uncertain';
    }
  };
  let published = false;
  try {
    // Atomic no-replace publication: link(2) publishes the fully written
    // inode under the lock name, or fails with EEXIST when a lock exists.
    // Only this step's EEXIST means contention; a temporary-name collision
    // above is a creation failure, not an existing lock.
    await io.link(tempFile, lockFile);
    published = true;
    if (windows) {
      // link(2) preserves the inode. The original apply capability is valid
      // at the new name only when strict dev/ino identity matches.
      await verifyWindowsAcl(lockFile, {
        ...stateWindowsOptions(normalizedSecurity, 'file'),
        inheritanceEvidence: windowsVerification?.inheritanceEvidence,
      });
      if (metadata && typeof metadata === 'object') {
        LOCK_ACL_EVIDENCE.set(metadata, windowsVerification);
      }
    }
  } catch (error) {
    if (!published) {
      await removeTemp();
      if (error.code === 'EEXIST') return false;
      throw lockCreationError(normalizedSecurity, error);
    }
    // Publication succeeded but readback failed. Remove only the exact inode
    // we published; a replacement or uncertain owner is left untouched and
    // the failure is still surfaced (never a false success).
    await removeTemp();
    const ownership = await ownershipAtLock();
    if (ownership === 'ours') {
      try { await io.unlink(lockFile); } catch { /* Leave an unremovable lock fail-closed. */ }
    }
    throw lockCreationError(normalizedSecurity, error);
  }
  // The lock name and temporary name now share one complete inode; drop the
  // temporary name so no debris remains.
  try {
    await io.unlink(tempFile);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return true;
  }
  // The temporary name could not be removed after publication. Roll back only
  // after revalidating ownership. POSIX retains its byte-comparison contract;
  // Windows uses the strict published inode and never reads lock bytes here.
  const ownership = await ownershipAtLock();
  if (ownership === 'uncertain') {
    // Never delete an uncertain lock, and never report failure while our
    // publication may remain untracked. assertLockHeld revalidates ownership
    // before every operation and fails closed on any replacement.
    await removeTemp();
    return true;
  }
  if (ownership === 'ours') {
    try {
      await io.unlink(lockFile);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        // Removal could not be confirmed; keep the published lock tracked
        // rather than report failure and leave it untracked.
        await removeTemp();
        return true;
      }
    }
  }
  // 'gone', 'replaced', or rolled back above: no lock of ours remains, so
  // reporting failure cannot leave an untracked published lock. A replacement
  // is tracked by its owner and was left untouched.
  await removeTemp();
  throw lockCreationError(normalizedSecurity);
}

async function acquireLock(lockFile, security = normalizeSecurity()) {
  const metadata = {
    pid: process.pid,
    ownerToken: randomBytes(16).toString('hex'),
    createdAt: new Date().toISOString(),
  };
  for (let attempt = 0; attempt < 8; attempt += 1) {
    if (await createLockFile(lockFile, metadata, defaultLockFileIo, security)) return metadata;
    const current = await readLockMetadata(lockFile, security);
    if (!current) continue;
    if (processIsAlive(current.pid)) {
      throw lockedError('State writer lock is held by a live process; close the owner before opening another store.');
    }
    await removeLockIfOwner(lockFile, current, { stale: true, security });
  }
  throw lockedError('State writer lock could not be acquired safely; no live owner lock was removed.');
}

async function ensurePrivateDir(stateDir, security = normalizeSecurity(), previousVerification = null, apply = null) {
  const normalized = normalizeSecurity(security);
  const windows = normalized.platform === 'win32';
  try {
    const created = await mkdir(stateDir, { recursive: true, mode: 0o700 });
    if (windows) {
      const options = stateWindowsOptions(normalized, 'directory');
      // mkdir reports whether this call created a new path. Only that new,
      // not-yet-sensitive directory may receive an initial ACL. Existing
      // directories are verify-only; `false` is used after sensitive writes.
      const applyInitial = apply === true || (apply === null && created !== undefined);
      if (applyInitial) return await applyWindowsAcl(stateDir, options);
      // Once the directory contains sensitive state, subsequent passes are
      // read-only. The original capability is bound to this directory/owner.
      return await verifyWindowsAcl(stateDir, {
        ...options,
        inheritanceEvidence: previousVerification?.inheritanceEvidence,
      });
    }
    await normalized.chmod(stateDir, 0o700);
    await assertPosixMode(stateDir, normalized, 0o700);
    return null;
  } catch (error) {
    const wrapped = codedError(
      STATE_STORE_ERROR_CODES.DIRECTORY_UNAVAILABLE,
      windows
        ? 'The state directory could not be prepared with private Windows ACL permissions.'
        : 'The state directory could not be prepared with private 0700 permissions.',
    );
    if (error?.code) wrapped.causeCode = sanitizeErrnoCode(error.code) ?? undefined;
    throw wrapped;
  }
}

const registry = new Map();
let exitHookInstalled = false;

function newEntry(stateDir, security = normalizeSecurity()) {
  return {
    key: stateDir,
    stateDir,
    security,
    directoryAcl: null,
    lockAcl: null,
    lockFile: path.join(stateDir, LOCK_FILENAME),
    keyFile: path.join(stateDir, 'state.key'),
    refcount: 0,
    initPromise: null,
    queue: Promise.resolve(),
    activeOperations: 0,
    worker: null,
    workerReadyResolve: null,
    workerReadyReject: null,
    workerSequence: 0,
    pending: new Map(),
    workerError: null,
    lock: null,
    retiring: false,
    retirePromise: null,
    cleanupPromise: null,
  };
}

function reserveEntry(stateDir, security = normalizeSecurity()) {
  const existing = registry.get(stateDir);
  if (existing && !existing.retiring) {
    if (!sameSecurityPolicy(existing.security, security)) {
      // Do not silently share a writer whose platform/owner/ACL adapters
      // differ. This rejected reservation is deliberately not registered, so
      // closing it cannot retire or unlock the existing owner's entry.
      const rejected = newEntry(stateDir, security);
      rejected.refcount = 1;
      rejected.initPromise = Promise.resolve().then(() => {
        throw lockedError('State store security policy does not match the existing writer; no state was changed.');
      });
      void rejected.initPromise.catch(() => {});
      return rejected;
    }
    existing.refcount += 1;
    return existing;
  }
  const previous = existing;
  const entry = newEntry(stateDir, security);
  entry.refcount = 1;
  registry.set(stateDir, entry);
  // The first microtask is intentional: the synchronous factory performs no
  // filesystem, lock, key, worker, or crypto I/O.
  entry.initPromise = Promise.resolve()
    .then(() => previous?.retirePromise ?? null)
    .then(() => initializeEntry(entry));
  return entry;
}

function finishOperation(entry) {
  entry.activeOperations -= 1;
  if (entry.activeOperations === 0 && entry.worker && !entry.retiring) entry.worker.unref();
}

function enqueue(entry, operation) {
  entry.activeOperations += 1;
  entry.worker?.ref();
  const run = entry.queue.then(() => operation());
  const tracked = run.then(
    (value) => {
      finishOperation(entry);
      return value;
    },
    (error) => {
      finishOperation(entry);
      throw error;
    },
  );
  entry.queue = tracked.then(() => undefined, () => undefined);
  return tracked;
}

function rejectPending(entry, error) {
  for (const pending of entry.pending.values()) pending.reject(error);
  entry.pending.clear();
}

function failWorker(entry, worker) {
  if (entry.worker !== worker) return;
  const error = workerUnavailableError();
  // P7: keep the first (most specific) worker error — e.g. an artifact
  // handshake refusal — instead of overwriting it with a generic unavailable
  // error when the worker's exit event follows its ready refusal.
  entry.workerError ??= error;
  entry.workerReadyReject?.(entry.workerError);
  rejectPending(entry, entry.workerError);
}

function mapWorkerError(request, detail) {
  const name = request.name;
  switch (detail?.code) {
    case STATE_STORE_ERROR_CODES.DECRYPT_FAILED:
      return decryptError(name);
    case STATE_STORE_ERROR_CODES.MALFORMED_JSON:
      return malformedJsonError(name);
    case STATE_STORE_ERROR_CODES.UNSUPPORTED_VERSION:
      return unsupportedVersionError(name, detail.version);
    case STATE_STORE_ERROR_CODES.NON_ARRAY_PLAINTEXT:
      return nonArrayError(name);
    case STATE_STORE_ERROR_CODES.WRITE_FAILED:
      return codedError(
        STATE_STORE_ERROR_CODES.WRITE_FAILED,
        `State collection "${name}" could not be serialized for a secure write.`,
        name,
      );
    default:
      return codedError(
        STATE_STORE_ERROR_CODES.WORKER_FAILED,
        'The state worker operation failed; no state was changed.',
        name,
      );
  }
}

function handleWorkerMessage(entry, worker, message) {
  if (entry.worker !== worker) return;
  if (message?.type === 'ready') {
    if (message.ok === true) {
      entry.workerReadyResolve?.();
    } else {
      // P7: the worker refused the artifact family/version handshake (or a
      // legacy worker never completed it — a bare ready without ok:true is
      // treated as a refusal). Fail closed before any state mutation. The
      // code stays STATE_WORKER_FAILED (manager allowlists unchanged) with
      // the additive safe causeCode; no worker-supplied strings, paths, or
      // versions are echoed.
      const error = codedError(
        STATE_STORE_ERROR_CODES.WORKER_FAILED,
        'The state worker artifact family/version does not match this bundle; no state was changed. Reinstall matching release artifacts and restart.',
        undefined,
        false,
        STATE_STORE_ERROR_CODES.WORKER_VERSION_MISMATCH,
      );
      entry.workerError ??= error;
      entry.workerReadyReject?.(error);
    }
    entry.workerReadyResolve = null;
    entry.workerReadyReject = null;
    return;
  }
  const pending = entry.pending.get(message?.id);
  if (!pending) return;
  entry.pending.delete(message.id);
  if (message.ok) pending.resolve(message.value);
  else pending.reject(mapWorkerError(pending.request, message.error));
}

function workerLocation() {
  try {
    // Source ESM uses the adjacent worker module. CJS builds transform this
    // branch and use the adjacent CJS artifact supplied by the parent build.
    return new URL('./state-store-worker.mjs', import.meta.url);
  } catch {
    if (typeof __dirname !== 'undefined') return path.join(__dirname, 'state-store-worker.cjs');
    throw workerUnavailableError();
  }
}

async function startWorker(entry) {
  let worker;
  try {
    const WorkerImpl = entry.security.workerImpl ?? Worker;
    worker = new WorkerImpl(workerLocation(), {
      name: 'hermes-state-store',
      // Do not inherit eval, inspector, coverage, or test-runner flags.
      execArgv: [],
      // P7: stamp the artifact family+version handshake so the worker can
      // refuse to operate under a version-skewed bundle/worker pair.
      workerData: artifactHandshake(),
    });
  } catch {
    throw workerUnavailableError();
  }
  entry.worker = worker;
  entry.workerError = null;
  const ready = new Promise((resolve, reject) => {
    entry.workerReadyResolve = resolve;
    entry.workerReadyReject = reject;
  });
  worker.on('message', (message) => handleWorkerMessage(entry, worker, message));
  worker.on('error', () => failWorker(entry, worker));
  worker.on('exit', () => {
    if (entry.worker === worker && !entry.retiring) failWorker(entry, worker);
  });
  worker.ref();
  try {
    await ready;
    if (entry.activeOperations === 0) worker.unref();
  } catch (error) {
    throw error;
  }
}

function workerRequest(entry, op, payload) {
  if (!entry.worker || entry.workerError) return Promise.reject(entry.workerError ?? workerUnavailableError(payload.name));
  const id = ++entry.workerSequence;
  return new Promise((resolve, reject) => {
    entry.pending.set(id, {
      resolve,
      reject,
      request: { op, name: payload.name },
    });
    try {
      // Key material is structured-cloned only inside this process/thread.
      // It is never included in logs, errors, files, or pending metadata.
      entry.worker.postMessage({ id, op, ...payload });
    } catch {
      entry.pending.delete(id);
      reject(codedError(
        STATE_STORE_ERROR_CODES.WORKER_FAILED,
        'The state worker request could not be sent; no state was changed.',
        payload.name,
      ));
    }
  });
}

async function releaseEntryResources(entry, { suppressErrors = false } = {}) {
  if (entry.cleanupPromise) return entry.cleanupPromise;
  entry.cleanupPromise = (async () => {
    let failure = null;
    const worker = entry.worker;
    entry.worker = null;
    if (worker) {
      entry.workerError ??= workerUnavailableError();
      rejectPending(entry, entry.workerError);
      try { await worker.terminate(); } catch { failure ??= workerUnavailableError(); }
    }
    const lock = entry.lock;
    entry.lock = null;
    const lockAcl = entry.lockAcl;
    entry.lockAcl = null;
    if (lock) {
      LOCK_ACL_EVIDENCE.delete(lock);
      try {
        await removeLockIfOwner(entry.lockFile, lock, {
          security: entry.security,
          evidence: lockAcl,
        });
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure && !suppressErrors) {
      if (failure instanceof StateStoreError) throw failure;
      throw workerUnavailableError();
    }
  })();
  return entry.cleanupPromise;
}

async function initializeEntry(entry) {
  try {
    entry.directoryAcl = await ensurePrivateDir(entry.stateDir, entry.security);
    entry.lock = await acquireLock(entry.lockFile, entry.security);
    entry.lockAcl = LOCK_ACL_EVIDENCE.get(entry.lock) ?? null;
    installExitHookForEntry(entry);
    await startWorker(entry);
  } catch (error) {
    await releaseEntryResources(entry, { suppressErrors: true });
    throw error;
  }
}

function retireEntry(entry) {
  if (entry.retirePromise) return entry.retirePromise;
  entry.retiring = true;
  entry.retirePromise = (async () => {
    await entry.initPromise.catch(() => {});
    await entry.queue;
    try {
      await releaseEntryResources(entry);
    } finally {
      if (registry.get(entry.key) === entry) registry.delete(entry.key);
      removeLockExitHookIfIdle();
    }
  })();
  return entry.retirePromise;
}

function releaseReservation(state) {
  if (state.releasePromise) return state.releasePromise;
  state.released = true;
  state.releasePromise = (async () => {
    const entry = state.entry;
    await entry.initPromise.catch(() => {});
    await entry.queue;
    entry.refcount = Math.max(0, entry.refcount - 1);
    if (entry.refcount === 0) await retireEntry(entry);
  })();
  return state.releasePromise;
}

function removeLockExitHookIfIdle() {
  if (!exitHookInstalled || registry.size > 0) return;
  process.off('exit', cleanupLocksOnExit);
  exitHookInstalled = false;
}

function installLockExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on('exit', cleanupLocksOnExit);
}

function readLockMetadataForExit(lockFile) {
  try {
    return normalizeLockMetadata(JSON.parse(readFileSync(lockFile, 'utf8')));
  } catch {
    return null;
  }
}

function removeLockIfOwnerForExit(entry) {
  const current = readLockMetadataForExit(entry.lockFile);
  if (!current || !entry.lock || !sameLockOwner(current, entry.lock)) return;
  try {
    // This is the sole synchronous filesystem fallback: tiny, best-effort
    // process-exit metadata verification and unlink. Normal close is async.
    unlinkSync(entry.lockFile);
  } catch {
    // Process exit cannot report cleanup errors.
  }
}

function cleanupLocksOnExit() {
  for (const [key, entry] of registry) {
    entry.retiring = true;
    const worker = entry.worker;
    entry.worker = null;
    if (worker) {
      try { void worker.terminate().catch(() => {}); } catch { /* Best effort. */ }
    }
    removeLockIfOwnerForExit(entry);
    registry.delete(key);
  }
}

function installExitHookForEntry(entry) {
  if (!entry.lock || entry.security?.platform === 'win32') return;
  // Process-exit callbacks cannot await icacls/readback. On Windows leave a
  // stale lock rather than performing an unverified synchronous unlink; the
  // next open fails closed through the normal async ownership checks.
  installLockExitHook();
}

function mapReadError(name, error) {
  if (error instanceof StateStoreError) return error;
  return codedError(
    STATE_STORE_ERROR_CODES.READ_FAILED,
    `State collection "${name}" could not be read. The original file was preserved; explicit recovery is required.`,
    name,
    true,
  );
}

export function createStateStore({ dir = resolveStateDir(), env = process.env, key, security = {} } = {}) {
  const stateDir = path.resolve(dir);
  const entry = reserveEntry(stateDir, normalizeSecurity(security, env));
  const state = {
    entry,
    env,
    key,
    keyBuffer: null,
    keyFileUsed: false,
    keyAcl: null,
    collectionAcl: new Map(),
    issues: new Map(),
    recoveries: [],
    knownCollections: new Set(COLLECTIONS),
    // REVIEW-3: collections currently stored as legacy unbound v1 envelopes;
    // they migrate to the bound v2 envelope on their next write.
    legacyCollections: new Set(),
    ready: null,
    closed: false,
    released: false,
    releasePromise: null,
    closePromise: null,
  };

  const fileFor = (name) => path.join(stateDir, `${validCollectionName(name)}.json`);

  const ensureKeyPermissions = async () => {
    if (!state.keyFileUsed) return;
    try {
      if (entry.security.platform === 'win32') {
        await verifyWindowsAcl(entry.keyFile, {
          ...stateWindowsOptions(entry.security, 'file'),
          inheritanceEvidence: state.keyAcl?.inheritanceEvidence,
        });
      } else {
        await entry.security.chmod(entry.keyFile, 0o600);
        await assertPosixMode(entry.keyFile, entry.security, 0o600);
      }
    } catch (error) {
      const wrapped = codedError(
        STATE_STORE_ERROR_CODES.KEY_UNAVAILABLE,
        entry.security.platform === 'win32'
          ? 'The colocated state key could not be verified with private Windows ACL permissions.'
          : 'The colocated state key could not be enforced with private 0600 permissions.',
      );
      if (error?.code) wrapped.causeCode = sanitizeErrnoCode(error.code) ?? undefined;
      throw wrapped;
    }
  };

  const readKeyFile = async () => {
    let stored;
    try {
      if (entry.security.platform === 'win32') {
        // Existing key bytes are not read until their ACL and inode have been
        // verified, and a second readback follows the read.
        stored = await readPrivateFile(entry.keyFile, entry.security, 'file', state.keyAcl);
      } else {
        await entry.security.chmod(entry.keyFile, 0o600);
        await assertPosixMode(entry.keyFile, entry.security, 0o600);
        stored = await entry.security.readFile(entry.keyFile);
        await assertPosixMode(entry.keyFile, entry.security, 0o600);
      }
    } catch (error) {
      if (missingStateFile(error) && error.stateMissingBeforeRead === true) return null;
      if (entry.security.platform !== 'win32' && error.code === 'ENOENT') return null;
      const wrapped = codedError(
        STATE_STORE_ERROR_CODES.KEY_UNAVAILABLE,
        entry.security.platform === 'win32'
          ? 'The colocated state key could not be read with private Windows ACL permissions.'
          : 'The colocated state key could not be read with private 0600 permissions.',
      );
      if (error?.code) wrapped.causeCode = sanitizeErrnoCode(error.code) ?? undefined;
      throw wrapped;
    }
    if (stored.length !== 32) {
      throw codedError(STATE_STORE_ERROR_CODES.INVALID_KEY, 'State key file must contain 32 bytes.');
    }
    state.keyFileUsed = true;
    return stored;
  };

  const loadKey = async () => {
    if (state.keyBuffer) return;
    if (key !== undefined && key !== null) {
      state.keyBuffer = decodeExplicitKey(key);
      return;
    }
    if (env?.HERMES_BROWSER_STATE_KEY) {
      state.keyBuffer = decodeKey(env.HERMES_BROWSER_STATE_KEY);
      return;
    }
    const stored = await readKeyFile();
    if (stored) {
      state.keyBuffer = stored;
      return;
    }
    const generated = randomBytes(32);
    try {
      if (entry.security.platform === 'win32') {
        const temporary = path.join(
          stateDir,
          `.state.key.${process.pid}.${randomBytes(8).toString('hex')}.tmp`,
        );
        let handle = null;
        let temporaryCreated = false;
        let published = false;
        let publishedIdentity = null;
        let verification = null;
        try {
          handle = await entry.security.open(temporary, 'wx', 0o600);
          temporaryCreated = true;
          verification = await applyWindowsAcl(
            temporary,
            stateWindowsOptions(entry.security, 'file'),
          );
          // The secret is written only after the empty temporary inode's ACL
          // readback. The final name does not exist during this crash window.
          await handle.writeFile(generated);
          await handle.close();
          handle = null;
          await verifyWindowsAcl(temporary, {
            ...stateWindowsOptions(entry.security, 'file'),
            inheritanceEvidence: verification.inheritanceEvidence,
          });
          await entry.security.link(temporary, entry.keyFile);
          published = true;
          publishedIdentity = strictFileIdentity(await entry.security.lstat(entry.keyFile));
          if (!publishedIdentity) {
            const error = new Error('The published state key identity could not be verified.');
            error.code = 'WINDOWS_ACL_TARGET_CHANGED';
            throw error;
          }
          await verifyWindowsAcl(entry.keyFile, {
            ...stateWindowsOptions(entry.security, 'file'),
            inheritanceEvidence: verification.inheritanceEvidence,
          });
          await entry.security.unlink(temporary);
          temporaryCreated = false;
          state.keyAcl = verification;
          state.keyFileUsed = true;
          state.keyBuffer = generated;
        } catch (error) {
          if (handle) {
            try { await handle.close(); } catch { /* Best-effort descriptor cleanup. */ }
          }
          if (published) {
            try {
              const currentIdentity = strictFileIdentity(await entry.security.lstat(entry.keyFile));
              if (publishedIdentity && currentIdentity === publishedIdentity) {
                await entry.security.unlink(entry.keyFile);
              }
            } catch { /* Never remove a replaced or unidentified key. */ }
          }
          if (temporaryCreated) {
            try { await entry.security.unlink(temporary); } catch (cleanupError) {
              if (cleanupError.code !== 'ENOENT') { /* Preserve the original failure. */ }
            }
          }
          throw error;
        }
      } else {
        await writeFile(entry.keyFile, generated, { flag: 'wx', mode: 0o600 });
        await entry.security.chmod(entry.keyFile, 0o600);
        await assertPosixMode(entry.keyFile, entry.security, 0o600);
        state.keyFileUsed = true;
        state.keyBuffer = generated;
      }
    } catch (error) {
      if (error.code === 'EEXIST') {
        const raced = await readKeyFile();
        if (raced) {
          state.keyBuffer = raced;
          return;
        }
      }
      if (error instanceof StateStoreError) throw error;
      throw codedError(
        STATE_STORE_ERROR_CODES.KEY_UNAVAILABLE,
        entry.security.platform === 'win32'
          ? 'The colocated state key could not be created with private Windows ACL permissions.'
          : 'The colocated state key could not be created with private 0600 permissions.',
      );
    }
  };

  const assertLockHeld = async () => {
    // Closed/released is checked before enqueueing new work. Work already
    // accepted into the queue may finish while close drains that queue.
    if (!entry.lock) throw lockedError('State writer lock is not held; no state was changed.');
    const current = await readLockMetadata(entry.lockFile, entry.security, entry.lockAcl);
    if (!current || !sameLockOwner(current, entry.lock)) {
      throw lockedError('State writer lock ownership was lost; the replacement lock was left untouched.');
    }
  };

  const recordIssue = (name, error) => {
    const normalized = mapReadError(name, error);
    if (!state.issues.has(name)) {
      state.issues.set(name, {
        collection: name,
        code: normalized.code,
        message: normalized.message,
        error: normalized,
        at: new Date().toISOString(),
      });
    }
    return state.issues.get(name);
  };

  const readInQueue = async (name) => {
    validCollectionName(name);
    await assertLockHeld();
    const latched = state.issues.get(name);
    if (latched) throw latched.error;
    const filePath = fileFor(name);
    let raw;
    try {
      raw = await readPrivateFile(
        filePath,
        entry.security,
        'file',
        state.collectionAcl.get(name),
        'utf8',
      );
    } catch (error) {
      if (missingStateFile(error) && error.stateMissingBeforeRead === true) {
        // Only a target proven absent before any presence confirmation reads
        // as empty. A disappearance during/after a confirmed read is transient
        // I/O and must not be converted into a healthy empty collection.
        state.legacyCollections.delete(name);
        return [];
      }
      // REVIEW-2: the bytes could not be read at all, so this is not proof
      // of corruption. Classify the failure as transient I/O (EMFILE, EACCES,
      // EIO, ... share this single origin-based path), do NOT latch it as a
      // corruption issue, and never prescribe destructive recovery: a later
      // attempt may succeed once the I/O condition clears. REVIEW-6a: only a
      // strictly validated machine-readable errno is surfaced — never raw
      // error text or paths.
      const causeCode = sanitizeErrnoCode(error?.code)
        ?? sanitizeErrnoCode(error?.cause?.code)
        ?? undefined;
      throw codedError(
        STATE_STORE_ERROR_CODES.READ_FAILED,
        `State collection "${name}" could not be read because of an I/O error (${causeCode ?? 'unknown'}). No state was changed and the original file was preserved. Retry the operation once the I/O condition clears.`,
        name,
        false,
        causeCode,
        true,
      );
    }
    try {
      const result = await workerRequest(entry, 'decrypt', {
        raw,
        key: state.keyBuffer,
        name,
      });
      // REVIEW-3: track legacy v1 envelopes so health can show which
      // collections still await migration to the bound v2 format.
      if (result?.legacy === true) state.legacyCollections.add(name);
      else state.legacyCollections.delete(name);
      return result.items;
    } catch (error) {
      const issue = recordIssue(name, error);
      throw issue.error;
    }
  };

  const recoveryRequiredError = (name, issue) => codedError(
    STATE_STORE_ERROR_CODES.RECOVERY_REQUIRED,
    `State collection "${name}" is unavailable after ${issue.code}. Call recover("${name}", { acceptDataLoss: true }) before replacing or clearing it.`,
    name,
    true,
    issue.code,
  );

  const assertWritable = async (name) => {
    try {
      await readInQueue(name);
    } catch (error) {
      if (error?.code === STATE_STORE_ERROR_CODES.LOCKED) throw error;
      // REVIEW-2: a transient I/O failure blocks this operation (state that
      // cannot be read must not be overwritten) but is not latched as
      // corruption and is not answered with destructive recovery.
      if (error?.transient === true) throw error;
      const issue = state.issues.get(name) ?? recordIssue(name, error);
      throw recoveryRequiredError(name, issue);
    }
  };

  const writeAtomic = async (name, items, { preserveOriginal = false } = {}) => {
    await assertLockHeld();
    const windows = entry.security.platform === 'win32';
    if (windows) {
      await ensurePrivateDir(
        stateDir,
        entry.security,
        entry.directoryAcl,
        false,
      );
    } else {
      await ensurePrivateDir(stateDir);
    }
    await ensureKeyPermissions();
    const filePath = fileFor(name);
    const result = await workerRequest(entry, 'encrypt', {
      items,
      key: state.keyBuffer,
      name,
      updatedAt: new Date().toISOString(),
    });
    const serialized = result.envelope;
    const temp = path.join(stateDir, `.${name}.${randomBytes(8).toString('hex')}.tmp`);
    let backupPath = null;
    let originalMoved = false;
    let backupLinked = false;
    let renameCompleted = false;
    let installed = false;
    let installedIdentity = null;
    let handle = null;
    let windowsVerification = null;
    const previousWindowsVerification = state.collectionAcl.get(name) ?? null;
    try {
      handle = await open(temp, 'wx', 0o600);
      if (windows) {
        windowsVerification = await applyWindowsAcl(
          temp,
          stateWindowsOptions(entry.security, 'file'),
        );
      }
      try {
        await handle.writeFile(serialized, 'utf8');
      } finally {
        await handle.close();
        handle = null;
      }
      if (windows) {
        await verifyWindowsAcl(temp, {
          ...stateWindowsOptions(entry.security, 'file'),
          inheritanceEvidence: windowsVerification?.inheritanceEvidence,
        });
      } else {
        await entry.security.chmod(temp, 0o600);
      }
      if (preserveOriginal && !windows) {
        backupPath = `${filePath}.corrupt-${randomBytes(16).toString('hex')}`;
        try {
          await entry.security.rename(filePath, backupPath);
          originalMoved = true;
          if (windows) {
            await verifyWindowsAcl(backupPath, {
              ...stateWindowsOptions(entry.security, 'file'),
              inheritanceEvidence: state.collectionAcl.get(name)?.inheritanceEvidence,
            });
          } else {
            await entry.security.chmod(backupPath, 0o600);
          }
        } catch (error) {
          if (error.code === 'ENOENT' && !originalMoved) backupPath = null;
          else throw error;
        }
      }
      if (windows) {
        // Keep the previous inode reachable until the replacement has passed
        // its post-rename readback. link(2) is no-replace and never follows a
        // destination symlink; the source is inspected by the readback.
        backupPath = preserveOriginal
          ? `${filePath}.corrupt-${randomBytes(16).toString('hex')}`
          : `${filePath}.rollback-${randomBytes(16).toString('hex')}`;
        try {
          await link(filePath, backupPath);
          backupLinked = true;
          await verifyWindowsAcl(backupPath, {
            ...stateWindowsOptions(entry.security, 'file'),
            inheritanceEvidence: previousWindowsVerification?.inheritanceEvidence,
          });
        } catch (error) {
          if (error.code === 'ENOENT' && !backupLinked) backupPath = null;
          else throw error;
        }
      }
      await entry.security.rename(temp, filePath);
      renameCompleted = true;
      installed = true;
      if (windows) {
        installedIdentity = strictFileIdentity(await entry.security.lstat(filePath));
        // The rename keeps the temporary inode. Verify the destination with
        // that capability; never apply a fresh ACL after sensitive bytes.
        await verifyWindowsAcl(filePath, {
          ...stateWindowsOptions(entry.security, 'file'),
          inheritanceEvidence: windowsVerification?.inheritanceEvidence,
        });
        state.collectionAcl.set(name, windowsVerification);
        await ensurePrivateDir(stateDir, entry.security, entry.directoryAcl, false);
      } else {
        await entry.security.chmod(filePath, 0o600);
        await ensurePrivateDir(stateDir);
      }
      if (windows && backupLinked && !preserveOriginal) {
        await unlink(backupPath);
        backupLinked = false;
      }
      // REVIEW-3: every successful write produces the bound v2 envelope, so
      // any pending legacy migration for this collection is complete.
      state.legacyCollections.delete(name);
      return { backupCreated: originalMoved || (windows && backupLinked && preserveOriginal) };
    } catch (error) {
      if (handle) {
        try { await handle.close(); } catch { /* Best-effort descriptor cleanup. */ }
      }
      let rollbackFailed = false;
      if (windows) {
        if (installed) {
          try {
            const currentIdentity = strictFileIdentity(await entry.security.lstat(filePath));
            if (!installedIdentity || currentIdentity !== installedIdentity) {
              throw new Error('The published collection identity changed before rollback.');
            }
            await unlink(filePath);
            installed = false;
          } catch {
            rollbackFailed = true;
          }
        }
        if (backupLinked) {
          try {
            if (renameCompleted) {
              if (installed) throw new Error('The unverified replacement could not be removed.');
              await entry.security.rename(backupPath, filePath);
              backupLinked = false;
              await verifyWindowsAcl(filePath, {
                ...stateWindowsOptions(entry.security, 'file'),
                inheritanceEvidence: previousWindowsVerification?.inheritanceEvidence,
              });
            } else {
              // The original never left filePath; this was only a rollback link.
              await unlink(backupPath);
              backupLinked = false;
            }
          } catch {
            // Keep the backup for forensic recovery; never delete the last
            // remaining copy after a failed restoration.
            rollbackFailed = true;
          }
        }
        if (rollbackFailed) {
          state.collectionAcl.delete(name);
          const recoveryError = codedError(
            STATE_STORE_ERROR_CODES.WRITE_FAILED,
            `State collection "${name}" could not be written securely and its previous state could not be restored. Explicit recovery is required; preserved bytes were not deleted.`,
            name,
            true,
          );
          const issue = recordIssue(name, recoveryError);
          throw issue.error;
        }
        if (previousWindowsVerification) state.collectionAcl.set(name, previousWindowsVerification);
        else state.collectionAcl.delete(name);
      } else if (preserveOriginal && originalMoved) {
        try {
          if (installed) {
            await unlink(filePath);
            installed = false;
          }
          await entry.security.rename(backupPath, filePath);
          originalMoved = false;
        } catch {
          // Never delete the backup if rollback itself fails.
          rollbackFailed = true;
        }
        if (rollbackFailed) {
          const recoveryError = codedError(
            STATE_STORE_ERROR_CODES.WRITE_FAILED,
            `State collection "${name}" could not be written securely and its previous state could not be restored. Explicit recovery is required; preserved bytes were not deleted.`,
            name,
            true,
          );
          const issue = recordIssue(name, recoveryError);
          throw issue.error;
        }
      }
      if (error instanceof StateStoreError) throw error;
      const prePublication = !renameCompleted && !originalMoved && !installed && !backupLinked;
      if (prePublication) {
        // Nothing was published and the previous collection is still at its
        // path: classify the write failure as retryable I/O (same origin-based
        // class as read failures) instead of implying corruption/recovery.
        const causeCode = sanitizeErrnoCode(error?.code)
          ?? sanitizeErrnoCode(error?.cause?.code)
          ?? undefined;
        throw codedError(
          STATE_STORE_ERROR_CODES.WRITE_FAILED,
          `State collection "${name}" could not be written because of an I/O error (${causeCode ?? 'unknown'}). No new state was published and the previous state was preserved. Retry the operation once the I/O condition clears.`,
          name,
          false,
          causeCode,
          true,
        );
      }
      throw codedError(
        STATE_STORE_ERROR_CODES.WRITE_FAILED,
        windows
          ? `State collection "${name}" could not be written securely. The previous state was preserved.`
          : `State collection "${name}" could not be written securely. No corrupt state was intentionally discarded.`,
        name,
      );
    } finally {
      try {
        await unlink(temp);
      } catch (error) {
        if (error.code !== 'ENOENT') { /* Best-effort temporary cleanup. */ }
      }
    }
  };

  const writeInQueue = async (name, items) => {
    validCollectionName(name);
    if (!Array.isArray(items)) throw nonArrayError(name);
    await assertWritable(name);
    await writeAtomic(name, items);
    return items;
  };

  const recoverInQueue = async (name, options = {}) => {
    validCollectionName(name);
    state.knownCollections.add(name);
    if (options?.acceptDataLoss !== true) {
      throw codedError(
        STATE_STORE_ERROR_CODES.RECOVERY_CONFIRMATION_REQUIRED,
        `Recovery for state collection "${name}" requires acceptDataLoss: true. No state was changed.`,
        name,
        true,
      );
    }
    try {
      await readInQueue(name);
    } catch (error) {
      if (error?.code === STATE_STORE_ERROR_CODES.LOCKED) throw error;
      // REVIEW-2: an I/O failure is not proven corruption, so destructive
      // recovery is refused until the collection can actually be read and
      // validated. A latched corruption issue still recovers as before.
      if (error?.transient === true && !state.issues.has(name)) throw error;
      if (!state.issues.has(name)) recordIssue(name, error);
    }
    const result = await writeAtomic(name, [], { preserveOriginal: true });
    state.issues.delete(name);
    state.recoveries.push({
      collection: name,
      at: new Date().toISOString(),
      acceptedDataLoss: true,
      preservedOriginal: result.backupCreated,
    });
    if (state.recoveries.length > 20) state.recoveries.shift();
    return [];
  };

  const healthInQueue = async () => {
    await assertLockHeld();
    const ioErrors = [];
    for (const name of state.knownCollections) {
      if (state.issues.has(name)) continue;
      try {
        await readInQueue(name);
      } catch (error) {
        if (error?.code === STATE_STORE_ERROR_CODES.LOCKED) throw error;
        // REVIEW-2: transient I/O failures are reported separately from
        // proven corruption and never carry a destructive-recovery prescription.
        if (error?.transient === true) {
          ioErrors.push({
            collection: name,
            code: error.code,
            error: error.message,
            at: new Date().toISOString(),
            recoveryRequired: false,
            transient: true,
          });
        } else if (!state.issues.has(name)) recordIssue(name, error);
      }
    }
    const corruptions = [...state.issues.values()].map((issue) => ({
      collection: issue.collection,
      code: issue.code,
      error: issue.message,
      at: issue.at,
      recoveryRequired: true,
    }));
    const degraded = corruptions.length > 0 || ioErrors.length > 0;
    return {
      ok: !degraded,
      status: degraded ? 'degraded' : 'ok',
      corruptions,
      // REVIEW-2: additive transient I/O metadata, distinct from corruptions.
      io_errors: ioErrors,
      // REVIEW-3: collections still stored as legacy unbound v1 envelopes.
      legacy_collections: [...state.legacyCollections],
      recoveries: state.recoveries.map((entry) => ({ ...entry })),
    };
  };

  const runOperation = async (operation) => {
    await state.ready;
    if (state.closed || state.released) throw lockedError('State store is closed and no longer holds the writer lock.');
    return enqueue(entry, operation);
  };

  const collection = (name) => {
    validCollectionName(name);
    state.knownCollections.add(name);
    return {
      name,
      read: async () => runOperation(() => readInQueue(name)),
      write: async (items) => runOperation(() => writeInQueue(name, items)),
      update: async (mutator) => runOperation(async () => {
        const current = await readInQueue(name);
        const next = await mutator(current);
        return writeInQueue(name, next);
      }),
      clear: async () => runOperation(() => writeInQueue(name, [])),
      recover: async (options) => runOperation(() => recoverInQueue(name, options)),
    };
  };

  const closeStore = () => {
    if (state.closePromise) return state.closePromise;
    state.closed = true;
    state.closePromise = (async () => {
      try { await state.ready; } catch { /* Initialization already released its reservation. */ }
      await releaseReservation(state);
    })();
    return state.closePromise;
  };

  // Startup migration for legacy v1 collections present at open time. Runs
  // only while the writer lock is held, before ready resolves, and leaves the
  // original bytes untouched on any failure. Collections written after open
  // still migrate on their next successful write.
  const migrateLegacyCollectionsInQueue = async () => {
    for (const name of COLLECTIONS) {
      if (!await legacyEnvelopeHeader(fileFor(name), entry.security)) continue;
      try {
        const items = await readInQueue(name);
        if (!state.legacyCollections.has(name)) continue;
        try {
          await writeInQueue(name, items);
        } catch {
          state.legacyCollections.add(name);
        }
      } catch {
        // Read/validation failure is already tracked (corruption issue or
        // transient I/O); leave the original file exactly as it is.
      }
    }
  };

  let store;
  const ready = (async () => {
    try {
      await entry.initPromise;
      await enqueue(entry, loadKey);
      await enqueue(entry, migrateLegacyCollectionsInQueue);
      return store;
    } catch (error) {
      state.closed = true;
      await releaseReservation(state);
      throw error;
    }
  })();
  state.ready = ready;
  store = {
    ready,
    dir: stateDir,
    jobs: collection('jobs'),
    recordings: collection('recordings'),
    watchers: collection('watchers'),
    // USER-RATIFIED prudent capture artifact registry (src/artifact-registry.mjs).
    // Additive encrypted collection; a missing artifacts.json reads []. Older
    // versions that do not know this collection simply ignore the file.
    artifacts: collection('artifacts'),
    recover: async (name, options = {}) => runOperation(() => recoverInQueue(name, options)),
    health: async () => runOperation(healthInQueue),
    close: async () => closeStore(),
  };
  // Mark rejection as handled for callers that use close() without awaiting
  // ready; awaiting ready still observes the original rejection.
  void ready.catch(() => {});
  return store;
}
