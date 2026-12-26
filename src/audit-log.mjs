import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendFile } from 'node:fs/promises';
import { redactBodyText, redactUrl } from './bridge-core.mjs';
import { applyWindowsAclSync, verifyWindowsAclSync, windowsAclOptions } from './windows-acl.mjs';

const SECRET_NAME = /(?:pass(?:word)?|token|secret|api[-_]?key|authorization|cookie|session|auth|credential|otp|code|password|text|value|data|content|html|body|email|phone)/i;
const ROTATED = /^audit-(\d+)\.jsonl$/;
const DEFAULT_MAX_BYTES = 1024 * 1024;
const DEFAULT_MAX_FILES = 10;

function redactText(value) {
  return redactBodyText(String(value), 'text/plain', 500);
}

export function redactValue(value, depth = 0) {
  if (depth > 4) return '[TRUNCATED]';
  if (typeof value === 'string') {
    if (/^https?:\/\//i.test(value)) return redactUrl(value).slice(0, 500);
    return redactText(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) return value.slice(0, 20).map((entry) => redactValue(entry, depth + 1));
  if (typeof value === 'object') {
    const output = {};
    for (const [key, child] of Object.entries(value).slice(0, 50)) {
      output[key] = SECRET_NAME.test(key) ? '[REDACTED]' : redactValue(child, depth + 1);
    }
    return output;
  }
  return redactText(value);
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function hashRecord(record) {
  const { hash, ...body } = record;
  return sha256(JSON.stringify(body));
}

function parseLine(line) {
  try {
    const record = JSON.parse(line);
    if (!record || typeof record !== 'object' || !Number.isInteger(record.seq) || typeof record.hash !== 'string') {
      return null;
    }
    return record;
  } catch {
    return null;
  }
}

function writeAllSync(fd, data) {
  // Write the whole buffer to the descriptor; a short write is retried rather
  // than silently truncating an audit record or anchor.
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  let offset = 0;
  while (offset < buffer.length) {
    const written = writeSync(fd, buffer, offset, buffer.length - offset);
    if (written <= 0) throw new Error('Audit write made no progress.');
    offset += written;
  }
}

function assertFdMode(fd, expected) {
  // Handle-bound mode readback: verifies the opened inode, not a path.
  // Minimal injected stats may omit mode; real Node stats always include it.
  const info = fstatSync(fd);
  if (typeof info?.mode === 'number' && (info.mode & 0o777) !== expected) {
    throw new Error(`Audit file did not retain POSIX mode ${expected.toString(8)}.`);
  }
}

function createExclusiveFile(target) {
  // POSIX only: exclusive no-follow creation. Fails rather than following or
  // overwriting anything already at the path, and returns the created identity.
  const fd = openSync(
    target,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    const identity = fstatSync(fd);
    fchmodSync(fd, 0o600);
    assertFdMode(fd, 0o600);
    return identity;
  } finally {
    closeSync(fd);
  }
}

function readFileNoFollow(target, lstatImpl = lstatSync) {
  // POSIX only: bind the path inspection to the opened inode and read back the
  // descriptor after reading. O_NOFOLLOW alone does not stop a regular-file
  // replacement between lstat and open, and a path-only readback would be racy.
  const before = lstatImpl(target);
  if (!before || before.isSymbolicLink() || !before.isFile()) {
    throw Object.assign(new Error('Audit path must be a regular file.'), { code: 'AUDIT_UNSAFE_FILE_TYPE' });
  }
  if (typeof before.mode === 'number' && (before.mode & 0o777) !== 0o600) {
    throw Object.assign(new Error('Audit file mode must be 0600 before reading.'), { code: 'AUDIT_UNSAFE_MODE' });
  }
  const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || !sameFileIdentity(before, opened)) {
      throw Object.assign(new Error('Audit file identity changed before reading.'), { code: 'AUDIT_IDENTITY_CHANGED' });
    }
    if (typeof opened.mode === 'number' && (opened.mode & 0o777) !== 0o600) {
      throw Object.assign(new Error('Audit file mode must be 0600 before reading.'), { code: 'AUDIT_UNSAFE_MODE' });
    }
    const content = readFileSync(fd, 'utf8');
    const after = fstatSync(fd);
    if (!sameFileIdentity(opened, after) || after.size !== opened.size
      || Buffer.byteLength(content) !== after.size) {
      throw Object.assign(new Error('Audit file changed while being read.'), { code: 'AUDIT_READ_CHANGED' });
    }
    return content;
  } finally {
    closeSync(fd);
  }
}

function sameFileIdentity(left, right) {
  if (!left || !right) return false;
  if (left.dev === undefined || left.ino === undefined
    || right.dev === undefined || right.ino === undefined) return false;
  if ((Number(left.dev) === 0 && Number(left.ino) === 0)
    || (Number(right.dev) === 0 && Number(right.ino) === 0)) return false;
  return String(left.dev) === String(right.dev)
    && String(left.ino) === String(right.ino);
}

export function resolveAuditDir({ env = process.env, homeDirectory = os.homedir(), auditDir } = {}) {
  return path.resolve(auditDir ?? env.HERMES_BROWSER_AUDIT_DIR ?? path.join(homeDirectory, '.hermes', 'hermes-browser', 'audit'));
}

export function createAuditLog({
  dir = resolveAuditDir(),
  env = process.env,
  maxBytes = DEFAULT_MAX_BYTES,
  maxFiles = DEFAULT_MAX_FILES,
  sessionId = env.HERMES_BROWSER_SESSION_ID ?? 'hermes-browser',
  enabled = true,
  allowLegacyBaseline = false,
  security = {},
} = {}) {
  if (!Number.isInteger(maxBytes) || maxBytes < 1024) throw new RangeError('maxBytes must be at least 1024.');
  if (!Number.isInteger(maxFiles) || maxFiles < 1) throw new RangeError('maxFiles must be a positive integer.');

  const auditDir = path.resolve(dir);
  const currentPath = path.join(auditDir, 'audit.jsonl');
  const anchorPath = path.join(auditDir, 'audit-head.json');
  let generation = 0;
  let seq = 0;
  let lastHash = null;
  let currentBytes = 0;
  let rotations = 0;
  let enabledLog = enabled;
  let initError = null;
  // Once a write may have reached the journal or published anchor, every
  // later refused write must retain that uncertain outcome. Otherwise a
  // latched call could falsely claim that no write was performed.
  let writeOutcomeUncertain = false;

  const platform = security.platform ?? process.platform;
  const windows = platform === 'win32';
  const lstatImpl = security.lstatSync ?? security.lstat ?? lstatSync;
  const statImpl = security.statSync ?? security.stat ?? statSync;
  const aclEvidence = new Map();
  const initializationCreated = new Map();
  const createdDirectories = [];
  const createdDirectoryIdentities = new Map();
  let initializing = true;

  function aclOptions(kind, evidence = null) {
    const options = windowsAclOptions({ ...security, env: security.env ?? env }, platform, lstatImpl);
    return {
      ...options,
      kind,
      // Keep the identity provider used by the audit log and the ACL primitive
      // identical, including when a fixture supplies only lstat or lstatSync.
      lstat: lstatImpl,
      lstatSync: lstatImpl,
      ...(evidence ? { inheritanceEvidence: evidence } : {}),
    };
  }

  function rememberEvidence(target, evidence) {
    if (evidence) aclEvidence.set(target, evidence);
    return evidence;
  }

  function applyAcl(target, kind) {
    if (!windows) return null;
    const verified = applyWindowsAclSync(target, aclOptions(kind));
    rememberEvidence(target, verified?.inheritanceEvidence);
    return verified;
  }

  function verifyAcl(target, kind, evidence = aclEvidence.get(target)) {
    if (!windows) return null;
    return verifyWindowsAclSync(target, aclOptions(kind, evidence));
  }

  function beforeFileRead(filePath) {
    if (windows) verifyAcl(filePath, 'file');
    else assertPosixFileNoFollow(filePath);
  }

  function beforeDirectoryRead(directory) {
    if (windows) verifyAcl(directory, 'directory');
    else assertPosixDirectoryNoFollow(directory);
  }

  function identityOf(target) {
    try {
      return lstatImpl(target);
    } catch {
      return null;
    }
  }

  function pathExists(target) {
    // POSIX uses lstat so a dangling link still counts as an existing,
    // suspicious object. Only ENOENT proves absence; permission, I/O, and
    // identity-less inspection failures must never be converted to "missing".
    if (windows) return existsSync(target);
    try {
      const info = lstatImpl(target);
      if (!info) {
        throw Object.assign(new Error('Audit path identity is unavailable.'), { code: 'AUDIT_IDENTITY_UNKNOWN' });
      }
      return true;
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
      throw error;
    }
  }

  function assertPosixFileNoFollow(target, info = null) {
    if (windows) return null;
    const stats = info ?? identityOf(target);
    if (!stats) return null;
    if (stats.isSymbolicLink()) {
      throw Object.assign(new Error('Audit path must not be a symbolic link; refusing to follow it.'), { code: 'AUDIT_SYMLINK_REFUSED' });
    }
    if (!stats.isFile()) {
      throw Object.assign(new Error('Audit path must be a regular file.'), { code: 'AUDIT_UNSAFE_FILE_TYPE' });
    }
    return stats;
  }

  function assertPosixDirectoryNoFollow(target, info = null) {
    if (windows) return null;
    const stats = info ?? identityOf(target);
    if (!stats) return null;
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw Object.assign(new Error('Audit directory must be a real directory, not a link.'), { code: 'AUDIT_UNSAFE_DIRECTORY' });
    }
    return stats;
  }

  function readFileRecords(filePath, beforeRead = null) {
    if (!pathExists(filePath)) return { records: [], errors: [] };
    // On Windows this callback performs the ACL query before any journal bytes
    // are read. On POSIX it refuses symlinks and non-regular files, and the
    // read itself goes through a no-follow descriptor bound to that inode.
    beforeRead?.(filePath);
    const content = windows ? readFileSync(filePath, 'utf8') : readFileNoFollow(filePath, lstatImpl);
    const records = [];
    const errors = [];
    for (const line of content.split('\n')) {
      if (!line) continue;
      const record = parseLine(line);
      if (record) records.push(record);
      else errors.push({ file: path.basename(filePath), error: 'invalid json line' });
    }
    return { records, errors };
  }

  function readArchives(dir, beforeRead = null) {
    if (!pathExists(dir)) return [];
    beforeRead?.(dir);
    return readdirSync(dir)
      .filter((name) => ROTATED.test(name))
      .map((name) => ({ name, generation: Number(name.match(ROTATED)[1]) }))
      .sort((a, b) => a.generation - b.generation);
  }

  function createEmptyFile(target, created = null) {
    // Exclusive creation prevents a failed setup from overwriting a path which
    // appeared after the existence check; POSIX also refuses to follow links.
    if (!windows) {
      const identity = createExclusiveFile(target);
      created?.set(target, identity);
      return identity;
    }
    writeFileSync(target, '', { mode: 0o600, flag: 'wx' });
    const identity = identityOf(target);
    created?.set(target, identity);
    return identity;
  }

  function cleanupFileIdentity(target, expected) {
    if (!expected) return false;
    try {
      const info = lstatImpl(target);
      if (!info || !sameFileIdentity(expected, info)) return false;
      unlinkSync(target);
      return true;
    } catch (error) {
      // Cleanup is best-effort and must never mask the failure which caused
      // the log to close. ENOENT means the desired end state is present.
      return error?.code === 'ENOENT';
    }
  }

  function cleanupInitialization() {
    if (!windows) return;
    for (const target of [...initializationCreated.keys()].reverse()) {
      cleanupFileIdentity(target, initializationCreated.get(target));
      initializationCreated.delete(target);
    }
    // createdDirectories is leaf-first, so only empty directories created by
    // this initialization are removed, and only while their identity matches.
    for (const directory of createdDirectories) {
      const expected = createdDirectoryIdentities.get(directory);
      const current = identityOf(directory);
      if (!sameFileIdentity(expected, current)) continue;
      try { rmdirSync(directory); } catch { /* Non-empty or already removed. */ }
    }
  }

  function assertMode(target, expected) {
    if (windows) return;
    const info = statImpl(target);
    // Minimal injected stats may omit mode; real Node stats always include it.
    // When available, readback is mandatory rather than assuming chmod worked.
    if (typeof info?.mode === 'number' && (info.mode & 0o777) !== expected) {
      throw new Error(`Audit path did not retain POSIX mode ${expected.toString(8)}: ${target}`);
    }
  }

  function chmodPrivate(target, mode) {
    if (windows) throw new Error('POSIX chmod must not be used for a Windows audit path.');
    chmodSync(target, mode);
    assertMode(target, mode);
  }

  function statPrivate(target, kind = 'file') {
    if (windows) {
      verifyAcl(target, kind);
      return statImpl(target);
    }
    // POSIX read-back never follows a link: lstat and reject non-regular files.
    const info = identityOf(target);
    if (!info) {
      throw Object.assign(new Error('Audit path is missing.'), { code: 'ENOENT' });
    }
    assertPosixFileNoFollow(target, info);
    return info;
  }

  function rollbackAppend(target, expected, originalSize) {
    const info = lstatImpl(target);
    if (!expected || !sameFileIdentity(expected, info)) {
      throw new Error('Audit journal identity changed; append rollback was refused.');
    }
    truncateSync(target, originalSize);
  }

  function failClosed(error) {
    if (enabledLog || initError === null) initError = error?.message ?? String(error);
    enabledLog = false;
  }

  function safeWriteFailure(error = null, writeUncertain = false) {
    const causeCode = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code)
      ? error.code
      : null;
    const uncertain = writeOutcomeUncertain || writeUncertain || error?.auditWritePublished === true;
    if (uncertain) {
      writeOutcomeUncertain = true;
      // The public message says the log is latched for investigation; honor
      // that contract by closing it before any later queued or new write.
      failClosed(error ?? new Error('Audit log write outcome is uncertain; log is latched for investigation.'));
    }
    const failed = uncertain || enabledLog || initError !== null || causeCode !== null;
    if (!failed) {
      return {
        ok: false,
        code: 'AUDIT_DISABLED',
        error: 'Audit log is explicitly disabled; no write was performed.',
      };
    }
    let message = uncertain
      ? 'Audit log failed after a write may have been published; the outcome is uncertain and the log is latched for investigation.'
      : 'Audit log is unavailable or failed its integrity checks; no write was performed.';
    if (!uncertain && (causeCode?.includes('IDENTITY') || causeCode === 'WINDOWS_ACL_TARGET_CHANGED')) {
      message = 'Audit file identity changed during verification; no write was performed.';
    } else if (!uncertain && causeCode?.includes('INHERIT')) {
      message = 'Audit ACL inheritance evidence is unavailable; no write was performed.';
    } else if (!uncertain && causeCode?.includes('ACL')) {
      message = 'Audit ACL verification failed; no write was performed.';
    }
    return {
      ok: false,
      code: 'AUDIT_UNAVAILABLE',
      error: message,
      ...(causeCode ? { causeCode } : {}),
    };
  }

  function readAnchor() {
    if (pathExists(anchorPath)) beforeFileRead(anchorPath);
    const anchor = JSON.parse(windows ? readFileSync(anchorPath, 'utf8') : readFileNoFollow(anchorPath, lstatImpl));
    const validNullableSeq = (value) => value === null || (Number.isInteger(value) && value > 0);
    const validNullableHash = (value) => value === null || (typeof value === 'string' && /^[a-f0-9]{64}$/.test(value));
    if (!anchor || anchor.version !== 1
      || !validNullableSeq(anchor.first_seq) || !validNullableSeq(anchor.last_seq)
      || !validNullableHash(anchor.first_hash) || !validNullableHash(anchor.last_hash)
      || !Number.isInteger(anchor.generation) || anchor.generation < 0
      || !Number.isInteger(anchor.current_bytes) || anchor.current_bytes < 0) {
      throw new Error('invalid audit anchor');
    }
    return anchor;
  }

  function anchorFromRecords(records) {
    const archives = readArchives(auditDir, beforeDirectoryRead);
    return {
      version: 1,
      first_seq: records[0]?.seq ?? null,
      first_hash: records[0]?.hash ?? null,
      last_seq: records.at(-1)?.seq ?? null,
      last_hash: records.at(-1)?.hash ?? null,
      generation: archives.length ? archives.at(-1).generation : 0,
      current_bytes: pathExists(currentPath) ? statPrivate(currentPath).size : 0,
    };
  }

  function anchorProblems(records) {
    let stored;
    try {
      stored = readAnchor();
    } catch (error) {
      // Missing/malformed anchors are integrity findings. Safety, identity,
      // permission, ACL, and I/O failures are different: readers must become
      // unavailable instead of converting them into a parseable integrity report.
      const malformed = error instanceof SyntaxError
        || error?.code === 'ENOENT'
        || (error instanceof Error && error.message === 'invalid audit anchor');
      if (!malformed) throw error;
      return [{ seq: null, error: 'anchor missing or invalid' }];
    }
    const actual = anchorFromRecords(records);
    const problems = [];
    if (stored.first_seq !== actual.first_seq || stored.first_hash !== actual.first_hash) {
      problems.push({ seq: actual.first_seq, error: 'anchor prefix mismatch: possible first-record or archive deletion' });
    }
    if (stored.last_seq !== actual.last_seq || stored.last_hash !== actual.last_hash
      || stored.current_bytes !== actual.current_bytes) {
      problems.push({ seq: actual.last_seq, error: 'anchor head mismatch: possible suffix truncation' });
    }
    if (stored.generation !== actual.generation) {
      problems.push({ seq: actual.last_seq, error: 'anchor generation mismatch: possible archive deletion' });
    }
    return problems;
  }

  function writeAnchorLocked(operation = null) {
    const temporary = `${anchorPath}.tmp`;
    const anchorExisted = pathExists(anchorPath);
    let temporaryIdentity = null;
    let temporaryCreated = false;
    let published = false;
    let evidence = null;
    try {
      const currentRead = readAll();
      if (currentRead.errors.length > 0) {
        throw Object.assign(new Error('Audit records could not be read safely; anchor update refused.'), { code: 'AUDIT_READ_FAILED' });
      }
      const anchor = anchorFromRecords(currentRead.records);
      const content = `${JSON.stringify(anchor)}\n`;
      if (windows) {
        // The temporary file is empty while its ACL is applied. Only read-only
        // verification is allowed after the anchor bytes are written/renamed.
        temporaryIdentity = createEmptyFile(temporary, initializing ? initializationCreated : null);
        temporaryCreated = true;
        const applied = applyAcl(temporary, 'file');
        evidence = applied?.inheritanceEvidence ?? aclEvidence.get(temporary);
        writeFileSync(temporary, content, { mode: 0o600 });
        verifyAcl(temporary, 'file', evidence);
        renameSync(temporary, anchorPath);
        published = true;
        if (operation) operation.published = true;
        verifyAcl(anchorPath, 'file', evidence);
        rememberEvidence(anchorPath, evidence);
        if (initializing) {
          initializationCreated.delete(temporary);
          if (!anchorExisted) initializationCreated.set(anchorPath, temporaryIdentity);
        }
      } else {
        // POSIX: exclusive no-follow creation and handle-bound writes keep the
        // update on the inode this process created. Publication is the atomic
        // rename, followed by a read-back identity and mode check.
        const fd = openSync(
          temporary,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          0o600,
        );
        temporaryCreated = true;
        try {
          temporaryIdentity = fstatSync(fd);
          fchmodSync(fd, 0o600);
          writeAllSync(fd, content);
          assertFdMode(fd, 0o600);
        } finally {
          closeSync(fd);
        }
        renameSync(temporary, anchorPath);
        published = true;
        if (operation) operation.published = true;
        const publishedInfo = identityOf(anchorPath);
        if (!publishedInfo || publishedInfo.isSymbolicLink() || !sameFileIdentity(temporaryIdentity, publishedInfo)) {
          throw Object.assign(new Error('Audit anchor identity changed during publication.'), { code: 'AUDIT_IDENTITY_CHANGED' });
        }
        if (typeof publishedInfo.mode === 'number' && (publishedInfo.mode & 0o777) !== 0o600) {
          throw new Error('Audit anchor did not retain POSIX mode 600 after publication.');
        }
      }
    } catch (error) {
      enabledLog = false;
      if (published) writeOutcomeUncertain = true;
      initError = `Audit anchor update failed: ${error?.message ?? String(error)}`;
      if (published && error && typeof error === 'object') error.auditWritePublished = true;
      // Cleanup is identity-checked on every platform: only an object this
      // process created and which was not replaced is ever removed. Once a
      // POSIX anchor was published, leave both sides for investigation rather
      // than deleting one side of a potentially consistent published update.
      if (!published && temporaryCreated) cleanupFileIdentity(temporary, temporaryIdentity);
      else if (windows && published && !anchorExisted) cleanupFileIdentity(anchorPath, temporaryIdentity);
      if (windows) {
        initializationCreated.delete(temporary);
        if (!anchorExisted) initializationCreated.delete(anchorPath);
      }
      throw error;
    }
  }

  function assertIntegrityLocked() {
    const { records, errors } = readAll();
    const problems = integrityProblems(records, errors);
    if (problems.length > 0) {
      enabledLog = false;
      initError = `Audit integrity check failed: ${problems.map((problem) => problem.error).join('; ')}`;
      throw new Error(initError);
    }
  }

  if (enabledLog) {
    try {
      if (windows) {
        for (let directory = auditDir; !existsSync(directory) && path.dirname(directory) !== directory; directory = path.dirname(directory)) {
          createdDirectories.push(directory);
        }
      }
      mkdirSync(auditDir, { recursive: true, mode: 0o700 });
      if (windows) {
        for (const directory of createdDirectories) createdDirectoryIdentities.set(directory, identityOf(directory));
        if (createdDirectories.includes(auditDir)) applyAcl(auditDir, 'directory');
        else verifyAcl(auditDir, 'directory');
      } else {
        // Never chmod through a link: the audit directory itself must be real.
        assertPosixDirectoryNoFollow(auditDir);
        chmodPrivate(auditDir, 0o700);
      }
      const archives = readArchives(auditDir, beforeDirectoryRead);
      generation = archives.length ? archives.at(-1).generation : 0;
      const files = [...archives.map((entry) => path.join(auditDir, entry.name))];
      if (pathExists(currentPath)) files.push(currentPath);
      for (const filePath of files) {
        const { records: fileRecords, errors } = readFileRecords(filePath, beforeFileRead);
        if (errors.length > 0) initError = initError ?? `${path.basename(filePath)}: ${errors.length} invalid line(s)`;
        if (fileRecords.length > 0) {
          const last = fileRecords.at(-1);
          seq = last.seq;
          lastHash = last.hash;
        }
      }
      if (pathExists(currentPath)) currentBytes = statPrivate(currentPath).size;
      if (!pathExists(anchorPath)) {
        if (files.length > 0 && allowLegacyBaseline !== true) {
          throw new Error('Audit anchor is missing for an existing log; explicit legacy migration is required.');
        }
        if (files.length > 0) {
          // Opt-in migration never bypasses the non-anchor integrity checks.
          // Only after those pass may a new baseline be written; earlier
          // truncation remains an explicitly accepted migration limitation.
          const legacy = readAll();
          const problems = integrityProblems(legacy.records, legacy.errors, { includeAnchor: false });
          if (problems.length > 0) throw new Error('Audit legacy integrity validation failed; no baseline was written.');
        }
        writeAnchorLocked();
      }
      assertIntegrityLocked();
    } catch (error) {
      enabledLog = false;
      initError = error?.message ?? String(error);
      cleanupInitialization();
    }
  }
  initializing = false;

  let queue = Promise.resolve();
  const enqueue = (operation) => {
    const result = queue.then(operation);
    queue = result.catch(() => {});
    return result;
  };

  const rotateLocked = () => {
    if (!pathExists(currentPath) || currentBytes === 0) return false;
    const previousGeneration = generation;
    const previousCurrentBytes = currentBytes;
    const previousRotations = rotations;
    generation += 1;
    const archive = path.join(auditDir, `audit-${generation}.jsonl`);
    const currentEvidence = aclEvidence.get(currentPath);
    const currentIdentity = identityOf(currentPath);
    const archiveExisted = pathExists(archive);
    const anchorOperation = { published: false };
    let renamed = false;
    let archiveVerified = false;
    let pruningStarted = false;
    let newCurrentCreated = false;
    let newCurrentIdentity = null;
    let boundFd = null;
    const pruneBackups = [];
    try {
      if (windows) {
        renameSync(currentPath, archive);
        renamed = true;
        // rename preserves the inode and its ACL; carry the original capability
        // to the new path rather than applying a second grant after bytes exist.
        verifyAcl(archive, 'file', currentEvidence);
        archiveVerified = true;
        rememberEvidence(archive, currentEvidence);
        newCurrentIdentity = createEmptyFile(currentPath);
        newCurrentCreated = true;
        applyAcl(currentPath, 'file');
      } else {
        // POSIX: refuse links and pre-existing archive paths, then bind the
        // journal inode before the path-based rename so the mode change and
        // identity checks hit the opened file rather than a replaced path.
        assertPosixFileNoFollow(currentPath, currentIdentity);
        if (archiveExisted) {
          throw Object.assign(new Error('Audit rotation archive already exists; rotation refused.'), { code: 'AUDIT_ROTATION_REFUSED' });
        }
        boundFd = openSync(currentPath, constants.O_RDONLY | constants.O_NOFOLLOW);
        const boundIdentity = fstatSync(boundFd);
        if (!sameFileIdentity(currentIdentity, boundIdentity)) {
          throw Object.assign(new Error('Audit journal identity changed before rotation.'), { code: 'AUDIT_IDENTITY_CHANGED' });
        }
        fchmodSync(boundFd, 0o600);
        assertFdMode(boundFd, 0o600);
        renameSync(currentPath, archive);
        renamed = true;
        closeSync(boundFd);
        boundFd = null;
        const archiveInfo = identityOf(archive);
        if (!archiveInfo || archiveInfo.isSymbolicLink() || !sameFileIdentity(boundIdentity, archiveInfo)) {
          throw Object.assign(new Error('Audit archive identity changed during rotation.'), { code: 'AUDIT_IDENTITY_CHANGED' });
        }
        archiveVerified = true;
        newCurrentIdentity = createExclusiveFile(currentPath);
        newCurrentCreated = true;
      }
      currentBytes = 0;
      rotations += 1;
      const archives = readArchives(auditDir, beforeDirectoryRead).sort((a, b) => a.generation - b.generation);
      const prune = archives.slice(0, Math.max(0, archives.length - maxFiles));
      pruningStarted = prune.length > 0;
      for (const entry of prune) {
        const pruned = path.join(auditDir, entry.name);
        try {
          if (!windows) {
            // Retain an identity-checked hard-link backup until the new anchor
            // is published so a pre-publication failure can restore the archive.
            const info = identityOf(pruned);
            if (!info || info.isSymbolicLink() || !info.isFile()) {
              throw Object.assign(new Error('Audit archive failed identity checks; prune refused.'), { code: 'AUDIT_UNSAFE_FILE_TYPE' });
            }
            const backup = path.join(auditDir, `${entry.name}.prune-backup`);
            linkSync(pruned, backup);
            const backupInfo = identityOf(backup);
            if (!sameFileIdentity(info, backupInfo)) {
              cleanupFileIdentity(backup, info);
              throw Object.assign(new Error('Audit prune backup identity mismatch.'), { code: 'AUDIT_IDENTITY_CHANGED' });
            }
            pruneBackups.push({ pruned, backup, identity: info });
            // Never unlink a path which changed after the backup was bound.
            if (!cleanupFileIdentity(pruned, info)) {
              throw Object.assign(new Error('Audit prune candidate changed; replacement preserved.'), { code: 'AUDIT_IDENTITY_CHANGED' });
            }
          } else {
            unlinkSync(pruned);
          }
          aclEvidence.delete(pruned);
        } catch (error) {
          // Windows retains its established best-effort prune behavior. POSIX
          // uncertainty fails the rotation so the outer rollback can restore
          // every retained backup instead of anchoring an unknown file set.
          if (!windows) throw error;
        }
      }
      writeAnchorLocked(anchorOperation);
      if (!windows) {
        // The new anchor is published; the prune backups are no longer needed.
        for (const { backup, identity } of pruneBackups) cleanupFileIdentity(backup, identity);
        pruneBackups.length = 0;
      }
    } catch (error) {
      // Publication may have completed before a later primitive/readback
      // failure. Never roll that uncertainty back into a "no write" result.
      if (anchorOperation.published) writeOutcomeUncertain = true;
      if (boundFd !== null) {
        try { closeSync(boundFd); } catch { /* Already closed. */ }
        boundFd = null;
      }
      if (windows) {
        failClosed(error);
        if (newCurrentCreated && !anchorOperation.published) cleanupFileIdentity(currentPath, newCurrentIdentity);
        // Restore only a verified, unpublished, unpruned rotation of the same
        // inode. A replacement, failed archive ACL, published anchor, or prune
        // makes rollback unsafe.
        if (renamed && archiveVerified && !anchorOperation.published && !pruningStarted && !archiveExisted && !existsSync(currentPath)) {
          const archiveIdentity = identityOf(archive);
          if (sameFileIdentity(currentIdentity, archiveIdentity)) {
            try {
              renameSync(archive, currentPath);
              aclEvidence.delete(currentPath);
              aclEvidence.delete(archive);
              rememberEvidence(currentPath, currentEvidence);
              generation = previousGeneration;
              currentBytes = previousCurrentBytes;
              rotations = previousRotations;
            } catch { /* Best-effort; the log remains disabled. */ }
          }
        }
      } else {
        failClosed(error);
        // Before anchor publication the previous anchor still names the old
        // head, so a POSIX rotation can be rolled back. Once published, leave
        // both sides untouched and remain fail-closed.
        if (!anchorOperation.published) {
          let rollbackComplete = true;
          // Remove only the new journal this process created, and only while
          // it is still the same inode.
          if (newCurrentCreated && !cleanupFileIdentity(currentPath, newCurrentIdentity)) rollbackComplete = false;
          for (const { pruned, backup, identity } of pruneBackups) {
            const backupInfo = identityOf(backup);
            if (!sameFileIdentity(identity, backupInfo)) {
              rollbackComplete = false;
              continue;
            }
            const prunedInfo = identityOf(pruned);
            if (!prunedInfo) {
              try {
                renameSync(backup, pruned);
                if (!sameFileIdentity(identity, identityOf(pruned))) rollbackComplete = false;
              } catch {
                rollbackComplete = false;
              }
            } else if (sameFileIdentity(identity, prunedInfo)) {
              // The prune never removed the archive; drop only the extra link.
              if (!cleanupFileIdentity(backup, identity)) rollbackComplete = false;
            } else {
              // A replaced pruned path is never overwritten; the backup is kept.
              rollbackComplete = false;
            }
          }
          if (renamed) {
            if (archiveVerified && !pathExists(currentPath)) {
              const archiveInfo = identityOf(archive);
              if (archiveInfo && !archiveInfo.isSymbolicLink() && sameFileIdentity(currentIdentity, archiveInfo)) {
                try {
                  renameSync(archive, currentPath);
                  if (!sameFileIdentity(currentIdentity, identityOf(currentPath))) rollbackComplete = false;
                } catch {
                  rollbackComplete = false;
                }
              } else {
                rollbackComplete = false;
              }
            } else if (!archiveVerified || !sameFileIdentity(currentIdentity, identityOf(currentPath))) {
              rollbackComplete = false;
            }
          }
          if (rollbackComplete) {
            generation = previousGeneration;
            currentBytes = previousCurrentBytes;
            rotations = previousRotations;
          } else {
            // The journal/archive/prune set may still be changed. Keep the
            // attempted rotation state and latch uncertainty instead of
            // resetting to a healthy-looking pre-rotation generation.
            writeOutcomeUncertain = true;
          }
        } else {
          for (const { backup, identity } of pruneBackups) cleanupFileIdentity(backup, identity);
        }
      }
      throw error;
    }
    return anchorOperation.published;
  };

  const record = async (entry = {}) => {
    if (!enabledLog) return safeWriteFailure();
    return enqueue(async () => {
      // The caller may have queued while the log was healthy. Recheck after
      // earlier operations settle so a latched log cannot be written through.
      if (!enabledLog) return safeWriteFailure();
      let createdCurrent = false;
      let currentIdentity = null;
      let originalSize = 0;
      let writeStarted = false;
      let rotationPublished = false;
      let previousSeq = seq;
      let previousCurrentBytes = currentBytes;
      let previousLastHash = lastHash;
      let journalFd = null;
      let posixWritePhase = false;
      const anchorOperation = { published: false };
      try {
        assertIntegrityLocked();
        if (currentBytes >= maxBytes) rotationPublished = rotateLocked() === true;
        const now = new Date();
        const nextSeq = seq + 1;
        const body = {
          seq: nextSeq,
          ts: now.toISOString(),
          session_id: sessionId,
          tool: String(entry.tool ?? 'unknown').slice(0, 80),
          tab_id: Number.isInteger(entry.tabId) && entry.tabId > 0 ? entry.tabId : null,
          params: redactValue(entry.args ?? {}),
          result: redactValue(entry.result),
          duration_ms: Math.max(0, Math.min(Number(entry.durationMs) || 0, 86400000)),
          prev_hash: lastHash,
        };
        const hash = hashRecord(body);
        const line = `${JSON.stringify({ ...body, hash })}\n`;
        if (windows) {
          const currentExisted = existsSync(currentPath);
          if (!currentExisted) {
            currentIdentity = createEmptyFile(currentPath);
            createdCurrent = true;
            applyAcl(currentPath, 'file');
          }
          // Existing journals are never reapply-healed. New journals were
          // applied while empty above; both cases are read-only verified after
          // the append below.
          if (currentExisted) verifyAcl(currentPath, 'file');
          currentIdentity ??= identityOf(currentPath);
          originalSize = statImpl(currentPath).size ?? 0;
        } else {
          // POSIX appends are bound to one no-follow descriptor so the write
          // and any rollback hit the opened inode, never a replaced path.
          posixWritePhase = true;
          const existingInfo = identityOf(currentPath);
          if (existingInfo) assertPosixFileNoFollow(currentPath, existingInfo);
          const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW
            | (existingInfo ? 0 : constants.O_CREAT | constants.O_EXCL);
          journalFd = openSync(currentPath, flags, 0o600);
          if (!existingInfo) createdCurrent = true;
          currentIdentity = fstatSync(journalFd);
          if (existingInfo && !sameFileIdentity(existingInfo, currentIdentity)) {
            throw Object.assign(new Error('Audit journal identity changed before append.'), { code: 'AUDIT_IDENTITY_CHANGED' });
          }
          originalSize = currentIdentity.size;
          fchmodSync(journalFd, 0o600);
          assertFdMode(journalFd, 0o600);
        }
        previousSeq = seq;
        previousCurrentBytes = currentBytes;
        previousLastHash = lastHash;
        writeStarted = true;
        if (windows) {
          await appendFile(currentPath, line, { mode: 0o600 });
          verifyAcl(currentPath, 'file');
        } else {
          writeAllSync(journalFd, line);
          assertFdMode(journalFd, 0o600);
        }
        seq = nextSeq;
        currentBytes += Buffer.byteLength(line);
        lastHash = hash;
        writeAnchorLocked(anchorOperation);
        return { ok: true, record: { ...body, hash } };
      } catch (error) {
        if (anchorOperation.published) writeOutcomeUncertain = true;
        let cleaned = false;
        if (windows) {
          if (enabledLog) failClosed(error);
          // Before anchor publication the old anchor still names the old head,
          // so an append can be rolled back safely. Once rename has published
          // a new anchor, leave both sides untouched and remain fail-closed.
          if (!anchorOperation.published) {
            if (createdCurrent) cleaned = cleanupFileIdentity(currentPath, currentIdentity);
            else if (writeStarted) {
              try {
                rollbackAppend(currentPath, currentIdentity, originalSize);
                cleaned = true;
              } catch { /* Best-effort; never touch a replaced inode. */ }
            }
            if (cleaned) {
              seq = previousSeq;
              currentBytes = previousCurrentBytes;
              lastHash = previousLastHash;
            }
          }
        } else {
          // POSIX fails closed once the write phase began, and latches on a
          // detected link swap; other early read or integrity failures keep
          // the established recovery behavior.
          if (posixWritePhase || error?.code === 'AUDIT_SYMLINK_REFUSED' || error?.code === 'AUDIT_UNSAFE_DIRECTORY') {
            failClosed(error);
          }
          if (!anchorOperation.published) {
            if (createdCurrent) {
              cleaned = cleanupFileIdentity(currentPath, currentIdentity);
            } else if (writeStarted && journalFd !== null) {
              try {
                // Handle-bound rollback: ftruncate cannot hit a replaced path.
                ftruncateSync(journalFd, originalSize);
                cleaned = fstatSync(journalFd).size === originalSize;
              } catch { /* Best-effort; the log remains disabled. */ }
            }
            if (cleaned) {
              seq = previousSeq;
              currentBytes = previousCurrentBytes;
              lastHash = previousLastHash;
            }
          }
        }
        return safeWriteFailure(error, rotationPublished || (writeStarted && !cleaned));
      } finally {
        if (journalFd !== null) {
          try { closeSync(journalFd); } catch { /* Already closed. */ }
          journalFd = null;
        }
      }
    });
  };

  function readAll() {
    const archives = readArchives(auditDir, beforeDirectoryRead).sort((a, b) => a.generation - b.generation);
    const files = archives.map((entry) => path.join(auditDir, entry.name));
    if (pathExists(currentPath)) files.push(currentPath);
    const records = [];
    const errors = [];
    let previousSeq = null;
    for (const filePath of files) {
      const result = readFileRecords(filePath, beforeFileRead);
      for (const record of result.records) {
        if (previousSeq !== null && record.seq <= previousSeq) {
          errors.push({ file: path.basename(filePath), seq: record.seq, error: 'out-of-order or duplicate sequence' });
        }
        previousSeq = record.seq;
        records.push(record);
      }
      errors.push(...result.errors);
    }
    records.sort((a, b) => a.seq - b.seq);
    return { records, errors, files };
  }

  function integrityProblems(records, errors, { includeAnchor = true } = {}) {
    const problems = [...errors];
    let previousHash = null;
    let previousSeq = null;
    for (const record of records) {
      if (hashRecord(record) !== record.hash) problems.push({ seq: record.seq, error: 'hash mismatch' });
      if (previousSeq === null) {
        if (record.seq === 1 && record.prev_hash !== null) {
          problems.push({ seq: record.seq, error: 'invalid first-record linkage' });
        }
      } else {
        if (record.seq !== previousSeq + 1) {
          problems.push({ seq: record.seq, error: `non-contiguous sequence: expected ${previousSeq + 1}` });
        }
        if (record.prev_hash !== previousHash) problems.push({ seq: record.seq, error: 'broken chain' });
      }
      previousHash = record.hash;
      previousSeq = record.seq;
    }
    if (includeAnchor) problems.push(...anchorProblems(records));
    return problems;
  }

  const inspectionFailed = () => !enabledLog && initError !== null;
  const inspectionBase = () => ({
    inspection_performed: false,
    integrity_ok: null,
    init_error: inspectionFailed() ? 'AUDIT_UNAVAILABLE' : null,
    errors: inspectionFailed()
      ? [{ seq: null, error: 'Audit log is unavailable; inspection was not performed.' }]
      : [],
    audit_status: inspectionFailed() ? 'unavailable' : 'disabled',
  });
  const inspected = () => ({
    inspection_performed: true,
    init_error: null,
    audit_status: 'enabled',
  });
  const inspectOrUnavailable = (inspection, unavailable) => {
    if (!enabledLog) return unavailable();
    try {
      return inspection();
    } catch (error) {
      failClosed(error);
      return unavailable();
    }
  };

  const verify = () => inspectOrUnavailable(() => {
    const { records, errors } = readAll();
    const problems = integrityProblems(records, errors);
    return {
      ok: problems.length === 0,
      integrity_ok: problems.length === 0,
      records: records.length,
      first_seq: records[0]?.seq ?? null,
      last_seq: records.at(-1)?.seq ?? null,
      errors: problems.slice(0, 20),
      ...inspected(),
    };
  }, () => ({
    ok: false,
    records: inspectionFailed() ? null : 0,
    first_seq: null,
    last_seq: null,
    ...inspectionBase(),
  }));

  const status = () => inspectOrUnavailable(() => {
    const { records, errors, files } = readAll();
    const problems = integrityProblems(records, errors);
    const bytes = files.reduce((total, filePath) => total + (pathExists(filePath) ? statPrivate(filePath).size : 0), 0);
    return {
      enabled: enabledLog,
      dir: '[REDACTED_LOCAL_PATH]',
      current_path: '[REDACTED_LOCAL_PATH]',
      bytes,
      records: records.length,
      rotations,
      generation,
      first_seq: records[0]?.seq ?? null,
      last_seq: records.at(-1)?.seq ?? null,
      integrity_ok: problems.length === 0,
      errors: problems.slice(0, 20),
      files: files.map((filePath) => path.basename(filePath)),
      ...inspected(),
    };
  }, () => ({
    enabled: false,
    dir: '[REDACTED_LOCAL_PATH]',
    current_path: '[REDACTED_LOCAL_PATH]',
    bytes: null,
    records: null,
    rotations: 0,
    generation: null,
    first_seq: null,
    last_seq: null,
    files: [],
    ...inspectionBase(),
  }));

  const list = ({ limit = 100, offset = 0 } = {}) => {
    const safeLimit = Math.min(10000, Math.max(1, Math.trunc(Number(limit) || 100)));
    const safeOffset = Math.max(0, Math.trunc(Number(offset) || 0));
    return inspectOrUnavailable(() => {
      const { records, errors } = readAll();
      const problems = integrityProblems(records, errors);
      const ordered = [...records].reverse();
      const entries = ordered.slice(safeOffset, safeOffset + safeLimit);
      return {
        entries,
        count: records.length,
        limit: safeLimit,
        offset: safeOffset,
        has_more: safeOffset + entries.length < records.length,
        errors: problems.slice(0, 20),
        integrity_ok: problems.length === 0,
        ...inspected(),
      };
    }, () => ({
      entries: [],
      count: inspectionFailed() ? null : 0,
      limit: safeLimit,
      offset: safeOffset,
      has_more: false,
      ...inspectionBase(),
    }));
  };

  const jsonl = (entries) => entries.map((entry) => JSON.stringify(entry)).join('\n');

  const export_ = ({ limit = 1000 } = {}) => {
    const safeLimit = Math.min(10000, Math.max(1, Math.trunc(Number(limit) || 1000)));
    const result = list({ limit: safeLimit, offset: 0 });
    return {
      jsonl: jsonl(result.entries),
      count: result.count,
      returned: result.entries.length,
      limit: safeLimit,
      integrity_ok: result.integrity_ok,
      errors: result.errors,
      inspection_performed: result.inspection_performed,
      init_error: result.init_error,
      audit_status: result.audit_status,
    };
  };

  const stream = ({ limit = 1000, offset = 0 } = {}) => {
    const safeLimit = Math.min(10000, Math.max(1, Math.trunc(Number(limit) || 1000)));
    const safeOffset = Math.max(0, Math.trunc(Number(offset) || 0));
    const result = list({ limit: safeLimit, offset: safeOffset });
    return {
      jsonl: jsonl(result.entries),
      count: result.count,
      returned: result.entries.length,
      offset: safeOffset,
      limit: safeLimit,
      has_more: result.has_more,
      integrity_ok: result.integrity_ok,
      errors: result.errors,
      inspection_performed: result.inspection_performed,
      init_error: result.init_error,
      audit_status: result.audit_status,
    };
  };

  const rotate = async () => {
    if (!enabledLog) return safeWriteFailure();
    return enqueue(() => {
      // Same in-queue fail-closed gate as record(): no rotation or status
      // side effect may run after an earlier operation latched the log.
      if (!enabledLog) return safeWriteFailure();
      try {
        assertIntegrityLocked();
        rotateLocked();
        return { ok: true, status: status() };
      } catch (error) {
        if (enabledLog) failClosed(error);
        return safeWriteFailure(error);
      }
    });
  };

  return {
    dir: auditDir,
    currentPath,
    record,
    status,
    list,
    export: export_,
    stream,
    rotate,
    verify,
    get enabled() {
      return enabledLog;
    },
  };
}