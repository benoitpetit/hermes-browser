const MAX_CONCURRENCY = 8;

// REL-12 named limits for the per-runner tab-lock manager and the cancellation
// grace window. These are additive internal bounds; the parent change records
// them in the limits register (docs/correction-plan.md section 2).
export const DEFAULT_LOCK_OPTIONS = Object.freeze({
  maxEntries: 256,
  idleEvictionMs: 60_000,
});
export const DEFAULT_ABORT_GRACE_MS = 250;

// REL-12: the lock manager is created per runner (never module-global) so
// independent runners cannot block each other through shared tab locks. The
// map is bounded and idle entries are evicted, so long-lived runners do not
// accumulate one entry per tab ever touched.
function createLockManager({ maxEntries, idleEvictionMs } = DEFAULT_LOCK_OPTIONS) {
  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new TypeError('lockOptions.maxEntries must be a positive integer.');
  }
  if (!Number.isFinite(idleEvictionMs) || idleEvictionMs < 0) {
    throw new TypeError('lockOptions.idleEvictionMs must be a non-negative number.');
  }
  const entries = new Map();

  const clearIdleTimer = (entry) => {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  };

  const armIdleEviction = (tabId, entry) => {
    clearIdleTimer(entry);
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      // Never evict a busy entry or a superseded handle: serialization first.
      if (entry.pending === 0 && entries.get(tabId) === entry) entries.delete(tabId);
    }, idleEvictionMs);
    entry.idleTimer.unref?.();
  };

  const evictIdleEntriesToBound = () => {
    // Evict least-recently-used idle entries while over capacity. Entries with
    // in-flight or queued work are never evicted (that would break same-tab
    // serialization); a burst of simultaneously busy tabs can transiently
    // exceed maxEntries, and idle eviction returns the map under the bound.
    while (entries.size > maxEntries) {
      let oldestTabId = null;
      let oldestUsedAt = Infinity;
      for (const [tabId, entry] of entries) {
        if (entry.pending > 0) continue;
        if (entry.lastUsedAt < oldestUsedAt) {
          oldestUsedAt = entry.lastUsedAt;
          oldestTabId = tabId;
        }
      }
      if (oldestTabId === null) return;
      clearIdleTimer(entries.get(oldestTabId));
      entries.delete(oldestTabId);
    }
  };

  const enqueue = (tabId, fn) => {
    let entry = entries.get(tabId);
    if (!entry) {
      entry = { tail: Promise.resolve(), pending: 0, idleTimer: null, lastUsedAt: Date.now() };
      entries.set(tabId, entry);
    }
    clearIdleTimer(entry);
    entry.lastUsedAt = Date.now();
    entry.pending += 1; // mark busy before bound enforcement so the new entry is never self-evicted
    evictIdleEntriesToBound();
    const previous = entry.tail;
    const task = previous.then(() => fn()).catch((error) => ({
      ok: false,
      error: error?.message ?? String(error),
    }));
    entry.tail = task.then(() => {
      entry.pending -= 1;
      entry.lastUsedAt = Date.now();
      if (entry.pending === 0 && entries.get(tabId) === entry) armIdleEviction(tabId, entry);
    });
    return task;
  };

  return {
    forTab(tabId) {
      // The entry is resolved at run() time, so a handle held across an idle
      // eviction can never serialize against an orphaned entry.
      return { run: (fn) => enqueue(tabId, fn) };
    },
    stats() {
      let busy = 0;
      for (const entry of entries.values()) {
        if (entry.pending > 0) busy += 1;
      }
      return { size: entries.size, busy, maxEntries, idleEvictionMs };
    },
  };
}

