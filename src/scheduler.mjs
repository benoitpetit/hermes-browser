// REL-06: the same serialized-params bound applies at create and restore.
// JSON.stringify(...).length counts JavaScript UTF-16 code units.
const MAX_STEPS = 50;
const MAX_STEP_PARAMS_CHARS = 65536;
const JOB_STATUSES = ['scheduled', 'paused', 'running', 'completed', 'failed', 'cancelled'];
const STATE_RECOVERY_REQUIRED = 'STATE_RECOVERY_REQUIRED';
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
]);

export function createScheduler({
  runWorkflow,
  now = () => Date.now(),
  maxJobs = 100,
  jobsStore = null,
  restore = true,
  validateSteps = null,
} = {}) {
  if (typeof runWorkflow !== 'function') throw new TypeError('A runWorkflow function is required.');
  const jobMap = new Map();
  const timers = new Map();
  // Quarantined records are visible but never enter jobMap, so they cannot be
  // armed or executed. restoredRecords retains their original raw values.
  const visibleJobs = [];
  const quarantineMap = new Map();
  const restoredRecords = [];
  const recordById = new Map();
  const recordedJobs = new Set();
  let sequence = 0;
  let quarantineSequence = 0;
  let storeLatch = null;
  let disposed = false;
  let mutationTail = Promise.resolve();

  // REVIEW-4: bounded retry for transient store I/O failures during restore.
  // Proven corruption never retries; persistent transient failures still
  // latch fail-closed after the bounded attempts.
  const MAX_TRANSIENT_RESTORE_ATTEMPTS = 3;
  const TRANSIENT_RESTORE_RETRY_MS = 10;
  const isQuarantineLatched = () => quarantineMap.size > 0;
  const isStoreLatched = () => storeLatch !== null;
  // REL-06 quarantine and REL-10 store failure both block automatic writes.
  const isPersistenceLatched = () => isQuarantineLatched() || isStoreLatched();

  // Async stores make a mutation span several microtasks. Serialize the short
  // state-transition/persistence critical sections without holding the lock
  // across runWorkflow, so REL-07 cancel/delete/purge still work mid-run.
  const exclusive = (operation) => {
    const result = mutationTail.then(operation);
    mutationTail = result.then(() => undefined, () => undefined);
    return result;
  };

  const summary = (job, includeSteps = false) => {
    const value = {
      job_id: job.id,
      name: job.name,
      tab_id: job.tab_id,
      status: job.status,
      runs: job.runs,
      max_runs: job.maxRuns,
      interval_ms: job.intervalMs,
      next_run_at: job.nextRunAt,
      created_at: job.createdAt,
      last_error: job.lastError,
      last_result: job.lastResult,
      approved_at: job.approvedAt ?? null,
      approved_by: job.approvedBy ?? null,
      // REL-07: a cancel request against a running job is visible immediately
      // while the job itself keeps running until the active execution settles.
      cancel_requested: Boolean(job.cancelRequested),
      // REL-06: invalid persisted records stay visible as failed/quarantined
      // entries; the latch tells callers why automatic writes are suppressed.
      quarantined: Boolean(job.quarantined),
      quarantine_error: job.quarantined ? job.lastError : null,
      quarantine_reason: job.quarantineReason ?? null,
      persistence_latched: isPersistenceLatched(),
      persisted: job.persist !== false && Boolean(jobsStore),
    };
    if (includeSteps) value.steps_count = job.steps.length;
    return value;
  };

  const clearTimer = (id) => {
    const timer = timers.get(id);
    if (timer) clearTimeout(timer);
    timers.delete(id);
  };

  const arm = (job) => {
    if (disposed || job.status !== 'scheduled' || job.quarantined || isPersistenceLatched()) return;
    // REL-07: never arm a timer for a job that is no longer registered (for
    // example deleted or purged while its execution was still in flight).
    if (jobMap.get(job.id) !== job) return;
    clearTimer(job.id);
    const delay = Math.max(0, job.nextRunAt - now());
    const timer = setTimeout(() => {
      // Background execution must never become an unhandled rejection.
      void execute(job.id).catch((error) => {
        console.error(`hermes-browser: scheduled job execution failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, delay);
    timer.unref?.();
    timers.set(job.id, timer);
  };

  // REL-06: persist:false jobs are ephemeral and must be filtered out of
  // every ordinary store write, including the creation write below.
  const persistentJobs = () => [...jobMap.values()]
    .filter((job) => job.persist !== false && !job.quarantined);

  const recoveryRequiredError = () => {
    const error = new Error(
      'Scheduler persistence is latched by quarantined invalid persisted job(s); explicitly remove or purge quarantined jobs before creating, resuming, or cancelling jobs.',
    );
    error.code = STATE_RECOVERY_REQUIRED;
    return error;
  };

  const stateRecoveryError = () => {
    const error = new Error(
      'Scheduler state requires explicit recovery before mutations can resume; restart the server or create a new scheduler after recovery.',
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
      ? `Scheduler state is blocked by a transient store I/O error (${code}); no persisted state was changed. Retry the operation or restart the server to retry the restore.`
      : operation === 'restore'
        ? `Scheduler state could not be restored (${code}); the persisted state was left untouched. Explicit recovery and a restart are required.`
        : `Scheduler state could not be persisted (${code}). Explicit recovery and a restart are required.`;
    storeLatch = { code, message, transient };
    console.error(`hermes-browser: scheduler state ${operation} failure latched (${code}${transient ? ', transient' : ''}); mutations are blocked until restart.`);
  };

  // REVIEW-4: the mutation-blocking error matches the latched health contract
  // exactly. Transient latches throw the accurate transient code with
  // transient:true / recoveryRequired:false and the fixed retry/restart
  // message; corruption keeps STATE_RECOVERY_REQUIRED. Quarantine keeps its
  // own recoveryRequiredError() (REL-06) untouched.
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

  const assertOperational = () => {
    if (disposed) throw new Error('Scheduler is disposed and no longer accepts mutations.');
    if (isStoreLatched()) throw latchError();
  };

  const assertPersistenceWritable = () => {
    if (isQuarantineLatched()) throw recoveryRequiredError();
  };

  // Automatic/background persistence never throws. It latches and logs a
  // failed write so timer paths cannot produce unhandled rejections.
  const persistAll = async () => {
    if (!jobsStore || isPersistenceLatched() || disposed) return false;
    try {
      await jobsStore.write(persistentJobs());
      return true;
    } catch (error) {
      latchStoreFailure('write', error);
      return false;
    }
  };

  const persistJob = async (job) => {
    if (jobsStore && job.persist !== false && !job.quarantined && !isPersistenceLatched() && !disposed) {
      await persistAll();
    }
  };

  // Direct callers must see a failed write as a coded rejection.
  const persistAllDirect = async () => {
    if (!jobsStore) return;
    if (isStoreLatched()) throw latchError();
    // Quarantine and disposal keep the existing STATE_RECOVERY_REQUIRED contract.
    if (isQuarantineLatched() || disposed) throw stateRecoveryError();
    if (!await persistAll()) throw latchError();
  };

  const persistJobDirect = async (job) => {
    if (!jobsStore || job.persist === false || job.quarantined) return;
    await persistAllDirect();
  };

  const serializedParamsChars = (params) => {
    try {
      const serialized = JSON.stringify(params ?? {});
      return typeof serialized === 'string' ? serialized.length : Number.POSITIVE_INFINITY;
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  };

  const invalidPersistedJob = (reason) => {
    const error = new Error(reason);
    error.reason = reason;
    return error;
  };

  const normalizeJob = (raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalidPersistedJob('invalid_job_shape');
    if (typeof raw.id !== 'string' || raw.id === '') throw invalidPersistedJob('invalid_job_id');
    if (raw.persist === false) throw invalidPersistedJob('ephemeral_job_persisted');
    if (!Array.isArray(raw.steps)) throw invalidPersistedJob('invalid_steps');
    if (raw.steps.length < 1 || raw.steps.length > MAX_STEPS) throw invalidPersistedJob('invalid_step_count');
    if (!Number.isFinite(raw.createdAt) || raw.createdAt < 0) throw invalidPersistedJob('invalid_created_at');
    if (!Number.isFinite(raw.nextRunAt) || raw.nextRunAt < 0) throw invalidPersistedJob('invalid_next_run_at');
    if (!JOB_STATUSES.includes(raw.status)) throw invalidPersistedJob('invalid_status');
    if (!Number.isInteger(raw.tab_id) || raw.tab_id < 1) throw invalidPersistedJob('invalid_tab_id');
    for (const step of raw.steps) {
      if (!step || typeof step !== 'object' || Array.isArray(step)
        || typeof step.action !== 'string' || !step.action) {
        throw invalidPersistedJob('invalid_step');
      }
      if (step.params !== undefined
        && (!step.params || typeof step.params !== 'object' || Array.isArray(step.params))) {
        throw invalidPersistedJob('invalid_step_params');
      }
    }
    const steps = raw.steps
      .map((step) => ({
        action: String(step.action).slice(0, 80),
        params: { ...(step.params ?? {}) },
        retries: Number.isInteger(step.retries) ? Math.min(3, Math.max(0, step.retries)) : 0,
      }))
      .filter((step) => step.action);
    if (steps.length === 0) throw invalidPersistedJob('invalid_steps');
    for (const step of steps) {
      const chars = serializedParamsChars(step.params);
      if (chars > MAX_STEP_PARAMS_CHARS) {
        throw invalidPersistedJob(`step_params_too_large:${chars}>${MAX_STEP_PARAMS_CHARS}`);
      }
    }
    const job = {
      id: raw.id,
      name: String(raw.name ?? '').slice(0, 80),
      tab_id: raw.tab_id,
      steps,
      delayMs: Number.isInteger(raw.delayMs) ? raw.delayMs : 0,
      intervalMs: Number.isInteger(raw.intervalMs) ? raw.intervalMs : 0,
      maxRuns: Number.isInteger(raw.maxRuns) ? raw.maxRuns : 1,
      continueOnError: Boolean(raw.continueOnError),
      stepDelayMs: Number.isInteger(raw.stepDelayMs) ? raw.stepDelayMs : 0,
      runs: Number.isInteger(raw.runs) ? raw.runs : 0,
      status: raw.status,
      createdAt: raw.createdAt,
      nextRunAt: raw.nextRunAt,
      lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
      lastResult: raw.lastResult && typeof raw.lastResult === 'object' ? raw.lastResult : null,
      approvedAt: Number.isFinite(raw.approvedAt) ? raw.approvedAt : null,
      approvedBy: typeof raw.approvedBy === 'string' && raw.approvedBy ? raw.approvedBy.slice(0, 120) : null,
      persist: raw.persist !== false,
      // REL-07: the cancellation latch is only meaningful for a job that was
      // running when the state was written.
      cancelRequested: raw.status === 'running' && raw.cancelRequested === true,
    };
    if (validateSteps) {
      try {
        validateSteps({ tab_id: job.tab_id, steps: job.steps });
      } catch {
        throw invalidPersistedJob('steps_rejected');
      }
    }
    return job;
  };

  const rawJobId = (raw) => (raw && typeof raw === 'object' && typeof raw.id === 'string' && raw.id
    ? raw.id
    : null);

  const allocateQuarantineId = (raw) => {
    const rawId = rawJobId(raw);
    if (rawId && !recordById.has(rawId) && !jobMap.has(rawId) && !quarantineMap.has(rawId)) return rawId;
    let id;
    do {
      id = `quarantine_${++quarantineSequence}`;
    } while (recordById.has(id) || jobMap.has(id) || quarantineMap.has(id));
    return id;
  };

  const makeQuarantineJob = (raw, reason, id) => {
    const safeReason = String(reason || 'invalid_persisted_job').slice(0, 240);
    return {
      id,
      name: typeof raw?.name === 'string' ? raw.name.slice(0, 80) : '',
      tab_id: Number.isInteger(raw?.tab_id) && raw.tab_id > 0 ? raw.tab_id : null,
      // Never retain executable steps on a quarantine placeholder. The raw
      // record remains in restoredRecords for explicit recovery/migration.
      steps: [],
      delayMs: 0,
      intervalMs: 0,
      maxRuns: 1,
      continueOnError: false,
      stepDelayMs: 0,
      runs: Number.isInteger(raw?.runs) && raw.runs >= 0 ? raw.runs : 0,
      status: 'failed',
      createdAt: Number.isFinite(raw?.createdAt) ? raw.createdAt : null,
      nextRunAt: Number.isFinite(raw?.nextRunAt) ? raw.nextRunAt : null,
      lastError: `quarantined_invalid_persisted_job:${safeReason}`,
      lastResult: null,
      approvedAt: null,
      approvedBy: null,
      persist: raw?.persist !== false,
      cancelRequested: false,
      quarantined: true,
      quarantineReason: safeReason,
    };
  };

  const addQuarantine = (record, reason) => {
    const id = allocateQuarantineId(record.raw);
    const job = makeQuarantineJob(record.raw, reason, id);
    const entry = { job, raw: record.raw, record, reason: job.quarantineReason };
    record.publicId = id;
    record.quarantine = entry;
    quarantineMap.set(id, entry);
    recordById.set(id, record);
    visibleJobs.push(job);
  };

  const addRestoredJob = (record, job) => {
    record.publicId = job.id;
    record.job = job;
    jobMap.set(job.id, job);
    recordById.set(job.id, record);
    recordedJobs.add(job);
    visibleJobs.push(job);
  };

  const applyStored = (raw) => {
    const record = { raw, publicId: null, job: null, quarantine: null, removed: false };
    restoredRecords.push(record);
    const rawId = rawJobId(raw);
    if (rawId) {
      const match = /^sched_(\d+)$/.exec(rawId);
      if (match) sequence = Math.max(sequence, Number(match[1]));
    }
    let job;
    try {
      job = normalizeJob(raw);
    } catch (error) {
      addQuarantine(record, error?.reason ?? 'invalid_persisted_job');
      return false;
    }
    if (recordById.has(job.id)) {
      addQuarantine(record, 'duplicate_job_id');
      return false;
    }
    if (job.status === 'running' && job.cancelRequested) {
      // REL-07: cancellation was latched before the restart; honor it as
      // cancelled instead of restoring as paused (which resume() could re-arm).
      job.status = 'cancelled';
      job.cancelRequested = false;
    } else if (job.status === 'running' || job.status === 'scheduled') {
      // SEC-03: jobs that were active when the server stopped restore as paused
      // and are never armed here. Missed one-shot and past-due recurring jobs
      // must not fire during startup; only an explicit resume() re-approves them.
      if (!job.tab_id) {
        job.status = 'failed';
        job.lastError = 'invalid_tab_id';
      } else {
        if (job.status === 'running') job.lastError = 'server_restart';
        job.status = 'paused';
      }
    }
    addRestoredJob(record, job);
    return true;
  };

  // The factory stays synchronous and performs no I/O. Restoration starts in
  // a microtask; every public operation awaits this same promise. Store
  // corruption is latched and resolves ready so read-only health stays
  // available; unexpected initialization failures may reject ready.
  const restoreStored = async () => {
    if (!jobsStore || !restore) return;
    let stored;
    for (let attempt = 1; ; attempt += 1) {
      try {
        stored = await jobsStore.read();
        if (!Array.isArray(stored)) throw new Error('scheduler state is not an array');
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
    for (const raw of stored) applyStored(raw);
    // Do not rewrite a collection containing quarantine: the original invalid
    // records must remain available for explicit remove/purge/migration.
    if (jobMap.size > 0 && !isPersistenceLatched()) await persistAll();
  };
  const ready = Promise.resolve().then(restoreStored);
  // Callers can still await the original promise and see an initialization
  // failure, while an ignored ready promise cannot become unhandled.
  ready.catch(() => {});

  const execute = async (id) => {
    timers.delete(id);
    let job = null;
    const started = await exclusive(async () => {
      // Quarantine and REL-10 latches are fail-closed even if a timer was
      // already queued.
      if (disposed || isPersistenceLatched()) return false;
      job = jobMap.get(id);
      if (!job || job.quarantined || job.status !== 'scheduled') return false;
      if (validateSteps) {
        try {
          validateSteps({ tab_id: job.tab_id, steps: job.steps });
        } catch (error) {
          job.status = 'failed';
          job.lastError = error instanceof Error ? error.message : String(error);
          job.lastResult = { ok: false, completed: 0, total: job.steps.length };
          await persistJob(job);
          return false;
        }
      }
      job.status = 'running';
      job.runs += 1;
      await persistJob(job);
      return true;
    });
    if (!started || !job) return;

    let result;
    let failure = null;
    try {
      // The mutation lock is deliberately released across the active run so
      // REL-07 cancellation, deletion, and purge remain immediate.
      result = await runWorkflow(job);
    } catch (error) {
      failure = error;
    }
    await exclusive(async () => {
      // REL-07: delete/purge during the active run detaches the job; once the
      // execution settles its outcome is discarded with no transition, no
      // persistence, and no re-armed timer. The in-flight action itself is not
      // aborted here (abort propagation is REL-12's scope).
      if (disposed || jobMap.get(id) !== job) return;
      if (failure) {
        job.lastResult = { ok: false, completed: 0, total: job.steps.length };
        job.lastError = failure instanceof Error ? failure.message : String(failure);
      } else {
        job.lastResult = {
          ok: result?.ok === true,
          completed: result?.completed ?? 0,
          total: result?.total ?? job.steps.length,
        };
        job.lastError = result?.ok === true ? null : String(result?.error ?? 'Scheduled workflow failed.');
      }
      // REL-07: a latched cancellation is honored before every post-run
      // transition and re-arm; the job becomes cancelled and never re-arms.
      if (job.cancelRequested) {
        job.cancelRequested = false;
        job.status = 'cancelled';
        await persistJob(job);
        return;
      }
      if ((failure || result?.ok !== true) && !job.continueOnError) {
        job.status = 'failed';
        await persistJob(job);
        return;
      }
      if (job.runs >= job.maxRuns) {
        job.status = 'completed';
        await persistJob(job);
        return;
      }
      if (job.intervalMs > 0) {
        job.status = 'scheduled';
        job.nextRunAt = now() + job.intervalMs;
        arm(job);
        await persistJob(job);
        return;
      }
      job.status = 'completed';
      await persistJob(job);
    });
  };

  const getVisible = (jobId) => {
    const id = String(jobId ?? '');
    const job = jobMap.get(id);
    if (job) return { job, record: recordById.get(id), quarantine: null };
    const entry = quarantineMap.get(id);
    if (entry) return { job: entry.job, record: entry.record, quarantine: entry };
    return null;
  };

  const detachVisible = (visible) => {
    const { job, record, quarantine } = visible;
    clearTimer(job.id);
    if (quarantine) quarantineMap.delete(job.id);
    else jobMap.delete(job.id);
    const index = visibleJobs.indexOf(job);
    if (index >= 0) visibleJobs.splice(index, 1);
    recordedJobs.delete(job);
    if (record) {
      record.removed = true;
      if (recordById.get(job.id) === record) recordById.delete(job.id);
    }
  };

  // Explicit remove is the only write that may bypass the quarantine latch.
  // It copies every other raw quarantine record unchanged; ordinary persistAll
  // writes never use this snapshot and therefore cannot sanitize invalid data.
  const recoverySnapshot = (excludeRecord) => {
    const snapshot = [];
    for (const record of restoredRecords) {
      if (record.removed || record === excludeRecord) continue;
      if (record.quarantine) {
        if (quarantineMap.get(record.publicId) === record.quarantine) snapshot.push(record.raw);
      } else if (record.job
        && jobMap.get(record.publicId) === record.job
        && record.job.persist !== false) {
        snapshot.push(record.job);
      }
    }
    for (const job of jobMap.values()) {
      if (!recordedJobs.has(job) && job.persist !== false && !job.quarantined) snapshot.push(job);
    }
    return snapshot;
  };

  return {
    ready,

    async create({
      tab_id: tabId,
      steps,
      name,
      delayMs = 0,
      intervalMs = 0,
      maxRuns = 1,
      continueOnError = false,
      stepDelayMs = 0,
      persist = true,
      approvedBy = null,
    } = {}) {
      await ready;
      return exclusive(async () => {
        assertOperational();
        assertPersistenceWritable();
        if (!Number.isInteger(tabId) || tabId < 1) throw new Error('browser_schedule create requires a positive tab_id.');
        if (visibleJobs.length >= maxJobs) throw new Error(`Scheduler already holds ${maxJobs} jobs; delete or cancel old jobs first.`);
        if (!Array.isArray(steps) || steps.length < 1 || steps.length > MAX_STEPS) throw new Error('Scheduled workflow must contain between 1 and 50 steps.');
        if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 86400000) throw new Error('delay_ms must be between 0 and 86400000.');
        if (!Number.isInteger(intervalMs) || intervalMs < 0 || intervalMs > 86400000) throw new Error('interval_ms must be between 0 and 86400000.');
        if (intervalMs > 0 && intervalMs < 1000) throw new Error('Recurring interval_ms must be at least 1000.');
        if (!Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > 100) throw new Error('max_runs must be between 1 and 100.');
        if (!Number.isInteger(stepDelayMs) || stepDelayMs < 0 || stepDelayMs > 10000) throw new Error('step_delay_ms must be between 0 and 10000.');
        if (validateSteps && steps.some((step) => !step || typeof step.action !== 'string'
          || (step.params !== undefined && (!step.params || typeof step.params !== 'object' || Array.isArray(step.params))))) {
          throw new TypeError('Every scheduled step must have an action and object params.');
        }
        const normalizedSteps = steps.map((step) => ({
          action: String(step?.action ?? '').slice(0, 80),
          params: { ...(step?.params ?? {}) },
          retries: Number.isInteger(step?.retries) ? Math.min(3, Math.max(0, step.retries)) : 0,
        }));
        if (normalizedSteps.some((step) => !step.action)) throw new Error('Every scheduled step requires an action.');
        for (const step of normalizedSteps) {
          const chars = serializedParamsChars(step.params);
          if (chars > MAX_STEP_PARAMS_CHARS) {
            throw new Error(`Scheduled step params must be at most ${MAX_STEP_PARAMS_CHARS} serialized JSON characters (received ${chars}).`);
          }
        }
        const job = {
          id: `sched_${++sequence}`,
          name: String(name ?? '').slice(0, 80),
          tab_id: tabId,
          steps: normalizedSteps,
          delayMs,
          intervalMs,
          maxRuns,
          continueOnError: Boolean(continueOnError),
          stepDelayMs,
          runs: 0,
          status: 'scheduled',
          createdAt: now(),
          nextRunAt: now() + delayMs,
          lastError: null,
          lastResult: null,
          approvedAt: now(),
          approvedBy: typeof approvedBy === 'string' && approvedBy ? approvedBy.slice(0, 120) : null,
          persist: Boolean(persist),
          cancelRequested: false,
        };
        if (validateSteps) validateSteps({ tab_id: job.tab_id, steps: job.steps });
        if (job.persist) {
          assertPersistenceWritable();
          try {
            await jobsStore?.write([...persistentJobs(), job]);
          } catch (error) {
            latchStoreFailure('write', error);
            throw latchError();
          }
        }
        jobMap.set(job.id, job);
        visibleJobs.push(job);
        arm(job);
        return summary(job, true);
      });
    },

    async list() {
      await ready;
      return visibleJobs.map((job) => summary(job));
    },

    async status(jobId) {
      await ready;
      const visible = getVisible(jobId);
      if (!visible) throw new Error('Scheduled job not found.');
      return summary(visible.job, true);
    },

    async cancel(jobId) {
      await ready;
      return exclusive(async () => {
        assertOperational();
        const visible = getVisible(jobId);
        if (!visible) throw new Error('Scheduled job not found.');
        if (visible.quarantine) {
          throw new Error(`Scheduled job is quarantined (${visible.job.lastError}); explicit remove or purge is required.`);
        }
        assertPersistenceWritable();
        const job = visible.job;
        clearTimer(job.id);
        if (job.status === 'running') {
          // REL-07: latch the cancellation. The job keeps running until the
          // active execution settles; execute() then transitions it to
          // cancelled before any post-run transition or re-arm.
          job.cancelRequested = true;
        } else if (job.status === 'scheduled' || job.status === 'paused') {
          job.status = 'cancelled';
        }
        await persistJobDirect(job);
        return summary(job);
      });
    },

    async resume(jobId, { approvedBy = null } = {}) {
      await ready;
      return exclusive(async () => {
        assertOperational();
        const visible = getVisible(jobId);
        if (!visible) throw new Error('Scheduled job not found.');
        if (visible.quarantine) {
          throw new Error(`Scheduled job is quarantined (${visible.job.lastError}); it cannot be resumed.`);
        }
        assertPersistenceWritable();
        const job = visible.job;
        if (job.status !== 'paused') {
          throw new Error(`Scheduled job is not paused (status: ${job.status}); only paused jobs can be resumed.`);
        }
        // SEC-02/SEC-03: re-validate restored steps before re-arming; fail closed
        // and leave the job paused when validation rejects them.
        if (validateSteps) validateSteps({ tab_id: job.tab_id, steps: job.steps });
        job.status = 'scheduled';
        job.approvedAt = now();
        job.approvedBy = typeof approvedBy === 'string' && approvedBy ? approvedBy.slice(0, 120) : null;
        // A past-due job fires immediately only because resume was explicit.
        if (job.nextRunAt < now()) job.nextRunAt = now();
        arm(job);
        await persistJobDirect(job);
        return summary(job, true);
      });
    },

    async remove(jobId) {
      await ready;
      return exclusive(async () => {
        assertOperational();
        const visible = getVisible(jobId);
        if (!visible) throw new Error('Scheduled job not found.');
        if (isPersistenceLatched()) {
          // Explicit quarantine recovery is allowed to write, but only a
          // snapshot that retains every other raw quarantine record unchanged.
          if (jobsStore) {
            try {
              await jobsStore.write(recoverySnapshot(visible.record));
            } catch (error) {
              latchStoreFailure('write', error);
              throw latchError();
            }
          }
          detachVisible(visible);
          return { job_id: visible.job.id, deleted: true };
        }
        const job = visible.job;
        // Write-first so a failed async write leaves the job in memory. The
        // mutation lock prevents another operation from changing the snapshot.
        if (jobsStore && job.persist !== false) {
          try {
            await jobsStore.write(persistentJobs().filter((entry) => entry.id !== job.id));
          } catch (error) {
            latchStoreFailure('write', error);
            throw latchError();
          }
        }
        // REL-07: deleting during an active run detaches the job immediately;
        // when the execution settles, execute() discards its outcome instead of
        // transitioning, persisting, or re-arming it.
        detachVisible(visible);
        return { job_id: job.id, deleted: true };
      });
    },

    async purge() {
      await ready;
      return exclusive(async () => {
        assertOperational();
        const count = visibleJobs.length;
        if (jobsStore) {
          // Write-first in both the ordinary and quarantine recovery paths. A
          // failed write leaves memory untouched, latches, and surfaces coded.
          try {
            await jobsStore.clear('jobs');
          } catch (error) {
            latchStoreFailure('write', error);
            throw latchError();
          }
        }
        for (const job of visibleJobs) clearTimer(job.id);
        // REL-07: purging during an active run detaches every job; settling
        // executions discard their outcomes without persisting or re-arming.
        jobMap.clear();
        quarantineMap.clear();
        visibleJobs.length = 0;
        for (const record of restoredRecords) record.removed = true;
        recordById.clear();
        recordedJobs.clear();
        return { purged: count, jobs: [] };
      });
    },

    async health() {
      await ready;
      const storeLatched = isStoreLatched();
      const quarantineLatched = isQuarantineLatched();
      // REVIEW-4: a transient I/O latch blocks mutations until restart but
      // never prescribes destructive recovery; proven corruption and
      // quarantine keep recovery_required:true.
      const transientLatch = storeLatch?.transient === true;
      return {
        ok: !storeLatched && !quarantineLatched,
        restore_error: storeLatch ? { code: storeLatch.code, message: storeLatch.message } : null,
        recovery_required: (storeLatched && !transientLatch) || quarantineLatched,
        restart_required: storeLatched,
      };
    },

    async dispose() {
      await ready;
      await exclusive(async () => {
        if (disposed) return;
        disposed = true;
        for (const id of [...timers.keys()]) clearTimer(id);
      });
    },
  };
}
