export function createWorkflowRunner({
  runStep,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (typeof runStep !== 'function') throw new TypeError('A runStep function is required.');

  function failure(completed, total, stoppedAt, results, error) {
    return { ok: false, completed, total, stoppedAt, results, error: error?.message ?? String(error) };
  }

  async function run({ tab_id, steps, continueOnError = false, delayMs = 0 } = {}) {
    if (!Number.isInteger(tab_id) || tab_id < 1) throw new Error('browser_workflow requires a positive tab_id.');
    if (!Array.isArray(steps) || steps.length === 0 || steps.length > 50) throw new Error('steps must contain between 1 and 50 entries.');
    if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 10000) throw new Error('delay_ms must be between 0 and 10000.');

    const results = [];
    let completed = 0;

    for (let index = 0; index < steps.length; index += 1) {
      const step = steps[index] ?? {};
      const action = String(step.action ?? '').slice(0, 80);
      const retries = Number.isInteger(step.retries) ? Math.min(3, Math.max(0, step.retries)) : 0;
      const stepTabId = step.tab_id === undefined ? tab_id : step.tab_id;
      if (!Number.isInteger(stepTabId) || stepTabId < 1) {
        const message = 'Workflow step tab_id must be a positive tab id.';
        results.push({ index, action, ok: false, error: message });
        if (!continueOnError) return failure(completed, steps.length, index, results, new Error(message));
        continue;
      }

      if (!action) {
        const message = 'Workflow step requires an action.';
        results.push({ index, action: '', ok: false, error: message });
        if (!continueOnError) return failure(completed, steps.length, index, results, new Error(message));
        continue;
      }

      let attempt = 0;
      while (true) {
        try {
          const result = await runStep({ tab_id: stepTabId, action, params: step.params ?? {} });
          results.push({ index, action, ok: true, result });
          completed += 1;
          break;
        } catch (error) {
          if (attempt < retries) {
            attempt += 1;
            if (delayMs > 0) await sleep(delayMs);
            continue;
          }
          const message = error?.message ?? String(error);
          results.push({ index, action, ok: false, error: message });
          if (!continueOnError) return failure(completed, steps.length, index, results, new Error(message));
          break;
        }
      }

      if (delayMs > 0 && index < steps.length - 1) await sleep(delayMs);
    }

    return { ok: true, completed, total: steps.length, results };
  }

  return { run };
}