import { z } from 'zod';
import { ERROR_CODES, toolError } from './errors.mjs';

/**
 * MAIN-01 workflow tool definition, composed into browser-tools.mjs at the
 * original registry position (index 63, immediately after the inline array).
 *
 * The bounded workflow runner is created by the caller and passed in as
 * `workflow`: the same runner instance is shared with browser_record replay
 * and the recording dry-run planner, and its per-runner REL-12 tab-lock state
 * must stay shared across those tools. `dispatchNestedTool` is passed as a
 * possibly-lazy wrapper because browser-tools.mjs defines that const AFTER
 * this factory runs (temporal dead zone at factory time); the wrapper defers
 * the lookup to call time. The handler only invokes both at request time.
 */
export function createWorkflowToolDefinitions({ destructiveAction, workflow, dispatchNestedTool } = {}) {
  if (!workflow || typeof workflow.run !== 'function') throw new TypeError('workflow is required.');
  if (typeof dispatchNestedTool !== 'function') throw new TypeError('dispatchNestedTool is required.');
  if (!destructiveAction || typeof destructiveAction !== 'object') throw new TypeError('destructiveAction is required.');

  return [
    ['browser_workflow', {
      description: 'Runs a bounded workflow on one tab, optionally across tabs. Steps call supported browser tools with their own params; continue_on_error keeps going and returns per-step results; retries retry a failed step; timeout_ms bounds one step (a timeout stops the workflow). concurrency (1-8, default 1) runs independent steps in parallel across tabs while serializing steps on the same tab; the default is sequential. Parallel execution is opt-in and may interfere with page state; results stay in step order. dry_run returns the planned steps and does not call the browser or echo step params. Cancelling the MCP call stops pending steps. This is a manual one-shot runner and does not run in the background; use browser_record for recording/replay and browser_schedule for scheduled jobs.',
      annotations: destructiveAction,
      inputSchema: {
        tab_id: z.number().int().positive(),
        steps: z.array(z.object({
          action: z.string().min(1).max(80),
          params: z.record(z.any()).optional(),
          retries: z.number().int().min(0).max(3).optional(),
          tab_id: z.number().int().positive().optional(),
          timeout_ms: z.number().int().min(0).max(600000).optional().default(0),
        })).min(1).max(50),
        continue_on_error: z.boolean().optional().default(false),
        delay_ms: z.number().int().min(0).max(10000).optional().default(0),
        concurrency: z.number().int().min(1).max(8).optional().default(1),
        dry_run: z.boolean().optional().default(false),
      },
      handler: async ({ tab_id, steps, continue_on_error = false, delay_ms = 0, concurrency = 1, dry_run = false }, context) => {
        if (typeof dry_run !== 'boolean') throw toolError(ERROR_CODES.VALIDATION, 'browser_workflow dry_run must be a boolean.');
        const isDryRun = dry_run === true;
        const nestedContext = { ...context, kind: 'workflow' };
        // Validate the complete plan before any real step can run.  Dry-run
        // keeps its existing per-step tab error result, but still validates all
        // otherwise actionable steps without invoking their handlers.
        if (Array.isArray(steps)) {
          for (const step of steps) {
            const stepTabId = step?.tab_id === undefined ? tab_id : step.tab_id;
            if (isDryRun && (!Number.isInteger(stepTabId) || stepTabId < 1)) continue;
            await dispatchNestedTool({
              tab_id: stepTabId,
              action: step?.action,
              params: step?.params === undefined ? {} : step.params,
              context: nestedContext,
              dryRun: true,
              requireConfirmation: !isDryRun,
            });
          }
        }
        return workflow.run({
        tab_id,
        steps: steps.map((step) => ({
          action: step.action,
          params: step.params === undefined ? {} : step.params,
          retries: step.retries ?? 0,
          timeout_ms: step.timeout_ms ?? 0,
          ...(step.tab_id !== undefined ? { tab_id: step.tab_id } : {}),
        })),
        continueOnError: continue_on_error,
        delayMs: delay_ms,
        concurrency,
        dryRun: isDryRun,
        signal: context?.signal ?? null,
        nestedContext,
        onProgress: context?.reportProgress ? (event) => context.reportProgress(event.progress, event.total, event.message) : undefined,
        });
      },
    }],
  ];
}