export function createWorkflowRunner({
  runStep,
  validateStep = null,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  abortGraceMs = DEFAULT_ABORT_GRACE_MS,
  lockOptions = DEFAULT_LOCK_OPTIONS,
} = {}) {
  if (typeof runStep !== 'function') throw new TypeError('A runStep function is required.');
  if (!Number.isFinite(abortGraceMs) || abortGraceMs < 0) {
    throw new TypeError('abortGraceMs must be a non-negative number.');
  }
  // REL-12: per-runner locks. Two runners never share tab-lock state.
  const locks = createLockManager(lockOptions);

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
    nestedContext = null,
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
        let validation = null;
        if (validateStep) {
          try {
            validation = await validateStep({
              tab_id: stepTabId,
              action,
              params: step.params === undefined ? {} : step.params,
              ...(nestedContext ? { context: nestedContext } : {}),
            });
          } catch (validationError) {
            stoppedAt = index;
            error = validationError?.message ?? String(validationError);
            results.push({ index, action, ok: false, dryRun: true, error });
            break;
          }
        }
        const policyFields = validation && typeof validation === 'object'
          ? {
            ...(typeof validation.confirm_required === 'boolean' ? { confirm_required: validation.confirm_required } : {}),
            ...(typeof validation.action_read_only === 'boolean' ? { action_read_only: validation.action_read_only } : {}),
          }
          : {};
        planned.push({ index, action, tab_id: stepTabId, retries, timeout_ms: timeoutMs, ...policyFields });
        results.push({ index, action, ok: true, dryRun: true, planned: true, ...policyFields });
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

    const latchHardStop = (index, error) => {
      // The first hard stop wins. In particular, a skipped sibling must not
      // replace the original index/error while its own failure is reported.
      if (hardStop) return;
      stoppedAt = index;
      hardStop = true;
      stopError = error instanceof Error ? error : new Error(String(error));
    };

    const executeStep = async (index, { cooldown = false } = {}) => {
      if (stoppedAt >= 0) return;
      if (cooldown && delayMs > 0) {
        await sleep(delayMs);
        // F5: a sibling step may have failed during the cooldown sleep;
        // never start a new side effect after a hard stop.
        if (stoppedAt >= 0) return;
      }

      const step = steps[index] ?? {};
      const action = String(step.action ?? '').slice(0, 80);
      const stepTabId = step.tab_id === undefined ? tab_id : step.tab_id;

      const fail = async (message) => {
        record(index, action, false, message);
        // Latch before any progress await so a sibling cannot claim new work
        // while this failure's reporter is backpressured.
        if (!continueOnError) latchHardStop(index, new Error(message));
        await report(index + 1, `Step ${index + 1}/${steps.length}: ${action || '(empty)'} failed`, {
          index,
          action,
          status: 'failed',
        });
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

      // REL-12: every step gets its own controller linked to the caller's
      // signal. The step signal aborts on cancellation AND on the step
      // timeout, and is propagated into runStep (directly and via
      // context.signal) so abort-aware actions can actually stop.
      const stepController = new AbortController();
      const stepSignal = stepController.signal;

      let outcome;
      if (signal?.aborted) {
        // Never started: an honest cancellation that touches nothing. No
        // deadline promise is created here, so nothing can reject unobserved.
        outcome = { ok: false, error: 'Workflow cancelled.', cancelled: true };
      } else {
        let rejectDeadline;
        const deadline = new Promise((_, reject) => {
          rejectDeadline = reject;
        });
        const cancelledError = () => Object.assign(new Error('Workflow cancelled.'), { cancelled: true });
        const onParentAbort = () => {
          stepController.abort();
          rejectDeadline(cancelledError());
        };
        let timer = null;
        if (timeoutMs > 0) {
          timer = setTimeout(() => {
            stepController.abort();
            rejectDeadline(Object.assign(new Error(`Step timed out after ${timeoutMs}ms.`), { timedOut: true }));
          }, timeoutMs);
        }
        if (signal) {
          signal.addEventListener('abort', onParentAbort, { once: true });
          // The signal may have aborted between the pre-check above and the
          // listener registration; the deadline race below observes it.
          if (signal.aborted) onParentAbort();
        }
        const stoppedOutcome = (cause = null) => {
          const fallback = stepSignal.aborted
            ? 'Workflow cancelled.'
            : stopError?.message ?? 'Workflow stopped.';
          return {
            ok: false,
            error: cause?.message ?? String(cause ?? fallback),
            ...(stepSignal.aborted ? { cancelled: true } : {}),
          };
        };
        let actionStarted = false;
        const taskPromise = locks.forTab(stepTabId).run(async () => {
          // A sibling hard stop is independent of this step's own deadline.
          // Check both before claiming the action and again at every retry.
          if (stepSignal.aborted || stoppedAt >= 0) return stoppedOutcome();
          actionStarted = true;
          let attempt = 0;
          while (true) {
            if (stepSignal.aborted || stoppedAt >= 0) return stoppedOutcome();
            try {
              return {
                ok: true,
                result: await runStep({
                  tab_id: stepTabId,
                  action,
                  params: step.params === undefined ? {} : step.params,
                  ...(nestedContext ? { context: { ...nestedContext, signal: stepSignal } } : {}),
                  signal: stepSignal,
                }),
              };
            } catch (error) {
              // Neither cancellation nor a sibling hard stop may be retried.
              if (stepSignal.aborted || stoppedAt >= 0) return stoppedOutcome(error);
              if (attempt < retries) {
                attempt += 1;
                if (delayMs > 0) {
                  await sleep(delayMs);
                  if (stepSignal.aborted || stoppedAt >= 0) return stoppedOutcome(error);
                }
                continue;
              }
              return { ok: false, error: error?.message ?? String(error) };
            }
          }
        });
        try {
          outcome = await Promise.race([taskPromise, deadline]);
        } catch (error) {
          // The deadline (cancellation or timeout) won the race. Latch its
          // hard stop before the grace wait: otherwise a sibling can claim a
          // new side effect, or win the first-stop race, while this step is
          // still waiting for its action to settle.
          if (error?.cancelled || error?.timedOut) latchHardStop(index, error);
          // The trigger already aborted the step signal; give an abort-aware
          // action a bounded grace window to settle so the workflow never
          // reports cancelled/timedOut while the action continues invisibly.
          let stillRunning = false;
          if (actionStarted) {
            const settled = await Promise.race([
              taskPromise.then(() => true, () => true),
              sleep(abortGraceMs).then(() => false),
            ]);
            stillRunning = !settled;
          }
          // Additive honest status: stillRunning is set only when the action
          // provably continues past the deadline. The tab lock stays held by
          // the lock chain until the action settles.
          outcome = {
            ok: false,
            error: error.message,
            timedOut: Boolean(error.timedOut),
            cancelled: Boolean(error.cancelled),
            ...(stillRunning ? { stillRunning: true } : {}),
          };
        } finally {
          if (timer) clearTimeout(timer);
          signal?.removeEventListener('abort', onParentAbort);
        }
      }

      record(index, action, outcome.ok, outcome.ok ? outcome.result : outcome.error);
      if (!outcome.ok) {
        results[index].timedOut = Boolean(outcome.timedOut);
        results[index].cancelled = Boolean(outcome.cancelled);
        if (outcome.stillRunning) results[index].stillRunning = true;
      }
      if (!outcome.ok && (outcome.cancelled || outcome.timedOut || !continueOnError)) {
        const error = new Error(outcome.error);
        if (outcome.cancelled) error.cancelled = true;
        if (outcome.timedOut) error.timedOut = true;
        if (outcome.stillRunning) error.stillRunning = true;
        // Publish the stop before reporting; reporters may await indefinitely.
        latchHardStop(index, error);
      }
      await report(index + 1, `Step ${index + 1}/${steps.length}: ${action} ${outcome.ok ? 'done' : 'failed'}`, {
        index,
        action,
        status: outcome.ok ? 'succeeded' : 'failed',
        ...(outcome.stillRunning ? { stillRunning: true } : {}),
      });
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
    // REL-12/F13: preserve the honest stop flags at the top level through
    // stopError/failure, not only on the per-step results, so callers never
    // mistake a cancelled, timed-out, or still-continuing run for a clean one.
    const hasFlag = (name) => ordered.some((result) => result?.[name] === true) || stopError?.[name] === true;
    const cancelled = hasFlag('cancelled');
    const timedOut = hasFlag('timedOut');
    const stillRunning = hasFlag('stillRunning');
    if (hardStop) {
      return {
        ...failure(completed, steps.length, stoppedAt, ordered, stopError),
        ...(cancelled ? { cancelled: true } : {}),
        ...(timedOut ? { timedOut: true } : {}),
        ...(stillRunning ? { stillRunning: true } : {}),
      };
    }
    return {
      ok: true,
      completed,
      total: steps.length,
      results: ordered,
      ...(stillRunning ? { stillRunning: true } : {}),
    };
  }

  return {
    run,
    // REL-12 diagnostics for tests and health reporting: current lock-map
    // occupancy of THIS runner only.
    lockStats: () => locks.stats(),
  };
}
