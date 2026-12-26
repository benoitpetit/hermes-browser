// USER-RATIFIED prudent capture artifact registry.
//
// This module implements the ratified, ADDITIVE capture-provenance registry.
// It is deliberately NOT an automatic caller-selected export-deletion
// mechanism: it only ever registers completed CAPTURE bundles and only ever
// feeds exact-file retention candidates from validated, committed records.
//
// Storage: an additive encrypted 'artifacts' state-store collection
// (src/state-store.mjs), using the existing collection-bound envelope v2 and
// its per-collection AAD. A missing artifacts.json reads as []. Older versions
// that do not know the collection simply ignore the file.
//
// Record schema (strict): 'hermes-browser-artifact/1'
//   {
//     schema: 'hermes-browser-artifact/1',
//     id: <non-empty string, unique>,
//     kind: 'capture',
//     status: 'committed' | <other non-empty string>,
//     committedAt: <ISO-8601 string>,
//     root: { path: <absolute string>, dev: <int>=0, ino: <int>>0 },
//     files: [{ path: <safe relative string>, dev: <int>>=0, ino: <int>>0,
//               sha256?: <64 lowercase hex>, size?: <int>>=0 }]
//   }
// No URLs, page content, or credentials are stored: the field allowlists are
// strict and any unexpected field quarantines the record. sha256/size are
// "preferred" (optional) provenance; deletion gating uses dev/ino identity.
//
// Strict restore validation: invalid paths, duplicate IDs, duplicate files,
// unsupported schemas, and identity errors QUARANTINE the whole registry —
// the original encrypted bytes are preserved (the registry never rewrites the
// collection while latched) and deletion is disabled. Records that are
// structurally valid but not 'committed' (pending/uncommitted) are retained
// but are NEVER retention candidates.
//
// Ratified bounds: 10,000 artifact records, 100,000 exact files total, and
// 16 MiB of serialized registry JSON. Overflow NEVER evicts provenance.
//
// GLOBAL bounds latch (follow-up turn 2, user-selected "Global + purge empty
// records"): ANY records/files/JSON bounds overflow — a registration that
// would exceed a bound, or an over-bounds restore — engages a GLOBAL latch
// that disables retention for ALL records and rejects all new registrations
// until explicit confirmed recovery. It is never cleared automatically.
//
// Recovery: pruneEmptyRecords({ confirm: true }) is the explicit recover/prune
// API. It prunes ONLY empty records (zero file entries — every file already
// confirmed removed/ENOENT), never live provenance, then re-evaluates capacity.
// If the remaining live records are within all bounds the latch clears
// (retention + registrations re-enabled); if they still exceed a bound the
// latch stays engaged. recover({ acceptDataLoss: true }) remains the separate
// full-clear path for quarantine recovery.
//
// Automatic empty-record pruning: during a retention pass, a record whose every
// file has confirmed removal or ENOENT is pruned (via pruneRecordIfEmpty),
// freeing capacity. Live records (any surviving file) and parent/root
// directories are never pruned or removed.
//
// Post-side-effect overflow: a capture that committed (files renamed) but could
// not be registered is retained on disk, reported with additive
// retention_registered:false and degraded health, and is never a retention
// candidate. It is never rolled back by deleting it.
//
// Concurrency: every mutating operation runs through a single serialized
// read-modify-write queue so concurrent registrations cannot be lost. The
// registry must be the SOLE writer of the 'artifacts' collection and there
// must be exactly ONE registry instance per state store (the state-store
// writer lock already excludes a second process; within a process, create one
// registry per store).
//
// This module never scans real user directories on its own and never deletes
// files; deletion lives in src/retention.mjs (applyArtifactRegistryRetention).

import path from 'node:path';
import { isSafeRelativeFilePath } from './retention.mjs';

export const ARTIFACT_SCHEMA = 'hermes-browser-artifact/1';
export const ARTIFACT_COLLECTION = 'artifacts';
export const ARTIFACT_KIND_CAPTURE = 'capture';
export const ARTIFACT_STATUS_COMMITTED = 'committed';

// Ratified bounds (docs/correction-plan.md retention row; user-ratified).
export const MAX_ARTIFACT_RECORDS = 10000;
export const MAX_ARTIFACT_FILES_TOTAL = 100000;
export const MAX_REGISTRY_JSON_BYTES = 16 * 1024 * 1024;

