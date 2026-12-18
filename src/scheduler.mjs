export function createScheduler({
  runWorkflow,
  now = () => Date.now(),
  maxJobs = 100,
} = {}) {
  if (typeof runWorkflow !== 'function') throw new TypeError('A runWorkflow function is required.');
  const jobs = new Map();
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

  const execute = async (id) => {
    timers.delete(id);
    const job = jobs.get(id);
    if (!job || job.status !== 'scheduled') return;
    job.status = 'running';
    job.runs += 1;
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
        return;
      }
    } catch (error) {
      job.lastResult = { ok: false, completed: 0, total: job.steps.length };
      job.lastError = error instanceof Error ? error.message : String(error);
      if (!job.continueOnError) {
        job.status = 'failed';
        return;
      }
    }
    if (job.runs >= job.maxRuns) {
      job.status = 'completed';
      return;
    }
    if (job.intervalMs > 0) {
      job.status = 'scheduled';
      job.nextRunAt = now() + job.intervalMs;
      arm(job);
      return;
    }
    job.status = 'completed';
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
    } = {}) {
      if (!Number.isInteger(tabId) || tabId < 1) throw new Error('browser_schedule create requires a positive tab_id.');
      if (jobs.size >= maxJobs) throw new Error(`Scheduler already holds ${maxJobs} jobs; delete or cancel old jobs first.`);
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
      };
      if (job.steps.some((step) => !step.action)) throw new Error('Every scheduled step requires an action.');
      jobs.set(job.id, job);
      arm(job);
      return summary(job, true);
    },

    list() {
      return [...jobs.values()].map((job) => summary(job));
    },

    status(jobId) {
      const job = jobs.get(String(jobId ?? ''));
      if (!job) throw new Error('Scheduled job not found.');
      return summary(job, true);
    },

    cancel(jobId) {
      const job = jobs.get(String(jobId ?? ''));
      if (!job) throw new Error('Scheduled job not found.');
      clearTimer(job.id);
      if (job.status === 'scheduled') job.status = 'cancelled';
      return summary(job);
    },

    remove(jobId) {
      const job = jobs.get(String(jobId ?? ''));
      if (!job) throw new Error('Scheduled job not found.');
      clearTimer(job.id);
      job.status = 'cancelled';
      jobs.delete(job.id);
      return { job_id: job.id, deleted: true };
    },
  };
}
