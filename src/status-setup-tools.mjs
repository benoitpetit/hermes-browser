import { z } from 'zod';
import { ERROR_CODES, toolError } from './errors.mjs';
import { buildSetupStatus } from './setup-status.mjs';
import { LOCAL_TOKEN_PATH_PLACEHOLDER } from '../extension/metadata-policy.mjs';

/**
 * MAIN-01 4B slice 3e: browser_status + browser_setup (registry indices 0-1),
 * extracted from the giant inline array in browser-tools.mjs. Deps passed
 * directly (all defined before the array and stable): readOnly,
 * destructiveAction, broker (the signal facade), state, watchers,
 * artifactRegistry, settings, isTokenConfigured, detectExtension and
 * sanitizedArtifactHealth. FIVE deps are late or mutated bindings and arrive
 * as lazy getters, resolved at each use site inside the handlers (same
 * pattern as record-tools.mjs/schedule-tools.mjs):
 *   - getScheduler:    scheduler is created AFTER the array (const at the
 *                      createScheduler call site) — TDZ at factory-call time.
 *   - getRecorder:     recorder is a let assigned AFTER the array.
 *   - getRecoveryLatch: recoveryLatch is a let mutated by recoverState after
 *                      the array — a by-value capture would freeze null and
 *                      browser_status would never reflect the latch.
 *   - getRecoverState / getPruneArtifactRegistry: const arrows defined AFTER
 *                      the array.
 * The use-site transforms are minimal and behavior-exact: scheduler.health()
 * -> getScheduler().health(), recorder.health() -> getRecorder().health(),
 * if (recoveryLatch) -> if (getRecoveryLatch()) (both sites, preserving
 * call-time semantics even across the Promise.all awaits), recoverState(args,
 * context) -> getRecoverState()(args, context), pruneArtifactRegistry(args,
 * context) -> getPruneArtifactRegistry()(args, context). Everything else is
 * verbatim. The SEC-13 wrapper, audit wrapper and outermost boundary stay in
 * browser-tools.mjs.
 */
