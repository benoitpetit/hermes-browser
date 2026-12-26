import { z } from 'zod';
import { ERROR_CODES, toolError } from './errors.mjs';

/**
 * MAIN-01 REA tool definition, composed into browser-tools.mjs at the
 * original registry position (index 105). The rea local is created near
 * the top of createBrowserTools (options.rea ?? createReaTools(...)), well
 * before this factory runs, so it is passed directly and validated here.
 */
export function createReaToolDefinitions({ rea, browserAction } = {}) {
  if (!rea || typeof rea !== 'object') throw new TypeError('rea is required.');
  for (const method of ['index', 'plan', 'run', 'report']) {
    if (typeof rea[method] !== 'function') throw new TypeError(`rea.${method} is required.`);
  }
  if (!browserAction || typeof browserAction !== 'object') throw new TypeError('browserAction is required.');

  return [
    ['browser_rea', {
      description: 'Runs the REA handoff workflow for a local capture directory using the pinned local rea-agents@7.2.0 dependency executed offline (no npx, no runtime network fetches). Capture/input reads require an explicit HERMES_BROWSER_INPUT_ROOT and reports/outputs use the configured output roots; raw user paths are preserved until path-policy validation. External REA execution requires Node ^22.23.4 || ^24.22.1 || >=26.12.1 and fails with a structured REA_NODE_UNSUPPORTED error otherwise. Missing or invalid locked dependencies fail with structured REA_DEPENDENCIES_MISSING and reviewed-installer remediation. Every action (index/plan/run/report) writes outputs or executes external code, so all require confirm:true and support dry_run. Paths are local filesystem paths; captures may contain sensitive data.',
      annotations: browserAction,
      inputSchema: {
        action: z.enum(['index', 'plan', 'run', 'report']).optional().default('index'),
        capture_dir: z.string().min(1).max(4000).optional(),
        rea_dir: z.string().min(1).max(4000).optional(),
        out_dir: z.string().min(1).max(4000).optional(),
        out: z.string().min(1).max(4000).optional(),
        force: z.boolean().optional().default(false),
        confirm: z.literal(true).optional().describe('Required for index/plan/run/report; every REA action is confirmation-gated.'),
      },
      handler: async (args, context) => {
        const action = args.action ?? 'index';
        const signal = context?.signal ?? null;
        // Preserve structured REA codes/details through toolErrorResult
        // (ToolError branch keeps code + details intact). Dependency errors use
        // an explicit allowlist so nested diagnostics cannot leak local paths.
        const runRea = async (operation) => {
          try {
            return await operation();
          } catch (error) {
            if (error?.code === 'REA_NODE_UNSUPPORTED') {
              throw toolError('REA_NODE_UNSUPPORTED', error.message, {
                details: {
                  nodeVersion: error.nodeVersion,
                  requiredNode: error.requiredNode,
                  reaVersion: error.reaVersion,
                  reaError: error.reaError,
                },
              });
            }
            if (error?.code === 'REA_DEPENDENCIES_MISSING') {
              const nested = error.reaError && typeof error.reaError === 'object' && !Array.isArray(error.reaError)
                ? error.reaError
                : {};
              const details = {
                reason: error.reason ?? nested.reason,
                packageName: error.packageName ?? nested.packageName,
                packageVersion: error.packageVersion ?? nested.packageVersion,
                reaVersion: error.reaVersion ?? nested.reaVersion,
                remediation: error.remediation ?? nested.remediation,
              };
              throw toolError('REA_DEPENDENCIES_MISSING', error.message, {
                details: {
                  ...details,
                  reaError: {
                    code: 'REA_DEPENDENCIES_MISSING',
                    message: typeof nested.message === 'string' ? nested.message : error.message,
                    ...details,
                  },
                },
              });
            }
            throw error;
          }
        };
        if (action === 'index' || action === 'plan' || action === 'run') {
          if (!args.capture_dir) throw new Error(`browser_rea ${action} requires capture_dir.`);
          if (action === 'run' && args.confirm !== true) {
            throw toolError(ERROR_CODES.CONFIRM_REQUIRED, 'browser_rea run executes the pinned local REA CLI and requires confirm: true.');
          }
          // Raw user paths are passed through untouched; path-policy validation
          // inside the REA module sees the original .. segments and roots.
          return runRea(() => rea[action]({
            capture_dir: args.capture_dir,
            out: args.out,
            out_dir: args.out_dir,
            force: args.force ?? false,
            ...(action === 'run' ? { confirm: true } : {}),
          }, { signal }));
        }
        if (action === 'report') {
          // Derive the default rea_dir by raw concatenation, NOT path.join, so
          // .. traversal segments survive until input-policy validation.
          const reaDir = args.rea_dir ?? (args.capture_dir ? `${args.capture_dir}/rea` : null);
          if (!reaDir) throw new Error('browser_rea report requires rea_dir or capture_dir.');
          return runRea(() => rea.report({ rea_dir: reaDir, out: args.out }, { signal }));
        }
        throw new Error('browser_rea action must be index, plan, run, or report.');
      },
    }],
  ];
}
