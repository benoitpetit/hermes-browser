import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { toolError } from './errors.mjs';
import { appendOutputFile, configuredOutputRoots, ensurePrivateDirectory, resolveOutputPath, writeOutputFile } from './path-policy.mjs';
import { ERASURE_METADATA, applyExactFileRetention, isSafeRelativeFilePath } from './retention.mjs';

const STATE_RECOVERY_REQUIRED = 'STATE_RECOVERY_REQUIRED';
const STATE_QUARANTINED_RECORDS = 'STATE_QUARANTINED_RECORDS';
const SAFE_ERROR_CODES = new Set([
  'STATE_STORE_ERROR',
  'STATE_INVALID_COLLECTION',
  'STATE_KEY_INVALID',
  'STATE_KEY_UNAVAILABLE',
  'STATE_DIRECTORY_UNAVAILABLE',
  'STATE_READ_FAILED',
  'STATE_WRITE_FAILED',
  'STATE_DECRYPT_FAILED',
  'STATE_MALFORMED_JSON',
  'STATE_UNSUPPORTED_VERSION',
  'STATE_NON_ARRAY_PLAINTEXT',
  'STATE_RECOVERY_REQUIRED',
  'STATE_RECOVERY_CONFIRMATION_REQUIRED',
  'STATE_LOCKED',
  'STATE_WORKER_UNAVAILABLE',
  'STATE_WORKER_FAILED',
  'STATE_QUARANTINED_RECORDS',
]);
const MAX_CONSECUTIVE_ERRORS = 5;
const MAX_DEDUP_KEYS = 10000;
const MAX_EVENTS = 10000;
// REL-13 design-review turn 2/3: ratified bound on the exact retention file
// inventory per watcher (aligned with MAX_EVENTS). Exported so tests and
// reviewers can pin the exact ratified value.
export const MAX_RETENTION_FILES = 10000;

/**
 * Evaluate a persisted retention inventory (design-review turn 3, no silent
 * eviction). Returns { ok: true, files } or { ok: false, reason }:
 *   - absent/null field (legacy record) → ok with an EMPTY inventory (zero
 *     retention candidates; NOT quarantined);
 *   - more entries than the ratified bound → 'inventory-over-limit';
 *   - any malformed entry (bad shape, unsafe/absolute/traversal path,
 *     unverifiable dev+ino identity) → 'invalid-inventory-entry';
 *   - duplicate paths → 'duplicate-inventory-path'.
 * Over-limit, invalid, or duplicate inventories are NEVER silently trimmed:
 * the caller quarantines the record (raw bytes preserved, zero rewrite).
 */
function evaluateRetentionInventory(raw, maxRetentionFiles) {
  if (raw === undefined || raw === null) return { ok: true, files: [] };
  if (!Array.isArray(raw)) return { ok: false, reason: 'invalid-inventory-shape', files: [] };
  if (raw.length > maxRetentionFiles) return { ok: false, reason: 'inventory-over-limit', files: [] };
  const files = [];
  const seen = new Set();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, reason: 'invalid-inventory-entry', files: [] };
    }
    if (!isSafeRelativeFilePath(entry.path)) return { ok: false, reason: 'invalid-inventory-entry', files: [] };
    if (!Number.isInteger(entry.dev) || !Number.isInteger(entry.ino) || entry.ino <= 0) {
      return { ok: false, reason: 'invalid-inventory-entry', files: [] };
    }
    if (seen.has(entry.path)) return { ok: false, reason: 'duplicate-inventory-path', files: [] };
    seen.add(entry.path);
    files.push({ path: entry.path, dev: entry.dev, ino: entry.ino });
  }
  return { ok: true, files };
}
const digest = (value) => createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex').slice(0, 16);
const rows = (value) => Array.isArray(value) ? value : Array.isArray(value?.rows) ? value.rows : [];
const networkKey = (row) => String(row?.requestId ?? row?.id ?? row?.url ?? JSON.stringify(row)).slice(0, 240);
const consoleKey = (row) => `${row?.timestamp ?? ''}:${row?.level ?? ''}:${String(row?.text ?? row?.message ?? '')}`;
const errorMessage = (error) => error instanceof Error ? error.message : String(error);
const counter = (value) => Number.isInteger(value) && value >= 0 ? value : 0;
const eventKind = (method) => {
  if (method === 'Runtime.consoleAPICalled' || method === 'Runtime.exceptionThrown') return 'console';
  if (String(method).startsWith('Network.')) return 'network';
  if (method === 'Page.frameNavigated') return 'dom';
  return 'cdp';
};

function watchAbortError(signal, stillRunning = false) {
  const error = signal?.reason instanceof Error
    ? signal.reason
    : new DOMException('The operation was aborted.', 'AbortError');
  if (stillRunning) {
    try { error.stillRunning = true; } catch { /* frozen caller reason */ }
  }
  return error;
}

function throwIfWatchAborted(signal) {
  if (signal?.aborted) throw watchAbortError(signal);
}

function isWatchCancellation(error, signal) {
  return error?.name === 'AbortError'
    || error?.code === 'ABORT_ERR'
    || error?.code === 'BRIDGE_ABORTED'
    || (signal?.aborted === true && error?.stillRunning === true);
}

