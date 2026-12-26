import { z } from 'zod';

/**
 * MAIN-01 launch tool definition, composed into browser-tools.mjs at the
 * original registry position (index 100). Every dep is defined before this
 * factory runs in browser-tools.mjs (settings near the top of
 * createBrowserTools, stopManagedLauncher and launcherCancellationWithStopState
 * immediately above the original block), so they are passed directly.
 * settings.launcher may be null (server contexts without a launcher); the
 * handler keeps its own unavailable error for that case.
 */
export function createLaunchToolDefinitions({ settings, stopManagedLauncher, launcherCancellationWithStopState, browserAction } = {}) {
  if (!settings || typeof settings !== 'object') throw new TypeError('settings is required.');
  if (typeof stopManagedLauncher !== 'function') throw new TypeError('stopManagedLauncher is required.');
  if (typeof launcherCancellationWithStopState !== 'function') throw new TypeError('launcherCancellationWithStopState is required.');
  if (!browserAction || typeof browserAction !== 'object') throw new TypeError('browserAction is required.');

  return [
    ['browser_launch', {
      description: 'Starts, reports, or stops a browser Chrome instance managed by the MCP server (headless by default, isolated profile, controlled extension pairing, no --no-sandbox). action:status is read-only and ungated; start/stop require confirm:true and support dry_run. Launch uses an ephemeral loopback port with a per-launch credential behind an authenticating broker; fixed debug ports are disabled and rejected. After start/stop, every CDP-backed tool resolves the new dynamic endpoint/credential per call through the lazy remote config provider — nothing is cached at startup.',
      annotations: browserAction,
      inputSchema: z.object({
        action: z.enum(['start', 'status', 'stop']).default('status'),
        profile: z.string().min(1).max(2000).optional().describe('Optional existing profile directory; omit for a temporary isolated profile.'),
        headless: z.boolean().default(true),
        url: z.string().min(1).max(4000).default('about:blank'),
        debug_port: z.number().int().min(1).max(65535).optional().describe('Disabled: fixed DevTools ports are rejected; launch always uses an ephemeral authenticated broker port.'),
        timeout_ms: z.number().int().min(100).max(60000).default(20000),
        pair: z.boolean().default(true).describe('Pair the extension to the local bridge after Chrome starts.'),
      }),
      handler: async (args, context) => {
        if (!settings.launcher) throw new Error('Browser launcher is unavailable in this server context.');
        if (args.action === 'start') {
          const signal = context?.signal ?? null;
          try {
            return await settings.launcher.start({
              profile: args.profile,
              headless: args.headless,
              url: args.url,
              debugPort: args.debug_port,
              timeoutMs: args.timeout_ms,
              pair: args.pair,
              signal,
            });
          } catch (error) {
            const cancelled = signal?.aborted === true
              || error?.name === 'AbortError'
              || error?.code === 'ABORT_ERR'
              || error?.code === 'BRIDGE_ABORTED';
            if (!cancelled) throw error;
            let stopResult;
            try {
              // BrowserLauncher.start can reject on the caller signal before its
              // own operation finishes cleanup. Always join an explicit stop so
              // this handler never reports cancellation ahead of actual exit.
              stopResult = await stopManagedLauncher();
            } catch {
              let running = false;
              try { running = settings.launcher.status?.().running === true; } catch {}
              throw launcherCancellationWithStopState(error, {
                running,
                stopped: false,
                ...(running ? { stillRunning: true } : {}),
              });
            }
            if (stopResult?.running === true || stopResult?.stopped === false || stopResult?.stillRunning === true) {
              throw launcherCancellationWithStopState(error, stopResult);
            }
            throw error;
          }
        }
        if (args.action === 'stop') return await stopManagedLauncher();
        return settings.launcher.status();
      },
    }],
  ];
}