export const ARTIFACT_REGISTRY_ERROR_CODES = Object.freeze({
  QUARANTINED: 'ARTIFACT_REGISTRY_QUARANTINED',
  BOUNDS_EXCEEDED: 'ARTIFACT_REGISTRY_BOUNDS_EXCEEDED',
  BOUNDS_LATCHED: 'ARTIFACT_REGISTRY_BOUNDS_LATCHED',
  DUPLICATE_ID: 'ARTIFACT_REGISTRY_DUPLICATE_ID',
  INVALID_RECORD: 'ARTIFACT_REGISTRY_INVALID_RECORD',
  STORE_UNAVAILABLE: 'ARTIFACT_REGISTRY_STORE_UNAVAILABLE',
  RECOVERY_CONFIRMATION_REQUIRED: 'ARTIFACT_REGISTRY_RECOVERY_CONFIRMATION_REQUIRED',
  CONFIRM_REQUIRED: 'ARTIFACT_REGISTRY_CONFIRM_REQUIRED',
});

// Ratified bounds as a single injectable object. Production uses these
// constants; tests inject small bounds (same injectable-testability pattern as
// `now`/`uid`) so latch/recovery behavior is fast and deterministic.
export const DEFAULT_BOUNDS = Object.freeze({
  maxRecords: MAX_ARTIFACT_RECORDS,
  maxFilesTotal: MAX_ARTIFACT_FILES_TOTAL,
  maxJsonBytes: MAX_REGISTRY_JSON_BYTES,
});

// Strict field allowlists. Anything outside these sets is rejected so that no
// URL, page content, or credential can ever be persisted in a record.
const RECORD_FIELDS = new Set(['schema', 'id', 'kind', 'status', 'committedAt', 'root', 'files']);
const ROOT_FIELDS = new Set(['path', 'dev', 'ino']);
const FILE_FIELDS = new Set(['path', 'dev', 'ino', 'sha256', 'size']);

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function unknownKeys(value, allowed) {
  return Object.keys(value).filter((key) => !allowed.has(key));
}

function isNonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0;
}

function isPositiveInteger(value) {
  return Number.isInteger(value) && value > 0;
}

function isAbsoluteRootPath(value) {
  if (typeof value !== 'string' || value === '' || value.includes('\0')) return false;
  return path.posix.isAbsolute(value) || path.win32.isAbsolute(value);
}

function isValidCommittedAt(value) {
  return typeof value === 'string' && value !== '' && Number.isFinite(Date.parse(value));
}

// Canonical dedup key for a relative file path. The registry stores relative
// paths with '/' separators (matching the capture inventory), so posix
// normalization is the canonical form; isSafeRelativeFilePath has already
// rejected traversal/absolute/NUL forms under BOTH platform semantics.
function normalizedRelativeKey(relativePath) {
  return path.posix.normalize(relativePath);
}

/**
 * Strictly validate a single artifact record.
 * Returns { ok: true, record: <normalized clean record> } or
 *         { ok: false, reason: <string> }.
 * This function is total: it never throws, regardless of input.
 */
