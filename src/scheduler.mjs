export function createScheduler({
  runWorkflow,
  now = () => Date.now(),
  maxJobs = 100,
  jobsStore = null,
  restore = true,
} = {}) {
  if (typeof runWorkflow !== 'function') throw new TypeError('A runWorkflow function is required.');
  const jobMap = new Map();
  const timers = new Map();
  let sequence = 0;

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
    if (job.status !== 'scheduled') return;
    clearTimer(job.id);
    const delay = Math.max(0, job.nextRunAt - now());
    const timer = setTimeout(() => { void execute(job.id); }, delay);
    timer.unref?.();
    timers.set(job.id, timer);
  };

  const persistAll = () => {
    if (!jobsStore) return;
    try {
      jobsStore.write([...jobMap.values()].filter((job) => job.persist !== false));
    } catch (error) {
      console.error(`hermes-browser: could not persist scheduler state: ${error.message}`);
    }
  };

  const persistJob = (job) => {
    if (jobsStore && job.persist !== false) persistAll();
  };

  const normalizeJob = (raw) => {
    if (!raw || typeof raw !== 'object') return null;
    if (typeof raw.id !== 'string' || raw.id === '') return null;
    if (!Array.isArray(raw.steps)) return null;
    const steps = raw.steps
      .map((step) => ({
        action: String(step?.action ?? '').slice(0, 80),
        params: { ...(step?.params ?? {}) },
        retries: Number.isInteger(step?.retries) ? Math.min(3, Math.max(0, step.retries)) : 0,
      }))
      .filter((step) => step.action);
    if (steps.length === 0) return null;
    const tabId = Number.isInteger(raw.tab_id) && raw.tab_id > 0 ? raw.tab_id : null;
    return {
      id: raw.id,
      name: String(raw.name ?? '').slice(0, 80),
      tab_id: tabId,
      steps,
      delayMs: Number.isInteger(raw.delayMs) ? raw.delayMs : 0,
      intervalMs: Number.isInteger(raw.intervalMs) ? raw.intervalMs : 0,
      maxRuns: Number.isInteger(raw.maxRuns) ? raw.maxRuns : 1,
      continueOnError: Boolean(raw.continueOnError),
      stepDelayMs: Number.isInteger(raw.stepDelayMs) ? raw.stepDelayMs : 0,
      runs: Number.isInteger(raw.runs) ? raw.runs : 0,
      status: ['scheduled', 'running', 'completed', 'failed', 'cancelled'].includes(raw.status) ? raw.status : 'failed',
      createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : now(),
      nextRunAt: Number.isFinite(raw.nextRunAt) ? raw.nextRunAt : now(),
      lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
      lastResult: raw.lastResult && typeof raw.lastResult === 'object' ? raw.lastResult : null,
      persist: raw.persist !== false,
    };
  };

  const applyStored = (raw) => {
    const job = normalizeJob(raw);
    if (!job) return false;
    if (job.status === 'running') {
      job.status = 'failed';
      job.lastError = 'server_restart';
    } else if (job.status === 'scheduled') {
      if (!job.tab_id) {
        job.status = 'failed';
        job.lastError = 'invalid_tab_id';
      } else if (job.nextRunAt < now()) {
        if (job.intervalMs > 0) job.nextRunAt = now();
        else {
          job.status = 'failed';
          job.lastError = 'server_restart_missed_run';
        }
      }
    }
    jobMap.set(job.id, job);
    const match = /^sched_(\d+)$/.exec(job.id);
    if (match) sequence = Math.max(sequence, Number(match[1]));
    if (job.status === 'scheduled') arm(job);
    return true;
  };

  if (jobsStore && restore) {
    let stored = [];
    let readable = true;
    try {
      stored = jobsStore.read();
    } catch (error) {
      console.warn(`hermes-browser: scheduler state unavailable: ${error.message}`);
      readable = false;
      stored = [];
    }
    for (const raw of stored) applyStored(raw);
    if (readable && jobMap.size > 0) persistAll();
  }

  const execute = async (id) => {
    timers.delete(id);
    const job = jobMap.get(id);
    if (!job || job.status !== 'scheduled') return;
    job.status = 'running';
    job.runs += 1;
    persistJob(job);
    try {
      const result = await runWorkflow(job);
      job.lastResult = {
        ok: result?.ok === true,
        completed: result?.completed ?? 0,
        total: result?.total ?? job.steps.length,
      };
      job.lastError = result?.ok === true ? null : String(result?.error ?? 'Scheduled workflow failed.');
      if (result?.ok !== true && !job.continueOnError) {
        job.status = 'failed';
        persistJob(job);
        return;
      }
    } catch (error) {
      job.lastResult = { ok: false, completed: 0, total: job.steps.length };
      job.lastError = error instanceof Error ? error.message : String(error);
      if (!job.continueOnError) {
        job.status = 'failed';
        persistJob(job);
        return;
      }
    }
    if (job.runs >= job.maxRuns) {
      job.status = 'completed';
      persistJob(job);
      return;
    }
    if (job.intervalMs > 0) {
      job.status = 'scheduled';
      job.nextRunAt = now() + job.intervalMs;
      arm(job);
      persistJob(job);
      return;
    }
    job.status = 'completed';
    persistJob(job);
  };

  return {
    create({
      tab_id: tabId,
      steps,
      name,
      delayMs = 0,
      intervalMs = 0,
      maxRuns = 1,
      continueOnError = false,
      stepDelayMs = 0,
      persist = true,
    } = {}) {
      if (!Number.isInteger(tabId) || tabId < 1) throw new Error('browser_schedule create requires a positive tab_id.');
      if (jobMap.size >= maxJobs) throw new Error(`Scheduler already holds ${maxJobs} jobs; delete or cancel old jobs first.`);
      if (!Array.isArray(steps) || steps.length < 1 || steps.length > 50) throw new Error('Scheduled workflow must contain between 1 and 50 steps.');
      if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 86400000) throw new Error('delay_ms must be between 0 and 86400000.');
      if (!Number.isInteger(intervalMs) || intervalMs < 0 || intervalMs > 86400000) throw new Error('interval_ms must be between 0 and 86400000.');
      if (intervalMs > 0 && intervalMs < 1000) throw new Error('Recurring interval_ms must be at least 1000.');
      if (!Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > 100) throw new Error('max_runs must be between 1 and 100.');
      if (!Number.isInteger(stepDelayMs) || stepDelayMs < 0 || stepDelayMs > 10000) throw new Error('step_delay_ms must be between 0 and 10000.');
      const job = {
        id: `sched_${++sequence}`,
        name: String(name ?? '').slice(0, 80),
        tab_id: tabId,
        steps: steps.map((step) => ({ action: String(step.action ?? '').slice(0, 80), params: { ...(step.params ?? {}) }, retries: Number.isInteger(step.retries) ? Math.min(3, Math.max(0, step.retries)) : 0 })),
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
        persist: Boolean(persist),
      };
      if (job.steps.some((step) => !step.action)) throw new Error('Every scheduled step requires an action.');
      if (job.persist) {
        try {
          jobsStore?.write([...jobMap.values(), job]);
        } catch (error) {
          throw new Error(`Could not persist scheduled job: ${error.message}`);
        }
      }
      jobMap.set(job.id, job);
      arm(job);
      return summary(job, true);
    },

    list() {
      return [...jobMap.values()].map((job) => summary(job));
    },

    status(jobId) {
      const job = jobMap.get(String(jobId ?? ''));
      if (!job) throw new Error('Scheduled job not found.');
      return summary(job, true);
    },

    cancel(jobId) {
      const job = jobMap.get(String(jobId ?? ''));
      if (!job) throw new Error('Scheduled job not found.');
      clearTimer(job.id);
      if (job.status === 'scheduled') job.status = 'cancelled';
      persistJob(job);
      return summary(job);
    },

    remove(jobId) {
      const job = jobMap.get(String(jobId ?? ''));
      if (!job) throw new Error('Scheduled job not found.');
      clearTimer(job.id);
      jobMap.delete(job.id);
      if (job.persist !== false) persistAll();
      return { job_id: job.id, deleted: true };
    },

    purge() {
      let count = 0;
      for (const job of jobMap.values()) {
        clearTimer(job.id);
        count += 1;
      }
      jobMap.clear();
      if (jobsStore) jobsStore.clear('jobs');
      return { purged: count, jobs: [] };
    },
  };
}