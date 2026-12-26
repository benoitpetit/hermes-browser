import { z } from 'zod';
import { assertSec13PolicyConfirmed, sec13BatchStepPolicy } from '../extension/sec13-policy.mjs';
import { redactUrl } from '../extension/helpers.mjs';

/**
 * MAIN-01 4B slice 1: browser_batch + browser_watch_start/stop/events/status
 * (registry indices 58-62), extracted verbatim from the tail of the giant
 * inline array in browser-tools.mjs. Every dep is defined before the array
 * (base, batchStep and the annotation consts are module-level; broker is the
 * createBrowserTools parameter — rebound to the signal facade at the top of
 * the function, so the composition site passes that same facade; watchers is
 * the const createWatcherManager created at line ~351; assertSec13WatcherStart
 * is a module-level function) so all are passed directly — no lazy getters.
 * The SEC-09 attach preflight and the outermost SEC-13 wrapper stay in
 * browser-tools.mjs and keep wrapping the composed definitions.
 */
export function createBatchWatchToolDefinitions({ base, batchStep, browserAction, readOnly, destructiveAction, broker, watchers, assertSec13WatcherStart } = {}) {
  if (!base || typeof base !== 'object') throw new TypeError('base is required.');
  if (!batchStep || typeof batchStep !== 'object') throw new TypeError('batchStep is required.');
  if (!browserAction || typeof browserAction !== 'object') throw new TypeError('browserAction is required.');
  if (!readOnly || typeof readOnly !== 'object') throw new TypeError('readOnly is required.');
  if (!destructiveAction || typeof destructiveAction !== 'object') throw new TypeError('destructiveAction is required.');
  if (!broker || typeof broker !== 'object') throw new TypeError('broker is required.');
  if (typeof broker.request !== 'function') throw new TypeError('broker.request is required.');
  if (!watchers || typeof watchers !== 'object') throw new TypeError('watchers is required.');
  for (const method of ['start', 'stop', 'events', 'status']) {
    if (typeof watchers[method] !== 'function') throw new TypeError(`watchers.${method} is required.`);
  }
  if (typeof assertSec13WatcherStart !== 'function') throw new TypeError('assertSec13WatcherStart is required.');

  return [
    ['browser_batch', {
      description: 'Executes up to 20 ordered page actions against one tab. Stops on the first failure and returns completed steps; each step is limited to a supported browser operation. dry_run returns the planned step actions/refs (without text/values/keys) and does not touch the browser.',
      annotations: destructiveAction,
      inputSchema: { ...base, steps: z.array(batchStep).min(1).max(20), dry_run: z.boolean().optional().default(false) },
      handler: async ({ tab_id, steps, dry_run = false, foreground = false }) => {
        if (!dry_run) {
          for (const step of steps) {
            const policy = sec13BatchStepPolicy(step, tab_id);
            if (policy.known) assertSec13PolicyConfirmed(policy, step);
          }
        }
        if (dry_run) {
          return {
            ok: true,
            dry_run: true,
            tool: 'browser_batch',
            tab_id,
            confirm_required: false,
            completed: 0,
            total: steps.length,
            planned: steps.map((step, index) => {
              const entry = { index, action: step.action, planned: true, confirm_required: sec13BatchStepPolicy(step, tab_id).confirmationRequired };
              if (step.ref) entry.ref = step.ref;
              if (step.url) entry.url = redactUrl(step.url);
              return entry;
            }),
            results: steps.map((step, index) => ({ index, action: step.action, ok: true, dry_run: true, planned: true, confirm_required: sec13BatchStepPolicy(step, tab_id).confirmationRequired })),
            note: 'No browser action was executed; step params such as text, values, and keys are not echoed.',
          };
        }
        return broker.request('browser.batch', { tab_id, steps, foreground })
      },
    }],
    ['browser_watch_start', {
      description: 'Starts a bounded watcher for one attached tab: polling mode snapshots DOM/network/console on an interval; events mode subscribes to bounded CDP events from the extension. Requires confirm:true and supports dry_run. Both can write watch.jsonl and screenshots to output_dir; page data may be sensitive. Watcher metadata and recent events are persisted by default and restored as stopped after a restart; they never auto-arm, and every new start needs fresh confirmation. persist:false is memory-only and rejects output_dir with EPHEMERAL_OUTPUT_DIR_FORBIDDEN before inventory or side effects.',
      annotations: browserAction,
      inputSchema: {
        tab_id: z.number().int().positive(),
        mode: z.enum(['polling', 'events']).optional().default('polling'),
        interval_ms: z.number().int().min(250).max(10000).optional().default(1000),
        duration_ms: z.number().int().min(0).max(86400000).optional().default(0),
        include_dom: z.boolean().optional().default(true),
        include_network: z.boolean().optional().default(true),
        include_console: z.boolean().optional().default(true),
        include_screenshots: z.boolean().optional().default(false),
        output_dir: z.string().min(1).max(4000).optional().describe('Requires persist:true; persist:false is memory-only and rejects this combination before inventory or side effects.'),
        max_events: z.number().int().min(10).max(10000).optional().default(1000),
        persist: z.boolean().optional().default(true).describe('False selects a memory-only watcher and cannot be combined with output_dir.'),
      },
      handler: async (args, context) => {
        assertSec13WatcherStart(args);
        return watchers.start(args, context);
      },
    }],
    ['browser_watch_stop', {
      description: 'Stops a polling or event-stream watcher and returns its final summary. Requires confirm:true and supports side-effect-free dry_run planning.',
      annotations: browserAction,
      inputSchema: { watcher_id: z.string().min(1).max(120) },
      handler: async ({ watcher_id }, context) => watchers.stop(watcher_id, context),
    }],
    ['browser_watch_events', {
      description: 'Returns recent events from a polling or CDP event-stream watcher. Events are bounded and may include page text, metadata, or screenshot paths.',
      annotations: readOnly,
      inputSchema: { watcher_id: z.string().min(1).max(120), limit: z.number().int().min(1).max(1000).optional().default(100) },
      handler: async ({ watcher_id, limit = 100 }) => watchers.events(watcher_id, limit),
    }],
    ['browser_watch_status', {
      description: 'Returns the running/stopped state, mode, and counters for a polling or event-stream watcher.',
      annotations: readOnly,
      inputSchema: { watcher_id: z.string().min(1).max(120) },
      handler: async ({ watcher_id }) => watchers.status(watcher_id),
    }],
  ];
}