export function validateArtifactRecord(raw) {
  try {
    if (!isPlainObject(raw)) return { ok: false, reason: 'record is not an object' };
    const extra = unknownKeys(raw, RECORD_FIELDS);
    if (extra.length > 0) return { ok: false, reason: `unexpected field(s): ${extra.join(',')}` };

    if (raw.schema !== ARTIFACT_SCHEMA) return { ok: false, reason: `unsupported schema ${JSON.stringify(String(raw.schema)).slice(0, 64)}` };
    if (typeof raw.id !== 'string' || raw.id === '') return { ok: false, reason: 'id must be a non-empty string' };
    if (raw.kind !== ARTIFACT_KIND_CAPTURE) return { ok: false, reason: `unsupported kind ${JSON.stringify(String(raw.kind)).slice(0, 64)}` };
    if (typeof raw.status !== 'string' || raw.status === '') return { ok: false, reason: 'status must be a non-empty string' };
    if (!isValidCommittedAt(raw.committedAt)) return { ok: false, reason: 'committedAt must be a valid ISO-8601 string' };

    if (!isPlainObject(raw.root)) return { ok: false, reason: 'root must be an object' };
    const rootExtra = unknownKeys(raw.root, ROOT_FIELDS);
    if (rootExtra.length > 0) return { ok: false, reason: `unexpected root field(s): ${rootExtra.join(',')}` };
    if (!isAbsoluteRootPath(raw.root.path)) return { ok: false, reason: 'root.path must be an absolute path' };
    if (!isNonNegativeInteger(raw.root.dev)) return { ok: false, reason: 'root.dev must be a non-negative integer' };
    if (!isPositiveInteger(raw.root.ino)) return { ok: false, reason: 'root.ino must be a positive integer' };

    if (!Array.isArray(raw.files)) return { ok: false, reason: 'files must be an array' };
    const files = [];
    const seenPaths = new Set();
    for (const entry of raw.files) {
      if (!isPlainObject(entry)) return { ok: false, reason: 'file entry must be an object' };
      const fileExtra = unknownKeys(entry, FILE_FIELDS);
      if (fileExtra.length > 0) return { ok: false, reason: `unexpected file field(s): ${fileExtra.join(',')}` };
      if (!isSafeRelativeFilePath(entry.path)) return { ok: false, reason: `invalid file path ${JSON.stringify(String(entry.path)).slice(0, 80)}` };
      if (!isNonNegativeInteger(entry.dev)) return { ok: false, reason: 'file.dev must be a non-negative integer' };
      if (!isPositiveInteger(entry.ino)) return { ok: false, reason: 'file.ino must be a positive integer' };
      if (entry.sha256 !== undefined && (typeof entry.sha256 !== 'string' || !SHA256_PATTERN.test(entry.sha256))) {
        return { ok: false, reason: 'file.sha256 must be 64 lowercase hex characters when present' };
      }
      if (entry.size !== undefined && !isNonNegativeInteger(entry.size)) {
        return { ok: false, reason: 'file.size must be a non-negative integer when present' };
      }
      const key = normalizedRelativeKey(entry.path);
      if (seenPaths.has(key)) return { ok: false, reason: `duplicate file path ${JSON.stringify(entry.path).slice(0, 80)}` };
      seenPaths.add(key);
      const file = { path: entry.path, dev: entry.dev, ino: entry.ino };
      if (entry.sha256 !== undefined) file.sha256 = entry.sha256;
      if (entry.size !== undefined) file.size = entry.size;
      files.push(file);
    }

    return {
      ok: true,
      record: {
        schema: ARTIFACT_SCHEMA,
        id: raw.id,
        kind: raw.kind,
        status: raw.status,
        committedAt: raw.committedAt,
        root: { path: raw.root.path, dev: raw.root.dev, ino: raw.root.ino },
        files,
      },
    };
  } catch {
    return { ok: false, reason: 'record validation failed' };
  }
}

/**
 * Validate an entire restored collection.
 * Returns { ok: true, records, candidates, quarantined: 0, reasons: [] } when
 * every record is valid, where `candidates` is the subset that is kind
 * 'capture' AND status 'committed' (the only retention-eligible records).
 * Returns { ok: false, quarantined, reasons, records: [], candidates: [] }
 * when ANY record is invalid or any cross-record duplicate exists — the whole
 * registry is quarantined (fail closed).
 * This function is total: it never throws.
 */
