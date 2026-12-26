import { AsyncLocalStorage } from 'node:async_hooks';
import { homedir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { callBrowserCdp, resolveBrowserRemoteConfig } from './browser-remote.mjs';
import { normalizeBrowserUrl, redactUrl, resolveAttachedTabId } from '../extension/helpers.mjs';
import {
  ENFORCEMENT_ATTACHED,
  assertUniqueTabIds,
  operationEnforcement,
} from '../extension/tab-policy.mjs';
import {
  METADATA_REDACTION_TOOLS,
  redactToolResult,
  sanitizeToolError,
} from '../extension/metadata-policy.mjs';
import {
  loadOrCreatePairingToken,
  isPairingTokenConfigured,
  resolvePairingTokenPath,
} from './bridge-auth.mjs';
import {
  detectLocalExtensionInstall,
  DEFAULT_EXTENSION_ID,
} from './setup-status.mjs';
import { createWatcherManager } from './watch.mjs';
import { defaultIsProcessAlive } from './cleanup.mjs';
import { ERASURE_METADATA, applyArtifactRegistryRetention } from './retention.mjs';
import { createArtifactRegistry } from './artifact-registry.mjs';
import { createWorkflowRunner } from './workflow.mjs';
import { createWorkflowToolDefinitions } from './workflow-tools.mjs';
import { createLaunchToolDefinitions } from './launch-tools.mjs';
import { createReaToolDefinitions } from './rea-tools.mjs';
import { createAuditLogToolDefinitions } from './audit-log-tools.mjs';
import { createTabGroupsToolDefinitions } from './tab-groups-tools.mjs';
import { createExtensionToolDefinitions } from './extension-tools.mjs';
import { createRecordToolDefinitions } from './record-tools.mjs';
import { createScheduleToolDefinitions } from './schedule-tools.mjs';
import { createBatchWatchToolDefinitions } from './batch-watch-tools.mjs';
import { createDownloadsQueryToolDefinitions } from './downloads-query-tools.mjs';
import { createPairingToolDefinitions } from './pairing-tools.mjs';
import { createInspectionToolDefinitions } from './inspection-tools.mjs';
import { createActionToolDefinitions } from './action-tools.mjs';
import { createTabsNavToolDefinitions } from './tabs-nav-tools.mjs';
import { createStatusSetupToolDefinitions } from './status-setup-tools.mjs';
import {
  createRuntimeTracer,
  openPageSession,
} from './runtime-trace.mjs';
import { createRuntimeToolDefinitions } from './runtime-tools.mjs';
import { createNetworkToolDefinitions } from './network-tools.mjs';
import { createPermissionToolDefinitions } from './permission-tools.mjs';
import { createEmulationToolDefinitions } from './emulation-tools.mjs';
import { createHistoryToolDefinitions } from './history-tools.mjs';
import { createWindowToolDefinitions } from './window-tools.mjs';
import { createBookmarkToolDefinitions } from './bookmark-tools.mjs';
// Pre-existing module surface preserved for namespace consumers (REL-13).
export { BOOKMARK_MAX_ENTRIES, BOOKMARK_EXPORT_MAX_BYTES, assertBookmarkEntriesBounded } from './bookmark-tools.mjs';
import { createImportExportToolDefinitions } from './import-export-tools.mjs';
import { createSessionToolDefinitions } from './session-tools.mjs';
import { createStorageToolDefinitions } from './storage-tools.mjs';
import { createRecorder } from './recorder.mjs';
import { createScheduler } from './scheduler.mjs';
import { ERROR_CODES, ToolError, safeErrorCode, toolError } from './errors.mjs';
import { createReaTools } from './rea.mjs';
import { resolveResourceRoots } from './resource-roots.mjs';
import { createAuditLog, redactValue } from './audit-log.mjs';
import { createStateStore } from './state-store.mjs';
import {
  configuredInputRoots,
  configuredOutputRoots,
  resolveOutputPath,
} from './path-policy.mjs';
import {
  assertSec13PolicyConfirmed,
  sec13BatchStepPolicy,
  sec13BridgePolicy,
  sec13ToolPolicy,
} from '../extension/sec13-policy.mjs';
import { createPdfToolDefinitions } from './pdf-tools.mjs';
import { createDownloadToolDefinitions } from './download-tools.mjs';
import { createNetworkInterceptToolDefinitions } from './network-intercept-tools.mjs';
import { createCookieToolDefinitions } from './cookie-tools.mjs';

// SEC-08 turn4 server-side launch supervision helpers. BrowserLauncher
// (src/launcher.mjs) exposes onSpawn(child, context) and an actual-exit-aware
// stop(); the server composition wires these helpers to register every
// spawned child PID immediately and to evaluate shutdown honesty. They live
// in this import-safe composition module (which already owns the launcher
// relationship via browser_launch) so they are unit-testable without
// importing the auto-starting server entry.

/**
 * Immediate child-PID registry/spy filled from the launcher's onSpawn hook.
 * The launcher registers its own current-child state BEFORE invoking onSpawn,
 * so the PID is visible here even while broker/readiness work is pending.
 * Only the PID and spawn time are recorded — never token files, credentials,
 * or profile paths. Liveness fails closed: an unverifiable probe counts as
 * still alive so a shutdown is never reported clean on missing evidence.
 */
export function createChildProcessRegistry({ isAlive = defaultIsProcessAlive, now = () => Date.now() } = {}) {
  const entries = new Map();
  const track = (child, context = {}) => {
    const pid = child?.pid;
    if (!Number.isInteger(pid) || pid <= 0) return null;
    entries.set(pid, { pid, spawnedAt: now(), detached: context?.detached === true });
    if (typeof child.once === 'function') child.once('exit', () => entries.delete(pid));
    return pid;
  };
  return {
    track,
    pids: () => [...entries.keys()],
    size: () => entries.size,
    livePids: () => [...entries.keys()].filter((pid) => isAlive(pid) !== false),
  };
}

// Share the shutdown contract with the standalone launcher without making
// that small entry point import the complete browser-tool composition.
export { evaluateShutdownStop, readLauncherShutdownState, reportShutdownStop } from './launcher-shutdown.mjs';

// USER-RATIFIED prudent artifact registry: sanitize registry health for
// exposure through browser_status / browser_setup. Only safe machine-readable
// codes and aggregate counts are surfaced — never record/file/root paths and
// never raw latch `reason` strings (validation reasons can embed path
// fragments). Latch codes are validated against the strict SCREAMING_SNAKE_CASE
// shape (safeErrorCode) and dropped when they do not match.
function sanitizedArtifactHealth(health) {
  if (!health || typeof health !== 'object') {
    return {
      ok: false, status: 'unknown', latched: true,
      quarantineLatched: true, boundsLatchEngaged: false,
      latchCode: null, boundsLatchCode: null,
      bounds: null, boundsPressure: false, candidates: 0,
    };
  }
  const rawBounds = health.bounds && typeof health.bounds === 'object' ? health.bounds : null;
  const bounds = rawBounds ? {
    records: rawBounds.records,
    files: rawBounds.files,
    jsonBytes: rawBounds.jsonBytes,
    maxRecords: rawBounds.maxRecords,
    maxFilesTotal: rawBounds.maxFilesTotal,
    maxJsonBytes: rawBounds.maxJsonBytes,
  } : null;
  return {
    ok: health.ok === true,
    status: health.status === 'ok' ? 'ok' : 'degraded',
    latched: health.latched === true,
    quarantineLatched: health.latch != null,
    boundsLatchEngaged: health.boundsLatch != null,
    latchCode: safeErrorCode(health.latch?.code),
    boundsLatchCode: safeErrorCode(health.boundsLatch?.code),
    bounds,
    boundsPressure: health.boundsPressure === true,
    candidates: Number.isInteger(health.candidates) ? health.candidates : 0,
  };
}

const tabId = z.number().int().positive().optional().describe('ID of an open Chrome tab. Omit only when a tab is selected.');
const base = {
  tab_id: tabId,
  foreground: z.boolean().optional().default(false).describe('Run in the background without activating the tab. Default false. Set true only to explicitly activate the control tab.'),
};
const ref = z.string().min(1).max(40).describe('Element reference from the latest browser_snapshot.');
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const browserAction = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const destructiveAction = { ...browserAction, destructiveHint: true };
const UPLOAD_MAX_BATCH_BYTES = 200 * 1024 * 1024;
const formField = z.discriminatedUnion('type', [
  z.object({ ref, type: z.literal('text'), value: z.string().max(20000) }),
  z.object({ ref, type: z.literal('select'), values: z.array(z.string().max(500)).max(100) }),
  z.object({ ref, type: z.literal('check'), checked: z.boolean() }),
]);
const batchStep = z.discriminatedUnion('action', [
  z.object({ action: z.literal('navigate'), url: z.string().min(1).max(4000) }),
  z.object({ action: z.literal('click'), ref, button: z.enum(['left', 'right', 'middle']).optional().default('left'), count: z.number().int().min(1).max(2).optional().default(1), modifiers: z.array(z.enum(['Alt', 'Control', 'Meta', 'Shift'])).max(4).optional().default([]) }),
  z.object({ action: z.literal('fill'), ref, text: z.string().max(20000), clear: z.boolean().optional() }),
  z.object({ action: z.literal('press'), key: z.string().min(1).max(32), modifiers: z.array(z.enum(['Alt', 'Control', 'Meta', 'Shift'])).max(4).optional().default([]) }),
  z.object({ action: z.literal('scroll'), direction: z.enum(['up', 'down']), amount: z.number().int().min(100).max(10000).optional() }),
  z.object({ action: z.literal('scroll_to'), ref }),
  z.object({ action: z.literal('hover'), ref }),
  z.object({ action: z.literal('drag'), from_ref: ref, to_ref: ref }),
  z.object({ action: z.literal('select'), ref, values: z.array(z.string().max(500)).max(100) }),
  z.object({ action: z.literal('check'), ref, checked: z.boolean() }),
  z.object({ action: z.literal('downloads_clear'), all: z.literal(true), confirm: z.literal(true).optional() }),
  z.object({ action: z.literal('back') }),
  z.object({ action: z.literal('forward') }),
  z.object({ action: z.literal('reload') }),
]);
const checkWait = (params) => {
  const conditions = ['text', 'selector', 'ref', 'url', 'delay_ms'].filter((key) => params[key] !== undefined);
  if (conditions.length > 1) throw new TypeError('browser_wait accepts one condition at a time.');
  const condition = params.condition ?? (params.text !== undefined ? 'text' : params.selector !== undefined || params.ref !== undefined ? 'element' : params.url !== undefined ? 'url' : params.delay_ms !== undefined ? 'delay' : 'load');
  if (['text', 'textGone'].includes(condition) && params.text === undefined) throw new TypeError('browser_wait needs text for text conditions.');
  if (['element', 'elementGone'].includes(condition) && params.selector === undefined && params.ref === undefined) throw new TypeError('browser_wait needs selector or ref for element conditions.');
  if (condition === 'url' && params.url === undefined) throw new TypeError('browser_wait needs url for a URL condition.');
  if (condition === 'delay' && params.delay_ms === undefined) throw new TypeError('browser_wait needs delay_ms for a delay condition.');
  return { ...params, condition };
};

function assertSec13WatcherStart(args = {}) {
  if (args?.persist === false && args?.output_dir) {
    throw toolError(
      'EPHEMERAL_OUTPUT_DIR_FORBIDDEN',
      'persist:false watchers are memory-only: output_dir requires persist:true (the default). Omit output_dir for an ephemeral watcher.',
      { category: 'tool', recoveryRequired: false, transient: false },
    );
  }
}

// Keep cancellation in the async execution context rather than adding a
// signal parameter to every browser action. The facade preserves the broker's
// receiver (including private fields and EventEmitter methods) and appends the
// current signal using BridgeBroker's fourth `options` argument. Nested tool
// dispatch installs the step signal in the same way as a direct MCP call.
function createBrokerSignalFacade(broker, signals) {
  return new Proxy(broker, {
    get(target, property) {
      if (property === 'request') {
        return function requestWithContextSignal(method, params, timeoutMs, options) {
          const store = signals.getStore();
          const contextSignal = store?.signal ?? null;
          const sec13 = store?.sec13 ?? null;
          const forwarded = Array.from(arguments);
          if (sec13 && typeof method === 'string' && method.startsWith('browser.')) {
            const policy = sec13BridgePolicy(method, params ?? {});
            if (sec13.dryRun === true && !policy.actionReadOnly) {
              throw toolError('DRY_RUN_WRITE_BLOCKED', `${method} was blocked because the active SEC-13 call is a dry-run.`, {
                category: 'tool',
                details: { tool: policy.tool, confirm_required: policy.confirmationRequired },
              });
            }
            // Nested public tool calls install their own SEC-13 context before
            // their handlers run, so this cannot lend an outer workflow/replay
            // approval to an unconfirmed target. It only forwards the current
            // confirmed call's proof through internal broker composition.
            if (sec13.confirmed === true && policy.confirmationRequired === true && params?.confirm !== true) {
              forwarded[1] = { ...(params ?? {}), confirm: true };
            }
          }
          const hasExplicitSignal = Boolean(options && typeof options === 'object'
            && options.signal !== undefined
            && Object.prototype.hasOwnProperty.call(options, 'signal'));
          // A distinct explicit signal wins; explicit null is an intentional
          // opt-out for internal cleanup and must not inherit the caller's
          // already-aborted async-context signal.
          const signal = hasExplicitSignal ? options.signal : contextSignal;
          if (!signal) return target.request.apply(target, forwarded);
          const nextOptions = {
            ...(options && typeof options === 'object' ? options : {}),
            signal,
          };
          forwarded[3] = nextOptions;
          return target.request.apply(target, forwarded);
        };
      }
      const value = Reflect.get(target, property, target);
      // BridgeBroker has private fields; binding every method to the target
      // avoids running those methods with the proxy as their receiver.
      return typeof value === 'function' ? value.bind(target) : value;
    },
    set(target, property, value) {
      return Reflect.set(target, property, value, target);
    },
  });
}

export function createBrowserTools(broker, options = {}) {
  const requestSignals = new AsyncLocalStorage();
  broker = createBrokerSignalFacade(broker, requestSignals);
  // REL-14: shipped resources (extension/, vendor/, scripts/, plugin root)
  // resolve from the running module/artifact via the parent resource-roots
  // module, never from the caller's cwd. Explicit validated options overrides
  // remain. Output path resolution deliberately keeps its cwd/tmpdir defaults.
  const resourceRoots = resolveResourceRoots();
  const settings = {
    extensionId: options.extensionId ?? process.env.HERMES_BROWSER_EXTENSION_ID ?? DEFAULT_EXTENSION_ID,
    extensionDir: options.extensionDir ?? resourceRoots.extensionDir,
    homeDirectory: options.homeDirectory ?? homedir(),
    env: options.env ?? process.env,
    port: options.port ?? Number(process.env.HERMES_BROWSER_PORT ?? 8766),
    roots: options.roots,
    detectExtension: options.detectExtension,
    loadToken: options.loadToken,
    tokenPath: options.tokenPath,
    tokenConfigured: options.tokenConfigured,
    launcher: options.launcher ?? null,
    // SEC-08: a lazy provider (server passes () => launcher.getRemoteConfig())
    // or a plain object; resolved PER CALL, never cached, never logged.
    remoteConfig: options.remoteConfig ?? null,
  };
  const tokenPath = () => settings.tokenPath ?? resolvePairingTokenPath({ env: settings.env, homeDirectory: settings.homeDirectory });
  const isTokenConfigured = () => settings.tokenConfigured ?? isPairingTokenConfigured({ env: settings.env, homeDirectory: settings.homeDirectory });
  const axeCorePath = options.axeCorePath ?? resourceRoots.axeCorePath;
  const stateDir = options.stateDir ?? settings.env.HERMES_BROWSER_STATE_DIR ?? path.join(settings.homeDirectory, '.hermes', 'hermes-browser', 'state');
  const state = createStateStore({ dir: stateDir, env: settings.env, security: options.security });
  // USER-RATIFIED prudent capture artifact registry: exactly ONE registry per
  // state store over the additive encrypted 'artifacts' collection. The
  // registry is the SOLE writer of that collection (the state-store writer
  // lock already excludes a second process). Test seams (same injectable
  // pattern as tracer/rea): options.artifactRegistry injects a whole registry;
  // options.artifactRegistryBounds injects small bounds for fast latch tests.
  const artifactRegistry = options.artifactRegistry ?? createArtifactRegistry({
    collection: state.artifacts,
    ...(options.artifactRegistryBounds ? { bounds: options.artifactRegistryBounds } : {}),
  });
  let recoveryLatch = null;
  let consumersDisposePromise = null;
  const audit = createAuditLog({
    dir: options.auditDir ?? settings.env.HERMES_BROWSER_AUDIT_DIR ?? path.join(settings.homeDirectory, '.hermes', 'hermes-browser', 'audit'),
    env: settings.env,
    enabled: options.audit !== false,
    allowLegacyBaseline: options.allowLegacyBaseline === true
      || settings.env.HERMES_BROWSER_AUDIT_LEGACY_BASELINE === '1',
    security: options.security,
  });
  const auditRequired = options.audit !== false;
  const auditUnavailable = () => toolError(
    ERROR_CODES.AUDIT_UNAVAILABLE,
    'Audit logging is required but is unavailable or failed its integrity checks.',
    { category: 'audit' },
  );
  const assertAuditAvailable = () => {
    if (auditRequired && !audit.enabled) throw auditUnavailable();
  };
  const loadToken = () => settings.loadToken?.() ?? loadOrCreatePairingToken({ env: settings.env, homeDirectory: settings.homeDirectory });
  const watchers = createWatcherManager({ broker, allowedRoots: configuredOutputRoots({ env: settings.env }), watchers: state.watchers });
  // SEC-08 remote config wiring: one resolution per CDP operation. When a lazy
  // provider is configured and returns null, resolution FAILS CLOSED instead of
  // reading ambient env or another profile; provider values take precedence
  // over env and are never cached or logged.
  const remoteOptions = { remoteConfig: settings.remoteConfig ?? undefined, env: settings.env };
  const resolveRemoteOrThrow = async (signal = null) => {
    try {
      return await resolveBrowserRemoteConfig({
        ...remoteOptions,
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      // Cancellation is not a remote-configuration failure. Preserve the
      // original AbortError name/code (and bridge abort codes) so callers can
      // distinguish cancellation from CDP_REMOTE_NOT_ACTIVE without losing
      // the established error contract.
      if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR' || error?.code === 'BRIDGE_ABORTED') {
        throw error;
      }
      throw toolError('CDP_REMOTE_NOT_ACTIVE', error instanceof Error ? error.message : String(error));
    }
  };
  const remoteCdpOptions = async (signal = null) => {
    const remote = await resolveRemoteOrThrow(signal);
    return {
      endpoint: remote.endpoint,
      credential: remote.credential,
      tokenFile: remote.tokenFile ?? undefined,
      env: settings.env,
      ...(signal ? { signal } : {}),
    };
  };
  const tracer = options.tracer ?? createRuntimeTracer({ config: () => resolveBrowserRemoteConfig(remoteOptions) });
  // Test seams: injectable CDP session/browser-call primitives (the production
  // defaults are the real broker-backed implementations).
  const openSession = options.openPageSession ?? openPageSession;
  const callCdp = options.callBrowserCdp ?? callBrowserCdp;
  let recorder;
  const reaCwd = options.reaCwd ?? process.cwd();
  const rea = options.rea ?? createReaTools({
    root: options.reaRoot ?? resourceRoots.root,
    env: settings.env,
    cwd: reaCwd,
    // Resolve roots from the same sanitized settings environment as the rest
    // of the server. configuredOutputRoots retains its documented [cwd,tmpdir]
    // defaults; live/composition callers can supply explicit synthetic roots.
    inputRoots: configuredInputRoots({ env: settings.env, cwd: reaCwd }),
    outputRoots: configuredOutputRoots({ env: settings.env, cwd: reaCwd }),
  });

  // --- SEC-09 server-side mirror of extension/tab-policy.mjs ---------------
  // Arbitrary tab operations require an explicitly attached/approved tab and
  // NEVER attach on demand: unattached, ambiguous, stale, or duplicate-ID
  // states fail before broker side effects with a structured TAB_ATTACH_REQUIRED
  // directing the user to the explicit browser_select_tab consent flow. The
  // operation matrix (not a blanket ban) is applied, so read-only inventory and
  // browser-level/status operations stay available. The extension remains the
  // authoritative enforcement point; when the tab inventory is a protocol
  // anomaly (non-array — unreachable with the real extension, whose
  // getTabMetadata always returns an array), the server defers to it rather
  // than inventing an attach decision from unparseable data.
  const tabAttachRequired = (method, detail, extra = {}) => toolError(
    'TAB_ATTACH_REQUIRED',
    `${method} requires an explicitly attached tab. ${detail} Call browser_tabs to list tabs, then browser_select_tab with confirm: true to attach the intended tab; arbitrary operations never attach on demand.`,
    { details: { method, ...extra } },
  );
  const fetchTabInventory = async () => {
    const tabs = await broker.request('browser.tabs', {});
    return Array.isArray(tabs) ? tabs : null;
  };
  const attachedIdsOf = (tabs) => new Set(
    tabs.filter((tab) => tab?.attached === true && Number.isInteger(tab?.id)).map((tab) => tab.id),
  );
  const resolveAttachedOperationTab = async (method, params = {}, inventory = undefined) => {
    const enforcement = operationEnforcement(method, params);
    if (enforcement !== ENFORCEMENT_ATTACHED) {
      return { enforcement, tabId: Number.isInteger(params.tab_id) ? params.tab_id : null, tab: null };
    }
    const tabs = inventory === undefined ? await fetchTabInventory() : inventory;
    if (!Array.isArray(tabs)) {
      return { enforcement, tabId: Number.isInteger(params.tab_id) ? params.tab_id : null, tab: null, unverifiable: true };
    }
    try {
      assertUniqueTabIds(tabs);
    } catch (error) {
      throw tabAttachRequired(method, error instanceof Error ? error.message : String(error));
    }
    const attachedTabIds = attachedIdsOf(tabs);
    const selectedTabId = tabs.find((tab) => tab?.selected === true && Number.isInteger(tab?.id))?.id ?? null;
    let tabId;
    try {
      tabId = resolveAttachedTabId(params.tab_id, attachedTabIds, selectedTabId);
    } catch (error) {
      throw tabAttachRequired(method, error instanceof Error ? error.message : String(error), {
        ...(Number.isInteger(params.tab_id) ? { tab_id: params.tab_id } : {}),
      });
    }
    const tab = tabs.find((item) => item?.id === tabId) ?? null;
    return { enforcement, tabId, tab };
  };
  const assertTabsAttachedOperation = async (method, tabIds, inventory = undefined) => {
    const tabs = inventory === undefined ? await fetchTabInventory() : inventory;
    if (!Array.isArray(tabs)) return; // protocol anomaly: defer to the extension
    try {
      assertUniqueTabIds(tabs);
    } catch (error) {
      throw tabAttachRequired(method, error instanceof Error ? error.message : String(error));
    }
    const attachedTabIds = attachedIdsOf(tabs);
    for (const tabId of tabIds) {
      if (!attachedTabIds.has(tabId)) {
        throw tabAttachRequired(method, `Tab ${tabId} is not attached.`, { tab_id: tabId });
      }
    }
  };
  // Require the exact stable CDP target id for server-side CDP page sessions;
  // URL/title selection is removed and a missing target_id fails closed.
  const requireTargetId = (tab, method) => {
    const targetId = tab?.target_id ?? tab?.targetId ?? null;
    if (typeof targetId !== 'string' || targetId.length === 0) {
      throw toolError('TARGET_ID_REQUIRED', `${method} requires the tab's exact stable target_id. Re-list tabs with browser_tabs and retry with a current tab; URL/title selection is not used.`);
    }
    return targetId;
  };
  // Optional-tab operations (for example browser-level storage CDP with an
  // explicit origin) may use the selected ATTACHED tab when one exists, but
  // never pick an unattached or ambiguous tab: multiple attached tabs with no
  // selection resolve to null instead of guessing tabs[0].
  const findSelectedAttachedTab = (tabs) => {
    if (!Array.isArray(tabs)) return null;
    const attachedTabIds = attachedIdsOf(tabs);
    const selected = tabs.find((tab) => tab?.selected === true && Number.isInteger(tab?.id) && attachedTabIds.has(tab.id));
    if (selected) return selected;
    if (attachedTabIds.size === 1) return tabs.find((tab) => attachedTabIds.has(tab.id)) ?? null;
    return null;
  };
  const detectExtension = (args) => settings.detectExtension?.(args)
    ?? detectLocalExtensionInstall({ ...args, roots: settings.roots, homeDirectory: settings.homeDirectory });

  const TAB_GROUP_STYLES = [
      { match: /code|dev|fix|build|test|deploy|portfolio|agent|bot/i, emoji: '💻', color: 'blue' },
      { match: /research|learn|docs|read|article|study/i, emoji: '🔍', color: 'purple' },
      { match: /design|ui|visual|image|art/i, emoji: '🎨', color: 'pink' },
      { match: /shop|buy|cart|order/i, emoji: '🛒', color: 'orange' },
      { match: /travel|trip|flight|hotel/i, emoji: '✈️', color: 'cyan' },
      { match: /finance|budget|pay|invoice/i, emoji: '💰', color: 'green' },
      { match: /social|message|chat/i, emoji: '💬', color: 'yellow' },
      { match: /video|movie|music|stream/i, emoji: '🎬', color: 'red' },
      { match: /game/i, emoji: '🎮', color: 'purple' },
    ];

    function resolveTabGroupStyle({ task, title, color }) {
      if (title) return { title: title.slice(0, 80), color: color ?? 'blue' };
      if (color) {
        const style = TAB_GROUP_STYLES.find((entry) => entry.match.test(task ?? '')) ?? { emoji: '🤖', color: 'blue' };
        return { title: `${style.emoji} ${task ?? 'Hermes task'}`.slice(0, 80), color };
      }
      if (task) {
        const style = TAB_GROUP_STYLES.find((entry) => entry.match.test(task)) ?? { emoji: '🤖', color: 'blue' };
        return { title: `${style.emoji} ${task}`.slice(0, 80), color: style.color };
      }
      return { title: '🤖 Hermes', color: 'blue' };
    }

    const tools = new Map([
    ...createStatusSetupToolDefinitions({ readOnly, destructiveAction, broker, state, watchers, artifactRegistry, settings, isTokenConfigured, detectExtension, sanitizedArtifactHealth, getScheduler: () => scheduler, getRecorder: () => recorder, getRecoveryLatch: () => recoveryLatch, getRecoverState: () => recoverState, getPruneArtifactRegistry: () => pruneArtifactRegistry }),
    ...createPairingToolDefinitions({ settings, browserAction, loadToken }),
    ...createTabsNavToolDefinitions({ base, browserAction, readOnly, destructiveAction, broker, watchers, resolveTabGroupStyle }),
    ...createActionToolDefinitions({ base, browserAction, readOnly, destructiveAction, ref, formField, UPLOAD_MAX_BATCH_BYTES, checkWait, axeCorePath, fetchTabInventory, resolveAttachedOperationTab, requireTargetId, resolveRemoteOrThrow, openSession, settings, broker }),
    ...createInspectionToolDefinitions({ base, browserAction, readOnly, tabId, settings, broker, resolveAttachedOperationTab, artifactRegistry }),
    ...createDownloadsQueryToolDefinitions({ readOnly, browserAction, broker }),
    ...createBatchWatchToolDefinitions({ base, batchStep, browserAction, readOnly, destructiveAction, broker, watchers, assertSec13WatcherStart }),
  ]);

  const workflow = createWorkflowRunner({
    runStep: async ({ tab_id, action, params, context }) => dispatchNestedTool({ tab_id, action, params, context }),
    validateStep: ({ tab_id, action, params, context }) => dispatchNestedTool({ tab_id, action, params, context, dryRun: true }),
  });
  for (const [name, definition] of createWorkflowToolDefinitions({
    destructiveAction,
    workflow,
    // Lazy wrapper: dispatchNestedTool is a const defined later in this
    // function (TDZ at factory time); the wrapper defers the lookup to call
    // time, preserving both the registration position and the behavior.
    dispatchNestedTool: (args) => dispatchNestedTool(args),
  })) {
    tools.set(name, definition);
  }

  for (const [name, definition] of createPermissionToolDefinitions({
    browserAction,
    destructiveAction,
    callCdp,
    remoteCdpOptions,
  })) {
    tools.set(name, definition);
  }

  for (const [name, definition] of createEmulationToolDefinitions({ base, browserAction, broker })) {
    tools.set(name, definition);
  }

  for (const [name, definition] of createNetworkToolDefinitions({ base, browserAction, broker })) {
    tools.set(name, definition);
  }

  for (const [name, definition] of createRuntimeToolDefinitions({
    base,
    browserAction,
    readOnly,
    broker,
    tracer,
    fetchTabInventory,
    resolveAttachedOperationTab,
    requireTargetId,
    resolveRemoteOrThrow,
  })) {
    tools.set(name, definition);
  }

  for (const [name, definition] of createNetworkInterceptToolDefinitions({ base, browserAction, broker })) {
    tools.set(name, definition);
  }

  for (const [name, definition] of createStorageToolDefinitions({
    base,
    destructiveAction,
    broker,
    fetchTabInventory,
    resolveAttachedOperationTab,
    findSelectedAttachedTab,
    requireTargetId,
    resolveRemoteOrThrow,
    remoteCdpOptions,
    openSession,
    callCdp,
  })) {
    tools.set(name, definition);
  }

  for (const [name, definition] of createCookieToolDefinitions({ base, readOnly, browserAction, destructiveAction, broker, fetchTabInventory, resolveAttachedOperationTab })) {
    tools.set(name, definition);
  }

  for (const [name, definition] of createWindowToolDefinitions({ readOnly, browserAction, destructiveAction, broker })) {
    tools.set(name, definition);
  }

  for (const [name, definition] of createBookmarkToolDefinitions({ readOnly, browserAction, destructiveAction, broker })) {
    tools.set(name, definition);
  }

  for (const [name, definition] of createHistoryToolDefinitions({ readOnly, destructiveAction, broker })) {
    tools.set(name, definition);
  }

  for (const [name, definition] of createSessionToolDefinitions({ browserAction, broker })) {
    tools.set(name, definition);
  }

  for (const [name, definition] of createImportExportToolDefinitions({ browserAction, broker, settings })) {
    tools.set(name, definition);
  }

  for (const [name, definition] of createPdfToolDefinitions({ browserAction, destructiveAction, broker, settings })) {
    tools.set(name, definition);
  }

  for (const [name, definition] of createDownloadToolDefinitions({ browserAction, destructiveAction, broker })) {
    tools.set(name, definition);
  }

  const stopManagedLauncher = async () => {
    const result = await settings.launcher.stop();
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      // stop() is actual-exit-aware; status().running can instead mean that
      // live state is retained after a cleanup failure. Never overwrite the
      // process state reported by stop with that less precise status bit.
      if (result.running === true) {
        return { ...result, running: true, stopped: false, stillRunning: true };
      }
      // Preserve idle and post-exit cleanup-failure results exactly. In
      // particular, stopped:false alone must not be misreported as a live OS
      // process when stop has proven that the child actually exited.
      return result;
    }
    // Legacy/incomplete transports get a conservative status fallback rather
    // than an undefined clean-success result.
    let status = null;
    let statusKnown = false;
    try {
      status = settings.launcher.status?.() ?? null;
      statusKnown = typeof status?.running === 'boolean';
    } catch { /* unknown remains stopped:false */ }
    const running = status?.running === true;
    return {
      running,
      stopped: statusKnown ? !running : false,
      ...(running ? { stillRunning: true } : {}),
    };
  };

  const launcherCancellationWithStopState = (error, stopResult) => {
    const running = stopResult?.running === true;
    const stillRunning = running || stopResult?.stillRunning === true;
    const runningValue = typeof stopResult?.running === 'boolean' ? stopResult.running : running;
    const stoppedValue = typeof stopResult?.stopped === 'boolean' ? stopResult.stopped : false;
    const originalMessage = error instanceof Error ? error.message : String(error);
    // Keep cancellation as an error while making the actual cleanup state
    // visible both to direct callers and in the MCP error text.
    const wrapped = new Error(
      `${originalMessage} Launcher cleanup returned running:${String(runningValue)}, stopped:${String(stoppedValue)}.`,
      { cause: error },
    );
    wrapped.name = error?.name ?? 'AbortError';
    if (error?.code !== undefined) wrapped.code = error.code;
    wrapped.cancelled = true;
    wrapped.running = runningValue;
    wrapped.stopped = stoppedValue;
    if (stillRunning) wrapped.stillRunning = true;
    return wrapped;
  };

  for (const [name, definition] of createLaunchToolDefinitions({ settings, stopManagedLauncher, launcherCancellationWithStopState, browserAction })) {
    tools.set(name, definition);
  }

  for (const [name, definition] of createRecordToolDefinitions({ base, browserAction, workflow, getRecorder: () => recorder })) {
    tools.set(name, definition);
  }

  for (const [name, definition] of createScheduleToolDefinitions({ base, destructiveAction, getScheduler: () => scheduler, getRecorder: () => recorder })) {
    tools.set(name, definition);
  }

  for (const [name, definition] of createTabGroupsToolDefinitions({ base, browserAction, broker })) {
    tools.set(name, definition);
  }

  for (const [name, definition] of createExtensionToolDefinitions({ base, destructiveAction, broker })) {
    tools.set(name, definition);
  }

  for (const [name, definition] of createReaToolDefinitions({ rea, browserAction })) {
    tools.set(name, definition);
  }

  for (const [name, definition] of createAuditLogToolDefinitions({ audit, browserAction })) {
    tools.set(name, definition);
  }

  // Every nested execution path uses this dispatcher.  In particular, do not
  // call a tool handler directly from workflow/replay/scheduler code: direct
  // MCP calls are schema-validated by the SDK, while nested calls are not.
  const nestedRecordingActions = new Set([
    'browser_click', 'browser_hover', 'browser_drag', 'browser_fill', 'browser_type', 'browser_fill_form',
    'browser_select', 'browser_check', 'browser_press', 'browser_scroll', 'browser_scroll_to',
    'browser_navigate', 'browser_back', 'browser_forward', 'browser_reload', 'browser_wait',
    // SEC-13 nested write canary: this non-control-plane destructive action is
    // allowed only with its own confirm:true. Other high-risk/control-plane
    // exclusions from SEC-02 remain unchanged.
    'browser_downloads_clear',
  ]);
  const nestedWorkflowActions = new Set([
    ...nestedRecordingActions,
    'browser_stop', 'browser_snapshot', 'browser_frames', 'browser_find', 'browser_accessibility_snapshot',
    'browser_screenshot', 'browser_requests', 'browser_network_list', 'browser_network_get', 'browser_console',
  ]);
  const nestedAllowlists = {
    workflow: nestedWorkflowActions,
    recording: nestedRecordingActions,
    scheduler: new Set(nestedWorkflowActions),
  };
  const recursiveNestedActions = new Set(['browser_workflow', 'browser_record', 'browser_schedule']);

  const validateNestedTool = ({ tab_id, action, params = {}, context = {}, requireConfirmation = false } = {}) => {
    const kind = context?.kind ?? 'workflow';
    const tool = tools.get(action);
    if (!tool) throw new Error(`Unknown workflow action: ${action}`);
    if (recursiveNestedActions.has(action)) {
      throw new Error(`Recursive or control-plane workflow action is not allowed: ${action}`);
    }
    if (!Number.isInteger(tab_id) || tab_id < 1) throw new Error('Workflow step tab_id must be a positive tab id.');
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      throw new TypeError(`Parameters for ${action} must be an object.`);
    }

    // Bind the locked target after merging untrusted params.  Schema parsing
    // then sees the same effective input as a direct MCP call.
    const merged = { ...params, tab_id };
    const schema = tool.inputSchema && typeof tool.inputSchema.safeParse === 'function'
      ? tool.inputSchema
      : z.object(tool.inputSchema ?? {});
    const parsed = schema.safeParse(merged);
    if (!parsed.success) {
      const details = (parsed.error.issues ?? []).map((issue) => {
        const path = issue.path?.length ? issue.path.join('.') : 'params';
        return `${path}: ${issue.message}`;
      }).join('; ');
      throw toolError(ERROR_CODES.VALIDATION, `Invalid parameters for ${action}: ${details || 'schema validation failed'}`);
    }
    if (!nestedAllowlists[kind]?.has(action)) {
      throw new Error(`Workflow action is not allowed for ${kind}: ${action}`);
    }

    // These pure handler refinements are not represented in the public Zod
    // schema, so dry-run must run them too without invoking the handler.
    if (action === 'browser_wait') checkWait(parsed.data);
    if (action === 'browser_navigate') normalizeBrowserUrl(parsed.data.url);
    if (action === 'browser_watch_start') assertSec13WatcherStart(parsed.data);
    const policy = sec13ToolPolicy(action, parsed.data);
    if (requireConfirmation && parsed.data.dry_run !== true) {
      assertSec13PolicyConfirmed(policy, parsed.data);
    }
    return { tool, args: parsed.data, context, policy };
  };

  const dispatchNestedTool = async ({ tab_id, action, params = {}, context = {}, dryRun = false, requireConfirmation = !dryRun } = {}) => {
    const validated = validateNestedTool({ tab_id, action, params, context, requireConfirmation });
    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        action,
        tab_id,
        confirm_required: validated.policy.confirmationRequired,
        action_read_only: validated.policy.actionReadOnly,
      };
    }
    return validated.tool.handler(validated.args, validated.context);
  };

  const validateNestedSteps = (kind) => ({ tab_id, steps }) => {
    if (!Array.isArray(steps)) throw new TypeError('Nested steps must be an array.');
    // Restore performs structural/policy validation without executing or
    // re-arming anything. Confirmation is enforced when a public create,
    // replay, or resume call supplies its own SEC-13 execution context; a
    // restored stopped/paused record must remain inspectable until then.
    const sec13 = requestSignals.getStore()?.sec13 ?? null;
    const requireConfirmation = sec13 ? sec13.dryRun !== true : false;
    for (const step of steps) {
      if (!step || typeof step !== 'object') throw new TypeError('Every nested step must be an object.');
      validateNestedTool({
        tab_id,
        action: step.action,
        params: step.params === undefined ? {} : step.params,
        context: { kind },
        requireConfirmation,
      });
    }
  };

  recorder = options.recorder ?? createRecorder({
    maxSteps: 50,
    recordings: state.recordings,
    validateSteps: validateNestedSteps('recording'),
  });

  // Scheduler owns job state; this composition root owns the transport
  // controller for each active run. The scheduler API does not expose an
  // AbortSignal, so keep the controllers here and abort them only after the
  // corresponding state operation has succeeded.
  const scheduledRunControllers = new Map();
  const abortScheduledRun = (jobId) => {
    scheduledRunControllers.get(String(jobId))?.abort();
  };
  const abortAllScheduledRuns = () => {
    for (const controller of [...scheduledRunControllers.values()]) controller.abort();
  };
  const scheduler = createScheduler({
    runWorkflow: async (job) => {
      const controller = new AbortController();
      scheduledRunControllers.set(job.id, controller);
      try {
        return await recorder.suppress(() => workflow.run({
          tab_id: job.tab_id,
          steps: job.steps,
          continueOnError: job.continueOnError,
          delayMs: job.stepDelayMs,
          signal: controller.signal,
          nestedContext: { kind: 'scheduler', signal: controller.signal },
        }));
      } finally {
        if (scheduledRunControllers.get(job.id) === controller) scheduledRunControllers.delete(job.id);
      }
    },
    validateSteps: validateNestedSteps('scheduler'),
    jobsStore: state.jobs,
  });
  const schedulerCancel = scheduler.cancel.bind(scheduler);
  scheduler.cancel = async (jobId) => {
    const result = await schedulerCancel(jobId);
    abortScheduledRun(jobId);
    return result;
  };
  const schedulerRemove = scheduler.remove.bind(scheduler);
  scheduler.remove = async (jobId) => {
    const result = await schedulerRemove(jobId);
    abortScheduledRun(jobId);
    return result;
  };
  const schedulerPurge = scheduler.purge.bind(scheduler);
  scheduler.purge = async () => {
    const result = await schedulerPurge();
    abortAllScheduledRuns();
    return result;
  };
  const schedulerDispose = scheduler.dispose.bind(scheduler);
  scheduler.dispose = async (reason) => {
    const result = await schedulerDispose(reason);
    abortAllScheduledRuns();
    return result;
  };

  // REL-10: registry construction stays synchronous for schema consumers, but
  // every public handler waits for asynchronous state restoration before work.
  tools.ready = Promise.all([
    Promise.resolve().then(() => assertAuditAvailable()),
    state.ready,
    watchers.ready,
    recorder.ready,
    scheduler.ready,
    // The artifact registry's initial validated load never rejects (failures
    // are latched and reported via health()), so it cannot poison readiness.
    artifactRegistry.ready,
  ]).then(() => undefined);

  const disposeConsumers = (reason, signal = null) => {
    consumersDisposePromise ??= (async () => {
      const results = await Promise.allSettled([
        scheduler.dispose(reason),
        recorder.dispose(reason),
        watchers.dispose(reason),
        // runtime-trace exposes dispose({reason, signal}) in the current API.
        // Keep the conditional for injected/older tracers; no runtime-trace
        // edit is needed for this composition wiring.
        typeof tracer.dispose === 'function' ? tracer.dispose({ reason, signal }) : Promise.resolve(),
      ]);
      const failure = results.find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
    })();
    return consumersDisposePromise;
  };

  const recoverState = async ({ collection, confirm } = {}, context = {}) => {
    if (!['jobs', 'recordings', 'watchers', 'artifacts'].includes(collection)) {
      throw toolError(ERROR_CODES.VALIDATION, 'browser_setup recover_state requires collection: jobs, recordings, watchers, or artifacts.');
    }
    if (confirm !== true) {
      throw toolError(ERROR_CODES.CONFIRM_REQUIRED, 'browser_setup recover_state requires confirm: true and accepts permanent data loss for the selected collection.');
    }
    if (recoveryLatch) {
      throw toolError(ERROR_CODES.STATE_STORE_ERROR, 'State recovery was already requested; restart Hermes/MCP before requesting another recovery.', { category: 'state' });
    }
    // Latch before the first await so concurrent calls cannot start a second
    // recovery. Disposal and recovery failures both require a fresh process.
    recoveryLatch = { collection };
    await disposeConsumers('state_recovery', context?.signal ?? null);
    if (collection === 'artifacts') {
      // Recover the artifact registry THROUGH the registry so its quarantine /
      // bounds latches are cleared along with the collection; the state store
      // still preserves the original encrypted bytes as a private 0600 backup.
      const recovered = await artifactRegistry.recover({ acceptDataLoss: true });
      if (!recovered?.ok) {
        throw toolError(ERROR_CODES.STATE_STORE_ERROR, 'The artifact registry could not be recovered; restart Hermes/MCP and retry.', { category: 'state' });
      }
    } else {
      await state.recover(collection, { acceptDataLoss: true });
    }
    return { recovered: true, collection, restart_required: true };
  };

  // USER-RATIFIED prudent artifact registry: explicit confirmed prune of EMPTY
  // records only (every file already confirmed removed/ENOENT) to recover
  // capacity when the GLOBAL bounds latch is engaged. Live provenance (any
  // record still holding a file entry) is NEVER pruned, and the latch REMAINS
  // engaged if the surviving live records still exceed a bound. Returns only
  // aggregate counts/booleans and the pruned record ids — never paths.
  const pruneArtifactRegistry = async ({ confirm } = {}, context = {}) => {
    if (confirm !== true) {
      throw toolError(ERROR_CODES.CONFIRM_REQUIRED, 'browser_setup prune_artifact_registry requires confirm: true.');
    }
    if (recoveryLatch) {
      throw toolError(ERROR_CODES.STATE_STORE_ERROR, 'State recovery was already requested; restart Hermes/MCP before pruning the artifact registry.', { category: 'state' });
    }
    if (!artifactRegistry || typeof artifactRegistry.pruneEmptyRecords !== 'function') {
      throw toolError(ERROR_CODES.STATE_STORE_ERROR, 'The artifact registry is unavailable; no records were pruned.', { category: 'state' });
    }
    const result = await artifactRegistry.pruneEmptyRecords({ confirm: true });
    if (!result?.ok) {
      // Quarantine/store latch: valid records cannot be read to prune. Full
      // recover_state (acceptDataLoss) is required first. Report codes only.
      throw toolError(ERROR_CODES.STATE_STORE_ERROR, 'The artifact registry is latched and its records could not be read; no records were pruned. Recover the collection first.', { category: 'state', causeCode: safeErrorCode(result?.code) ?? undefined });
    }
    return {
      ok: true,
      pruned: Array.isArray(result.pruned) ? result.pruned : [],
      remaining: Number.isInteger(result.remaining) ? result.remaining : 0,
      capacityOk: result.capacityOk === true,
      boundsLatchEngaged: result.boundsLatchEngaged === true,
    };
  };

  // PRIV-02: selective server-side re-redaction for the metadata-returning
  // tools listed in METADATA_REDACTION_TOOLS. Passthrough results (tabs,
  // emulation, windows, downloads, sessions, trace summaries) are re-redacted
  // even when the extension already redacted them; the canonical helpers are
  // idempotent and safe results keep their identity and shape. Byte-returning
  // tools (screenshots, PDFs, captures) are deliberately not wrapped.
  for (const name of METADATA_REDACTION_TOOLS) {
    const tool = tools.get(name);
    if (!tool) continue;
    const original = tool.handler;
    tools.set(name, {
      ...tool,
      handler: async (args, context) => redactToolResult(name, await original(args, context), args),
    });
  }

  // SEC-09 server-side attach preflight for the simple passthrough tools whose
  // bridge method is fixed. The operation matrix is applied per call (browser-
  // level/consent/detach rows are NOT blocked), and failures raise the
  // structured TAB_ATTACH_REQUIRED before any broker side effect. Nested
  // workflow/recording/scheduler steps dispatch through these same handlers,
  // so they are covered identically. Dry-run stays a broker-free planning
  // no-op and skips the preflight. Tools that resolve tabs inside their own
  // handlers (trace/performance/axe/storage/cookies) are enforced there
  // instead of here. Wrapper order matters: this runs INSIDE the dry-run and
  // recorder wrappers (applied later below), so dry-run short-circuits first
  // and a quarantined recorder rejects before any inventory call.
  const SEC09_OPERATION_TOOLS = new Map([
    ['browser_activate_tab', { method: 'browser.tabs.focus' }],
    ['browser_tabs_focus', { method: 'browser.tabs.focus' }],
    ['browser_tabs_close', { method: 'browser.tabs.close' }],
    ['browser_tabs_pin', { method: 'browser.tabs.pin' }],
    ['browser_tabs_unpin', { method: 'browser.tabs.unpin' }],
    ['browser_tabs_duplicate', { method: 'browser.tabs.duplicate' }],
    ['browser_tabs_move', { method: 'browser.tabs.move' }],
    ['browser_tabs_close_many', { method: 'browser.tabs.close_many', ids: (args) => args.tab_ids }],
    ['browser_tabs_group', {
      method: 'browser.tabs.group',
      // Mirror the handler's agent_only filter so only the ids actually sent
      // to the extension are attach-checked.
      ids: (args) => (args.agent_only === false ? args.tab_ids : (args.tab_ids ?? []).filter((id) => broker.agentTabIds?.has(id))),
    }],
    ['browser_tabs_ungroup', { method: 'browser.tabs.ungroup', ids: (args) => args.tab_ids }],
    ['browser_tabs_discard', { method: 'browser.tabs.discard', ids: (args) => args.tab_ids ?? (Number.isInteger(args.tab_id) ? [args.tab_id] : []) }],
    ['browser_tabs_restore', { method: 'browser.tabs.restore', ids: (args) => args.tab_ids ?? (Number.isInteger(args.tab_id) ? [args.tab_id] : []) }],
    ['browser_snapshot', { method: 'browser.snapshot' }],
    ['browser_navigate', { method: 'browser.navigate' }],
    ['browser_back', { method: 'browser.back' }],
    ['browser_forward', { method: 'browser.forward' }],
    ['browser_reload', { method: 'browser.reload' }],
    ['browser_stop', { method: 'browser.stop' }],
    ['browser_frames', { method: 'browser.frames' }],
    ['browser_find', { method: 'browser.find' }],
    ['browser_evaluate', { method: 'browser.evaluate' }],
    ['browser_accessibility_snapshot', { method: 'browser.accessibility_snapshot' }],
    ['browser_click', { method: 'browser.click' }],
    ['browser_hover', { method: 'browser.hover' }],
    ['browser_drag', { method: 'browser.drag' }],
    ['browser_fill', { method: 'browser.fill' }],
    ['browser_fill_form', { method: 'browser.fill_form' }],
    // browser_upload / browser_capture_case / browser_visual_diff enforce the
    // attach check INSIDE their handlers, AFTER input/path/confirm validation
    // and BEFORE the first broker side effect (their contracts require zero
    // broker calls for rejected inputs), so they are deliberately not wrapped
    // here.
    ['browser_select', { method: 'browser.select' }],
    ['browser_check', { method: 'browser.check' }],
    ['browser_type', { method: 'browser.type' }],
    ['browser_press', { method: 'browser.press' }],
    ['browser_scroll', { method: 'browser.scroll' }],
    ['browser_scroll_to', { method: 'browser.scroll_to' }],
    ['browser_wait', { method: 'browser.wait' }],
    ['browser_screenshot', { method: 'browser.screenshot' }],
    ['browser_dialog', { method: 'browser.dialog' }],
    ['browser_requests', { method: 'browser.requests' }],
    ['browser_network_list', { method: 'browser.network.list' }],
    ['browser_network_get', { method: 'browser.network.get' }],
    ['browser_clear_requests', { method: 'browser.clear_requests' }],
    ['browser_console', { method: 'browser.console' }],
    ['browser_batch', { method: 'browser.batch' }],
    ['browser_emulate', { method: 'browser.emulate' }],
    ['browser_clear_emulation', { method: 'browser.clear_emulation' }],
    ['browser_network_conditions', { method: 'browser.network_conditions' }],
    ['browser_clear_network_conditions', { method: 'browser.clear_network_conditions' }],
    ['browser_cookies_list', { method: 'browser.cookies_list' }],
    ['browser_network_intercept', { method: 'browser.network_intercept' }],
    ['browser_tab_groups', { method: 'browser.tab_groups' }],
    ['browser_watch_start', { method: 'browser.watch.events_start' }],
    ['browser_pdf', { method: 'browser.pdf' }],
  ]);
  for (const [name, entry] of SEC09_OPERATION_TOOLS) {
    const tool = tools.get(name);
    if (!tool) continue;
    const original = tool.handler;
    tools.set(name, {
      ...tool,
      handler: async (args, context) => {
        if (args?.dry_run === true) return original(args, context);
        const params = args ?? {};
        if (entry.when && !entry.when(params)) return original(args, context);
        // Confirmation is checked by the tab-groups handler before any
        // inventory request; do not let attach preflight leapfrog consent.
        if (name === 'browser_tab_groups' && (params.action ?? 'list') === 'save' && params.confirm !== true) {
          return original(args, context);
        }
        // Apply the operation matrix: browser-level/consent/detach rows pass.
        if (operationEnforcement(entry.method, params) !== ENFORCEMENT_ATTACHED) return original(args, context);
        if (entry.ids) {
          const ids = entry.ids(params) ?? [];
          if (ids.length > 0) await assertTabsAttachedOperation(entry.method, ids);
        } else {
          await resolveAttachedOperationTab(entry.method, params);
        }
        return original(args, context);
      },
    });
  }

  // Build a coded preflight error from a degraded recorder/manager health
  // object using the harmonized additive health fields (recovery_required,
  // restart_required, restore_error.code) shared with the state managers.
  //   - Proven corruption / quarantine (recovery_required:true) matches the
  //     manager/state-store recoveryRequiredError pattern exactly: top-level
  //     code STATE_RECOVERY_REQUIRED with recoveryRequired:true, and the root
  //     cause preserved as a validated additive causeCode. This keeps the
  //     preflight error consistent with the manager's own mutation error (no
  //     preflight/manager code discrepancy).
  //   - Persistent transient I/O (recovery_required:false, restart_required:
  //     true) throws the accurate code as the top-level code (it IS the root
  //     cause) with recoveryRequired:false + transient:true and a fixed
  //     restart/retry message — never instructions to destructively recover.
  // Healthy shapes (ok:true) never reach this helper. All messages are fixed
  // and non-sensitive; codes are validated against the safe machine-readable
  // shape before being echoed so no path/key material can leak.
  const recorderPreflightError = (health) => {
    const restoreCode = safeErrorCode(health?.restore_error?.code);
    if (health?.recovery_required === true) {
      const error = new Error(
        `Recorder state requires explicit recovery${restoreCode ? ` after ${restoreCode}` : ''} before recordable actions can run; restart Hermes/MCP after recovery.`,
      );
      error.code = ERROR_CODES.STATE_RECOVERY_REQUIRED;
      error.category = 'state';
      error.recoveryRequired = true;
      if (restoreCode) error.causeCode = restoreCode;
      return error;
    }
    if (health?.restart_required === true) {
      const code = restoreCode ?? ERROR_CODES.STATE_READ_FAILED;
      const error = new Error(`Recorder state is blocked by a transient store I/O error (${code}); no persisted state was changed. Retry the operation or restart the server to retry the restore.`);
      error.code = code;
      error.category = 'state';
      error.recoveryRequired = false;
      error.transient = true;
      return error;
    }
    // Degraded but neither harmonized flag is set: fail closed with a safe code
    // and a retry/restart message (no destructive-recovery instructions).
    const code = restoreCode ?? ERROR_CODES.STATE_STORE_ERROR;
    const error = new Error(`Recorder is degraded (${code}) and not accepting recordable actions; retry the operation or restart the server.`);
    error.code = code;
    error.category = 'state';
    error.recoveryRequired = false;
    if (restoreCode) error.causeCode = restoreCode;
    return error;
  };

  const recordableActions = new Set([
    'browser_click', 'browser_hover', 'browser_drag', 'browser_fill', 'browser_type', 'browser_fill_form',
    'browser_select', 'browser_check', 'browser_press', 'browser_scroll', 'browser_scroll_to',
    'browser_navigate', 'browser_back', 'browser_forward', 'browser_reload', 'browser_wait',
    'browser_downloads_clear',
  ]);
  for (const [name, tool] of [...tools.entries()]) {
    if (!recordableActions.has(name)) continue;
    const original = tool.handler;
    tools.set(name, {
      ...tool,
      // Document the recording contract so clients know a completed action is
      // never turned into an error by a recorder failure (no duplicate retries).
      description: `${tool.description} Recording contract: when a recording is active this action is recorded after it completes. An already latched/disposed recorder or a pending state recovery rejects the call BEFORE any browser side effect, so a client retry can never duplicate it; a recorder that fails only while persisting an already-completed action still returns that action's result and surfaces degraded health via browser_status instead of throwing a side-effect-then-error.`,
      handler: async (args, context) => {
        // REL-10 preflight: an already latched/disposed recorder (or a pending
        // state recovery) must reject BEFORE the broker action runs, so a
        // client retry can never duplicate a side effect.
        if (recoveryLatch) {
          throw toolError(ERROR_CODES.STATE_STORE_ERROR, 'State recovery was already requested; restart Hermes/MCP before running recordable actions.', { category: 'state' });
        }
        // Only scheduler and recording replay/suppress steps skip the health
        // preflight: their outer manager (recorder.suppress()/replay()) already
        // checks disposed/latched state before any step runs. Direct calls and
        // direct browser_workflow steps (kind:'workflow', which is NOT
        // suppressed) must preflight and reject before broker when degraded.
        const kind = context?.kind;
        const managerGuarded = kind === 'scheduler' || kind === 'recording';
        if (!managerGuarded) {
          const preflightHealth = await recorder.health();
          if (preflightHealth && preflightHealth.ok === false) {
            throw recorderPreflightError(preflightHealth);
          }
        }
        const result = await original(args, context);
        if (result !== undefined) {
          const params = { ...(args ?? {}) };
          delete params.tab_id;
          try {
            await recorder.record({ tab_id: args?.tab_id, action: name, params });
          } catch {
            // The browser action already completed. A NEW recorder failure must
            // not become a side-effect-then-error (that invites duplicate
            // retries): return the completed result, log only a fixed
            // non-sensitive message, and let browser_status expose the
            // degraded/disposed recorder health.
            console.error('hermes-browser: recorder degraded while persisting a completed action; see browser_status for recorder health.');
          }
        }
        return result;
      },
    });
  }

  const withSec13Schema = (schema) => {
    const fields = {
      confirm: z.literal(true).optional().describe('Required for every non-excepted write action; omit for dry_run planning.'),
      dry_run: z.boolean().optional().default(false).describe('Plan without broker, filesystem, process, token, or state side effects.'),
    };
    if (schema && typeof schema.safeExtend === 'function') return schema.safeExtend(fields);
    if (schema && typeof schema.extend === 'function') return schema.extend(fields);
    if (schema && typeof schema === 'object' && !Array.isArray(schema)) return { ...schema, ...fields };
    return fields;
  };

  const sec13PolicyFor = async (name, args = {}) => {
    if (name === 'browser_visual_diff') {
      let baselineExists = true;
      if (args?.update_baseline !== true && args?.annotations !== true) {
        const resolved = await resolveOutputPath(args?.baseline_path, {
          roots: configuredOutputRoots({ env: settings.env }),
          allowDirectory: false,
          overwrite: true,
          label: 'visual baseline',
        });
        baselineExists = resolved.exists;
      }
      return sec13ToolPolicy(name, args, { baselineExists });
    }
    return sec13ToolPolicy(name, args);
  };

  const assertSec13RealConfirmed = (policy, args = {}) => {
    if (policy?.confirmationRequired === true && args?.confirm !== true) {
      throw toolError(ERROR_CODES.CONFIRM_REQUIRED, `${policy.tool}${policy.action ? ` action ${policy.action}` : ''} requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.`, {
        category: 'tool',
        tool: policy.tool,
        details: { confirm_required: true, ...(policy.action ? { action: policy.action } : {}) },
      });
    }
    return policy;
  };

  const SEC13_WORST_CASE_DESTRUCTIVE = new Set([
    'browser_setup', 'browser_visual_diff', 'browser_network_intercept', 'browser_cookies_set',
    'browser_set_permission', 'browser_bookmarks_export', 'browser_history_export',
    'browser_downloads_cancel', 'browser_launch', 'browser_record', 'browser_tab_groups',
    'browser_extension', 'browser_rea', 'browser_audit_log',
  ]);
  for (const [name, tool] of [...tools.entries()]) {
    if (!sec13ToolPolicy(name, {}).managed) continue;
    tools.set(name, {
      ...tool,
      inputSchema: withSec13Schema(tool.inputSchema),
      annotations: {
        ...tool.annotations,
        readOnlyHint: false,
        ...(SEC13_WORST_CASE_DESTRUCTIVE.has(name) ? { destructiveHint: true } : {}),
      },
    });
  }
  const DRY_RUN_EFFECTS = {
    'browser_tabs_close': 'Closes the selected tab and discards its page state.',
    'browser_tabs_close_many': 'Closes the selected tabs and discards their page state.',
    'browser_windows_close': 'Closes the window and all its tabs.',
    'browser_cookies_clear': 'Clears cookies for the selected scope (all profile cookies or the origin/domain).',
    'browser_downloads_clear': 'Clears all download history.',
    'browser_history_delete': 'Deletes history visits for the URL or time range.',
    'browser_bookmarks_remove': 'Removes the bookmark/folder, including children when recursive.',
    'browser_clear_permissions': 'Resets permissions or sets one permission to prompt.',
    'browser_clear_requests': 'Clears the in-memory network metadata history for the tab.',
    'browser_launch': 'Stops the managed browser instance.',
    'browser_record': 'Deletes the recording from the encrypted server state store.',
    'browser_schedule': 'Cancels/deletes the job or purges all scheduled jobs.',
    'browser_storage': 'Clears storage or writes/deletes the KV entry for the origin/tab.',
  };

  const dryRunTarget = (args) => {
    const target = {};
    for (const key of ['tab_id', 'window_id', 'job_id', 'recording_id', 'watcher_id', 'origin', 'domain', 'store', 'key', 'all', 'tab_ids', 'bookmark_id', 'download_id', 'id', 'recursive', 'sw_action', 'service_worker_id', 'target_id', 'scope_url', 'evict', 'cache_name', 'saved_id', 'group_id', 'rule_id', 'session_id', 'permission', 'setting', 'persist', 'mode']) {
      if (args[key] !== undefined) target[key] = args[key];
    }
    if (args.url) target.url = redactUrl(String(args.url));
    if (args.storage !== undefined) target.storage = args.storage;
    if (args.startTime !== undefined || args.endTime !== undefined) {
      target.time_range = { startTime: args.startTime, endTime: args.endTime };
    }
    if (args.action === 'purge') target.scope = 'all';
    else if (args.job_id) target.scope = 'job';
    return target;
  };

  const dryRunResult = async (name, args) => {
    const policy = requestSignals.getStore()?.sec13?.policy ?? await sec13PolicyFor(name, args);
    const action = policy.action ?? args.action ?? null;
    const effect = !policy.confirmationRequired
      ? `Plans read-only ${name} action ${action ?? 'inspection'} without performing it.`
      : name === 'browser_storage'
        ? args.action === 'caches' && args.evict
          ? 'Deletes the named Cache Storage cache or all caches for the origin.'
          : args.action === 'service_workers'
            ? 'Updates/unregisters/skips waiting for the service worker.'
            : DRY_RUN_EFFECTS[name] ?? 'Destructive browser/extension/storage operation not executed.'
        : name === 'browser_launch'
          ? action === 'stop' ? 'Stops the managed browser instance.' : `Plans a ${action ?? 'status'} launch action without changing the browser.`
          : name === 'browser_schedule' && action === 'create'
            ? 'Creates a scheduled job without starting it.'
            : DRY_RUN_EFFECTS[name] ?? 'Destructive browser/extension/storage operation not executed.';
    let normalizedSteps = null;
    if (name === 'browser_schedule' && action === 'create') {
      let steps = args.steps;
      let tabId = args.tab_id;
      if (!steps && args.recording_id) {
        const recording = await recorder.get(args.recording_id);
        if (!recording) throw toolError(ERROR_CODES.NOT_FOUND, 'Recording not found.');
        steps = recording.steps;
        tabId ??= recording.tab_id;
      }
      if (!Number.isInteger(tabId) || tabId < 1) {
        throw toolError(ERROR_CODES.VALIDATION, 'browser_schedule create dry_run requires tab_id (or a recording_id tied to a tab).');
      }
      if (!Array.isArray(steps) || steps.length === 0) {
        throw toolError(ERROR_CODES.VALIDATION, 'browser_schedule create dry_run requires steps or a non-empty recording_id.');
      }
      for (const step of steps) {
        validateNestedTool({
          tab_id: tabId,
          action: step?.action,
          params: step?.params ?? {},
          context: { kind: 'scheduler' },
          requireConfirmation: false,
        });
      }
      normalizedSteps = steps.map((step) => ({
        action: String(step.action),
        params: redactValue(step.params ?? {}),
        confirm_required: sec13ToolPolicy(step.action, step.params ?? {}).confirmationRequired,
      }));
    }
    return {
      ok: true,
      dry_run: true,
      tool: name,
      action,
      target: dryRunTarget(args),
      confirm: args.confirm ?? null,
      confirm_required: policy.confirmationRequired,
      effects: effect,
      ...(normalizedSteps ? { normalized_steps: normalizedSteps } : {}),
      planned: true,
      note: 'No browser, extension, filesystem, process, token, or state change was made.',
    };
  };

  const planRecordingReplayDryRun = async (args, context) => {
    if (!args.recording_id) throw new Error('browser_record replay requires recording_id.');
    // Match the original handler's read-first error ordering, but do not call
    // recorder.replay(): that manager path increments its active-replay counter
    // even when the nested workflow is only being planned.
    const recording = await recorder.get(args.recording_id);
    if (!recording) throw toolError(ERROR_CODES.NOT_FOUND, 'Recording not found.');
    if (recoveryLatch || tools.disposePromise) throw new Error('Recorder is disposed and no longer accepts mutations.');
    if (typeof recorder.health === 'function') {
      const health = await recorder.health();
      if (health && health.ok === false) throw recorderPreflightError(health);
    }
    if (recording.steps.length === 0) throw new Error('Recording has no steps to replay.');
    validateNestedSteps('recording')({ tab_id: recording.tab_id, steps: recording.steps });
    const result = await workflow.run({
      tab_id: recording.tab_id,
      steps: recording.steps.map((step) => ({ action: step.action, params: step.params, retries: 0 })),
      continueOnError: args.continue_on_error ?? false,
      delayMs: args.delay_ms ?? 0,
      dryRun: true,
      signal: context?.signal ?? null,
      nestedContext: { ...context, kind: 'recording' },
      onProgress: context?.reportProgress ? (event) => context.reportProgress(event.progress, event.total, event.message) : undefined,
    });
    return { recording_id: args.recording_id, ...result };
  };

  for (const [name, tool] of [...tools.entries()]) {
    if (!sec13ToolPolicy(name, {}).managed) continue;
    const original = tool.handler;
    tools.set(name, {
      ...tool,
      handler: async (args, context) => {
        if (args?.dry_run !== true) return original(args, context);
        const policy = requestSignals.getStore()?.sec13?.policy ?? await sec13PolicyFor(name, args);
        const specialized = name === 'browser_bookmarks_import'
          || name === 'browser_history_import'
          || (name === 'browser_record' && args?.action === 'replay')
          || ((name === 'browser_storage' || name === 'browser_record') && !policy.confirmationRequired);
        if (!specialized) return await dryRunResult(name, args);
        const result = name === 'browser_record' && args?.action === 'replay'
          ? await planRecordingReplayDryRun(args, context)
          : await original(args, context);
        if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
        return {
          ...result,
          confirm: args?.confirm ?? null,
          confirm_required: policy.confirmationRequired,
        };
      },
    });
  }

  const sessionId = settings.env.HERMES_BROWSER_SESSION_ID ?? 'hermes-browser';
  const PDF_AUDIT_TOOLS = new Set(['browser_pdf', 'browser_pdf_merge', 'browser_pdf_split', 'browser_pdf_bookmarks', 'browser_pdf_attachments']);
  const auditArgsFor = (name, args) => {
    if (name === 'browser_upload') {
      return {
        ...(args ?? {}),
        files: Array.isArray(args?.files) ? args.files.map(() => '[REDACTED_LOCAL_PATH]') : args?.files,
      };
    }
    if (PDF_AUDIT_TOOLS.has(name)) {
      return {
        ...(args ?? {}),
        ...(args?.pdf !== undefined ? { pdf: '[REDACTED_LOCAL_PATH]' } : {}),
        ...(args?.output !== undefined ? { output: '[REDACTED_LOCAL_PATH]' } : {}),
        ...(args?.output_dir !== undefined ? { output_dir: '[REDACTED_LOCAL_PATH]' } : {}),
        ...(Array.isArray(args?.files) ? { files: args.files.map(() => '[REDACTED_LOCAL_PATH]') } : {}),
        ...(Array.isArray(args?.attachments) ? {
          attachments: args.attachments.map((attachment) => ({ ...attachment, path: '[REDACTED_LOCAL_PATH]' })),
        } : {}),
      };
    }
    return args;
  };
  const auditResultFor = (name, result) => {
    if (!PDF_AUDIT_TOOLS.has(name) || !result || typeof result !== 'object') return result;
    return {
      ...result,
      ...(result.path !== undefined ? { path: '[REDACTED_LOCAL_PATH]' } : {}),
      ...(result.directory !== undefined ? { directory: '[REDACTED_LOCAL_PATH]' } : {}),
      ...(Array.isArray(result.files) ? {
        files: result.files.map((file) => file && typeof file === 'object' ? { ...file, path: '[REDACTED_LOCAL_PATH]' } : file),
      } : {}),
    };
  };
  const recordAudit = async (entry) => {
    if (!auditRequired) return;
    assertAuditAvailable();
    let result;
    try {
      result = await audit.record(entry);
    } catch {
      throw auditUnavailable();
    }
    if (result?.ok !== true) throw auditUnavailable();
  };
  for (const [name, tool] of [...tools.entries()]) {
    if (name === 'browser_audit_log') continue;
    const original = tool.handler;
    tools.set(name, {
      ...tool,
      handler: async (args, context) => {
        // SEC-13 dry-run is side-effect-free, including no audit append and no
        // readiness-triggered work. The outermost boundary still sanitizes any
        // planning error without writing an audit event.
        if (args?.dry_run === true) return original(args, context);
        await tools.ready;
        assertAuditAvailable();
        const started = Date.now();
        let result;
        try {
          result = await original(args, context);
        } catch (error) {
          // PRIV-02: filesystem/broker errors can embed absolute paths,
          // sensitive filenames, or secret-bearing URLs. Sanitize before the
          // message reaches the audit log or the MCP client; structured codes
          // are preserved and safe errors keep their identity.
          const safeError = sanitizeToolError(error);
          if (['CONFIRM_REQUIRED', 'DRY_RUN_WRITE_BLOCKED', 'EPHEMERAL_OUTPUT_DIR_FORBIDDEN'].includes(safeError?.code)) {
            // Policy denial is not an operational audit event: writing one
            // would violate the zero-filesystem-side-effect denial contract.
            throw safeError;
          }
          await recordAudit({
            tool: name,
            args: auditArgsFor(name, args),
            result: {
              ok: false,
              error: safeError?.message ?? String(safeError),
              ...(safeError?.code ? { code: String(safeError.code) } : {}),
            },
            durationMs: Date.now() - started,
            tabId: args?.tab_id,
            sessionId,
          });
          throw safeError;
        }
        // Audit failures propagate directly to the outer sanitizing boundary;
        // they are not caught as handler failures and recursively audited.
        await recordAudit({
          tool: name,
          args: auditArgsFor(name, args),
          result: auditResultFor(name, result),
          durationMs: Date.now() - started,
          tabId: args?.tab_id,
          sessionId,
        });
        return result;
      },
    });
  }

  // Outermost SEC-13 + cancellation boundary. Every earlier wrapper (audit,
  // dry-run, recorder, SEC-09 attach, redaction, and the original handler) runs
  // inside this context. Policy denial therefore precedes audit writes, tab
  // inventory/attach, broker/CDP, filesystem, process, token, and manager work.
  for (const [name, tool] of [...tools.entries()]) {
    const original = tool.handler;
    tools.set(name, {
      ...tool,
      handler: async (args, context) => {
        try {
          const callArgs = args ?? {};
          if (name === 'browser_watch_start') assertSec13WatcherStart(callArgs);
          if (callArgs.dry_run !== undefined && typeof callArgs.dry_run !== 'boolean') {
            throw toolError(ERROR_CODES.VALIDATION, `${name} dry_run must be a boolean.`);
          }
          const dryRun = callArgs.dry_run === true;
          const policy = await sec13PolicyFor(name, callArgs);
          if (!dryRun) assertSec13RealConfirmed(policy, callArgs);

          // Automation exceptions do not lend their outer approval to nested
          // targets. Preflight the complete real plan before SEC-09 inventory,
          // audit, or the first transient step can cause any side effect.
          if (!dryRun && name === 'browser_batch' && Array.isArray(callArgs.steps)) {
            for (const step of callArgs.steps) {
              const nested = sec13BatchStepPolicy(step, callArgs.tab_id);
              if (nested.known) assertSec13RealConfirmed(nested, step);
            }
          }
          if (!dryRun && name === 'browser_workflow' && Array.isArray(callArgs.steps)) {
            for (const step of callArgs.steps) {
              validateNestedTool({
                tab_id: step?.tab_id === undefined ? callArgs.tab_id : step.tab_id,
                action: step?.action,
                params: step?.params ?? {},
                context: { ...context, kind: 'workflow' },
                requireConfirmation: true,
              });
            }
          }
          if (!dryRun && name === 'browser_schedule' && (callArgs.action ?? 'status') === 'create') {
            // scheduler.create allocates its id before calling validateSteps.
            // Preflight the complete target plan here so nested denial cannot
            // consume an id, arm a timer, or write state. Invalid/missing outer
            // shapes remain with the original handler's established errors.
            let steps = callArgs.steps;
            let tabId = callArgs.tab_id;
            if (!Array.isArray(steps) && callArgs.recording_id) {
              const recording = await recorder.get(callArgs.recording_id);
              if (recording) {
                steps ??= recording.steps;
                tabId ??= recording.tab_id;
              }
            }
            if (Array.isArray(steps) && Number.isInteger(tabId) && tabId > 0) {
              for (const step of steps) {
                validateNestedTool({
                  tab_id: tabId,
                  action: step?.action,
                  params: step?.params ?? {},
                  context: { ...context, kind: 'scheduler' },
                  requireConfirmation: true,
                });
              }
            }
          }

          return await requestSignals.run(
            {
              signal: context?.signal ?? null,
              sec13: {
                tool: name,
                policy,
                confirmed: callArgs.confirm === true,
                dryRun,
              },
            },
            async () => {
              const result = await original(args, context);
              if (dryRun && name === 'browser_workflow' && result && typeof result === 'object' && result.confirm_required === undefined) {
                return { ...result, confirm_required: false };
              }
              return result;
            },
          );
        } catch (error) {
          // The outermost boundary is intentionally outside the audit wrapper;
          // preserve the existing secret-free error contract without writing
          // an audit event for policy denial.
          throw sanitizeToolError(error);
        }
      },
    });
  }

  // REL-13 retention wiring (startup composition) — DESIGN REVIEW TURN 2
  // REL-13 retention wiring (startup composition) — DESIGN REVIEW TURN 2
  // exact-file design, now COMBINED across the two exact-file passes:
  //   1. the watcher manager pass (unchanged): deletes NOTHING while watcher
  //      health/recovery is latched; removes only EXACT registered relative
  //      files by non-recursive unlink with root+UID+symlink+identity checks;
  //   2. the capture artifact-registry pass (applyArtifactRegistryRetention):
  //      candidates come ONLY from validated, committed registry records via
  //      retentionGate(); a registry quarantine/bounds latch disables THIS pass
  //      (fail closed) without affecting the watcher pass, and vice versa.
  // Each pass is disabled by its OWN health/recovery latch. Retention runs ONLY
  // after tools.ready (state store + single-writer lock), so a second instance
  // that fails STATE_LOCKED deletes nothing. The top-level removed/alreadyGone/
  // kept/skipped AGGREGATE both passes so the server starter's count-only,
  // path-free log reflects all deletions; per-category detail is preserved
  // under `watcher` and `artifacts`. Deletion is an ordinary unlink, not secure
  // erasure (see ERASURE_METADATA).
  tools.runRetention = async ({ now, maxAgeMs, uid, unlink, lstat, realpath } = {}) => {
    await tools.ready;
    // Watcher pass — disabled while watcher health/recovery is latched.
    const watcherHealth = await watchers.health();
    let watcherReport;
    if (!watcherHealth.ok) {
      watcherReport = {
        category: 'watcher',
        results: [],
        removed: [],
        alreadyGone: [],
        kept: [],
        skipped: [{ path: '', reason: 'health-latched' }],
        metadata: { ...ERASURE_METADATA },
      };
    } else {
      watcherReport = await watchers.runRetention({ now, maxAgeMs, uid, unlink, lstat, realpath });
    }
    // Capture artifact-registry pass — disabled while the registry is latched
    // (retentionGate() inside applyArtifactRegistryRetention fails closed).
    let artifactReport;
    try {
      artifactReport = await applyArtifactRegistryRetention({
        registry: artifactRegistry, now, maxAgeMs, uid, unlink, lstat, realpath,
      });
    } catch {
      // Fail closed: a registry wiring error disables ONLY the artifact pass.
      artifactReport = {
        category: 'captures',
        ok: false,
        latched: true,
        reason: 'registry-error',
        results: [],
        removed: [],
        alreadyGone: [],
        kept: [],
        prunedRecords: [],
        skipped: [{ path: '', reason: 'registry-error' }],
        metadata: { ...ERASURE_METADATA },
      };
    }
    const artifactHealth = sanitizedArtifactHealth(
      typeof artifactRegistry.health === 'function' ? await artifactRegistry.health() : null,
    );
    return {
      category: 'combined',
      results: [...(watcherReport.results ?? []), ...(artifactReport.results ?? [])],
      removed: [...(watcherReport.removed ?? []), ...(artifactReport.removed ?? [])],
      alreadyGone: [...(watcherReport.alreadyGone ?? []), ...(artifactReport.alreadyGone ?? [])],
      kept: [...(watcherReport.kept ?? []), ...(artifactReport.kept ?? [])],
      skipped: [...(watcherReport.skipped ?? []), ...(artifactReport.skipped ?? [])],
      prunedRecords: artifactReport.prunedRecords ?? [],
      health: watcherHealth,
      artifactHealth,
      watcher: { ...watcherReport, health: watcherHealth },
      artifacts: artifactReport,
      metadata: { ...ERASURE_METADATA },
    };
  };

  tools.dispose = (reason = 'server_shutdown', context = {}) => {
    tools.disposePromise ??= (async () => {
      let readyFailure = null;
      try {
        await tools.ready;
      } catch (error) {
        // Initialization failure must not skip best-effort consumer cleanup or
        // release of the state lock.
        readyFailure = error;
      }
      let consumerFailure = null;
      try {
        await disposeConsumers(reason, context?.signal ?? null);
      } catch (error) {
        consumerFailure = error;
      }
      let closeFailure = null;
      try {
        // USER-RATIFIED prudent artifact registry: drain the registry's
        // serialized read-modify-write queue FIRST so no registration/prune
        // work is in flight when the store rejects new work and releases its
        // writer lease. settle() performs no I/O itself; failures here must not
        // skip the store close.
        if (artifactRegistry && typeof artifactRegistry.settle === 'function') {
          await artifactRegistry.settle().catch(() => {});
        }
        // Final watcher/recorder/scheduler persistence must finish before the
        // store rejects new work and releases its writer lease.
        await state.close();
      } catch (error) {
        closeFailure = error;
      }
      if (readyFailure) throw readyFailure;
      if (consumerFailure) throw consumerFailure;
      if (closeFailure) throw closeFailure;
    })();
    return tools.disposePromise;
  };

  return tools;
}
