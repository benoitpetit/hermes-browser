// REL-13 retention/deletion primitives (adversarial-review round 2).
//
// Ratified policy (docs/correction-plan.md section 2, "Retention" row):
//   - captures / traces / watcher output / exports expire after 30 days;
//   - recordings require explicit deletion (they never auto-expire);
//   - owned temporary directories become eligible after 24 h (src/cleanup.mjs);
//   - deletion is an ordinary filesystem unlink, NOT secure erasure. The
//     exported metadata states this honestly; if secure erasure is required
//     but unavailable, an accepted-risk decision must be recorded instead of
//     claiming it (docs/accepted-risks.md, owned by the parent task).
//
// Round-2 hardening, applied BEFORE any production wiring:
//   - strict root confinement: applyRetention requires an explicit approved
//     root (expiring categories) and only removes entries whose realpath
//     stays strictly beneath it;
//   - current-UID ownership verification (injectable uid; fails closed when
//     unverifiable, e.g. platforms without process.getuid());
//   - exact category AND prefix allowlists (default-deny; callers inject
//     prefixes when wiring caller-named artifacts);
//   - symlink protection (never followed, never removed);
//   - positive finite maxAgeMs validation so 0/negative/NaN/Infinity can
//     never expire everything.
//
// Every time source is injectable (`now`, `maxAgeMs`) so fresh/expired
// boundaries are deterministically testable. This module only ever operates
// on paths callers explicitly pass in; it never scans real user directories
// on its own. Unknown categories fail closed with a structured error.