export function validateRegistryRecords(items) {
  try {
    if (!Array.isArray(items)) {
      return { ok: false, quarantined: 1, reasons: ['collection is not an array'], records: [], candidates: [] };
    }
    const records = [];
    const candidates = [];
    const reasons = [];
    let quarantined = 0;
    const seenIds = new Set();
    const seenFileKeys = new Set();
    for (let index = 0; index < items.length; index += 1) {
      const result = validateArtifactRecord(items[index]);
      if (!result.ok) {
        quarantined += 1;
        reasons.push(`record[${index}]: ${result.reason}`);
        continue;
      }
      const record = result.record;
      if (seenIds.has(record.id)) {
        quarantined += 1;
        reasons.push(`record[${index}]: duplicate id ${JSON.stringify(record.id).slice(0, 80)}`);
        continue;
      }
      const fileKeys = record.files.map((file) => `${record.root.path}${file.path}`);
      if (fileKeys.some((key) => seenFileKeys.has(key))) {
        quarantined += 1;
        reasons.push(`record[${index}]: duplicate file claimed by another record`);
        continue;
      }
      seenIds.add(record.id);
      for (const key of fileKeys) seenFileKeys.add(key);
      records.push(record);
      if (record.kind === ARTIFACT_KIND_CAPTURE && record.status === ARTIFACT_STATUS_COMMITTED) {
        candidates.push(record);
      }
    }
    if (quarantined > 0) {
      return { ok: false, quarantined, reasons, records: [], candidates: [] };
    }
    return { ok: true, records, candidates, quarantined: 0, reasons: [] };
  } catch {
    return { ok: false, quarantined: Array.isArray(items) ? items.length : 1, reasons: ['registry validation failed'], records: [], candidates: [] };
  }
}

/**
 * Measure a registry record set: record count, total exact-file count, and
 * the serialized JSON byte length. Total (never throws).
 */
export function measureRegistry(records) {
  try {
    const list = Array.isArray(records) ? records : [];
    const files = list.reduce((total, record) => total + (Array.isArray(record?.files) ? record.files.length : 0), 0);
    let jsonBytes = 0;
    try {
      jsonBytes = Buffer.byteLength(JSON.stringify(list), 'utf8');
    } catch {
      jsonBytes = Number.POSITIVE_INFINITY;
    }
    return { records: list.length, files, jsonBytes };
  } catch {
    return { records: 0, files: 0, jsonBytes: Number.POSITIVE_INFINITY };
  }
}

/**
 * Check whether adding `newRecord` to `existingRecords` stays within `bounds`
 * (default: the ratified constants). Cheap bounds (records, files) are checked
 * before the serialized-JSON bound so an over-count registry never pays for a
 * stringify. Returns { ok: true, bounds } or { ok: false, reason, bounds }.
 * Overflow never evicts: this only ever reports rejection.
 */
export function checkRegistrationBounds(existingRecords, newRecord, bounds = DEFAULT_BOUNDS) {
  const existing = Array.isArray(existingRecords) ? existingRecords : [];
  const recordCount = existing.length + 1;
  if (recordCount > bounds.maxRecords) {
    return { ok: false, reason: 'records', bounds: { records: recordCount, maxRecords: bounds.maxRecords } };
  }
  const existingFiles = existing.reduce((total, record) => total + (Array.isArray(record?.files) ? record.files.length : 0), 0);
  const newFiles = Array.isArray(newRecord?.files) ? newRecord.files.length : 0;
  const fileCount = existingFiles + newFiles;
  if (fileCount > bounds.maxFilesTotal) {
    return { ok: false, reason: 'files', bounds: { files: fileCount, maxFilesTotal: bounds.maxFilesTotal } };
  }
  const { jsonBytes } = measureRegistry([...existing, newRecord]);
  if (jsonBytes > bounds.maxJsonBytes) {
    return { ok: false, reason: 'json', bounds: { jsonBytes, maxJsonBytes: bounds.maxJsonBytes } };
  }
  return { ok: true, bounds: { records: recordCount, files: fileCount, jsonBytes } };
}

/**
 * Determine whether an existing record set already EXCEEDS `bounds` (strictly
 * over — at the exact cap is within bounds). Cheap counts first; the serialized
 * JSON size is only computed when the count bounds pass. Returns
 * { over: boolean, reason, measured }.
 */
export function isOverBounds(records, bounds = DEFAULT_BOUNDS) {
  const list = Array.isArray(records) ? records : [];
  const recordCount = list.length;
  if (recordCount > bounds.maxRecords) {
    return { over: true, reason: 'records', measured: { records: recordCount, maxRecords: bounds.maxRecords } };
  }
  const fileCount = list.reduce((total, record) => total + (Array.isArray(record?.files) ? record.files.length : 0), 0);
  if (fileCount > bounds.maxFilesTotal) {
    return { over: true, reason: 'files', measured: { records: recordCount, files: fileCount, maxFilesTotal: bounds.maxFilesTotal } };
  }
  const { jsonBytes } = measureRegistry(list);
  if (jsonBytes > bounds.maxJsonBytes) {
    return { over: true, reason: 'json', measured: { records: recordCount, files: fileCount, jsonBytes, maxJsonBytes: bounds.maxJsonBytes } };
  }
  return { over: false, reason: null, measured: { records: recordCount, files: fileCount, jsonBytes } };
}

