import { z } from 'zod';
import { ERROR_CODES, toolError } from './errors.mjs';

/**
 * MAIN-01 record tool definition, composed into browser-tools.mjs at the
 * original registry position (index 101). base, browserAction and the
 * SHARED workflow runner (const created earlier in createBrowserTools)
 * are passed directly. recorder is declared early but assigned later in
 * createBrowserTools, so it arrives as getRecorder and the handler
 * resolves it at call time (first body line). For the production
 * composition this is identical to the inline closure (pure binding
 * reads; recorder is assigned exactly once before any handler can run);
 * arbitrary injected getters could observe different error precedence
 * because the adapter runs before the original validation. The
 * outermost SEC-13 wrapper stays in browser-tools.mjs.
 */
export function createRecordToolDefinitions({ base, browserAction, workflow, getRecorder } = {}) {
  if (!base || typeof base !== 'object') throw new TypeError('base is required.');
  if (!browserAction || typeof browserAction !== 'object') throw new TypeError('browserAction is required.');
  if (!workflow || typeof workflow !== 'object') throw new TypeError('workflow is required.');
  if (typeof workflow.run !== 'function') throw new TypeError('workflow.run is required.');
  if (typeof getRecorder !== 'function') throw new TypeError('getRecorder is required.');

  return [
    ['browser_record', {
      description: 'Records replayable action-tool calls performed through this server on one tab, then replays them via the bounded workflow runner. Recordings are persisted in the encrypted server state store by default and restored as stopped after a restart; they include filled text, so treat them as sensitive. Not a scheduler or a DOM event recorder. list/get/status inspection is read-only and ungated; start/stop/delete/replay require confirm:true and support dry_run. Every nested replay target keeps its own confirmation gate.',
      annotations: browserAction,
      inputSchema: {
        ...base,
        action: z.enum(['start', 'stop', 'status', 'list', 'get', 'replay', 'delete']).optional().default('status'),
        recording_id: z.string().min(1).max(80).optional(),
        name: z.string().max(80).optional(),
        continue_on_error: z.boolean().optional().default(false),
        delay_ms: z.number().int().min(0).max(10000).optional().default(0),
        dry_run: z.boolean().optional().default(false),
      },
      handler: async (args, context) => {
        const recorder = getRecorder();
        if (args.dry_run && !['replay', 'delete'].includes(args.action)) {
          throw new Error('browser_record dry_run supports replay or delete only.');
        }
        if (args.action === 'start') return recorder.start({ tab_id: args.tab_id, name: args.name });
        if (args.action === 'stop') return recorder.stop({ recording_id: args.recording_id, tab_id: args.tab_id });
        if (args.action === 'status') return recorder.status({ recording_id: args.recording_id, tab_id: args.tab_id });
        if (args.action === 'list') return { recordings: await recorder.list() };
        if (args.action === 'get') {
          if (!args.recording_id) throw new Error('browser_record get requires recording_id.');
          const recording = await recorder.get(args.recording_id);
          if (!recording) throw toolError(ERROR_CODES.NOT_FOUND, 'Recording not found.');
          return recorder.status({ recording_id: args.recording_id });
        }
        if (args.action === 'delete') return recorder.remove({ recording_id: args.recording_id });
        if (args.action === 'replay') {
          if (!args.recording_id) throw new Error('browser_record replay requires recording_id.');
          const recording = await recorder.get(args.recording_id);
          if (!recording) throw toolError(ERROR_CODES.NOT_FOUND, 'Recording not found.');
          const result = await recorder.replay(args.recording_id, (item) => workflow.run({
            tab_id: item.tab_id,
            steps: item.steps.map((step) => ({ action: step.action, params: step.params, retries: 0 })),
            continueOnError: args.continue_on_error ?? false,
            delayMs: args.delay_ms ?? 0,
            dryRun: args.dry_run ?? false,
            signal: context?.signal ?? null,
            nestedContext: { ...context, kind: 'recording' },
            onProgress: context?.reportProgress ? (event) => context.reportProgress(event.progress, event.total, event.message) : undefined,
          }));
          return { recording_id: args.recording_id, ...result };
        }
        throw new Error('browser_record action must be start, stop, status, list, get, replay, or delete.');
      },
    }],
  ];
}
