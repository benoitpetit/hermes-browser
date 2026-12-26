import { toolError } from './errors.mjs';

const STATE_RECOVERY_REQUIRED = 'STATE_RECOVERY_REQUIRED';
const STATE_QUARANTINED_RECORDS = 'STATE_QUARANTINED_RECORDS';

// REL-13 ratified bounds (docs/correction-plan.md section 2, "Recorder" row):
// 100 recordings, 50 steps/recording; the 101st recording is rejected with a
// structured error and never evicted; legacy stores holding more than 100
// recordings stay fully visible (no silent truncation).
export const DEFAULT_MAX_RECORDINGS = 100;
export const RECORDER_LIMIT_CODE = 'RECORDER_LIMIT_REACHED';
// REL-13: per-step persistence is debounced/async instead of rewriting all
// state synchronously per step. flush()/close()/dispose() are the
// deterministic consistency points; start()/stop()/remove() stay write-first.
export const DEFAULT_PERSIST_DEBOUNCE_MS = 50;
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

export function createRecorder({
  maxSteps = 50,
  maxRecordings = DEFAULT_MAX_RECORDINGS,
  recordings: recordingsStore = null,
  validateSteps = null,
  persistDebounceMs = DEFAULT_PERSIST_DEBOUNCE_MS,
} = {}) {
  const recordings = new Map();
  const activeByTab = new Map();
  // REL-13 review: BigInt sequencing — legacy IDs beyond 2^53 must increment
  // exactly and can never collide with or overwrite an existing recording.
  let sequence = 0n;
  let replaying = 0;
  let storeLatch = null;
  let quarantinedRecords = 0;
  let disposed = false;
  let closed = false;
  let mutationTail = Promise.resolve();
  // REL-13 debounced persistence state. `dirty` means memory holds changes
  // not yet written to the store; `persistTimer` is the pending debounce.
  let dirty = false;
  let persistTimer = null;

  // REVIEW-2: bounded retry for transient store I/O failures during restore.
  // Proven corruption never retries; persistent transient failures still
  // latch fail-closed after the bounded attempts.
  const MAX_TRANSIENT_RESTORE_ATTEMPTS = 3;
  const TRANSIENT_RESTORE_RETRY_MS = 10;

  // Serialize state transitions and their async store writes. Replay/suppress
  // deliberately stay outside this lock because their callbacks can record.
  const exclusive = (operation) => {
    const result = mutationTail.then(operation);
    mutationTail = result.then(() => undefined, () => undefined);
    return result;
  };

  const stateRecoveryError = () => {
    const error = new Error(
      'Recorder state requires explicit recovery before mutations can resume; restart the server or create a new recorder after recovery.',
    );
    error.code = STATE_RECOVERY_REQUIRED;
    return error;
  };

  // REL-10: the first store failure wins and remains latched for this
  // manager's lifetime. Out-of-band store.recover() deliberately does not
  // clear it; central recovery requires restart with fresh manager instances.
  // REVIEW-2/REVIEW-4: transient store I/O failures are retried during restore
  // and, when persistent, latch fail-closed with an accurate transient
  // contract: recovery_required stays false and mutations throw the transient
  // code with a fixed retry/restart message — never STATE_RECOVERY_REQUIRED
  // and never destructive-recovery instructions.
  const latchStoreFailure = (operation, error) => {
    if (storeLatch) return;
    const fallback = operation === 'restore' ? 'STATE_READ_FAILED' : 'STATE_WRITE_FAILED';
    const code = SAFE_ERROR_CODES.has(error?.code) ? error.code : fallback;
    const transient = error?.transient === true;
    // Never echo raw error messages: they can contain paths or key material.
    // REL-13 review: transient messages never offer an impossible retry —
    // mutations are latched blocked, so only a restart can retry. A restore
    // latch may retry the restore on restart; a write latch may only retry
    // persistence on restart, never "the operation".
    const message = transient
      ? operation === 'restore'
        ? `Recorder state restore is blocked by a transient store I/O error (${code}); no persisted state was changed. Restart the server to retry the restore.`
        : `Recorder state could not be persisted (${code}) because of a transient store I/O error; mutations are blocked until restart. Restart the server to retry persistence.`
      : operation === 'restore'
        ? `Recorder state could not be restored (${code}); the persisted state was left untouched. Explicit recovery and a restart are required.`
        : `Recorder state could not be persisted (${code}). Explicit recovery and a restart are required.`;
    storeLatch = { code, message, transient };
    console.error(`hermes-browser: recorder state ${operation} failure latched (${code}${transient ? ', transient' : ''}); mutations are blocked until restart.`);
  };

  // REVIEW-4: the mutation-blocking error matches the latched health contract
  // exactly, so health and thrown errors can never contradict each other.
  // Transient latches throw the accurate transient code with
  // transient:true / recoveryRequired:false and the fixed retry/restart
  // message; corruption and quarantine keep STATE_RECOVERY_REQUIRED.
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

  const assertNotDisposed = () => {
    if (disposed) throw new Error('Recorder is disposed and no longer accepts mutations.');
  };
  const assertMutable = () => {
    assertNotDisposed();
    // REL-13 review: the latch is checked before the closed flag so post-close
    // errors preserve the latched code instead of masking it with a generic
    // closed error.
    if (storeLatch) throw latchError();
    if (closed) throw new Error('Recorder is closed and no longer accepts mutations; create a new recorder after restart.');
  };

  // REL-13: the 101st recording is rejected with a structured error and
  // existing recordings are NEVER evicted to make room. Capacity frees only
  // through explicit deletion (recordings are explicit-deletion-only).
  const recorderLimitError = () => toolError(
    RECORDER_LIMIT_CODE,
    `Recorder already holds the maximum of ${maxRecordings} recordings; new recordings are rejected and existing recordings are never evicted automatically. Delete an existing recording explicitly before starting a new one.`,
    {
      category: 'tool',
      details: { limit: maxRecordings, recordings: recordings.size },
      recoveryRequired: false,
      transient: false,
    },
  );

  // REL-13 debounced/async persistence. Every store write snapshots current
  // memory and runs inside the mutation lock (the debounce timer re-enters
  // through exclusive()), so writes always serialize with state transitions.
  const clearPersistTimer = () => {
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
  };

  // Automatic persistence never throws; a failed write latches REL-10 style.
  // Dirty-gated: returns true without writing when memory already matches
  // the store, which makes clean flushes write-free.
  const persistNow = async () => {
    if (!recordingsStore || storeLatch || disposed) return false;
    if (!dirty) return true;
    try {
      await recordingsStore.write([...recordings.values()]);
      dirty = false;
      return true;
    } catch (error) {
      latchStoreFailure('write', error);
      return false;
    }
  };

  // REL-13: mark memory dirty and (re)arm the trailing debounce. Rapid steps
  // coalesce into one async write instead of rewriting all state per step.
  const schedulePersist = () => {
    dirty = true;
    if (!recordingsStore || storeLatch || disposed || closed) return;
    clearPersistTimer();
    persistTimer = setTimeout(() => {
      persistTimer = null;
      // Re-enter through the mutation lock so the debounced write serializes
      // with every other transition and snapshots current memory.
      void exclusive(() => persistNow()).catch(() => {});
    }, persistDebounceMs);
    persistTimer.unref?.();
  };

  // REL-13 review: restore validation is STRICT and transformation-free.
  // Malformed steps and corrupt fields (startedAt/name/overflow/stoppedAt)
  // are QUARANTINED — never silently sanitized (slice/filter/spread) or
  // fabricated (Date.now() defaults). Missing optional fields (name,
  // overflow, stoppedAt) keep their display defaults; a corrupt or missing
  // startedAt quarantines the entry. Container copies protect the store read
  // result from in-memory mutation without altering any value.
  const normalizeRecording = (raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (typeof raw.id !== 'string' || raw.id === '') return null;
    if (!Number.isInteger(raw.tab_id) || raw.tab_id < 1) return null;
    if (!Array.isArray(raw.steps)) return null;
    for (const step of raw.steps) {
      if (!step || typeof step !== 'object' || Array.isArray(step)) return null;
      if (typeof step.action !== 'string' || step.action === '') return null;
      if (step.params !== undefined && (!step.params || typeof step.params !== 'object' || Array.isArray(step.params))) return null;
    }
    if (raw.name !== undefined && typeof raw.name !== 'string') return null;
    if (raw.overflow !== undefined && typeof raw.overflow !== 'boolean') return null;
    if (!Number.isFinite(raw.startedAt)) return null;
    if (raw.stoppedAt !== undefined && raw.stoppedAt !== null && !Number.isFinite(raw.stoppedAt)) return null;
    const recording = {
      ...raw,
      name: raw.name ?? '',
      steps: raw.steps.map((step) => (step.params === undefined ? { ...step } : { ...step, params: { ...step.params } })),
      overflow: raw.overflow ?? false,
      startedAt: raw.startedAt,
      stoppedAt: raw.stoppedAt ?? null,
    };
    if (validateSteps) {
      try {
        validateSteps({ tab_id: recording.tab_id, steps: recording.steps });
      } catch {
        return null;
      }
    }
    return recording;
  };

  // The factory stays synchronous and performs no I/O. Restoration starts in
  // a microtask; every public operation awaits this same promise. Store
  // corruption is latched and resolves ready so read-only health stays
  // available; unexpected initialization failures may reject ready.
  const restoreStored = async () => {
    if (!recordingsStore) return;
    let stored;
    for (let attempt = 1; ; attempt += 1) {
      try {
        stored = await recordingsStore.read();
        if (!Array.isArray(stored)) throw new Error('recording state is not an array');
        break;
      } catch (error) {
        // REVIEW-2: retry transient I/O failures a bounded number of times so
        // a one-shot EMFILE/EACCES-class blip heals without a restart.
        if (error?.transient === true && attempt < MAX_TRANSIENT_RESTORE_ATTEMPTS) {
          await new Promise((resolve) => setTimeout(resolve, TRANSIENT_RESTORE_RETRY_MS));
          continue;
        }
        latchStoreFailure('restore', error);
        return;
      }
    }
    let changed = false;
    let quarantined = 0;
    for (const raw of stored) {
      const recording = normalizeRecording(raw);
      if (!recording) {
        quarantined += 1;
        continue;
      }
      // REVIEW-8: duplicate IDs are quarantined invalid records too. The first
      // valid occurrence wins; later duplicates would overwrite it last-wins in
      // the recordings map and be silently discarded on the next rewrite.
      if (recordings.has(recording.id)) {
        quarantined += 1;
        continue;
      }
      if (!recording.stoppedAt) {
        recording.stoppedAt = Date.now();
        changed = true;
      }
      recordings.set(recording.id, recording);
      activeByTab.delete(recording.tab_id);
      // REL-13 review: BigInt sequencing keeps legacy IDs beyond 2^53 exact.
      const match = /^rec_(\d+)$/.exec(recording.id);
      if (match) {
        const value = BigInt(match[1]);
        if (value > sequence) sequence = value;
      }
    }
    if (quarantined > 0) {
      // REVIEW-1/REVIEW-8: malformed or duplicate persisted entries are
      // quarantined in place instead of being silently dropped or overwritten.
      // The raw bytes stay untouched in the store (no restore rewrite may
      // occur while quarantined), valid unique recordings remain read-only,
      // the invalid/duplicate count is exposed via health quarantined_records,
      // and every mutation fails closed with STATE_RECOVERY_REQUIRED until
      // explicit recovery and a restart.
      quarantinedRecords = quarantined;
      storeLatch = {
        code: STATE_QUARANTINED_RECORDS,
        message: `Recorder state contained ${quarantined} invalid or duplicate persisted ${quarantined === 1 ? 'entry' : 'entries'}; the original bytes were preserved unmodified and valid unique recordings remain read-only. Explicit recovery and a restart are required before mutations can resume.`,
        transient: false,
      };
      console.error(`hermes-browser: recorder restore quarantined ${quarantined} invalid or duplicate persisted ${quarantined === 1 ? 'entry' : 'entries'}; mutations are blocked until explicit recovery and restart.`);
      return;
    }
    // REL-13 review: a CLEAN restore performs zero writes. Only a restore that
    // actually changed something (marking recordings active at restart as
    // stopped) persists — and then exactly that marking.
    if (changed) {
      dirty = true;
      await persistNow();
    }
  };
  const ready = Promise.resolve().then(restoreStored);
  // Callers can still await the original promise and see an initialization
  // failure, while an ignored ready promise cannot become unhandled.
  ready.catch(() => {});

  // REL-13 review: defensive copies — get()/replay() must never hand out the
  // internal recording object, so callers cannot mutate recorder state.
  const copyStep = (step) => (step.params === undefined ? { ...step } : { ...step, params: { ...step.params } });
  const copyRecording = (recording) => ({ ...recording, steps: recording.steps.map(copyStep) });

  const findById = (id) => recordings.get(String(id ?? ''));
  const findFor = ({ recording_id, tab_id } = {}) => {
    if (recording_id) return findById(recording_id);
    if (Number.isInteger(tab_id)) {
      const active = activeByTab.get(tab_id);
      if (active) return recordings.get(active) ?? null;
    }
    return null;
  };
  const summary = (recording, includeSteps = false) => {
    const value = {
      recording_id: recording.id,
      tab_id: recording.tab_id,
      name: recording.name,
      status: recording.stoppedAt ? 'stopped' : 'recording',
      steps_count: recording.steps.length,
      overflow: recording.overflow,
      started_at: recording.startedAt,
      stopped_at: recording.stoppedAt,
    };
    if (includeSteps) value.steps = recording.steps.map((step) => ({ action: step.action, params: { ...step.params } }));
    return value;
  };

  return {
    ready,

    async start({ tab_id: tabId, name } = {}) {
      await ready;
      return exclusive(async () => {
        assertMutable();
        if (!Number.isInteger(tabId) || tabId < 1) throw new Error('browser_record start requires a positive tab_id.');
        if (activeByTab.has(tabId)) throw new Error('A recording is already active for this tab. Stop it before starting another.');
        // REL-13: reject beyond the ratified cap; never evict existing
        // recordings. Legacy stores already over the cap stay fully visible
        // and simply cannot grow until explicit deletions bring them below it.
        if (recordings.size >= maxRecordings) throw recorderLimitError();
        // REL-13 review: BigInt sequencing plus a defensive collision check —
        // a generated ID can never overwrite an existing recording, even when
        // legacy IDs beyond 2^53 are present.
        let id;
        do {
          sequence += 1n;
          id = `rec_${sequence}`;
        } while (recordings.has(id));
        const recording = {
          id,
          tab_id: tabId,
          name: String(name ?? '').slice(0, 80),
          steps: [],
          overflow: false,
          startedAt: Date.now(),
          stoppedAt: null,
        };
        if (recordingsStore) {
          // Write-first while holding the mutation lock: a failed async write
          // leaves neither an in-memory nor a partially persisted recording.
          try {
            await recordingsStore.write([...recordings.values(), recording]);
          } catch (error) {
            latchStoreFailure('write', error);
            throw latchError();
          }
          // The write-first snapshot already includes every pending debounced
          // change, so memory matches the store afterwards.
          dirty = false;
          clearPersistTimer();
        }
        recordings.set(id, recording);
        activeByTab.set(tabId, id);
        return summary(recording, true);
      });
    },

    async stop({ recording_id: recordingId, tab_id: tabId } = {}) {
      await ready;
      return exclusive(async () => {
        assertMutable();
        let recording = findById(recordingId);
        if (!recording && Number.isInteger(tabId)) {
          const id = activeByTab.get(tabId);
          recording = id ? recordings.get(id) : null;
        }
        if (!recording) throw new Error('No active recording found.');
        const stoppedAt = recording.stoppedAt ?? Date.now();
        if (recordingsStore) {
          // REL-13 review: write-first — persist the stopped state BEFORE
          // touching memory, so a failed write leaves memory and store
          // consistent (both still active) instead of diverging.
          const snapshot = [...recordings.values()]
            .map((entry) => (entry.id === recording.id ? { ...entry, stoppedAt } : entry));
          try {
            await recordingsStore.write(snapshot);
          } catch (error) {
            latchStoreFailure('write', error);
            throw latchError();
          }
          dirty = false;
          clearPersistTimer();
        }
        recording.stoppedAt = stoppedAt;
        if (activeByTab.get(recording.tab_id) === recording.id) activeByTab.delete(recording.tab_id);
        return summary(recording, true);
      });
    },

    async status({ recording_id: recordingId, tab_id: tabId } = {}) {
      await ready;
      if (!recordingId && !Number.isInteger(tabId)) {
        return { active: [...activeByTab.values()].map((id) => summary(recordings.get(id))) };
      }
      const recording = findFor({ recording_id: recordingId, tab_id: tabId });
      if (!recording) return { active: false };
      return { active: !recording.stoppedAt, ...summary(recording, true) };
    },

    async list() {
      await ready;
      return [...recordings.values()].map((recording) => summary(recording));
    },

    async remove({ recording_id: recordingId } = {}) {
      await ready;
      return exclusive(async () => {
        assertMutable();
        const recording = findById(recordingId);
        if (!recording) throw new Error('Recording not found.');
        if (recordingsStore) {
          // Write-first so a failed async write leaves memory unchanged.
          try {
            await recordingsStore.write([...recordings.values()].filter((entry) => entry.id !== recording.id));
          } catch (error) {
            latchStoreFailure('write', error);
            throw latchError();
          }
          // The snapshot already reflects every pending debounced change.
          dirty = false;
          clearPersistTimer();
        }
        recordings.delete(recording.id);
        if (activeByTab.get(recording.tab_id) === recording.id) activeByTab.delete(recording.tab_id);
        return { recording_id: recording.id, deleted: true };
      });
    },

    async record({ tab_id: tabId, action, params = {} } = {}) {
      await ready;
      // Suppression is checked before the mutation lock and the latch so the
      // scheduler/browser-tools workflow wrapper never breaks mid-run.
      if (replaying > 0) return;
      return exclusive(async () => {
        if (replaying > 0) return;
        assertMutable();
        let recording = null;
        if (Number.isInteger(tabId)) {
          const id = activeByTab.get(tabId);
          recording = id ? recordings.get(id) : null;
        } else if (activeByTab.size === 1) {
          recording = recordings.get([...activeByTab.values()][0]) ?? null;
        }
        if (!recording || recording.stoppedAt) return;
        if (recording.steps.length >= maxSteps) {
          if (!recording.overflow) {
            recording.overflow = true;
            // REL-13: debounced/async persist; the overflow flag stays visible.
            schedulePersist();
          }
          return;
        }
        if (validateSteps && (!params || typeof params !== 'object' || Array.isArray(params))) return;
        const step = { action: String(action), params: { ...params } };
        if (validateSteps) {
          try {
            validateSteps({ tab_id: recording.tab_id, steps: [step] });
          } catch {
            return;
          }
        }
        recording.steps.push(step);
        // REL-13: per-step persistence is debounced/async instead of rewriting
        // all state synchronously per step. Memory updates immediately;
        // flush()/close()/dispose()/stop() are the deterministic persist points.
        schedulePersist();
      });
    },

    async get(recordingId) {
      await ready;
      const recording = findById(recordingId);
      return recording ? copyRecording(recording) : null;
    },

    async replay(recordingId, run) {
      await ready;
      assertMutable();
      const recording = findById(recordingId);
      if (!recording) throw new Error('Recording not found.');
      if (recording.steps.length === 0) throw new Error('Recording has no steps to replay.');
      if (validateSteps) validateSteps({ tab_id: recording.tab_id, steps: recording.steps });
      if (replaying > 0) throw new Error('A recording replay is already running.');
      replaying += 1;
      try {
        return await run(copyRecording(recording));
      } finally {
        replaying -= 1;
      }
    },

    async suppress(run) {
      await ready;
      // Suppression keeps an already-approved scheduler/workflow run from
      // recording itself even after a store latch. Disposal still blocks new
      // work; an in-flight callback may settle without persisting.
      assertNotDisposed();
      replaying += 1;
      try {
        return await run();
      } finally {
        replaying -= 1;
      }
    },

    async health() {
      await ready;
      const latched = storeLatch !== null;
      // REVIEW-2: a transient I/O latch blocks mutations and needs a restart
      // to retry the restore, but must not prescribe destructive recovery.
      const transient = latched && storeLatch.transient === true;
      return {
        ok: !latched,
        restore_error: storeLatch ? { code: storeLatch.code, message: storeLatch.message } : null,
        recovery_required: latched && !transient,
        restart_required: latched,
        // REVIEW-1: additive quarantine metadata; 0 when nothing was quarantined.
        quarantined_records: quarantinedRecords,
      };
    },

    // REL-13: deterministic persistence point. After `await flush()` resolves,
    // the store matches memory; a failed write latches and flush throws the
    // latched error. A clean flush performs no redundant write.
    async flush() {
      await ready;
      return exclusive(async () => {
        if (disposed) return false;
        if (storeLatch) throw latchError();
        if (!recordingsStore) return false;
        clearPersistTimer();
        if (!await persistNow()) throw latchError();
        return true;
      });
    },

    // REL-13: graceful shutdown — flush deterministically, then block new
    // mutations while read-only surfaces and health keep working. Idempotent;
    // a latched recorder still throws the latched error from close().
    async close() {
      await ready;
      return exclusive(async () => {
        if (disposed) return false;
        if (!closed) {
          closed = true;
          clearPersistTimer();
          if (recordingsStore && !storeLatch) await persistNow();
        }
        if (storeLatch) throw latchError();
        return Boolean(recordingsStore);
      });
    },

    async dispose() {
      await ready;
      await exclusive(async () => {
        if (disposed) return;
        // Best-effort final flush BEFORE marking disposed: deterministic (no
        // timer or write outlives dispose) but never rejecting — a failed
        // write latches and stays visible via health(); teardown completes.
        clearPersistTimer();
        if (recordingsStore && !storeLatch) await persistNow();
        disposed = true;
        closed = true;
        activeByTab.clear();
      });
    },
  };
}