import { lstat, realpath, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import { toolError } from './errors.mjs';

export const RETENTION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const EXPIRING_CATEGORIES = Object.freeze(['captures', 'traces', 'watcher', 'exports']);
export const EXPLICIT_DELETION_ONLY_CATEGORIES = Object.freeze(['recordings']);
export const ERASURE_KIND = 'ordinary-unlink-not-secure-erasure';

// Honest erasure metadata: ordinary unlink is not secure erasure. Removed
// bytes may remain recoverable from the storage device; this module does not
// claim otherwise.
export const ERASURE_METADATA = Object.freeze({
  erasure: ERASURE_KIND,
  secureErasure: false,
  note: 'Deletion uses an ordinary filesystem unlink, which is not secure erasure: removed bytes may remain recoverable from the storage device. If secure erasure is required but unavailable, record an accepted-risk decision rather than claiming it.',
});

/**
 * Exact per-category filename-prefix allowlists (matched with startsWith
 * against the entry basename). Grounded in the artifact names this
 * repository actually writes (src/capture-case.mjs, src/watch.mjs). Categories
 * whose artifacts use caller-chosen names (traces, exports) default to an
 * EMPTY allowlist — fail closed — until the parent wiring passes explicit
 * prefixes.
 */
export const RETENTION_CATEGORY_PREFIXES = Object.freeze({
  captures: Object.freeze([
    'manifest.json',
    'frames.json',
    'network.json',
    'network.har',
    'console.json',
    'controls.json',
    'viewport.png',
    'full-page.png',
  ]),
  traces: Object.freeze([]),
  watcher: Object.freeze(['watch.jsonl', 'screenshots']),
  exports: Object.freeze([]),
  recordings: Object.freeze([]),
});

const CATEGORY_MODES = new Map([
  ...EXPIRING_CATEGORIES.map((category) => [category, 'expire']),
  ...EXPLICIT_DELETION_ONLY_CATEGORIES.map((category) => [category, 'explicit-deletion-only']),
]);

const unknownCategoryError = (category) => toolError(
  'RETENTION_CATEGORY_UNKNOWN',
  `Unknown retention category ${JSON.stringify(String(category)).slice(0, 80)}; expected one of: ${[...CATEGORY_MODES.keys()].join(', ')}.`,
  { category: 'tool', recoveryRequired: false, transient: false },
);

const invalidMaxAgeError = (maxAgeMs) => toolError(
  'RETENTION_MAX_AGE_INVALID',
  `Retention maxAgeMs must be a positive finite number; received ${JSON.stringify(String(maxAgeMs)).slice(0, 40)}. Refusing to run retention with an invalid bound.`,
  { category: 'tool', recoveryRequired: false, transient: false },
);

/**
 * Return the retention policy for a category. Expiring categories carry the
 * (injectable) max age, which must be a positive finite number — an invalid
 * bound throws rather than risking expiring everything. Explicit-deletion-
 * only categories carry `maxAgeMs: null` because no automatic expiry exists.
 * Every policy carries the honest erasure metadata.
 */
export function retentionPolicyFor(category, { maxAgeMs = RETENTION_MAX_AGE_MS } = {}) {
  const mode = CATEGORY_MODES.get(category);
  if (!mode) throw unknownCategoryError(category);
  if (mode === 'expire' && (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0)) throw invalidMaxAgeError(maxAgeMs);
  return {
    category,
    mode,
    maxAgeMs: mode === 'expire' ? maxAgeMs : null,
    ...ERASURE_METADATA,
  };
}

/**
 * Decide whether an item of `category` with mtime `modifiedAtMs` is expired
 * at injectable time `now`. The boundary is exact: age >= maxAgeMs is
 * expired, anything younger is fresh. Recordings never expire. A
 * non-finite mtime fails closed (the item is kept).
 */
export function isRetentionExpired(category, modifiedAtMs, { now = Date.now(), maxAgeMs = RETENTION_MAX_AGE_MS } = {}) {
  const policy = retentionPolicyFor(category, { maxAgeMs });
  if (policy.mode === 'explicit-deletion-only') return false;
  if (!Number.isFinite(modifiedAtMs)) return false;
  return (now - modifiedAtMs) >= policy.maxAgeMs;
}

/**
 * Apply the retention policy to an explicit list of artifact paths.
 *
 * Expiring categories require an explicit approved `root`; every entry must
 * resolve (realpath) strictly beneath it, be owned by the injectable `uid`
 * (fail closed when unverifiable), match the category's exact prefix
 * allowlist (injectable `prefixes`; default-deny), and not be a symlink.
 * Expired entries are removed via ordinary unlink (`remove` injectable;
 * default force rm). Explicit-deletion-only categories (recordings) never
 * remove anything and do not require a root.
 *
 * Returns { category, mode, maxAgeMs, removed, kept, skipped, metadata }.
 */
export async function applyRetention({
  category,
  root = null,
  entries = [],
  now = Date.now(),
  maxAgeMs = RETENTION_MAX_AGE_MS,
  uid = typeof process.getuid === 'function' ? process.getuid() : null,
  prefixes = undefined,
  remove = null,
  lstat: lstatImpl = lstat,
  realpath: realpathImpl = realpath,
} = {}) {
  const policy = retentionPolicyFor(category, { maxAgeMs });
  const removeEntry = remove ?? (async (target) => { await rm(target, { recursive: true, force: true }); });
  const removed = [];
  const kept = [];
  const skipped = [];

  let rootReal = null;
  let allowlist = [];
  if (policy.mode === 'expire') {
    if (typeof root !== 'string' || root === '') {
      throw toolError(
        'RETENTION_ROOT_REQUIRED',
        'applyRetention requires an explicit approved root directory; refusing to run unconfined.',
        { category: 'tool', recoveryRequired: false, transient: false },
      );
    }
    try {
      rootReal = await realpathImpl(root);
    } catch {
      throw toolError(
        'RETENTION_ROOT_UNVERIFIABLE',
        'applyRetention could not resolve the approved root; refusing to run unconfined.',
        { category: 'tool', recoveryRequired: false, transient: false },
      );
    }
    const configured = prefixes === undefined ? RETENTION_CATEGORY_PREFIXES[category] : prefixes;
    allowlist = (Array.isArray(configured) ? configured : []).filter((prefix) => typeof prefix === 'string' && prefix !== '');
  }

  for (const entry of entries) {
    const target = typeof entry === 'string' ? entry : entry?.path;
    if (typeof target !== 'string' || target === '') {
      skipped.push({ path: String(target ?? ''), reason: 'invalid-entry' });
      continue;
    }
    if (policy.mode === 'explicit-deletion-only') {
      kept.push(target);
      continue;
    }
    let info;
    try {
      info = await lstatImpl(target);
    } catch {
      skipped.push({ path: target, reason: 'stat-failed' });
      continue;
    }
    if (info.isSymbolicLink()) {
      skipped.push({ path: target, reason: 'symlink' });
      continue;
    }
    // Strict root confinement: the resolved path must stay strictly beneath
    // the resolved root (the root itself is never an entry).
    let real;
    try {
      real = await realpathImpl(target);
    } catch {
      skipped.push({ path: target, reason: 'realpath-failed' });
      continue;
    }
    if (real === rootReal || !real.startsWith(rootReal + path.sep)) {
      skipped.push({ path: target, reason: 'outside-root' });
      continue;
    }
    // Current-UID ownership; fail closed when it cannot be verified.
    if (uid === null || uid === undefined) {
      skipped.push({ path: target, reason: 'ownership-unverified' });
      continue;
    }
    if (info.uid !== uid) {
      skipped.push({ path: target, reason: 'foreign-owner' });
      continue;
    }
    // Exact prefix allowlist (default-deny for caller-named categories).
    const basename = path.basename(target);
    if (!allowlist.some((prefix) => basename.startsWith(prefix))) {
      skipped.push({ path: target, reason: 'prefix-not-allowed' });
      continue;
    }
    if (!isRetentionExpired(category, info.mtimeMs, { now, maxAgeMs })) {
      kept.push(target);
      continue;
    }
    try {
      await removeEntry(target);
      removed.push(target);
    } catch {
      skipped.push({ path: target, reason: 'remove-failed' });
    }
  }
  return {
    category,
    mode: policy.mode,
    maxAgeMs: policy.maxAgeMs,
    removed,
    kept,
    skipped,
    metadata: { ...ERASURE_METADATA },
  };
}

/**
 * Validate an exact RELATIVE file path for retention candidacy. Rejected
 * under BOTH posix and win32 semantics so a path that is safe on one platform
 * can never be a traversal on the other: no absolute paths, no NUL bytes, no
 * '.'/'..' escapes after normalization.
 */
export function isSafeRelativeFilePath(value) {
  if (typeof value !== 'string' || value === '' || value.includes('\0')) return false;
  for (const flavor of [path.posix, path.win32]) {
    if (flavor.isAbsolute(value)) return false;
    const normalized = flavor.normalize(value);
    if (normalized === '.' || normalized === '..' || normalized.startsWith(`..${flavor.sep}`)) return false;
    if (flavor.isAbsolute(normalized)) return false;
  }
  return true;
}

/**
 * Exact-relative-file retention (design review turn 2). Candidates are EXACT
 * registered relative file paths carrying recorded identity (dev+ino) — never
 * directories, never directory scans, never prefix matches. Every candidate
 * must:
 *   - be a safe relative path (isSafeRelativeFilePath);
 *   - carry a verifiable registered identity (integer dev+ino, ino > 0);
 *   - lstat as a REGULAR file (never a symlink, directory, or other type);
 *   - resolve (realpath) strictly beneath the approved root;
 *   - be owned by the current UID (fail closed when unverifiable);
 *   - match its registered identity (a replaced file at the same path
 *     survives with 'identity-mismatch').
 * Removal is a NON-RECURSIVE unlink of the exact file — a directory is never
 * removed and nested content is never touched. Freshness uses the CURRENT
 * mtime with the same exact 30-day boundary as isRetentionExpired.
 *
 * Outcomes are reported per entry so callers prune their inventory ONLY
 * after confirmed removal ('removed') or confirmed absence ('already-gone',
 * including ENOENT at lstat or at unlink). 'kept' and every 'skipped' outcome
 * are NOT prunable. Legacy records without inventory simply pass zero files
 * and produce zero candidates. Deletion is an ordinary unlink, NOT secure
 * erasure (ERASURE_METADATA).
 */
// Walk the INTERMEDIATE components of a safe relative path beneath a root and
// classify the first problematic one. Used for intermediate-symlink refusal:
//   'ok'            — every intermediate component is a real directory;
//   'symlink'       — an intermediate component is a symlink (refuse);
//   'not-directory' — an intermediate component is not a directory (refuse);
//   'missing'       — an intermediate component is absent (let the final lstat
//                     report 'already-gone' so ENOENT pruning still works);
//   'unverifiable'  — uncertain I/O (fail closed).
// The final component is never inspected here (it is checked separately).
async function intermediatePathStatus(rootAbsolute, relativePath, lstatImpl) {
  const components = String(relativePath).split(/[\\/]+/).filter((component) => component && component !== '.');
  let current = rootAbsolute;
  for (let index = 0; index < components.length - 1; index += 1) {
    current = path.join(current, components[index]);
    let info;
    try {
      info = await lstatImpl(current);
    } catch (error) {
      if (error?.code === 'ENOENT') return 'missing';
      return 'unverifiable';
    }
    if (info.isSymbolicLink()) return 'symlink';
    if (!info.isDirectory()) return 'not-directory';
  }
  return 'ok';
}

export async function applyExactFileRetention({
  category = 'watcher',
  root = null,
  files = [],
  now = Date.now(),
  maxAgeMs = RETENTION_MAX_AGE_MS,
  uid = typeof process.getuid === 'function' ? process.getuid() : null,
  unlink: unlinkImpl = null,
  // Extensions (all default to the pre-existing behavior; existing callers
  // such as src/watch.mjs are unchanged):
  //   lstat/realpath   — injectable filesystem adapters (default: node:fs).
  //   rootIdentity     — { dev, ino }; when provided, the root directory must
  //                      still match this recorded identity or every entry is
  //                      skipped ('root-identity-mismatch'/'root-unverifiable').
  //   expiryReferenceMs— number | (file) => number; when provided, replaces the
  //                      file mtime as the expiry reference (registry records
  //                      expire from their encrypted committedAt).
  //   refuseIntermediateSymlinks — when true, refuse entries whose intermediate
  //                      path components include a symlink or non-directory.
  lstat: lstatImpl = lstat,
  realpath: realpathImpl = realpath,
  rootIdentity = null,
  expiryReferenceMs = null,
  refuseIntermediateSymlinks = false,
} = {}) {
  const policy = retentionPolicyFor(category, { maxAgeMs });
  if (policy.mode !== 'expire') {
    throw toolError(
      'RETENTION_CATEGORY_NOT_EXPIRING',
      `Category ${JSON.stringify(String(category)).slice(0, 80)} is explicit-deletion-only; exact-file retention only applies to expiring categories.`,
      { category: 'tool', recoveryRequired: false, transient: false },
    );
  }
  if (typeof root !== 'string' || root === '') {
    throw toolError(
      'RETENTION_ROOT_REQUIRED',
      'applyExactFileRetention requires an explicit approved root directory; refusing to run unconfined.',
      { category: 'tool', recoveryRequired: false, transient: false },
    );
  }
  let rootReal;
  try {
    rootReal = await realpathImpl(root);
  } catch {
    throw toolError(
      'RETENTION_ROOT_UNVERIFIABLE',
      'applyExactFileRetention could not resolve the approved root; refusing to run unconfined.',
      { category: 'tool', recoveryRequired: false, transient: false },
    );
  }
  // Recorded root-identity verification (registry records): if the approved
  // root directory was replaced after registration, every entry is refused.
  let rootIdentityFailure = null;
  if (rootIdentity) {
    let rootInfo;
    try {
      rootInfo = await lstatImpl(root);
    } catch {
      rootIdentityFailure = 'root-unverifiable';
    }
    if (!rootIdentityFailure) {
      if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) rootIdentityFailure = 'root-identity-mismatch';
      else if (rootInfo.dev !== rootIdentity.dev || rootInfo.ino !== rootIdentity.ino) rootIdentityFailure = 'root-identity-mismatch';
    }
  }
  const removeFile = unlinkImpl ?? ((target) => unlink(target));

  const entries = [];
  const removed = [];
  const alreadyGone = [];
  const kept = [];
  const skipped = [];
  const prunable = [];
  const record = (rel, absolute, outcome, reason = null) => {
    const entry = { path: rel, absolute, outcome, ...(reason ? { reason } : {}) };
    entries.push(entry);
    if (outcome === 'removed') {
      removed.push(absolute);
      prunable.push(rel);
    } else if (outcome === 'already-gone') {
      alreadyGone.push(absolute);
      prunable.push(rel);
    } else if (outcome === 'kept') {
      kept.push(absolute);
    } else {
      skipped.push({ path: rel, absolute, reason });
    }
  };

  for (const file of Array.isArray(files) ? files : []) {
    const rel = file?.path;
    const absolute = typeof rel === 'string' && rel !== '' ? path.resolve(root, rel) : '';
    if (rootIdentityFailure) {
      record(typeof rel === 'string' ? rel : '', absolute, 'skipped', rootIdentityFailure);
      continue;
    }
    if (!isSafeRelativeFilePath(rel)) {
      record(typeof rel === 'string' ? rel : '', absolute, 'skipped', 'invalid-path');
      continue;
    }
    if (!Number.isInteger(file?.dev) || !Number.isInteger(file?.ino) || file.ino <= 0) {
      record(rel, absolute, 'skipped', 'identity-unverifiable');
      continue;
    }
    if (refuseIntermediateSymlinks) {
      const intermediate = await intermediatePathStatus(root, rel, lstatImpl);
      if (intermediate === 'symlink' || intermediate === 'not-directory') {
        record(rel, absolute, 'skipped', 'intermediate-symlink');
        continue;
      }
      if (intermediate === 'unverifiable') {
        record(rel, absolute, 'skipped', 'intermediate-unverifiable');
        continue;
      }
      // 'ok' or 'missing': fall through — a missing intermediate is reported
      // by the final lstat as 'already-gone' so ENOENT pruning still works.
    }
    let info;
    try {
      info = await lstatImpl(absolute);
    } catch (error) {
      if (error?.code === 'ENOENT') record(rel, absolute, 'already-gone');
      else record(rel, absolute, 'skipped', 'stat-failed');
      continue;
    }
    if (info.isSymbolicLink()) {
      record(rel, absolute, 'skipped', 'symlink');
      continue;
    }
    if (!info.isFile()) {
      record(rel, absolute, 'skipped', 'not-regular-file');
      continue;
    }
    let real;
    try {
      real = await realpathImpl(absolute);
    } catch {
      record(rel, absolute, 'skipped', 'realpath-failed');
      continue;
    }
    if (real === rootReal || !real.startsWith(rootReal + path.sep)) {
      record(rel, absolute, 'skipped', 'outside-root');
      continue;
    }
    if (uid === null || uid === undefined) {
      record(rel, absolute, 'skipped', 'ownership-unverified');
      continue;
    }
    if (info.uid !== uid) {
      record(rel, absolute, 'skipped', 'foreign-owner');
      continue;
    }
    if (info.dev !== file.dev || info.ino !== file.ino) {
      record(rel, absolute, 'skipped', 'identity-mismatch');
      continue;
    }
    // Expiry reference: default is the file's current mtime (pre-existing
    // behavior); registry records pass their encrypted committedAt instead.
    const expiryReference = typeof expiryReferenceMs === 'function'
      ? expiryReferenceMs(file)
      : (expiryReferenceMs ?? info.mtimeMs);
    if (!isRetentionExpired(category, expiryReference, { now, maxAgeMs })) {
      record(rel, absolute, 'kept');
      continue;
    }
    try {
      await removeFile(absolute);
      record(rel, absolute, 'removed');
    } catch (error) {
      if (error?.code === 'ENOENT') record(rel, absolute, 'already-gone');
      else record(rel, absolute, 'skipped', 'remove-failed');
    }
  }

  return {
    category,
    mode: policy.mode,
    maxAgeMs: policy.maxAgeMs,
    root,
    entries,
    removed,
    alreadyGone,
    kept,
    skipped,
    prunable,
    metadata: { ...ERASURE_METADATA },
  };
}