/**
 * Create an artifact registry over a state-store collection.
 *
 * `collection` must provide read() -> Promise<Array> and write(items) ->
 * Promise, and may provide recover({ acceptDataLoss }) (the state-store
 * 'artifacts' collection provides all three). All mutating operations are
 * serialized through a single read-modify-write queue.
 */
export function createArtifactRegistry({ collection, now = () => new Date(), bounds = DEFAULT_BOUNDS } = {}) {
  if (!collection || typeof collection.read !== 'function' || typeof collection.write !== 'function') {
    throw new TypeError('createArtifactRegistry requires a collection with read() and write().');
  }

  let queue = Promise.resolve();
  // Quarantine/store latch: set on validation or store-read failure; clears on
  // a clean load. Disables retention + registrations.
  let latch = null;
  // GLOBAL bounds latch: engaged when any records/files/JSON bound overflows
  // (a rejected over-cap registration, or an over-bounds restore). While
  // engaged it GLOBALLY disables retention and rejects new registrations. It
  // clears ONLY through explicit confirmed recovery (pruneEmptyRecords with
  // confirm:true) that re-evaluates capacity — never automatically.
  let boundsLatch = null;
  let lastBoundsRejection = null;

  const engageBoundsLatch = (reason, measured) => {
    if (!boundsLatch) {
      boundsLatch = {
        code: ARTIFACT_REGISTRY_ERROR_CODES.BOUNDS_LATCHED,
        reason: String(reason).slice(0, 300),
        at: now().toISOString(),
        measured,
      };
    }
    return boundsLatch;
  };

  const enqueue = (operation) => {
    const run = queue.then(() => operation());
    // The queue always continues; a failed operation never poisons later work.
    queue = run.then(() => undefined, () => undefined);
    return run;
  };

  const latchNow = (code, reason, { transient = false, quarantined } = {}) => {
    latch = {
      code,
      reason: String(reason).slice(0, 300),
      at: now().toISOString(),
      transient,
      ...(quarantined !== undefined ? { quarantined } : {}),
    };
    return latch;
  };

  // Read + strictly validate the collection. Must only be called from inside
  // an enqueued operation. Returns { ok: true, records, candidates } or
  // { ok: false, latched: true, code, reason }. Never throws.
  async function loadValidated() {
    let items;
    try {
      items = await collection.read();
    } catch (error) {
      // Store-level failure (decrypt/auth/I/O/latch). Fail closed: disable
      // retention and preserve the original encrypted bytes (no write).
      const transient = error?.transient === true;
      const latched = latchNow(error?.code ?? ARTIFACT_REGISTRY_ERROR_CODES.STORE_UNAVAILABLE, 'store read failed', { transient });
      return { ok: false, latched: true, code: latched.code, reason: latched.reason, transient };
    }
    const validation = validateRegistryRecords(items);
    if (!validation.ok) {
      const latched = latchNow(ARTIFACT_REGISTRY_ERROR_CODES.QUARANTINED, validation.reasons.join('; '), { quarantined: validation.quarantined });
      return { ok: false, latched: true, code: latched.code, reason: latched.reason, quarantined: validation.quarantined };
    }
    // Clean read: clear any prior quarantine/store latch (e.g. after explicit
    // recovery). The GLOBAL bounds latch is separate and is never cleared here.
    latch = null;
    // Restore-time overflow: an over-bounds registry GLOBALLY disables
    // retention and rejects registrations until explicit confirmed recovery.
    const over = isOverBounds(validation.records, bounds);
    if (over.over) engageBoundsLatch(over.reason, over.measured);
    return { ok: true, records: validation.records, candidates: validation.candidates };
  }

  const ready = enqueue(async () => {
    await loadValidated();
  });
  // Initialization failures are latched and reported via health(); never an
  // unhandled rejection.
  void ready.catch(() => {});

  async function registerCapture({ id, root, files, committedAt } = {}) {
    return enqueue(async () => {
      // The registry controls schema/kind/status; the caller only supplies the
      // capture identity, root identity, exact file inventory, and commit time.
      const record = {
        schema: ARTIFACT_SCHEMA,
        id,
        kind: ARTIFACT_KIND_CAPTURE,
        status: ARTIFACT_STATUS_COMMITTED,
        committedAt: committedAt ?? now().toISOString(),
        root,
        files,
      };
      const recordValidation = validateArtifactRecord(record);
      if (!recordValidation.ok) {
        return { ok: false, code: ARTIFACT_REGISTRY_ERROR_CODES.INVALID_RECORD, reason: recordValidation.reason };
      }
      const normalized = recordValidation.record;

      const loaded = await loadValidated();
      if (!loaded.ok) {
        return { ok: false, code: loaded.code ?? ARTIFACT_REGISTRY_ERROR_CODES.QUARANTINED, reason: loaded.reason, latched: true };
      }
      // GLOBAL bounds latch: while engaged, ALL new registrations are rejected
      // until explicit confirmed recovery (pruneEmptyRecords with confirm:true).
      if (boundsLatch) {
        return { ok: false, code: ARTIFACT_REGISTRY_ERROR_CODES.BOUNDS_LATCHED, reason: boundsLatch.reason, latched: true, boundsLatch: { reason: boundsLatch.reason, at: boundsLatch.at } };
      }
      if (loaded.records.some((existing) => existing.id === normalized.id)) {
        return { ok: false, code: ARTIFACT_REGISTRY_ERROR_CODES.DUPLICATE_ID, reason: `duplicate id ${JSON.stringify(normalized.id).slice(0, 80)}` };
      }
      // Reject BEFORE the write; overflow never evicts existing provenance and
      // engages the GLOBAL bounds latch (retention disabled + registrations
      // rejected until explicit confirmed recovery).
      const boundsCheck = checkRegistrationBounds(loaded.records, normalized, bounds);
      if (!boundsCheck.ok) {
        lastBoundsRejection = { reason: boundsCheck.reason, at: now().toISOString(), bounds: boundsCheck.bounds };
        engageBoundsLatch(boundsCheck.reason, boundsCheck.bounds);
        return { ok: false, code: ARTIFACT_REGISTRY_ERROR_CODES.BOUNDS_EXCEEDED, reason: boundsCheck.reason, bounds: boundsCheck.bounds, latched: true };
      }
      try {
        await collection.write([...loaded.records, normalized]);
      } catch (error) {
        return {
          ok: false,
          code: error?.code ?? ARTIFACT_REGISTRY_ERROR_CODES.STORE_UNAVAILABLE,
          reason: 'store write failed',
          transient: error?.transient === true,
        };
      }
      return { ok: true, record: normalized };
    });
  }

  // The single entry point for retention. Returns only validated, committed
  // capture records; returns { ok: false, latched: true } when the registry is
  // quarantined or unreadable (deletion disabled).
  async function retentionGate() {
    return enqueue(async () => {
      const loaded = await loadValidated();
      if (!loaded.ok) {
        return { ok: false, latched: true, code: loaded.code, reason: loaded.reason, records: [] };
      }
      // GLOBAL bounds latch disables retention for ALL records until explicit
      // confirmed recovery — not merely for an overflowed artifact.
      if (boundsLatch) {
        return { ok: false, latched: true, code: boundsLatch.code, reason: boundsLatch.reason, records: [] };
      }
      return { ok: true, latched: false, records: loaded.candidates };
    });
  }

  // Registration/capacity PREFLIGHT (additive, read-only): report whether a
  // new capture registration could currently be accepted, WITHOUT writing
  // anything (zero registry writes, zero filesystem side effects).
  //   { ok: true }                                                    — not latched;
  //   { ok: false, code, reason, latched, transient, boundsLatch }    — rejection state.
  // `transient:true` marks an UNCERTAIN (retryable store I/O) condition;
  // `boundsLatch:true` marks the GLOBAL bounds latch. Callers fail fast BEFORE
  // side effects only on a DETERMINISTIC rejection (latched && !transient);
  // uncertain conditions defer to the post-commit registration, which reports
  // retention_registered:false and retains the artifact.
  //
  // This intentionally does NOT reject merely for sitting AT the exact
  // record/file cap: reaching the cap is allowed and only a cap+1 overflow
  // engages the GLOBAL latch, so the ratified post-side-effect overflow path
  // (commit + retention_registered:false) is preserved.
  async function preflightRegistration() {
    return enqueue(async () => {
      const loaded = await loadValidated();
      if (!loaded.ok) {
        return {
          ok: false,
          code: loaded.code ?? ARTIFACT_REGISTRY_ERROR_CODES.QUARANTINED,
          reason: loaded.reason,
          latched: true,
          transient: loaded.transient === true,
          boundsLatch: false,
        };
      }
      if (boundsLatch) {
        return { ok: false, code: boundsLatch.code, reason: boundsLatch.reason, latched: true, transient: false, boundsLatch: true };
      }
      return { ok: true, latched: false, transient: false, boundsLatch: false };
    });
  }

  // Remove confirmed-deleted (or confirmed-absent) file entries from a record.
  // The caller (retention) only passes paths whose removal or ENOENT was
  // confirmed; the registry never prunes on its own initiative.
  async function pruneFiles(recordId, paths) {
    return enqueue(async () => {
      const loaded = await loadValidated();
      if (!loaded.ok) {
        return { ok: false, code: loaded.code, reason: loaded.reason, latched: true, pruned: [] };
      }
      const pruneSet = new Set(Array.isArray(paths) ? paths : []);
      if (pruneSet.size === 0) return { ok: true, pruned: [] };
      let changed = false;
      const pruned = [];
      const next = loaded.records.map((record) => {
        if (record.id !== recordId) return record;
        const keptFiles = [];
        for (const file of record.files) {
          if (pruneSet.has(file.path)) {
            changed = true;
            pruned.push(file.path);
          } else {
            keptFiles.push(file);
          }
        }
        return changed ? { ...record, files: keptFiles } : record;
      });
      if (!changed) return { ok: true, pruned: [] };
      try {
        await collection.write(next);
      } catch (error) {
        return { ok: false, code: error?.code ?? ARTIFACT_REGISTRY_ERROR_CODES.STORE_UNAVAILABLE, reason: 'store write failed', pruned: [] };
      }
      return { ok: true, pruned };
    });
  }

  // Automatically prune a record ONLY when every one of its files has been
  // confirmed removed or ENOENT (i.e. it now has zero file entries). Live
  // provenance — any record that still has a file entry — is never pruned, and
  // no parent/root directory is ever touched (this only edits registry state).
  async function pruneRecordIfEmpty(recordId) {
    return enqueue(async () => {
      const loaded = await loadValidated();
      if (!loaded.ok) {
        return { ok: false, code: loaded.code, reason: loaded.reason, latched: true, pruned: false };
      }
      const record = loaded.records.find((entry) => entry.id === recordId);
      if (!record || record.files.length > 0) {
        return { ok: true, pruned: false }; // live record or already gone — never prune
      }
      const next = loaded.records.filter((entry) => entry.id !== recordId);
      try {
        await collection.write(next);
      } catch (error) {
        return { ok: false, code: error?.code ?? ARTIFACT_REGISTRY_ERROR_CODES.STORE_UNAVAILABLE, reason: 'store write failed', pruned: false };
      }
      return { ok: true, pruned: true, id: recordId };
    });
  }

  // Explicit recover/prune API (requires confirm:true). Prunes ONLY empty
  // records (zero file entries — every file already confirmed removed/ENOENT)
  // and re-evaluates capacity. Live records are never pruned/evicted. If the
  // remaining live records still exceed a bound, the GLOBAL bounds latch stays
  // engaged; otherwise it is cleared (retention + registrations re-enabled).
  async function pruneEmptyRecords({ confirm = false } = {}) {
    return enqueue(async () => {
      if (confirm !== true) {
        return { ok: false, code: ARTIFACT_REGISTRY_ERROR_CODES.CONFIRM_REQUIRED, reason: 'pruneEmptyRecords requires confirm: true' };
      }
      const loaded = await loadValidated();
      if (!loaded.ok) {
        // Quarantine/store latch: cannot read valid records to prune. Full
        // recover({ acceptDataLoss: true }) is required first.
        return { ok: false, code: loaded.code, reason: loaded.reason, latched: true, pruned: [] };
      }
      const emptyIds = loaded.records.filter((record) => record.files.length === 0).map((record) => record.id);
      const next = loaded.records.filter((record) => record.files.length > 0);
      if (emptyIds.length > 0) {
        try {
          await collection.write(next);
        } catch (error) {
          return { ok: false, code: error?.code ?? ARTIFACT_REGISTRY_ERROR_CODES.STORE_UNAVAILABLE, reason: 'store write failed', pruned: [] };
        }
      }
      // Re-evaluate capacity against the remaining LIVE records.
      const over = isOverBounds(next, bounds);
      const capacityOk = !over.over;
      if (capacityOk) {
        boundsLatch = null;
        lastBoundsRejection = null;
      } else {
        engageBoundsLatch(over.reason, over.measured);
      }
      return {
        ok: true,
        pruned: emptyIds,
        remaining: next.length,
        capacityOk,
        boundsLatchEngaged: boundsLatch !== null,
        bounds: over.measured,
      };
    });
  }

  async function health() {
    return enqueue(async () => {
      const loaded = await loadValidated();
      const records = loaded.ok ? loaded.records : [];
      const measured = measureRegistry(records);
      // Degraded health reflects an ENGAGED latch: a quarantine/store failure
      // or the GLOBAL bounds latch (overflow). Bounds utilization is reported
      // for visibility; the latch — not mere proximity to a bound — drives
      // status. Overflow never evicts provenance.
      const boundsPressure = measured.records >= bounds.maxRecords
        || measured.files >= bounds.maxFilesTotal
        || measured.jsonBytes >= bounds.maxJsonBytes
        || lastBoundsRejection !== null;
      const degraded = !loaded.ok || latch !== null || boundsLatch !== null;
      return {
        ok: !degraded,
        status: degraded ? 'degraded' : 'ok',
        latched: latch !== null || boundsLatch !== null,
        latch: latch ? { code: latch.code, reason: latch.reason, at: latch.at, transient: latch.transient, ...(latch.quarantined !== undefined ? { quarantined: latch.quarantined } : {}) } : null,
        boundsLatch: boundsLatch ? { code: boundsLatch.code, reason: boundsLatch.reason, at: boundsLatch.at, measured: boundsLatch.measured } : null,
        bounds: {
          records: measured.records,
          files: measured.files,
          jsonBytes: measured.jsonBytes,
          maxRecords: bounds.maxRecords,
          maxFilesTotal: bounds.maxFilesTotal,
          maxJsonBytes: bounds.maxJsonBytes,
        },
        boundsPressure,
        candidates: loaded.ok ? loaded.candidates.length : 0,
        lastBoundsRejection,
      };
    });
  }

  // Explicit recovery: clears the collection THROUGH the state store (which
  // preserves the original encrypted bytes as a .corrupt- backup) and clears
  // the latch. Requires acceptDataLoss: true, matching the state-store
  // recovery contract. The parent wires the user-facing recovery tool.
  async function recover({ acceptDataLoss = false } = {}) {
    return enqueue(async () => {
      if (acceptDataLoss !== true) {
        return { ok: false, code: ARTIFACT_REGISTRY_ERROR_CODES.RECOVERY_CONFIRMATION_REQUIRED };
      }
      try {
        if (typeof collection.recover === 'function') await collection.recover({ acceptDataLoss: true });
        else await collection.write([]);
      } catch (error) {
        return { ok: false, code: error?.code ?? ARTIFACT_REGISTRY_ERROR_CODES.STORE_UNAVAILABLE, reason: 'recovery failed' };
      }
      latch = null;
      boundsLatch = null;
      lastBoundsRejection = null;
      return { ok: true };
    });
  }

  // Drain the serialized read-modify-write queue: resolves after every
  // previously-queued operation has settled (successfully or not). The parent
  // awaits this before state.close()/dispose so no registry work is in flight
  // when the state store releases its writer lock. It performs no I/O itself.
  async function settle() {
    return enqueue(async () => undefined);
  }

  return { ready, registerCapture, retentionGate, preflightRegistration, pruneFiles, pruneRecordIfEmpty, pruneEmptyRecords, health, recover, settle };
}
