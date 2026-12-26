import { z } from 'zod';
import { ERROR_CODES, ToolError, toolError } from './errors.mjs';

/**
 * MAIN-01 schedule tool definition, composed into browser-tools.mjs at
 * the original registry position (index 102). base and destructiveAction
 * are passed directly. scheduler is a const declared AFTER this
 * composition point (true TDZ) and recorder is assigned later, so both
 * arrive as getter functions; the handler resolves them at call time
 * (first body lines). For the production composition this is identical
 * to the inline closure (pure binding reads; recorder assigned exactly
 * once, scheduler const); arbitrary injected getters could observe
 * different error precedence because the adapters run before the
 * original validation. The composition site passes
 * () => scheduler / () => recorder arrows: creating them here is legal
 * even inside the TDZ because they are only CALLED at handler call time.
 * The outermost SEC-13 wrapper stays in browser-tools.mjs.
 */
export function createScheduleToolDefinitions({ base, destructiveAction, getScheduler, getRecorder } = {}) {
  if (!base || typeof base !== 'object') throw new TypeError('base is required.');
  if (!destructiveAction || typeof destructiveAction !== 'object') throw new TypeError('destructiveAction is required.');
  if (typeof getScheduler !== 'function') throw new TypeError('getScheduler is required.');
  if (typeof getRecorder !== 'function') throw new TypeError('getRecorder is required.');

  return [
    ['browser_schedule', {
      description: 'Schedules confirmed workflows on one tab. list/status inspection is read-only and ungated; create/resume/cancel/delete/purge require confirm:true and support dry_run. Use creation dry_run to review normalized_steps and every nested target gate. Persisted jobs restore as paused and never fire at startup until explicitly resumed with fresh confirmation; nested writes still require their own target confirmation. Jobs are encrypted; cancel/delete them when finished.',
      annotations: destructiveAction,
      inputSchema: {
        ...base,
        action: z.enum(['create', 'list', 'status', 'cancel', 'delete', 'purge', 'resume']).optional().default('status'),
        job_id: z.string().min(1).max(80).optional(),
        name: z.string().max(80).optional(),
        recording_id: z.string().min(1).max(80).optional(),
        steps: z.array(z.object({
          action: z.string().min(1).max(80),
          params: z.record(z.any()).optional(),
          retries: z.number().int().min(0).max(3).optional(),
        })).min(1).max(50).optional(),
        delay_ms: z.number().int().min(0).max(86400000).optional().default(0),
        interval_ms: z.number().int().min(0).max(86400000).optional().default(0),
        max_runs: z.number().int().min(1).max(100).optional().default(1),
        continue_on_error: z.boolean().optional().default(false),
        step_delay_ms: z.number().int().min(0).max(10000).optional().default(0),
        persist: z.boolean().optional().default(true),
        confirm: z.literal(true).optional(),
      },
      handler: async (args, context) => {
        const scheduler = getScheduler();
        const recorder = getRecorder();
        const approvedBy = String(
          context?.user?.email ?? context?.user?.id ?? context?.session?.id ?? 'local-mcp-user',
        ).slice(0, 120);
        const runScheduled = async (operation) => {
          try {
            return await operation();
          } catch (error) {
            if (error instanceof ToolError) throw error;
            if (/not found/i.test(error?.message ?? '')) throw toolError(ERROR_CODES.NOT_FOUND, error.message);
            throw error;
          }
        };
        if (args.action === 'list') return { jobs: await scheduler.list() };
        if (args.action === 'status') return runScheduled(() => scheduler.status(args.job_id));
        if (args.action === 'cancel') return runScheduled(() => scheduler.cancel(args.job_id));
        if (args.action === 'delete') return runScheduled(() => scheduler.remove(args.job_id));
        if (args.action === 'resume') {
          if (args.confirm !== true) throw toolError(ERROR_CODES.CONFIRM_REQUIRED, 'browser_schedule resume requires fresh confirm: true.');
          return runScheduled(() => scheduler.resume(args.job_id, { approvedBy }));
        }
        if (args.action === 'purge') {
          if (args.confirm !== true) throw toolError(ERROR_CODES.CONFIRM_REQUIRED, 'browser_schedule purge requires confirm: true.');
          return scheduler.purge();
        }
        if (args.action !== 'create') throw new Error('browser_schedule action must be create, list, status, cancel, delete, purge, or resume.');
        if (args.confirm !== true) throw toolError(ERROR_CODES.CONFIRM_REQUIRED, 'browser_schedule create requires confirm: true after reviewing normalized steps.');
        let tabId = args.tab_id;
        let steps = args.steps;
        if (args.recording_id) {
          const recording = await recorder.get(args.recording_id);
          if (!recording) throw toolError(ERROR_CODES.NOT_FOUND, 'Recording not found.');
          tabId ??= recording.tab_id;
          if (!steps) steps = recording.steps;
        }
        if (!Number.isInteger(tabId)) throw toolError(ERROR_CODES.VALIDATION, 'browser_schedule create requires tab_id (or a recording_id tied to a tab).');
        if (!Array.isArray(steps) || steps.length === 0) throw toolError(ERROR_CODES.VALIDATION, 'browser_schedule create requires steps or a non-empty recording_id.');
        return scheduler.create({
          tab_id: tabId,
          steps,
          name: args.name,
          delayMs: args.delay_ms ?? 0,
          intervalMs: args.interval_ms ?? 0,
          maxRuns: args.max_runs ?? 1,
          continueOnError: args.continue_on_error ?? false,
          stepDelayMs: args.step_delay_ms ?? 0,
          persist: args.persist ?? true,
          approvedBy,
        });
      },
    }],
  ];
}