/**
 * Registry-driven exact-file retention for committed CAPTURE artifacts
 * (USER-RATIFIED prudent capture artifact registry).
 *
 * Candidates come ONLY from validated, committed registry records obtained
 * through `registry.retentionGate()` — never from directory scans, never from
 * pending/uncommitted/legacy/unregistered records, and never for files added
 * after capture completion. A registry quarantine/recovery latch disables the
 * entire pass (fail closed: zero deletions).
 *
 * For each committed candidate record this reuses/extends
 * applyExactFileRetention with:
 *   - root identity verification (the recorded root dev/ino must still match);
 *   - expiry measured from the record's encrypted committedAt (tamper-evident)
 *     with the same exact 30-day boundary as isRetentionExpired;
 *   - final AND intermediate symlink refusal;
 *   - exact normalized relative-path equality, regular files only,
 *     non-recursive unlink, realpath root confinement, current UID, and
 *     recorded dev/ino identity match.
 *
 * A fresh record (committedAt within maxAgeMs) is entirely kept and its files
 * are not candidates this pass. Pruning of registry file entries happens ONLY
 * after confirmed removal or ENOENT (never on EACCES or uncertain I/O), through
 * the registry's serialized queue. When EVERY file of a record is confirmed
 * removed or ENOENT, the emptied record itself is automatically pruned via
 * registry.pruneRecordIfEmpty (reported in `prunedRecords`) — this frees
 * capacity but NEVER prunes a live record (any surviving file) and never
 * removes a parent/root directory. No parent or root directory is ever removed.
 * Deletion is an ordinary unlink, NOT secure erasure (ERASURE_METADATA).
 *
 * Note: a registry GLOBAL bounds latch (overflow) disables this entire pass via
 * retentionGate() until explicit confirmed recovery (registry.pruneEmptyRecords
 * with confirm:true).
 *
 * `registry` must provide retentionGate() -> { ok, records } | { ok:false,
 * latched } and pruneFiles(recordId, paths) (see src/artifact-registry.mjs).
 */