// Watchers outlive the individual start call, so each watcher retains its own
// signal rather than relying on a module-global async context. The local race
// is only a fallback for transports that ignore AbortSignal; abort-aware
// brokers settle through their own rejection path without stillRunning.
function watchRequest(broker, watcher, method, params, timeoutMs, options = {}) {
  const signal = Object.prototype.hasOwnProperty.call(options, 'signal')
    ? options.signal
    : watcher?.signal ?? null;
  throwIfWatchAborted(signal);
  if (!signal) {
    if (timeoutMs === undefined && Object.keys(options).length === 0) {
      return broker.request(method, params);
    }
    return broker.request(method, params, timeoutMs, options);
  }
  let raw;
  try {
    raw = broker.request(method, params, timeoutMs, { ...options, signal });
  } catch (error) {
    return Promise.reject(error);
  }
  if (typeof signal.addEventListener !== 'function') return Promise.resolve(raw);
  return new Promise((resolve, reject) => {
    let settled = false;
    let rawSettled = false;
    let abortTimer = null;
    const cleanup = () => {
      if (abortTimer !== null) clearTimeout(abortTimer);
      abortTimer = null;
      signal.removeEventListener('abort', onAbort);
    };
    const onRawResolve = (value) => {
      rawSettled = true;
      if (settled) return;
      settled = true;
      cleanup();
      if (signal.aborted) reject(watchAbortError(signal));
      else resolve(value);
    };
    const onRawReject = (error) => {
      rawSettled = true;
      if (settled) return;
      settled = true;
      cleanup();
      reject(signal.aborted && !isWatchCancellation(error, signal) ? watchAbortError(signal) : error);
    };
    const onAbort = () => {
      abortTimer = setTimeout(() => {
        abortTimer = null;
        if (settled || rawSettled) return;
        settled = true;
        cleanup();
        reject(watchAbortError(signal, true));
      }, 0);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(raw).then(onRawResolve, onRawReject);
    if (signal.aborted) onAbort();
  });
}

export function createBoundedKeySet(limit = MAX_DEDUP_KEYS) {
  if (!Number.isInteger(limit) || limit < 1) throw new TypeError('Key-set limit must be a positive integer.');
  const keys = new Set();
  const api = {
    has(key) {
      if (!keys.has(key)) return false;
      keys.delete(key);
      keys.add(key);
      return true;
    },
    add(key) {
      if (keys.has(key)) keys.delete(key);
      keys.add(key);
      if (keys.size > limit) keys.delete(keys.keys().next().value);
      return api;
    },
    clear() {
      keys.clear();
    },
    get size() {
      return keys.size;
    },
  };
  return api;
}

export function createWatcherManager({ broker, now = () => Date.now(), outputRoot = process.cwd(), allowedRoots = configuredOutputRoots(), watchers: watchersStore = null, restore = true, maxRetentionFiles = MAX_RETENTION_FILES } = {}) {
  if (!broker || typeof broker.request !== 'function') throw new TypeError('A broker with request() is required.');
  // DESIGN-REVIEW-3: the per-watcher inventory bound is injectable for
  // deterministic boundary tests; the ratified default is MAX_RETENTION_FILES.
  if (!Number.isInteger(maxRetentionFiles) || maxRetentionFiles <= 0) {
    throw new TypeError('maxRetentionFiles must be a positive integer.');
  }
  const watchers = new Map();
  let sequence = 0;
  let detachListening = false;
  let disposed = false;
  let storeLatch = null;
  let quarantinedRecords = 0;
  let persistenceTail = Promise.resolve();

  // REVIEW-4: bounded retry for transient store I/O failures during restore.
  // Proven corruption never retries; persistent transient failures still
  // latch fail-closed after the bounded attempts.
  const MAX_TRANSIENT_RESTORE_ATTEMPTS = 3;
  const TRANSIENT_RESTORE_RETRY_MS = 10;

  const stateRecoveryError = () => {
    const error = new Error(
      'Watcher state requires explicit recovery before new watchers can be started; restart the server or create a new watcher manager after recovery.',
    );
    error.code = STATE_RECOVERY_REQUIRED;
    return error;
  };

  // REL-10: the first store failure wins and remains latched for this
  // manager's lifetime. Out-of-band store.recover() deliberately does not
  // clear it; central recovery requires restart with fresh manager instances.
  // REVIEW-4: transient store I/O failures latch fail-closed with an accurate
  // transient contract: recovery_required stays false and mutations throw the
  // transient code with a fixed retry/restart message — never
  // STATE_RECOVERY_REQUIRED and never destructive-recovery instructions.
  const latchStoreFailure = (operation, error) => {
    if (storeLatch) return;
    const fallback = operation === 'restore' ? 'STATE_READ_FAILED' : 'STATE_WRITE_FAILED';
    const code = SAFE_ERROR_CODES.has(error?.code) ? error.code : fallback;
    const transient = error?.transient === true;
    // Never echo raw error messages: they can contain paths or key material.
    // The transient message is fixed and only offers retry/restart.
    const message = transient
      ? `Watcher state is blocked by a transient store I/O error (${code}); no persisted state was changed. Retry the operation or restart the server to retry the restore.`
      : operation === 'restore'
        ? `Watcher state could not be restored (${code}); the persisted state was left untouched. Explicit recovery and a restart are required.`
        : `Watcher state could not be persisted (${code}). Explicit recovery and a restart are required.`;
    storeLatch = { code, message, transient };
    console.error(`hermes-browser: watcher state ${operation} failure latched (${code}${transient ? ', transient' : ''}); new watchers are blocked until restart.`);
  };

  // REVIEW-4: the mutation-blocking error matches the latched health contract
  // exactly. Transient latches throw the accurate transient code with
  // transient:true / recoveryRequired:false and the fixed retry/restart
  // message; corruption keeps STATE_RECOVERY_REQUIRED.
  const latchError = () => {
    if (storeLatch?.transient === true) {
      const error = new Error(storeLatch.message);
      error.code = storeLatch.code;
      error.transient = true;
      error.recoveryRequired = false;
      return error;
    }
    return stateRecoveryError();
  };

  function onTabDetached(message) {
    if (disposed || message?.method !== 'Hermes.tabDetached') return;
    const tabId = Number(message?.tab_id);
    if (!Number.isInteger(tabId) || tabId < 1) return;
    void stopForTab(tabId, 'tab_detached').catch((error) => {
      console.error(`hermes-browser: could not finalize detached watcher: ${errorMessage(error)}`);
    });
  }

  function syncDetachListener() {
    const supported = typeof broker.on === 'function' && typeof broker.off === 'function';
    const needed = !disposed && [...watchers.values()].some((watcher) => watcher.running);
    if (needed && supported && !detachListening) {
      broker.on('browser_event', onTabDetached);
      detachListening = true;
    } else if ((!needed || !supported) && detachListening) {
      broker.off('browser_event', onTabDetached);
      detachListening = false;
    }
  }

  function summary(watcher) {
    const startedAt = new Date(watcher.startedAt);
    const endedAt = watcher.stoppedAt ? new Date(watcher.stoppedAt) : null;
    return {
      watcher_id: watcher.id,
      status: watcher.running ? 'running' : 'stopped',
      mode: watcher.mode,
      tab_id: watcher.tab_id,
      interval_ms: watcher.intervalMs,
      duration_ms: watcher.durationMs,
      includes: {
        dom: watcher.includeDom,
        network: watcher.includeNetwork,
        console: watcher.includeConsole,
        screenshots: watcher.includeScreenshots,
      },
      output_dir: watcher.outputDir,
      started_at: startedAt.toISOString(),
      stopped_at: endedAt?.toISOString() ?? null,
      elapsed_ms: Math.max(0, (endedAt ?? now()) - watcher.startedAt),
      event_count: watcher.eventSeq,
      reason: watcher.reason,
      last_error: watcher.lastError,
      file_error: watcher.fileError,
      consecutive_errors: watcher.consecutiveErrors,
      total_errors: watcher.totalErrors,
      overflow: watcher.overflow,
    };
  }

  const serializableWatcher = (watcher) => ({
    id: watcher.id,
    mode: watcher.mode,
    tab_id: watcher.tab_id,
    intervalMs: watcher.intervalMs,
    durationMs: watcher.durationMs,
    includeDom: watcher.includeDom,
    includeNetwork: watcher.includeNetwork,
    includeConsole: watcher.includeConsole,
    includeScreenshots: watcher.includeScreenshots,
    outputDir: watcher.outputDir,
    maxEvents: watcher.maxEvents,
    startedAt: watcher.startedAt,
    stoppedAt: watcher.stoppedAt,
    reason: watcher.reason,
    lastError: watcher.lastError,
    fileError: watcher.fileError,
    consecutiveErrors: watcher.consecutiveErrors,
    totalErrors: watcher.totalErrors,
    overflow: watcher.overflow,
    eventSeq: watcher.eventSeq,
    events: watcher.events.slice(-200),
    persist: watcher.persist !== false,
    // REL-13 design-review turn 2/3: additive exact retention file inventory
    // (exact relative paths + dev/ino identity). Serialized in FULL — never
    // sliced: the inventory is bounded by construction at registration, and
    // restore quarantines over-limit records, so no silent eviction can occur.
    retentionFiles: Array.isArray(watcher.retentionFiles)
      ? watcher.retentionFiles.map((entry) => ({ path: entry.path, dev: entry.dev, ino: entry.ino }))
      : [],
    // DESIGN-REVIEW-3: persisted runtime overflow mark (retention disabled).
    retentionOverflow: watcher.retentionOverflow === true,
  });

  // Store writes are serialized and always snapshot the latest in-memory
  // collection when their queued turn begins. Background persistence never
  // rejects; direct starts use persistStarted to surface a failed write.
  // DESIGN-REVIEW-2 (scheduler precedent: persistentJobs()): EVERY store
  // write filters to persist!==false, so a persistent peer can never persist
  // an ephemeral (persist:false) watcher through a shared snapshot.
  const persistentWatchers = () => [...watchers.values()].filter((watcher) => watcher.persist !== false);
  const persistAll = () => {
    if (!watchersStore || storeLatch) return Promise.resolve(false);
    const result = persistenceTail.then(async () => {
      if (!watchersStore || storeLatch) return false;
      try {
        await watchersStore.write(persistentWatchers().map(serializableWatcher));
        return true;
      } catch (error) {
        latchStoreFailure('write', error);
        return false;
      }
    });
    persistenceTail = result.then(() => undefined, () => undefined);
    return result;
  };

  const persist = (watcher) => {
    if (!watchersStore || watcher.persist === false || storeLatch) return Promise.resolve(false);
    return persistAll();
  };

  const persistStarted = async (watcher) => {
    if (!watchersStore || watcher.persist === false) return;
    if (storeLatch || disposed) throw latchError();
    if (!await persistAll()) throw latchError();
  };

  const restoreWatchers = async () => {
    if (!watchersStore || !restore) return;
    let stored;
    for (let attempt = 1; ; attempt += 1) {
      try {
        stored = await watchersStore.read();
        if (!Array.isArray(stored)) throw new Error('watcher state is not an array');
        break;
      } catch (error) {
        // REVIEW-4: retry transient I/O failures a bounded number of times so
        // a one-shot EMFILE/EACCES-class blip heals without a restart.
        if (error?.transient === true && attempt < MAX_TRANSIENT_RESTORE_ATTEMPTS) {
          await new Promise((resolve) => setTimeout(resolve, TRANSIENT_RESTORE_RETRY_MS));
          continue;
        }
        latchStoreFailure('restore', error);
        return;
      }
    }
    let restored = 0;
    let quarantined = 0;
    for (const raw of stored) {
      // REVIEW-5: entries that would previously be silently skipped are
      // quarantined in place instead of dropped. Every other field keeps the
      // existing lenient restore defaults, so healthy restore behavior is
      // unchanged.
      if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || raw.id === '') {
        quarantined += 1;
        continue;
      }
      // REVIEW-7: duplicate IDs are quarantined invalid records too. The first
      // valid occurrence is restored; later duplicates would previously
      // overwrite it last-wins and be silently discarded on the next rewrite.
      if (watchers.has(raw.id)) {
        quarantined += 1;
        continue;
      }
      // DESIGN-REVIEW-2 (scheduler precedent 'ephemeral_job_persisted'): a raw
      // record carrying persist:false was leaked by an unfiltered peer
      // snapshot. It is quarantined in place — raw bytes preserved, zero
      // rewrite — and latches health/recovery like any other invalid record.
      if (raw.persist === false) {
        quarantined += 1;
        continue;
      }
      // DESIGN-REVIEW-3 (no silent eviction): an over-limit, invalid, or
      // duplicate retention inventory is NEVER silently trimmed. The record
      // is quarantined in place — raw bytes preserved, zero restore rewrite —
      // and latches health/recovery; retention is disabled while latched and
      // the record restores no candidates.
      const inventory = evaluateRetentionInventory(raw.retentionFiles, maxRetentionFiles);
      if (!inventory.ok) {
        quarantined += 1;
        continue;
      }
      const tabId = Number.isInteger(raw.tab_id) && raw.tab_id > 0 ? raw.tab_id : null;
      const intervalMs = Number.isInteger(raw.intervalMs) && raw.intervalMs >= 250 ? raw.intervalMs : 1000;
      const durationMs = Number.isInteger(raw.durationMs) && raw.durationMs >= 0 ? raw.durationMs : 0;
      const startedAt = Number.isFinite(raw.startedAt) ? raw.startedAt : now();
      const mode = raw.mode === 'events' ? 'events' : 'polling';
      const watcher = {
        id: raw.id,
        mode,
        tab_id: tabId,
        intervalMs,
        durationMs,
        deadline: durationMs > 0 ? startedAt + durationMs : 0,
        includeDom: raw.includeDom ?? true,
        includeNetwork: raw.includeNetwork ?? true,
        includeConsole: raw.includeConsole ?? true,
        includeScreenshots: raw.includeScreenshots ?? false,
        outputDir: typeof raw.outputDir === 'string' ? raw.outputDir : null,
        maxEvents: Number.isInteger(raw.maxEvents) && raw.maxEvents >= 10 ? Math.min(raw.maxEvents, MAX_EVENTS) : 1000,
        events: Array.isArray(raw.events) ? raw.events.slice(-200) : [],
        seenNetwork: createBoundedKeySet(),
        seenConsole: createBoundedKeySet(),
        eventSeq: counter(raw.eventSeq),
        running: false,
        consecutiveErrors: counter(raw.consecutiveErrors),
        totalErrors: counter(raw.totalErrors),
        startedAt,
        stoppedAt: Number.isFinite(raw.stoppedAt) ? raw.stoppedAt : now(),
        reason: typeof raw.reason === 'string' ? raw.reason : 'server_restart',
        lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
        fileError: typeof raw.fileError === 'string' ? raw.fileError : null,
        lastDomHash: null,
        overflow: Boolean(raw.overflow),
        listener: null,
        timer: null,
        sleepTimer: null,
        sleepResolve: null,
        finalizePromise: null,
        eventsStartAttempted: false,
        eventsStartSettled: null,
        eventsStartSettle: null,
        eventsStopSent: false,
        persist: raw.persist !== false,
        // REL-13 design-review turn 2/3: validated exact file inventory.
        // Legacy records without the field restore with an EMPTY inventory
        // (zero retention candidates); over-limit/invalid/duplicate
        // inventories never reach this literal (quarantined above).
        retentionFiles: inventory.files,
        // DESIGN-REVIEW-3: a persisted runtime overflow mark keeps the
        // watcher's retention disabled across restarts.
        retentionOverflow: raw.retentionOverflow === true,
      };
      if (!watcher.stoppedAt) {
        watcher.stoppedAt = now();
        watcher.reason = 'server_restart';
      }
      watchers.set(watcher.id, watcher);
      const match = /^watch_(\d+)$/.exec(watcher.id);
      if (match) sequence = Math.max(sequence, Number(match[1]));
      restored += 1;
    }
    if (quarantined > 0) {
      // REVIEW-5/REVIEW-7: malformed or duplicate persisted entries are
      // quarantined in place instead of being silently dropped or overwritten.
      // The raw bytes stay untouched in the store (no restore rewrite may
      // occur while quarantined), valid unique watchers remain read-only and
      // stopped, the invalid/duplicate count is exposed via health
      // quarantined_records, and new watchers are blocked with
      // STATE_RECOVERY_REQUIRED until explicit recovery and a restart.
      quarantinedRecords = quarantined;
      storeLatch = {
        code: STATE_QUARANTINED_RECORDS,
        message: `Watcher state contained ${quarantined} invalid or duplicate persisted ${quarantined === 1 ? 'entry' : 'entries'}; the original bytes were preserved unmodified and valid unique watchers remain read-only and stopped. Explicit recovery and a restart are required before new watchers can be started.`,
        transient: false,
      };
      console.error(`hermes-browser: watcher restore quarantined ${quarantined} invalid or duplicate persisted ${quarantined === 1 ? 'entry' : 'entries'}; new watchers are blocked until explicit recovery and restart.`);
      return;
    }
    if (restored > 0) await persistAll();
  };
  // The factory stays synchronous and performs no I/O. Every public operation
  // awaits ready; corruption latches and resolves it so health remains readable.
  const ready = Promise.resolve().then(restoreWatchers);
  ready.catch(() => {});

  function finalize(watcher, reason, signal = null) {
    if (watcher.finalizePromise) return watcher.finalizePromise;
    if (watcher.signal && watcher.abortListener) {
      watcher.signal.removeEventListener('abort', watcher.abortListener);
      watcher.abortListener = null;
    }
    watcher.running = false;
    syncDetachListener();
    watcher.reason ??= reason ?? 'stopped';
    watcher.stoppedAt ??= now();
    if (watcher.timer) clearTimeout(watcher.timer);
    watcher.timer = null;
    if (watcher.sleepTimer) clearTimeout(watcher.sleepTimer);
    watcher.sleepTimer = null;
    const wake = watcher.sleepResolve;
    watcher.sleepResolve = null;
    wake?.();
    if (watcher.listener) {
      try {
        if (typeof broker.off === 'function') broker.off('browser_event', watcher.listener);
      } catch (error) {
        watcher.lastError ??= errorMessage(error);
      }
      watcher.listener = null;
    }
    watcher.finalizePromise = Promise.resolve().then(async () => {
      await persist(watcher);
      if (watcher.mode === 'events' && watcher.eventsStartAttempted) {
        if (watcher.eventsStartSettled) await watcher.eventsStartSettled;
        if (!watcher.eventsStopSent) {
          watcher.eventsStopSent = true;
          try {
            // Internal/abort cleanup uses no signal; an explicit stop may
            // supply its own live MCP signal through the third argument.
            await watchRequest(broker, watcher, 'browser.watch.events_stop', { tab_id: watcher.tab_id }, undefined, { signal });
          } catch (error) {
            watcher.lastError ??= errorMessage(error);
            await persist(watcher);
          }
        }
      }
      return summary(watcher);
    });
    return watcher.finalizePromise;
  }

  // REL-13 design-review turn 2/3: additive exact retention file inventory.
  // Registered ONLY after a committed write of the watcher's OWN artifact, so
  // temporary/uncommitted paths and foreign files added later are never
  // registered (and therefore never retention candidates). Identity is the
  // lstat dev+ino of the exact relative file; unverifiable identity or a
  // non-regular file fails closed (no registration).
  // DESIGN-REVIEW-3 (no silent eviction): when the inventory is full, a NEW
  // file marks retention_overflow, STOPS new registration, and disables this
  // watcher's retention — old entries are never dropped and the new file
  // stays unregistered, so ALL files survive. Re-writes of already-registered
  // paths (upserts) remain allowed at the bound.
  async function registerRetentionFile(watcher, relativePath) {
    if (typeof watcher.outputDir !== 'string' || watcher.outputDir === '') return;
    if (!Array.isArray(watcher.retentionFiles)) watcher.retentionFiles = [];
    if (watcher.retentionOverflow === true) return;
    const existingIndex = watcher.retentionFiles.findIndex((entry) => entry.path === relativePath);
    if (existingIndex === -1 && watcher.retentionFiles.length >= maxRetentionFiles) {
      watcher.retentionOverflow = true;
      return;
    }
    let info;
    try {
      info = await lstat(path.join(watcher.outputDir, relativePath));
    } catch {
      return;
    }
    if (info.isSymbolicLink() || !info.isFile()) return;
    if (!Number.isInteger(info.dev) || !Number.isInteger(info.ino) || info.ino <= 0) return;
    const entry = { path: relativePath, dev: info.dev, ino: info.ino };
    if (existingIndex >= 0) watcher.retentionFiles[existingIndex] = entry;
    else watcher.retentionFiles.push(entry);
  }

  async function emit(watcher, event) {
    if (!watcher.running) return false;
    if (watcher.events.length >= watcher.maxEvents) {
      watcher.overflow = true;
      await finalize(watcher, 'max_events');
      return false;
    }
    event.id = ++watcher.eventSeq;
    event.watcher_id = watcher.id;
    event.at = new Date(watcher.lastTick ?? now()).toISOString();
    watcher.events.push(event);
    if (watcher.outputDir) {
      try {
        const directory = await ensurePrivateDirectory(watcher.outputDir, {
          roots: allowedRoots,
          cwd: outputRoot,
          label: 'Watcher output directory',
        });
        await appendOutputFile(path.join(directory.realPath, 'watch.jsonl'), `${JSON.stringify(event)}\n`, {
          roots: allowedRoots,
          cwd: outputRoot,
          label: 'Watcher event log',
        });
        // Register the exact committed file for retention (after the write).
        await registerRetentionFile(watcher, 'watch.jsonl');
      } catch (error) {
        watcher.fileError = errorMessage(error);
      }
    }
    if (watcher.events.length >= watcher.maxEvents) {
      await finalize(watcher, 'max_events');
      return false;
    }
    return watcher.running;
  }

  async function accountPoll(watcher, failed) {
    if (!watcher.running) return;
    if (!failed) {
      watcher.consecutiveErrors = 0;
      return;
    }
    watcher.consecutiveErrors += 1;
    watcher.totalErrors += 1;
    if (watcher.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) await finalize(watcher, 'errors');
  }

  async function poll(watcher) {
    watcher.lastTick = now();
    let failed = false;

    if (watcher.includeDom) {
      try {
        const snapshot = await watchRequest(broker, watcher, 'browser.snapshot', {
          tab_id: watcher.tab_id,
          full: false,
          max_chars: 20000,
        });
        const hash = digest(snapshot);
        if (hash !== watcher.lastDomHash) {
          watcher.lastDomHash = hash;
          const text = String(snapshot?.text ?? snapshot?.document?.text ?? '').slice(0, 2000);
          if (!(await emit(watcher, {
            kind: 'dom',
            url: snapshot?.url ?? null,
            title: snapshot?.title ?? null,
            hash,
            text_preview: text,
          }))) return null;
        }
      } catch (error) {
        if (!watcher.running) return null;
        watcher.lastError = errorMessage(error);
        failed = true;
      }
    }

    if (watcher.includeNetwork && watcher.running) {
      try {
        const list = rows(await watchRequest(broker, watcher, 'browser.network.list', { tab_id: watcher.tab_id, limit: 500 }));
        for (const row of list) {
          const key = networkKey(row);
          if (watcher.seenNetwork.has(key)) continue;
          watcher.seenNetwork.add(key);
          if (!(await emit(watcher, { kind: 'network', request: row }))) return null;
        }
      } catch (error) {
        if (!watcher.running) return null;
        watcher.lastError = errorMessage(error);
        failed = true;
      }
    }

    if (watcher.includeConsole && watcher.running) {
      try {
        const list = rows(await watchRequest(broker, watcher, 'browser.console', { tab_id: watcher.tab_id, level: 'debug', limit: 500 }));
        for (const row of list) {
          const key = consoleKey(row);
          if (watcher.seenConsole.has(key)) continue;
          watcher.seenConsole.add(key);
          if (!(await emit(watcher, { kind: 'console', entry: row }))) return null;
        }
      } catch (error) {
        if (!watcher.running) return null;
        watcher.lastError = errorMessage(error);
        failed = true;
      }
    }

    if (watcher.includeScreenshots && watcher.outputDir && watcher.running) {
      try {
        const shot = await watchRequest(broker, watcher, 'browser.screenshot', { tab_id: watcher.tab_id, full_page: false });
        if (shot?.data && watcher.running) {
          const file = `${watcher.id}-${watcher.eventSeq + 1}.png`;
          const data = Buffer.from(shot.data, 'base64');
          const directory = await ensurePrivateDirectory(path.join(watcher.outputDir, 'screenshots'), {
            roots: allowedRoots,
            cwd: outputRoot,
            label: 'Watcher screenshot directory',
          });
          await writeOutputFile(path.join(directory.realPath, file), data, {
            roots: allowedRoots,
            cwd: outputRoot,
            overwrite: true,
            label: 'Watcher screenshot',
          });
          // Register the exact committed screenshot file for retention.
          await registerRetentionFile(watcher, `screenshots/${file}`);
          if (watcher.running && !(await emit(watcher, { kind: 'screenshot', path: `screenshots/${file}`, mimeType: shot.mimeType ?? 'image/png' }))) return null;
        }
      } catch (error) {
        if (!watcher.running) return null;
        watcher.lastError = errorMessage(error);
        failed = true;
      }
    }

    return watcher.running ? failed : null;
  }

  function waitForNextPoll(watcher) {
    if (!watcher.running) return Promise.resolve();
    return new Promise((resolve) => {
      watcher.sleepResolve = resolve;
      watcher.sleepTimer = setTimeout(() => {
        watcher.sleepTimer = null;
        watcher.sleepResolve = null;
        resolve();
      }, watcher.intervalMs);
    });
  }

  async function loop(watcher) {
    while (watcher.running) {
      if (watcher.deadline && now() >= watcher.deadline) {
        await finalize(watcher, 'duration');
        break;
      }
      let failed = true;
      try {
        failed = await poll(watcher);
      } catch (error) {
        if (watcher.running) watcher.lastError = errorMessage(error);
      }
      if (failed === null || !watcher.running) break;
      await accountPoll(watcher, failed);
      if (!watcher.running) break;
      await waitForNextPoll(watcher);
    }
    if (watcher.running) await finalize(watcher, 'stopped');
  }

  async function start(options = {}, context = {}) {
    await ready;
    const signal = options.signal ?? context?.signal ?? null;
    throwIfWatchAborted(signal);
    if (disposed) throw new Error('Watcher manager is disposed.');
    if (storeLatch) throw latchError();
    // v3 ratified rule (manager boundary): persist:false combined with
    // output_dir is forbidden — ephemeral watchers are memory-only. This
    // fails BEFORE any file or state side effect: no output-path resolution
    // or directory creation, no store write, no broker request, no watcher
    // insertion. The structured code is safe for toolErrorResult echo.
    if (options.persist === false && options.output_dir) {
      throw toolError(
        'EPHEMERAL_OUTPUT_DIR_FORBIDDEN',
        'persist:false watchers are memory-only: output_dir requires persist:true (the default). Omit output_dir for an ephemeral watcher.',
        { category: 'tool', recoveryRequired: false, transient: false },
      );
    }
    const tabId = options.tab_id;
    if (!Number.isInteger(tabId) || tabId < 1) throw new Error('browser_watch_start requires a positive tab_id.');
    const mode = options.mode ?? 'polling';
    if (mode !== 'polling' && mode !== 'events') throw new Error('mode must be polling or events.');
    const intervalMs = options.interval_ms ?? 1000;
    if (!Number.isInteger(intervalMs) || intervalMs < 250 || intervalMs > 10000) throw new Error('interval_ms must be between 250 and 10000.');
    const durationMs = options.duration_ms ?? 0;
    if (!Number.isInteger(durationMs) || durationMs < 0 || durationMs > 86400000) throw new Error('duration_ms must be between 0 and 86400000 (0 means until stopped).');
    const maxEvents = options.max_events ?? 1000;
    if (!Number.isInteger(maxEvents) || maxEvents < 10 || maxEvents > MAX_EVENTS) throw new Error('max_events must be between 10 and 10000.');
    const requestedOutputDir = options.output_dir ? path.resolve(outputRoot, options.output_dir) : null;
    const outputDir = requestedOutputDir
      ? (await resolveOutputPath(requestedOutputDir, {
        roots: allowedRoots,
        cwd: outputRoot,
        allowDirectory: true,
        label: 'Watcher output directory',
      })).realPath
      : null;

    const watcher = {
      id: `watch_${++sequence}`,
      mode,
      tab_id: tabId,
      intervalMs,
      durationMs,
      deadline: durationMs > 0 ? now() + durationMs : 0,
      includeDom: options.include_dom ?? true,
      includeNetwork: options.include_network ?? true,
      includeConsole: options.include_console ?? true,
      includeScreenshots: options.include_screenshots ?? false,
      outputDir,
      maxEvents,
      events: [],
      seenNetwork: createBoundedKeySet(),
      seenConsole: createBoundedKeySet(),
      eventSeq: 0,
      running: false,
      consecutiveErrors: 0,
      totalErrors: 0,
      startedAt: now(),
      stoppedAt: null,
      reason: null,
      lastError: null,
      fileError: null,
      lastDomHash: null,
      overflow: false,
      persist: options.persist !== false,
      // REL-13 design-review turn 2: exact retention file inventory, filled
      // additively as this watcher's own artifacts are committed to disk.
      retentionFiles: [],
      // DESIGN-REVIEW-3: set when the inventory fills up; stops registration
      // and disables this watcher's retention (all files survive).
      retentionOverflow: false,
      signal,
      abortListener: null,
      listener: null,
      timer: null,
      sleepTimer: null,
      sleepResolve: null,
      finalizePromise: null,
      eventsStartAttempted: false,
      eventsStartSettled: null,
      eventsStartSettle: null,
      eventsStopSent: false,
    };
    watchers.set(watcher.id, watcher);
    if (signal && typeof signal.addEventListener === 'function') {
      watcher.abortListener = () => {
        void finalize(watcher, 'cancelled').catch((error) => {
          watcher.lastError ??= errorMessage(error);
        });
      };
      signal.addEventListener('abort', watcher.abortListener, { once: true });
      if (signal.aborted) watcher.abortListener();
    }
    try {
      if (mode === 'events') {
        if (typeof broker.on !== 'function' || typeof broker.off !== 'function') {
          throw new Error('The bridge does not support CDP event streaming.');
        }
        watcher.eventsStartAttempted = true;
        watcher.eventsStartSettled = new Promise((resolve) => {
          watcher.eventsStartSettle = resolve;
        });
        try {
          await watchRequest(broker, watcher, 'browser.watch.events_start', { tab_id: tabId });
        } finally {
          watcher.eventsStartSettle?.();
          watcher.eventsStartSettle = null;
        }
        if (watcher.finalizePromise) throw new Error('Watcher stopped during startup.');
        watcher.running = true;
        watcher.listener = (message) => {
          if (!watcher.running || message?.tab_id !== tabId) return;
          const kind = eventKind(message.method);
          if (kind === 'dom' && !watcher.includeDom) return;
          if (kind === 'network' && !watcher.includeNetwork) return;
          if (kind === 'console' && !watcher.includeConsole) return;
          watcher.lastTick = now();
          void emit(watcher, {
            kind,
            source: 'cdp',
            method: message.method,
            event: message.event ?? {},
          }).catch((error) => {
            watcher.lastError ??= errorMessage(error);
          });
        };
        broker.on('browser_event', watcher.listener);
        await persistStarted(watcher);
        if (watcher.finalizePromise) throw new Error('Watcher stopped during startup.');
        if (durationMs > 0) {
          watcher.timer = setTimeout(() => {
            void finalize(watcher, 'duration').catch((error) => {
              watcher.lastError ??= errorMessage(error);
            });
          }, durationMs);
          watcher.timer.unref?.();
        }
        syncDetachListener();
        return summary(watcher);
      }
      watcher.running = true;
      void loop(watcher).catch((error) => {
        watcher.lastError = errorMessage(error);
        return finalize(watcher, 'errors');
      }).catch((error) => {
        watcher.lastError ??= errorMessage(error);
      });
      await persistStarted(watcher);
      if (watcher.finalizePromise) throw new Error('Watcher stopped during startup.');
      syncDetachListener();
      return summary(watcher);
    } catch (error) {
      watchers.delete(watcher.id);
      await finalize(watcher, 'start_failed').catch(() => {});
      syncDetachListener();
      if (watcher.persist !== false) await persistAll();
      throw error;
    }
  }

  function get(id) {
    const watcher = watchers.get(String(id));
    if (!watcher) throw new Error(`Unknown watcher_id: ${id}`);
    return watcher;
  }

  async function stop(id, context = {}) {
    await ready;
    return finalize(get(id), 'stopped', context?.signal ?? null);
  }

  async function stopAll(reason = 'server_shutdown', context = {}) {
    await ready;
    const result = await Promise.all([...watchers.values()].map((watcher) => finalize(watcher, reason, context?.signal ?? null)));
    syncDetachListener();
    return result;
  }

  async function stopForTab(tabId, reason = 'tab_detached', context = {}) {
    await ready;
    if (!Number.isInteger(tabId) || tabId < 1) throw new Error('stopForTab requires a positive tab_id.');
    const result = await Promise.all([...watchers.values()]
      .filter((watcher) => watcher.tab_id === tabId)
      .map((watcher) => finalize(watcher, reason, context?.signal ?? null)));
    syncDetachListener();
    return result;
  }

  async function dispose(reason = 'server_shutdown') {
    await ready;
    if (disposed) return [];
    disposed = true;
    const result = await stopAll(reason);
    syncDetachListener();
    return result;
  }

  async function events(id, limit = 100) {
    await ready;
    const watcher = get(id);
    const count = Number.isInteger(limit) ? Math.min(watcher.events.length, Math.max(1, limit)) : Math.min(watcher.events.length, 100);
    return { watcher_id: watcher.id, count: watcher.events.length, events: watcher.events.slice(-count) };
  }

  async function status(id) {
    await ready;
    return summary(get(id));
  }

  async function list() {
    await ready;
    return [...watchers.values()].map(summary);
  }

  // REL-13 design-review turn 2: exact-file retention over REGISTERED
  // inventory only. Legacy records without an exact file inventory produce
  // ZERO candidates (reported as skipped); ephemeral (persist:false) watchers
  // are never retention sources; a latched health/recovery state deletes
  // NOTHING. Removal is a non-recursive unlink with root+UID+symlink+identity
  // checks (src/retention.mjs applyExactFileRetention) — directories are
  // never removed and unregistered files always survive. Inventory entries
  // are pruned ONLY after confirmed removal or ENOENT, and the pruned state
  // is persisted through the same filtered, latch-aware write path as every
  // other store write. Deletion is an ordinary unlink, not secure erasure.
  async function runRetention({ now, maxAgeMs, uid, unlink, lstat, realpath } = {}) {
    await ready;
    if (storeLatch) {
      return {
        category: 'watcher',
        results: [],
        removed: [],
        alreadyGone: [],
        kept: [],
        skipped: [{ path: '', reason: 'health-latched' }],
        metadata: { ...ERASURE_METADATA },
      };
    }
    const results = [];
    const skipped = [];
    for (const watcher of watchers.values()) {
      if (watcher.persist === false) {
        if (typeof watcher.outputDir === 'string' && watcher.outputDir !== '') {
          skipped.push({ path: watcher.outputDir, reason: 'ephemeral-not-a-retention-source', watcher_id: watcher.id });
        }
        continue;
      }
      // DESIGN-REVIEW-3: an overflowed watcher has registration stopped and
      // retention disabled — every one of its files survives.
      if (watcher.retentionOverflow === true) {
        if (typeof watcher.outputDir === 'string' && watcher.outputDir !== '') {
          skipped.push({ path: watcher.outputDir, reason: 'retention-overflow-disabled', watcher_id: watcher.id });
        }
        continue;
      }
      if (typeof watcher.outputDir !== 'string' || watcher.outputDir === '') continue;
      if (!Array.isArray(watcher.retentionFiles) || watcher.retentionFiles.length === 0) {
        skipped.push({ path: watcher.outputDir, reason: 'no-exact-file-inventory', watcher_id: watcher.id });
        continue;
      }
      let result;
      try {
        result = await applyExactFileRetention({
          category: 'watcher',
          root: watcher.outputDir,
          files: watcher.retentionFiles,
          now,
          maxAgeMs,
          uid,
          unlink,
          lstat,
          realpath,
        });
      } catch (error) {
        if (error?.code === 'RETENTION_ROOT_UNVERIFIABLE') {
          skipped.push({ path: watcher.outputDir, reason: 'root-unverifiable', watcher_id: watcher.id });
          continue;
        }
        throw error;
      }
      // Prune ONLY entries with confirmed removal or confirmed absence.
      const prunable = new Set(result.prunable);
      if (prunable.size > 0) {
        watcher.retentionFiles = watcher.retentionFiles.filter((entry) => !prunable.has(entry.path));
        await persist(watcher);
      }
      results.push({ watcher_id: watcher.id, ...result });
    }
    return {
      category: 'watcher',
      results,
      removed: results.flatMap((result) => result.removed ?? []),
      alreadyGone: results.flatMap((result) => result.alreadyGone ?? []),
      kept: results.flatMap((result) => result.kept ?? []),
      skipped: [
        ...skipped,
        ...results.flatMap((result) => (result.skipped ?? []).map((entry) => ({ ...entry, watcher_id: result.watcher_id }))),
      ],
      metadata: { ...ERASURE_METADATA },
    };
  }

  async function health() {
    await ready;
    const latched = storeLatch !== null;
    // REVIEW-4: a transient I/O latch blocks new watchers until restart but
    // never prescribes destructive recovery; corruption keeps recovery_required.
    const transient = latched && storeLatch.transient === true;
    return {
      ok: !latched,
      restore_error: storeLatch ? { code: storeLatch.code, message: storeLatch.message } : null,
      recovery_required: latched && !transient,
      restart_required: latched,
      // REVIEW-5: additive quarantine metadata; 0 when nothing was quarantined.
      quarantined_records: quarantinedRecords,
      // DESIGN-REVIEW-3: additive runtime-overflow evidence (degraded
      // retention, not a store-corruption latch): watchers whose inventory
      // filled up have registration stopped and retention disabled; all their
      // files survive. 0 in the healthy case.
      retention_overflow_records: [...watchers.values()].filter((watcher) => watcher.retentionOverflow === true).length,
    };
  }

  return { ready, start, stop, stopAll, stopForTab, dispose, events, status, list, health, runRetention };
}
