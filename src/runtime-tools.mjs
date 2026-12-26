import { z } from 'zod';
import { buildPerformanceMetricsScript } from '../extension/performance-metrics.mjs';
import { measureRuntimeTrace } from './runtime-trace-measure.mjs';
import { RUNTIME_TRACE_DEADLINES } from './runtime-trace-deadlines-policy.mjs';

/** Ordered runtime-domain definitions composed into the 107-tool registry. */
export function createRuntimeToolDefinitions({
  base,
  browserAction,
  readOnly,
  broker,
  tracer,
  fetchTabInventory,
  resolveAttachedOperationTab,
  requireTargetId,
  resolveRemoteOrThrow,
}) {
  return [
    ['browser_trace', {
      description: 'Starts, stops, or reports a bounded per-tab runtime trace: CPU profile summary or CDP tracing event summary via the ephemeral authenticating CDP broker (launch Chrome with browser_launch; fixed debug ports are disabled). Start requires an explicitly attached tab with a stable target_id. Trace data stays bounded and may contain page metadata; stop to release it.',
      annotations: browserAction,
      inputSchema: {
        ...base,
        action: z.enum(['start', 'stop', 'status']).optional().default('status'),
        mode: z.enum(['cpu', 'trace']).optional().default('cpu'),
        sampling_interval_us: z.number().int().min(100).max(1000000).optional(),
        categories: z.string().min(1).max(500).optional(),
      },
      handler: async (args, context) => {
        if (args.action === 'start') {
          const inventory = await fetchTabInventory();
          const { tab } = await resolveAttachedOperationTab('browser.trace', args, inventory);
          if (!tab) throw new Error('Tab not found. Call browser_tabs and choose a current tab_id.');
          const targetId = requireTargetId(tab, 'browser_trace');
          const remote = await resolveRemoteOrThrow(context?.signal ?? null);
          return tracer.start({ ...args, tab_id: tab.id, tab, targetId, config: remote, signal: context?.signal ?? null });
        }
        // stop/status operate on server-side tracer state for the tab: they never
        // attach and never touch the browser tab, so no attach preflight applies
        // (a detached tab's session can still be stopped and released).
        let tabId = Number.isInteger(args.tab_id) ? args.tab_id : null;
        if (tabId === null) {
          const inventory = await fetchTabInventory();
          if (Array.isArray(inventory)) {
            tabId = inventory.find((item) => item?.selected === true && Number.isInteger(item?.id))?.id ?? null;
          }
          if (!Number.isInteger(tabId)) throw new Error('browser_trace stop/status requires tab_id or a selected tab. Call browser_tabs and choose a current tab_id.');
        }
        if (args.action === 'stop') return tracer.stop({ tab_id: tabId, signal: context?.signal ?? null });
        return tracer.status({ tab_id: tabId, signal: context?.signal ?? null });
      },
    }],
    ['browser_performance', {
      description: 'Measures page performance in one bounded call: Long Tasks, Resource Timing, memory, additive standards-based core_web_vitals (LCP/CLS/INP reduced over buffered history plus the measurement window; lcp_final marks first-hide LCP finalization only), and optional CPU profile/trace via the ephemeral authenticating CDP broker (launch Chrome with browser_launch). Legacy vitals.lcp/cls/inp are deprecated estimates retained with their original meanings; use core_web_vitals instead. actions: metrics (default), profile (CPU), trace (CDP tracing), stop. duration_ms bounds the live measurement wait (100-10000), not buffered history; include selects both measurement and output groups; limit bounds entries; format returns summary, json, or trace. Results honor the existing 100000-character page-result cap and report result_truncated omissions. metrics requires an explicitly attached tab; profile/trace additionally require a stable target_id. Read-only.',
      annotations: readOnly,
      inputSchema: {
        ...base,
        action: z.enum(['metrics', 'profile', 'trace', 'stop']).optional().default('metrics'),
        duration_ms: z.number().int().min(100).max(10000).optional().default(1000),
        include: z.array(z.enum(['long_tasks', 'resources', 'vitals', 'memory'])).max(8).optional(),
        format: z.enum(['summary', 'json', 'trace']).optional().default('summary'),
        limit: z.number().int().min(1).max(200).optional().default(100),
      },
      handler: async (args, context) => {
        if (args.action === 'stop') {
          // Server-side tracer cleanup: never attaches and never touches the
          // browser tab, so no attach preflight applies (see browser_trace).
          let stopTabId = Number.isInteger(args.tab_id) ? args.tab_id : null;
          if (stopTabId === null) {
            const inventory = await fetchTabInventory();
            if (Array.isArray(inventory)) {
              stopTabId = inventory.find((item) => item?.selected === true && Number.isInteger(item?.id))?.id ?? null;
            }
            if (!Number.isInteger(stopTabId)) throw new Error('browser_performance stop requires tab_id or a selected tab. Call browser_tabs and choose a current tab_id.');
          }
          const result = await tracer.stop({ tab_id: stopTabId, signal: context?.signal ?? null });
          return { tab_id: stopTabId, action: 'stop', ...result };
        }
        const inventory = await fetchTabInventory();
        // SEC-09: an explicitly attached tab is required; no auto-select fallback.
        const { tab } = await resolveAttachedOperationTab('browser.performance', args, inventory);
        if (!tab) throw new Error('Tab not found. Call browser_tabs and choose a current tab_id.');
        if (args.action === 'metrics') {
          const include = args.include ?? ['long_tasks', 'resources', 'vitals', 'memory'];
          const script = buildPerformanceMetricsScript({
            duration_ms: args.duration_ms ?? 1000,
            limit: args.limit ?? 100,
            include,
            format: args.format ?? 'summary',
          });
          const evaluated = await broker.request(
            'browser.evaluate',
            { tab_id: tab.id, script },
            RUNTIME_TRACE_DEADLINES.commandMs,
            { signal: context?.signal ?? null },
          );
          const value = evaluated?.result ?? evaluated ?? {};
          const summary = {
            duration_ms: value.duration_ms ?? args.duration_ms ?? 1000,
            long_tasks: typeof value.long_tasks === 'number' ? value.long_tasks : (Array.isArray(value.long_tasks) ? value.long_tasks.length : undefined),
            resources: typeof value.resources === 'number' ? value.resources : (Array.isArray(value.resources) ? value.resources.length : undefined),
            vitals: value.vitals ?? null,
            core_web_vitals: value.core_web_vitals ?? null,
            vitals_deprecation: value.vitals_deprecation ?? null,
            result_truncated: value.result_truncated ?? null,
            memory: value.memory ?? null,
          };
          if (args.format === 'json') return { tab_id: tab.id, action: 'metrics', ...value };
          return { tab_id: tab.id, action: 'metrics', ...summary };
        }
        const mode = args.action === 'profile' ? 'cpu' : 'trace';
        const targetId = requireTargetId(tab, 'browser_performance');
        const remote = await resolveRemoteOrThrow(context?.signal ?? null);
        const result = await measureRuntimeTrace(tracer, {
          tab_id: tab.id,
          tab,
          targetId,
          mode,
          durationMs: args.duration_ms ?? 1000,
          config: remote,
          signal: context?.signal ?? null,
        });
        return { tab_id: tab.id, action: args.action, mode, ...result };
      },
    }],
  ];
}