export async function applyArtifactRegistryRetention({
  registry = null,
  now = Date.now(),
  maxAgeMs = RETENTION_MAX_AGE_MS,
  uid = typeof process.getuid === 'function' ? process.getuid() : null,
  unlink: unlinkImpl = null,
  lstat: lstatImpl = lstat,
  realpath: realpathImpl = realpath,
} = {}) {
  const policy = retentionPolicyFor('captures', { maxAgeMs });
  const base = {
    category: 'captures',
    mode: policy.mode,
    maxAgeMs: policy.maxAgeMs,
    removed: [],
    alreadyGone: [],
    kept: [],
    skipped: [],
    entries: [],
    prunable: [],
    // Records automatically pruned because every file was confirmed removed or
    // ENOENT (empty records). Live records are never pruned.
    prunedRecords: [],
    metadata: { ...ERASURE_METADATA },
  };
  if (!registry || typeof registry.retentionGate !== 'function' || typeof registry.pruneFiles !== 'function') {
    throw toolError(
      'RETENTION_REGISTRY_REQUIRED',
      'applyArtifactRegistryRetention requires an artifact registry providing retentionGate() and pruneFiles(); refusing to run without validated records.',
      { category: 'tool', recoveryRequired: false, transient: false },
    );
  }

  // Latch gate: a quarantine/recovery latch disables the pass (fail closed).
  const gate = await registry.retentionGate();
  if (!gate.ok) {
    return {
      ...base,
      ok: false,
      latched: true,
      reason: gate.code ?? 'registry-latched',
      skipped: [{ path: '', reason: 'registry-latched' }],
      results: [],
    };
  }

  const results = [];
  const prunableByRecord = new Map();
  for (const record of gate.records) {
    const committedAtMs = Date.parse(record.committedAt);
    // Record-level expiry gate: a fresh capture is entirely kept and its files
    // are not candidates this pass (expiry is measured from committedAt).
    if (!isRetentionExpired('captures', committedAtMs, { now, maxAgeMs })) {
      for (const file of record.files) base.kept.push(path.resolve(record.root.path, file.path));
      continue;
    }
    let result;
    try {
      result = await applyExactFileRetention({
        category: 'captures',
        root: record.root.path,
        files: record.files,
        now,
        maxAgeMs,
        uid,
        unlink: unlinkImpl,
        lstat: lstatImpl,
        realpath: realpathImpl,
        rootIdentity: { dev: record.root.dev, ino: record.root.ino },
        expiryReferenceMs: committedAtMs,
        refuseIntermediateSymlinks: true,
      });
    } catch (error) {
      if (error?.code === 'RETENTION_ROOT_UNVERIFIABLE' || error?.code === 'RETENTION_ROOT_REQUIRED') {
        base.skipped.push({ path: record.root.path, reason: 'root-unverifiable', artifact_id: record.id });
        continue;
      }
      throw error;
    }
    results.push({ artifact_id: record.id, ...result });
    base.removed.push(...result.removed);
    base.alreadyGone.push(...result.alreadyGone);
    base.kept.push(...result.kept);
    base.entries.push(...result.entries.map((entry) => ({ ...entry, artifact_id: record.id })));
    base.skipped.push(...result.skipped.map((entry) => ({ ...entry, artifact_id: record.id })));
    if (result.prunable.length > 0) prunableByRecord.set(record.id, result.prunable);
  }

  // Prune ONLY confirmed removals / ENOENT, through the registry's serialized
  // read-modify-write queue. A prune failure never reports a path as pruned.
  for (const [recordId, paths] of prunableByRecord) {
    const pruneResult = await registry.pruneFiles(recordId, paths);
    if (pruneResult?.ok === true) {
      base.prunable.push(...paths);
      // Automatic empty-record pruning: when EVERY file of the record is now
      // confirmed removed or ENOENT, prune the record itself (frees capacity).
      // Live records — any record still holding a file entry — are never
      // pruned, and no parent/root directory is ever touched.
      if (typeof registry.pruneRecordIfEmpty === 'function') {
        const recordPrune = await registry.pruneRecordIfEmpty(recordId);
        if (recordPrune?.pruned === true) base.prunedRecords.push(recordId);
      }
    } else {
      base.skipped.push({ path: recordId, reason: 'prune-failed', artifact_id: recordId });
    }
  }

  return { ...base, ok: true, latched: false, results };
}