export function createStatusSetupToolDefinitions({
  readOnly, destructiveAction, broker, state, watchers, artifactRegistry,
  settings, isTokenConfigured, detectExtension, sanitizedArtifactHealth,
  getScheduler, getRecorder, getRecoveryLatch, getRecoverState, getPruneArtifactRegistry,
} = {}) {
  if (!readOnly || typeof readOnly !== 'object') throw new TypeError('readOnly is required.');
  if (!destructiveAction || typeof destructiveAction !== 'object') throw new TypeError('destructiveAction is required.');
  if (!broker || typeof broker !== 'object') throw new TypeError('broker is required.');
  if (typeof broker.status !== 'function') throw new TypeError('broker.status is required.');
  if (!state || typeof state !== 'object') throw new TypeError('state is required.');
  if (typeof state.health !== 'function') throw new TypeError('state.health is required.');
  if (!watchers || typeof watchers !== 'object') throw new TypeError('watchers is required.');
  if (typeof watchers.health !== 'function') throw new TypeError('watchers.health is required.');
  if (!artifactRegistry || typeof artifactRegistry !== 'object') throw new TypeError('artifactRegistry is required.');
  if (!settings || typeof settings !== 'object') throw new TypeError('settings is required.');
  if (typeof isTokenConfigured !== 'function') throw new TypeError('isTokenConfigured is required.');
  if (typeof detectExtension !== 'function') throw new TypeError('detectExtension is required.');
  if (typeof sanitizedArtifactHealth !== 'function') throw new TypeError('sanitizedArtifactHealth is required.');
  if (typeof getScheduler !== 'function') throw new TypeError('getScheduler is required.');
  if (typeof getRecorder !== 'function') throw new TypeError('getRecorder is required.');
  if (typeof getRecoveryLatch !== 'function') throw new TypeError('getRecoveryLatch is required.');
  if (typeof getRecoverState !== 'function') throw new TypeError('getRecoverState is required.');
  if (typeof getPruneArtifactRegistry !== 'function') throw new TypeError('getPruneArtifactRegistry is required.');
  return [
    ['browser_status', {
      description: 'Reports bridge connectivity, tabs currently attached to the extension, encrypted state health, and scheduler/recorder/watcher recovery status. Use browser_tabs to list all open tabs.',
      annotations: readOnly,
      inputSchema: {},
      handler: async () => {
        const [bridgeStatus, stateHealth, schedulerHealth, recorderHealth, watcherHealth, artifactHealth] = await Promise.all([
          broker.status(),
          state.health(),
          getScheduler().health(),
          getRecorder().health(),
          watchers.health(),
          // Additive, sanitized artifact-registry health/bounds (path-free).
          typeof artifactRegistry.health === 'function' ? artifactRegistry.health() : Promise.resolve(null),
        ]);
        const consumers = {
          scheduler: schedulerHealth,
          recorder: recorderHealth,
          watchers: watcherHealth,
        };
        if (getRecoveryLatch()) {
          for (const health of Object.values(consumers)) {
            health.ok = false;
            health.restart_required = true;
            health.disposed = true;
          }
        }
        const artifacts = sanitizedArtifactHealth(artifactHealth);
        if (getRecoveryLatch()) {
          artifacts.ok = false;
          artifacts.restart_required = true;
        }
        return { ...bridgeStatus, state: stateHealth, consumers, artifacts };
      },
    }],
    ['browser_setup', {
      description: 'Checks extension/bridge setup with action:status (default, read-only). action:recover_state destructively clears one corrupted jobs, recordings, watchers, or artifacts collection after confirm:true, preserves the original bytes in a private backup, disposes old consumers, and requires restarting Hermes/MCP. action:prune_artifact_registry (confirm:true) prunes only EMPTY artifact-registry records (every file already confirmed removed/ENOENT) to recover capacity when the registry bounds latch is engaged; it never prunes live provenance and stays latched if capacity is still exceeded.',
      annotations: { ...destructiveAction, openWorldHint: false },
      inputSchema: {
        action: z.enum(['status', 'recover_state', 'prune_artifact_registry']).optional().default('status'),
        collection: z.enum(['jobs', 'recordings', 'watchers', 'artifacts']).optional().describe('Required only for recover_state.'),
        confirm: z.literal(true).optional().describe('Required for recover_state and prune_artifact_registry; acknowledges permanent data loss for the selected collection / pruned empty records.'),
      },
      handler: async (args = {}, context) => {
        if (args.action === 'recover_state') return getRecoverState()(args, context);
        if (args.action === 'prune_artifact_registry') return getPruneArtifactRegistry()(args, context);
        if ((args.action ?? 'status') !== 'status') {
          throw toolError(ERROR_CODES.VALIDATION, 'browser_setup action must be status, recover_state, or prune_artifact_registry.');
        }
        const status = await buildSetupStatus({
          broker,
          extensionId: settings.extensionId,
          extensionDir: settings.extensionDir,
          tokenConfigured: isTokenConfigured(),
          homeDirectory: settings.homeDirectory,
          roots: settings.roots,
          port: settings.port,
          detectExtension,
        });
        return {
          ...status,
          tokenPath: LOCAL_TOKEN_PATH_PLACEHOLDER,
          // Additive, sanitized artifact-registry health/bounds (path-free).
          artifacts: sanitizedArtifactHealth(
            typeof artifactRegistry.health === 'function' ? await artifactRegistry.health() : null,
          ),
          pairing: {
            ...status.pairing,
            tokenPath: LOCAL_TOKEN_PATH_PLACEHOLDER,
            recovery: 'If the token is missing, call browser_pair with confirm:true to create it. If it is invalid or the token store is not private, call browser_rotate_token with confirm:true (destructive), restart Hermes/MCP, then call browser_pair with confirm:true.',
          },
        };
      },
    }],
  ];
}
