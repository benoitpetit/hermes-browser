const MAX_CONCURRENCY = 8;
const locks = createLockManager();

function createLockManager() {
  const locks = new Map();
  return {
    forTab(tabId) {
      let entry = locks.get(tabId);
      if (!entry) {
        let tail = Promise.resolve();
        entry = {
          run(fn) {
            const previous = tail;
            tail = previous.then(() => fn()).catch((error) => ({
              ok: false,
              error: error?.message ?? String(error),
            }));
            return tail;
          },
        };
        locks.set(tabId, entry);
      }
      return entry;
    },
  };
}

export function createWorkflowRunner({
  runStep,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (typeof runStep !== 'function') throw new TypeError('A runStep function is required.');

  function failure(completed, total, stoppedAt, results, error) {
    return { ok: false, completed, total, stoppedAt, results, error: error?.message ?? String(error) };
  }

  async function run({
    tab_id,
    steps,
    continueOnError = false,
    delayMs = 0,
    concurrency = 1,
    dryRun = false,
    signal = null,
    onProgress = null,
  } = {}) {
    if (!Number.isInteger(tab_id) || tab_id < 1) throw new Error('browser_workflow requires a positive tab_id.');
    if (!Array.isArray(steps) || steps.length === 0 || steps.length > 50) throw new Error('steps must contain between 1 and 50 entries.');
    if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 10000) throw new Error('delay_ms must be between 0 and 10000.');

    if (dryRun === true) {
      const planned = [];
      const results = [];
      let stoppedAt = -1;
      let error = null;
      for (let index = 0; index < steps.length; index += 1) {
        const step = steps[index] ?? {};
        const action = String(step.action ?? '').slice(0, 80);
        const stepTabId = step.tab_id === undefined ? tab_id : step.tab_id;
        const retries = Number.isInteger(step.retries) ? Math.min(3, Math.max(0, step.retries)) : 0;
        const timeoutMs = Number.isInteger(step.timeout_ms) ? Math.min(600000, Math.max(0, step.timeout_ms)) : 0;
        if (!Number.isInteger(stepTabId) || stepTabId < 1) {
          stoppedAt = index;
          error = 'Workflow step tab_id must be a positive tab id.';
          results.push({ index, action, ok: false, dryRun: true, error });
          break;
        }
        if (!action) {
          stoppedAt = index;
          error = 'Workflow step requires an action.';
          results.push({ index, action, ok: false, dryRun: true, error });
          break;
        }
        planned.push({ index, action, tab_id: stepTabId, retries, timeout_ms: timeoutMs });
        results.push({ index, action, ok: true, dryRun: true, planned: true });
      }
      return stoppedAt >= 0
        ? { ok: false, dryRun: true, completed: 0, total: steps.length, stoppedAt, results, error, planned }
        : { ok: true, dryRun: true, completed: 0, total: steps.length, planned, results };
    }

    const limit = Number.isInteger(concurrency) ? Math.min(MAX_CONCURRENCY, Math.max(1, concurrency)) : 1;
    const results = new Array(steps.length);
    let completed = 0;
    let nextIndex = 0;
    let stoppedAt = -1;
    let hardStop = false;
    let stopError = null;

    const report = async (progress, message, extra = {}) => {
      if (typeof onProgress !== 'function') return;
      try {
        await onProgress({ progress, total: steps.length, message, ...extra });
      } catch {
        // Progress reporting must never fail the workflow.
      }
    };

    const record = (index, action, ok, value) => {
      results[index] = { index, action, ok, ...(ok ? { result: value } : { error: value }) };
      if (ok) completed += 1;
    };

    const executeStep = async (index, { cooldown = false } = {}) => {
      if (stoppedAt >= 0) return;
      if (cooldown && delayMs > 0) await sleep(delayMs);

      const step = steps[index] ?? {};
      const action = String(step.action ?? '').slice(0, 80);
      const stepTabId = step.tab_id === undefined ? tab_id : step.tab_id;

      const fail = async (message) => {
        record(index, action, false, message);
        await report(index + 1, `Step ${index + 1}/${steps.length}: ${action || '(empty)'} failed`, {
          index,
          action,
          status: 'failed',
        });
        if (!continueOnError) {
          stoppedAt = index;
          hardStop = true;
          stopError = new Error(message);
        }
      };

      if (!Number.isInteger(stepTabId) || stepTabId < 1) {
        await fail('Workflow step tab_id must be a positive tab id.');
        return;
      }
      if (!action) {
        await fail('Workflow step requires an action.');
        return;
      }

      const retries = Number.isInteger(step.retries) ? Math.min(3, Math.max(0, step.retries)) : 0;
      const timeoutMs = Number.isInteger(step.timeout_ms) ? Math.min(600000, Math.max(0, step.timeout_ms)) : 0;
      let outcome;
      if (signal?.aborted) {
        outcome = { ok: false, error: 'Workflow cancelled.', cancelled: true };
      } else {
        let timer = null;
        let rejectDeadline;
        const deadline = new Promise((_, reject) => {
          rejectDeadline = reject;
        });
        const cancelledError = () => Object.assign(new Error('Workflow cancelled.'), { cancelled: true });
        const onAbort = () => rejectDeadline(cancelledError());
        if (timeoutMs > 0) {
          timer = setTimeout(() => rejectDeadline(Object.assign(new Error(`Step timed out after ${timeoutMs}ms.`), { timedOut: true })), timeoutMs);
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) rejectDeadline(cancelledError());
        try {
          outcome = await Promise.race([
            locks.forTab(stepTabId).run(async () => {
              let attempt = 0;
              while (true) {
                try {
                  return { ok: true, result: await runStep({ tab_id: stepTabId, action, params: step.params ?? {} }) };
                } catch (error) {
                  if (attempt < retries) {
                    attempt += 1;
                    if (delayMs > 0) await sleep(delayMs);
                    continue;
                  }
                  return { ok: false, error: error?.message ?? String(error) };
                }
              }
            }),
            deadline,
          ]);
        } catch (error) {
          outcome = {
            ok: false,
            error: error.message,
            timedOut: Boolean(error.timedOut),
            cancelled: Boolean(error.cancelled),
          };
        } finally {
          if (timer) clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        }
      }

      record(index, action, outcome.ok, outcome.ok ? outcome.result : outcome.error);
      if (!outcome.ok) {
        results[index].timedOut = Boolean(outcome.timedOut);
        results[index].cancelled = Boolean(outcome.cancelled);
      }
      await report(index + 1, `Step ${index + 1}/${steps.length}: ${action} ${outcome.ok ? 'done' : 'failed'}`, {
        index,
        action,
        status: outcome.ok ? 'succeeded' : 'failed',
      });
      if (!outcome.ok && (outcome.cancelled || outcome.timedOut || !continueOnError)) {
        stoppedAt = index;
        hardStop = true;
        stopError = new Error(outcome.error);
        if (outcome.cancelled) stopError.cancelled = true;
        if (outcome.timedOut) stopError.timedOut = true;
      }
    };

    if (limit === 1) {
      for (let index = 0; index < steps.length; index += 1) {
        if (stoppedAt >= 0) break;
        await executeStep(index);
        if (delayMs > 0 && index < steps.length - 1 && stoppedAt < 0) await sleep(delayMs);
      }
    } else {
      const workers = Array.from({ length: Math.min(limit, steps.length) }, async () => {
        while (stoppedAt < 0) {
          const index = nextIndex;
          if (index >= steps.length) return;
          nextIndex += 1;
          await executeStep(index, { cooldown: true });
        }
      });
      await Promise.all(workers);
    }

    const ordered = results.filter((result) => result !== undefined);
    if (hardStop) return failure(completed, steps.length, stoppedAt, ordered, stopError);
    return { ok: true, completed, total: steps.length, results: ordered };
  }

  return { run };
}