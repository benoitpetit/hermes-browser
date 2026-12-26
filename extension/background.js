import {
  bridgeOfflineMessage,
  bridgeOfflineTitle,
  bridgeIsHealthy,
  bridgeWebSocketUrl,
  bridgeHealthUrl,
  normalizeBridgePort,
  DEFAULT_BRIDGE_PORT,
  isSensitiveField,
  isWritableField,
  normalizeBrowserUrl,
  normalizeKeyChord,
  redactBodyText,
  previewResponseBody,
  isResponseBodyPreviewTruncated,
  redactUrl,
  summarizeTab,
  reconcileSelectedTabId,
  chooseDefaultTabId,
  validateBatchSteps,
  validateFormFields,
  validateStringValues,
  ensureTabForeground,
  mouseButtonBits,
  waitForTabUrl,
} from './helpers.mjs';
import {
  assertSec13BatchConfirmed,
  assertSec13PolicyConfirmed,
  sec13BatchStepPolicy,
  sec13BridgePolicy,
  sec13DryRunPlan,
} from './sec13-policy.mjs';
import {
  operationEnforcement,
  resolveOperationTab,
  assertUniqueTabIds,
  requireValidTabIds,
  createAttachedTabGuard,
  ENFORCEMENT_BROWSER,
} from './tab-policy.mjs';
import { assertHttpOnlyUrl } from './url-policy.mjs';
import { redactTitleText, redactTabRecord, sanitizeErrorText } from './metadata-policy.mjs';
import { validateUploadRequest } from './upload-policy.mjs';
import { computeBridgeProof, sendBridgeMessage } from './bridge-transport.mjs';
import {
  clearRequestLog,
  createRequestLog,
  recentRequests,
  recordRequest as recordLogRequest,
} from './request-log.mjs';
import { collectPage } from './page-controls.mjs';
import {
  buildInterceptorSource,
  buildRestorationSource,
  sanitizeWsEvent,
  normalizeCdpWsEvent,
  createWsCorroborator,
  wsRecoveryKey,
  buildWsRecoveryEntry,
  parseWsRecoveryEntries,
} from './ws-interceptor.mjs';
import {
  resolveFrameControlTarget,
  scopeControlReferences,
  shouldClickForCheckedState,
} from './frame-targets.mjs';
import {
  visualCaptureHideExpression,
  visualCaptureRestoreExpression,
  visualCleanupExpression,
  visualEndExpression,
  visualFlashExpression,
  visualReadyExpression,
  visualSetupExpression,
  visualShowExpression,
} from './visual-overlay.mjs';
import { withVisualAction as runVisualAction } from './visual-actions.mjs';
import { createRuntimeTraceAlias } from './runtime-trace-alias.mjs';
import { createEmulationHandler } from './emulation.mjs';
import { createHistoryHandler } from './history.mjs';
import { createNetworkConditionsHandler } from './network-conditions.mjs';
import { createWindowHandler } from './windows.mjs';
import { createBookmarkHandler } from './bookmarks.mjs';
import { createSessionHandler } from './sessions.mjs';
import { createPdfHandler } from './pdf.mjs';
import { createDownloadHandler } from './downloads.mjs';
import { createCookieHandler } from './cookies.mjs';
import { createStorageKvHandler } from './storage-kv-handler.mjs';
import { createNetworkInterceptHandler } from './network-intercept.mjs';
import { boundResult } from './result-bounds.mjs';

let bridgePort = DEFAULT_BRIDGE_PORT;
let BRIDGE_URL = bridgeWebSocketUrl(bridgePort);
const BRIDGE_ALARM = 'hermes-browser-reconnect';
const RECONNECT_ALARM = 'hermes-browser-reconnect-once';
const MAX_CONTROLS = 500;
const MAX_FRAME_DEPTH = 10;
const attachedTabs = new Map();
const attachedTargets = new Map();
const requestLogs = new Map();
const eventStreamTabs = new Set();
const interceptRules = new Map();
const interceptEnabled = new Set();
const wsIntercepts = new Map();
const MAX_WS_EVENTS = 500;
const runtimeTraceAlias = createRuntimeTraceAlias({
  sendCommand: (tabId, method, params) => chrome.debugger.sendCommand({ tabId }, method, params),
  detach: (tabId) => chrome.debugger.detach({ tabId }),
});
const networkConditions = createNetworkConditionsHandler({
  sendCommand: (tabId, method, params) => chrome.debugger.sendCommand({ tabId }, method, params),
});
const emulation = createEmulationHandler({
  sendCommand: (tabId, method, params) => params === undefined
    ? chrome.debugger.sendCommand({ tabId }, method)
    : chrome.debugger.sendCommand({ tabId }, method, params),
  getTab: (tabId) => chrome.tabs.get(tabId),
  getAttachedTargetId: (tabId) => attachedTargets.get(tabId) ?? null,
  resolveTargetId: (tabId) => resolvePageTargetId(tabId),
  redactUrl,
  redactTitleText,
});
const historyTools = createHistoryHandler({ history: chrome.history });
const windowTools = createWindowHandler({ windows: chrome.windows });
const bookmarkTools = createBookmarkHandler({ bookmarks: chrome.bookmarks });
const sessionTools = createSessionHandler({ sessions: chrome.sessions });
const pdfTools = createPdfHandler({
  sendCommand: (tabId, method, params) => chrome.debugger.sendCommand({ tabId }, method, params),
});
const downloadTools = createDownloadHandler({ downloads: chrome.downloads });
const cookieTools = createCookieHandler({
  getTab: (tabId) => chrome.tabs.get(tabId),
  sendCommand: (tabId, method, params) => chrome.debugger.sendCommand({ tabId }, method, params),
  isolatedContext: (tabId) => isolatedContext(tabId),
  evaluateInContext: (tabId, expression, contextId) => evaluateInContext(tabId, expression, contextId),
});
const storageKvTools = createStorageKvHandler({
  getTab: (tabId) => chrome.tabs.get(tabId),
  sendCommand: (tabId, method, params) => chrome.debugger.sendCommand({ tabId }, method, params),
  isolatedContext: (tabId) => isolatedContext(tabId),
});
// The intercept state maps and lifecycle functions remain owned by this module
// (shared with the fetch-paused handler, WS recovery, and detach cleanup); they
// are passed by reference so the handler operates on the exact same state.
const networkInterceptTools = createNetworkInterceptHandler({
  resolveRoutedTabId: (method, params) => resolveRoutedTabId(method, params),
  requireAttached: (tabId) => requireAttached(tabId),
  wsIntercepts,
  interceptRules,
  interceptEnabled,
  maxWsEvents: MAX_WS_EVENTS,
  redactWsEvent: (event) => redactWsEvent(event),
  normalizeInterceptRule: (rule, index) => normalizeInterceptRule(rule, index),
  enableFetchInterception: (tabId) => enableFetchInterception(tabId),
  disableFetchInterception: (tabId) => disableFetchInterception(tabId),
  installWsInterceptor: (tabId, rules) => installWsInterceptor(tabId, rules),
  uninstallWsInterceptor: (tabId) => uninstallWsInterceptor(tabId),
});
const controlRefs = new Map();
const isolatedContexts = new Map();
// Defense-in-depth bound on the isolated-world context cache (keyed by tabId;
// entries are also invalidated on navigation and removed on detach).
const MAX_ISOLATED_CONTEXTS = 200;
const visualContexts = new Map();
const dialogState = new Map();
const consoleLogs = new Map();
let socket = null;
let reconnectTimer = null;
let keepAliveTimer = null;
let reconnectDelay = 1000;
let connecting = false;
let selectedTabId = null;
let bridgeOnline = false;
// SEC-13: true only after the server's auth_ok confirms the nonce+HMAC proof.
// An open socket alone is NOT an authorized bridge, so status reporting must
// not claim "online" before the handshake completes.
let bridgeAuthenticated = false;
let lastOfflineWarning = 0;

function send(message) {
  if (socket?.readyState === WebSocket.OPEN) return sendBridgeMessage(socket, message);
  return false;
}

const STREAM_METHODS = new Set([
  'Page.frameNavigated',
  'Runtime.consoleAPICalled',
  'Runtime.exceptionThrown',
  'Network.requestWillBeSent',
  'Network.responseReceived',
  'Network.loadingFailed',
]);

function eventStreamPayload(method, params) {
  if (method === 'Runtime.consoleAPICalled') {
    return { type: String(params.type ?? 'log').slice(0, 40), text: (params.args ?? []).slice(0, 20).map(consoleArgument).join(' ').slice(0, 2000) };
  }
  if (method === 'Runtime.exceptionThrown') {
    const details = params.exceptionDetails ?? {};
    return { text: [details.text, details.exception?.description].filter(Boolean).join(': ').slice(0, 2000) };
  }
  if (method === 'Network.requestWillBeSent') {
    return { requestId: String(params.requestId ?? '').slice(0, 200), url: redactUrl(String(params.request?.url ?? '')).slice(0, 2000), method: String(params.request?.method ?? 'GET').slice(0, 20), type: String(params.type ?? 'other').slice(0, 40) };
  }
  if (method === 'Network.responseReceived') {
    return { requestId: String(params.requestId ?? '').slice(0, 200), url: redactUrl(String(params.response?.url ?? '')).slice(0, 2000), status: Number.isFinite(params.response?.status) ? params.response.status : null, mimeType: String(params.response?.mimeType ?? '').slice(0, 120) };
  }
  if (method === 'Network.loadingFailed') {
    return { requestId: String(params.requestId ?? '').slice(0, 200), error: String(params.errorText ?? 'Network request failed.').slice(0, 500) };
  }
  if (method === 'Page.frameNavigated') {
    return { url: redactUrl(String(params.frame?.url ?? '')).slice(0, 2000), frameId: params.frame?.id ? String(params.frame.id).slice(0, 120) : null };
  }
  return {};
}

function sendStreamEvent(tabId, method, params = {}) {
  if (!eventStreamTabs.has(tabId) || !STREAM_METHODS.has(method)) return;
  send({ type: 'browser_event', tab_id: tabId, method, at: Date.now(), event: eventStreamPayload(method, params) });
}

function base64Text(text) {
  const bytes = new TextEncoder().encode(String(text ?? ''));
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

function normalizeInterceptRule(rule, index) {
  if (!rule || typeof rule !== 'object') throw new Error('Each network intercept rule must be an object.');
  const action = ['mock', 'block', 'redirect', 'continue'].includes(rule.action) ? rule.action : null;
  if (!action) throw new Error('Intercept rule action must be mock, block, redirect, or continue.');
  const protocol = String(rule.protocol ?? 'auto').toLowerCase();
  if (!['auto', 'http', 'websocket', 'webtransport', 'both'].includes(protocol)) {
    throw new Error('Intercept rule protocol must be auto, http, websocket, webtransport, or both.');
  }
  const normalized = { id: String(rule.id ?? `rule_${Date.now()}_${index + 1}`).slice(0, 80), action, protocol };
  if (typeof rule.url_contains === 'string' && rule.url_contains.trim()) {
    normalized.url_contains = rule.url_contains.slice(0, 2000);
  } else if (typeof rule.url_regex === 'string' && rule.url_regex.trim()) {
    try { new RegExp(rule.url_regex); } catch { throw new Error('url_regex is not a valid regular expression.'); }
    normalized.url_regex = rule.url_regex.slice(0, 2000);
  } else {
    throw new Error('Each intercept rule needs url_contains or url_regex.');
  }
  if (rule.method) normalized.method = String(rule.method).toUpperCase().slice(0, 20);
  if (action === 'redirect') {
    normalized.redirect_url = normalizeBrowserUrl(rule.redirect_url);
  }
  if (action === 'mock') {
    const status = Number(rule.status ?? 200);
    normalized.status = Number.isInteger(status) && status >= 100 && status <= 599 ? status : 200;
    normalized.content_type = String(rule.content_type ?? 'text/plain').slice(0, 120);
    normalized.body = String(rule.body ?? '').slice(0, 200000);
    const headers = {};
    if (rule.headers && typeof rule.headers === 'object') {
      for (const [key, value] of Object.entries(rule.headers).slice(0, 30)) {
        const name = String(key).slice(0, 120);
        if (!name || /[\r\n]/.test(name) || /[\r\n]/.test(String(value))) continue;
        headers[name] = String(value).slice(0, 2000);
      }
    }
    normalized.headers = headers;
    if (['auto', 'websocket', 'webtransport', 'both'].includes(protocol)) {
      normalized.messages = (Array.isArray(rule.messages) ? rule.messages : []).slice(0, 100).map((message, index) => {
        if (!message || typeof message !== 'object') throw new Error('Each mock message must be an object.');
        const delay = Number(message.delay_ms ?? 0);
        if (!Number.isInteger(delay) || delay < 0 || delay > 60000) throw new Error('Mock message delay_ms must be between 0 and 60000.');
        return { data: String(message.data ?? '').slice(0, 10000), delay_ms: delay };
      });
      const closeAfter = Number(rule.close_after_ms ?? 0);
      normalized.close_after_ms = Number.isInteger(closeAfter) && closeAfter >= 0 && closeAfter <= 86400000 ? closeAfter : 0;
    }
  }
  if (action === 'continue' && rule.modify) {
    if (!rule.modify || typeof rule.modify !== 'object') throw new Error('modify must be an object.');
    normalized.modify = {
      data: rule.modify.data == null ? null : String(rule.modify.data).slice(0, 10000),
      drop_incoming: Boolean(rule.modify.drop_incoming),
    };
  }
  return normalized;
}

function findInterceptRule(tabId, url, method) {
  for (const rule of interceptRules.get(tabId) ?? []) {
    if (['websocket', 'webtransport', 'both'].includes(rule.protocol)) continue;
    if (rule.method && rule.method !== method) continue;
    if (rule.url_contains && !url.includes(rule.url_contains)) continue;
    if (rule.url_regex && !new RegExp(rule.url_regex).test(url)) continue;
    return rule;
  }
  return null;
}

async function enableFetchInterception(tabId) {
  if (interceptEnabled.has(tabId)) return;
  await chrome.debugger.sendCommand({ tabId }, 'Fetch.enable', {
    patterns: [{ urlPattern: '*', requestStage: 'Request' }],
  });
  interceptEnabled.add(tabId);
}

async function disableFetchInterception(tabId) {
  if (!interceptEnabled.has(tabId)) return;
  interceptEnabled.delete(tabId);
  await chrome.debugger.sendCommand({ tabId }, 'Fetch.disable').catch(() => {});
}

const wsRules = (rules) => (Array.isArray(rules) ? rules.filter((rule) => ['auto', 'websocket', 'webtransport', 'both'].includes(rule.protocol)) : []);

// A tab's page session, CDP resources, live registry entry, and recovery
// storage are one lifecycle. Serialize changes per tab so a late restoration
// cannot reinsert an old entry over a newer install or detach.
const wsLifecycleTails = new Map();

function enqueueWsLifecycle(tabId, operation) {
  const previous = wsLifecycleTails.get(tabId) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(operation);
  const tail = run.then(() => undefined, () => undefined);
  wsLifecycleTails.set(tabId, tail);
  return run.finally(() => {
    if (wsLifecycleTails.get(tabId) === tail) wsLifecycleTails.delete(tabId);
  });
}

function wsRecoveryState(entry) {
  return {
    bindingName: entry.bindingName,
    scriptId: entry.scriptId,
    sessionId: entry.sessionId,
    events: [],
    rules: [],
    corroborator: createWsCorroborator(),
  };
}

function sameWsRecoveryIdentity(state, entry) {
  return Boolean(state && entry
    && state.sessionId === entry.sessionId
    && state.bindingName === entry.bindingName
    && state.scriptId === entry.scriptId);
}

async function readWsRecovery(tabId) {
  const key = wsRecoveryKey(tabId);
  const stored = await chrome.storage.session.get(key);
  if (!stored || stored[key] === undefined) return null;
  const entry = parseWsRecoveryEntries({ [key]: stored[key] }).find((candidate) => candidate.tabId === tabId);
  if (!entry) throw new Error('Invalid WebSocket interceptor recovery metadata.');
  return entry;
}

function wsReplacementRefused(detail = 'restoration failed') {
  return new Error(`Existing WebSocket interceptor ${detail}; replacement was refused to preserve recovery metadata.`);
}

async function prepareWsReplacement(tabId) {
  const previousState = wsIntercepts.get(tabId) ?? null;
  let persisted;
  try {
    persisted = await readWsRecovery(tabId);
  } catch {
    throw wsReplacementRefused('recovery metadata could not be verified');
  }
  if (previousState && persisted && !sameWsRecoveryIdentity(previousState, persisted)) {
    throw wsReplacementRefused('recovery identity does not match the live session');
  }
  if (!previousState && persisted) {
    // A worker restart or failed detach can leave only the persisted entry.
    // Try to clean that exact session before issuing any new side effect. On
    // failure it remains recovery-only (not a false live map entry).
    wsIntercepts.set(tabId, wsRecoveryState(persisted));
    const restored = await uninstallWsInterceptorLocked(tabId, { strictCleanup: true });
    if (restored !== true) throw wsReplacementRefused();
    return;
  }
  if (previousState) {
    // Unlike a standalone uninstall, a failed replacement must not remove the
    // old binding/script and then reinsert a live map entry without them.
    const restored = await uninstallWsInterceptorLocked(tabId, { preserveOnFailure: true, strictCleanup: true });
    if (restored !== true) throw wsReplacementRefused();
  }
}

async function installWsInterceptorLocked(tabId, rules) {
  const ws = wsRules(rules);
  await prepareWsReplacement(tabId);
  if (ws.length === 0) return null;
  const bindingName = `hermes_ws_${tabId}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const sessionId = bindingName;
  const source = buildInterceptorSource({ bindingName, rules: ws, sessionId, maxEvents: MAX_WS_EVENTS });
  await chrome.debugger.sendCommand({ tabId }, 'Runtime.enable');
  await chrome.debugger.sendCommand({ tabId }, 'Runtime.addBinding', { name: bindingName });
  // CDP returns the new-document script's id as `identifier` (NOT `scriptId`);
  // reading the wrong field leaves it empty, which silently disables both
  // removal and worker-restart recovery (recovery entries require a non-empty
  // script id). Accept `scriptId` only as a legacy fallback and fail loudly
  // when neither is present.
  let scriptId = '';
  try {
    const addedScript = await chrome.debugger.sendCommand({ tabId }, 'Page.addScriptToEvaluateOnNewDocument', { source });
    scriptId = String(addedScript?.identifier ?? addedScript?.scriptId ?? '');
    if (!scriptId) {
      throw new Error('Page.addScriptToEvaluateOnNewDocument returned no script identifier; cannot install a removable interceptor.');
    }
    const evaluation = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', { expression: source, awaitPromise: false });
    if (evaluation?.exceptionDetails) {
      throw new Error('WebSocket interceptor page evaluation failed with exceptionDetails; installation was rolled back.');
    }
  } catch (error) {
    // Best-effort rollback of a partial install. Once the binding exists, any
    // later failure (addScript, missing identifier, or the current-document
    // evaluate) must not leave an orphaned binding or a new-document script
    // that would keep wrapping future documents with no wsIntercepts state or
    // recovery entry able to clean them up. Each rollback step is best-effort
    // and the ORIGINAL error is rethrown unchanged. No in-memory state or
    // recovery entry has been written yet, so nothing else needs cleanup.
    if (scriptId) {
      await chrome.debugger.sendCommand({ tabId }, 'Page.removeScriptToEvaluateOnNewDocument', { identifier: scriptId }).catch(() => {});
    }
    await chrome.debugger.sendCommand({ tabId }, 'Runtime.removeBinding', { name: bindingName }).catch(() => {});
    throw error;
  }
  const state = { bindingName, scriptId, sessionId, events: [], rules: ws, corroborator: createWsCorroborator() };
  wsIntercepts.set(tabId, state);
  // Persist only the non-secret metadata needed to restore the page if this
  // worker restarts before a controlled cleanup runs.
  try {
    await chrome.storage.session.set({ [wsRecoveryKey(tabId)]: buildWsRecoveryEntry(tabId, state) });
  } catch {
    // Session storage unavailable; in-memory state still works.
  }
  return { binding_name: bindingName, script_id: scriptId, session_id: sessionId, rules: ws };
}

async function installWsInterceptor(tabId, rules) {
  return enqueueWsLifecycle(tabId, () => installWsInterceptorLocked(tabId, rules));
}

async function uninstallWsInterceptorLocked(tabId, { preserveOnFailure = false, strictCleanup = false } = {}) {
  const state = wsIntercepts.get(tabId);
  if (!state) return true;
  if (!preserveOnFailure) wsIntercepts.delete(tabId);
  // Restore already-loaded pages (no navigation required) while the debugger
  // session still exists, then remove the new-document script and binding so
  // future documents start clean. Each step is best-effort: the tab may be
  // navigating or gone.
  let restored = false;
  try {
    const response = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression: buildRestorationSource({ sessionId: state.sessionId }),
      awaitPromise: false,
    });
    // CDP resolves Runtime.evaluate even when page JS returns false or throws.
    // Only an explicit boolean true proves that this session was restored;
    // otherwise retain the recovery entry so a later pass can retry safely.
    restored = !response?.exceptionDetails && response?.result?.value === true;
  } catch {
    // No live debugger session (unexpected detach, dead target): keep the
    // persisted recovery entry so a later recovery pass can retry.
  }
  // A replacement that cannot restore the old page keeps the complete old
  // live session, including its event resources, for a later retry.
  if (preserveOnFailure && !restored) return false;
  if (preserveOnFailure) wsIntercepts.delete(tabId);
  if (strictCleanup) {
    // Replacement and recovery may publish/forget a session only after every
    // old resource is gone. Any incomplete remainder stays recovery-only;
    // standalone uninstall deliberately retains its separate best-effort contract.
    let cleanupFailed = false;
    try {
      await chrome.debugger.sendCommand({ tabId }, 'Page.removeScriptToEvaluateOnNewDocument', { identifier: state.scriptId });
    } catch {
      cleanupFailed = true;
    }
    try {
      await chrome.debugger.sendCommand({ tabId }, 'Runtime.removeBinding', { name: state.bindingName });
    } catch {
      cleanupFailed = true;
    }
    if (cleanupFailed) {
      throw new Error('Existing WebSocket interceptor resource cleanup failed; replacement was refused to preserve recovery metadata.');
    }
    // Resource cleanup can be complete while page restoration is still
    // unresolved. Keep the recovery identity so a later pass can retry it.
    if (!restored) return false;
    try {
      await chrome.storage.session.remove(wsRecoveryKey(tabId));
    } catch {
      throw new Error('Existing WebSocket interceptor recovery cleanup failed; replacement was refused because the cleanup outcome is uncertain.');
    }
    return true;
  }
  // Standalone uninstall retains its established best-effort behavior. CDP
  // names both the return field and the removal parameter `identifier`;
  // passing `scriptId` here is rejected with Invalid parameters and would
  // leave the new-document script installed for future documents.
  await chrome.debugger.sendCommand({ tabId }, 'Page.removeScriptToEvaluateOnNewDocument', { identifier: state.scriptId }).catch(() => {});
  await chrome.debugger.sendCommand({ tabId }, 'Runtime.removeBinding', { name: state.bindingName }).catch(() => {});
  if (restored) {
    try {
      await chrome.storage.session.remove(wsRecoveryKey(tabId));
    } catch {
      // Session storage unavailable; nothing else to clean up.
    }
  }
  return restored;
}

async function uninstallWsInterceptor(tabId) {
  return enqueueWsLifecycle(tabId, () => uninstallWsInterceptorLocked(tabId));
}

function handleWsBinding(tabId, params) {
  const state = wsIntercepts.get(tabId);
  if (!state || params?.name !== state.bindingName) return;
  const event = sanitizeWsEvent(String(params?.payload ?? ''), state.sessionId);
  if (!event) return;
  // Page-binding payloads are page-attested, not browser-attested: any page
  // script can call the binding directly with a well-formed payload. They
  // always start trusted:false; only matching browser-generated CDP Network
  // WebSocket evidence for this tab/session can corroborate them (REL-11).
  const stored = { ...event, trusted: false, at: new Date().toISOString() };
  state.events.push(stored);
  if (state.events.length > MAX_WS_EVENTS) state.events.splice(0, state.events.length - MAX_WS_EVENTS);
  const match = state.corroborator?.addBinding(stored);
  if (match?.trusted) {
    stored.trusted = true;
    stored.cdp_request_id = match.requestId;
  }
}

function handleWsCdpEvent(tabId, method, params) {
  const state = wsIntercepts.get(tabId);
  if (!state?.corroborator) return;
  const evidence = normalizeCdpWsEvent(method, params);
  if (!evidence) return;
  for (const event of state.corroborator.addCdp(evidence)) {
    event.trusted = true;
    event.cdp_request_id = evidence.requestId;
  }
}

async function dropWsRecovery(tabId) {
  try {
    await chrome.storage.session.remove(wsRecoveryKey(tabId));
  } catch {
    // Session storage unavailable; nothing else to clean up.
  }
}

// Runs on worker restart via recoverAttachedTabs. Rebuilds just enough state
// to perform the same idempotent cleanup for interceptor sessions that may
// still be wrapped in a page, then forgets them. Entries whose tab disappeared
// cannot be restored and are dropped; entries without a live debugger session
// stay persisted for a later recovery pass.
async function recoverWsInterceptors() {
  let stored;
  try {
    stored = await chrome.storage.session.get(null);
  } catch {
    return;
  }
  for (const snapshot of parseWsRecoveryEntries(stored)) {
    try {
      await enqueueWsLifecycle(snapshot.tabId, async () => {
        // Re-read after waiting for the tab queue: the snapshot may be stale
        // because a replacement or detach completed while recovery waited.
        const entry = await readWsRecovery(snapshot.tabId);
        // The snapshot itself is the recovery authorization. If a replacement
        // changed the entry while this operation waited, this pass must not
        // adopt and tear down the newer session.
        if (!entry || !sameWsRecoveryIdentity(snapshot, entry)) return;
        const tabExists = await chrome.tabs.get(entry.tabId).then(() => true).catch(() => false);
        if (!tabExists) {
          await dropWsRecovery(entry.tabId);
          return;
        }
        if (!attachedTabs.has(entry.tabId)) return;
        const live = wsIntercepts.get(entry.tabId);
        // Never tear down a newer live session because an old recovery
        // snapshot happened to be read before it was installed.
        if (live && !sameWsRecoveryIdentity(live, snapshot)) return;
        if (!live) wsIntercepts.set(entry.tabId, wsRecoveryState(entry));
        await uninstallWsInterceptorLocked(entry.tabId, { strictCleanup: true });
      });
    } catch {
      // Malformed or unavailable recovery evidence stays persisted for a
      // later pass; recovery must not turn it into a new side effect.
    }
  }
}

function redactWsEvent(event) {
  return {
    ...event,
    url: redactUrl(String(event.url ?? '')),
    redirect_url: event.redirect_url ? redactUrl(String(event.redirect_url)) : event.redirect_url,
    data: typeof event.data === 'string' ? redactBodyText(String(event.data), 'text/plain', 10000) : event.data,
  };
}

async function handleFetchPaused(tabId, params) {
  const requestId = String(params.requestId ?? '');
  if (!requestId) return;
  const url = String(params.request?.url ?? '');
  const method = String(params.request?.method ?? 'GET').toUpperCase();
  const rule = findInterceptRule(tabId, url, method);
  try {
    if (!rule || rule.action === 'continue') {
      await chrome.debugger.sendCommand({ tabId }, 'Fetch.continueRequest', { requestId });
      return;
    }
    if (rule.action === 'block') {
      await chrome.debugger.sendCommand({ tabId }, 'Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
      return;
    }
    if (rule.action === 'redirect') {
      await chrome.debugger.sendCommand({ tabId }, 'Fetch.continueRequest', { requestId, url: rule.redirect_url });
      return;
    }
    const headers = [{ name: 'content-type', value: rule.content_type }];
    for (const [name, value] of Object.entries(rule.headers ?? {})) headers.push({ name, value });
    await chrome.debugger.sendCommand({ tabId }, 'Fetch.fulfillRequest', {
      requestId,
      responseCode: rule.status,
      responseHeaders: headers,
      body: base64Text(rule.body),
    });
  } catch {
    await chrome.debugger.sendCommand({ tabId }, 'Fetch.continueRequest', { requestId }).catch(() => {});
  }
}

const SAVED_GROUPS_KEY = 'savedTabGroups';

async function loadSavedTabGroups() {
  const stored = await chrome.storage.local.get(SAVED_GROUPS_KEY).catch(() => ({}));
  return Array.isArray(stored[SAVED_GROUPS_KEY]) ? stored[SAVED_GROUPS_KEY] : [];
}

async function writeSavedTabGroups(groups) {
  await chrome.storage.local.set({ [SAVED_GROUPS_KEY]: groups.slice(0, 50) });
}

function summarizeSavedGroup(group) {
  return {
    saved_id: group.id,
    name: group.name,
    color: group.color,
    tabs_count: Array.isArray(group.tabs) ? group.tabs.length : 0,
    created_at: group.createdAt,
  };
}

function safeStringify(value) {
  return JSON.stringify(value).replace(/[\u2028\u2029]/g, (char) => char === '\u2028' ? '\\u2028' : '\\u2029');
}

async function recoverAttachedTabs() {
  try {
    const stored = await chrome.storage.session.get(['attachedTabIds', 'selectedTabId']);
    const remembered = new Set((stored.attachedTabIds ?? []).filter((id) => Number.isInteger(id) && id > 0));
    const targets = await chrome.debugger.getTargets();
    const candidates = new Set(targets.filter((target) => target.attached && target.type === 'page' && Number.isInteger(target.tabId) && remembered.has(target.tabId)).map((target) => target.tabId));
    attachedTabs.clear();
    attachedTargets.clear();
    const valid = new Set();
    for (const tabId of candidates) {
      try {
        // debugger sessions and storage.session survive an MV3 worker restart,
        // but the in-memory target map does not. Re-resolve every target on its
        // OWN session; browser-wide order, URL, and title are never identity.
        const targetId = await resolvePageTargetId(tabId);
        attachedTabs.set(tabId, true);
        attachedTargets.set(tabId, targetId);
        valid.add(tabId);
      } catch (error) {
        // A recovered tab without an exact stable target id must not be exposed
        // as attached: server-side CDP operations would otherwise fail later or
        // risk operating without the identity preflight they require.
        console.warn(`Hermes Browser: could not restore target identity for tab ${tabId}; detaching it.`, error);
        await chrome.debugger.detach({ tabId }).catch(() => {});
        await updateBadge(tabId, false);
      }
    }
    selectedTabId = reconcileSelectedTabId(stored.selectedTabId, valid);
    await saveAttachedTabs();
    for (const tabId of valid) {
      await updateBadge(tabId, true);
      await activateControlOverlay(tabId);
    }
    await recoverWsInterceptors();
  } catch (error) {
    console.warn('Hermes Browser: could not restore attached tabs.', error);
  }
}

async function saveAttachedTabs() {
  try {
    await chrome.storage.session.set({
      attachedTabIds: [...attachedTabs.keys()],
      selectedTabId: reconcileSelectedTabId(selectedTabId, new Set(attachedTabs.keys())),
    });
  } catch (error) {
    console.warn('Hermes Browser: could not save session state.', error);
  }
}

async function connectBridge() {
  if (connecting || socket?.readyState === WebSocket.OPEN || socket?.readyState === WebSocket.CONNECTING) return;
  const stored = await chrome.storage.local.get(['bridgeToken', 'bridgePort']).catch(() => ({}));
  const bridgeToken = stored.bridgeToken;
  if (typeof bridgeToken !== 'string' || !/^[a-f0-9]{64}$/.test(bridgeToken)) {
    const tabs = await chrome.tabs.query({}).catch(() => []);
    for (const tab of tabs) if (Number.isInteger(tab.id)) void updateBadge(tab.id, false, 'Pair this extension with the Hermes bridge in extension options');
    return;
  }
  bridgePort = normalizeBridgePort(stored.bridgePort);
  BRIDGE_URL = bridgeWebSocketUrl(bridgePort);
  connecting = true;
  if (!(await bridgeIsHealthy({ url: bridgeHealthUrl(bridgePort) }))) {
    connecting = false;
    void setBridgeOnline(false);
    scheduleReconnect();
    return;
  }
  let candidate;
  try {
    // SEC-13: the subprotocol offer is NON-SECRET. The pairing token never
    // appears in the subprotocol, the URL, or any frame; it only keys the
    // single-use HMAC-SHA256 proof answered to the server's nonce challenge.
    candidate = new WebSocket(BRIDGE_URL, ['hermes-browser-v1']);
  } catch {
    connecting = false;
    void setBridgeOnline(false);
    scheduleReconnect();
    return;
  }
  socket = candidate;
  bridgeAuthenticated = false;
  let authenticated = false;
  let challengeAnswered = false;
  candidate.addEventListener('open', () => {
    connecting = false;
    reconnectDelay = 1000;
    // SEC-13: hello / online / keepAlive wait for the server's auth_ok (see
    // the message handler); an open socket is NOT yet an authorized bridge.
  });
  candidate.addEventListener('message', (event) => {
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message?.type === 'auth_challenge') {
      // Answer only the first well-formed challenge on this connection; a
      // malformed or replayed challenge never produces proof material.
      if (authenticated || challengeAnswered) return;
      if (typeof message.nonce !== 'string' || !/^[0-9a-f]{64}$/.test(message.nonce)) return;
      challengeAnswered = true;
      void computeBridgeProof(bridgeToken, message.nonce).then(
        (proof) => {
          if (candidate.readyState !== WebSocket.OPEN || authenticated) return;
          candidate.send(JSON.stringify({ type: 'auth_response', proof }));
        },
        () => candidate.close(),
      );
      return;
    }
    if (message?.type === 'auth_ok') {
      if (authenticated) return;
      authenticated = true;
      bridgeAuthenticated = true;
      void (async () => {
        const manifest = chrome.runtime.getManifest();
        candidate.send(JSON.stringify({
          type: 'hello',
          extension: {
            id: chrome.runtime.id,
            name: String(manifest.name ?? ''),
            version: String(manifest.version ?? ''),
            manifestVersion: Number(manifest.manifest_version ?? 0),
          },
        }));
        void setBridgeOnline(true);
        await recoverAttachedTabs();
        await broadcastAttachedTabs();
        // The socket may have closed or been superseded while recovery was in
        // flight; never arm keepAlive for a dead or no-longer-current socket.
        if (!authenticated || candidate.readyState !== WebSocket.OPEN || socket !== candidate) return;
        if (keepAliveTimer) clearInterval(keepAliveTimer);
        keepAliveTimer = setInterval(() => {
          if (candidate.readyState === WebSocket.OPEN) candidate.send(JSON.stringify({ type: 'ping' }));
        }, 20_000);
      })().catch(() => candidate.close());
      return;
    }
    if (message?.type !== 'request' || typeof message.id !== 'string' || typeof message.method !== 'string') return;
    void handleRequest(message).then(
      (result) => send({ type: 'response', id: message.id, ok: true, result }),
      (error) => send({
        type: 'response',
        id: message.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        // Structured error codes propagate only when they match the broker's
        // accepted SCREAMING_SNAKE_CASE shape (src/bridge-broker.mjs); anything
        // else stays a plain message so no internal code leaks by accident.
        ...(typeof error?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(error.code) ? { code: error.code } : {}),
      }),
    );
  });
  candidate.addEventListener('error', () => candidate.close());
  candidate.addEventListener('close', () => {
    connecting = false;
    authenticated = false;
    bridgeAuthenticated = false;
    if (socket === candidate) socket = null;
    if (keepAliveTimer) clearInterval(keepAliveTimer);
    void setBridgeOnline(false);
    scheduleReconnect();
  });
}

function scheduleReconnect() {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  const delay = reconnectDelay;
  reconnectDelay = Math.min(30_000, reconnectDelay * 2);
  reconnectTimer = setTimeout(() => { void connectBridge(); }, delay);
  void chrome.alarms.create(RECONNECT_ALARM, { delayInMinutes: 0.5 });
}

async function broadcastAttachedTabs() {
  const tabs = [];
  for (const tabId of attachedTabs.keys()) {
    try {
      const page = await evaluate(tabId, '({ title: document.title, url: location.href })');
      tabs.push({ id: tabId, title: redactTitleText(String(page.title ?? ''), 300), url: redactUrl(String(page.url ?? '')).slice(0, 2000), selected: tabId === selectedTabId, target_id: targetIdFor(tabId) });
    } catch {
      tabs.push({ id: tabId, title: '', url: '', selected: tabId === selectedTabId, target_id: targetIdFor(tabId) });
    }
  }
  send({ type: 'attached_tabs', tabs });
}

async function updateBadge(tabId, isAttached, error = false) {
  try {
    await chrome.action.setBadgeText({ tabId, text: error ? '!' : isAttached ? 'ON' : '' });
    await chrome.action.setBadgeBackgroundColor({ tabId, color: error ? '#b42318' : '#237a57' });
    await chrome.action.setTitle({
      tabId,
      title: error ? `Hermes Browser — error: ${error}` : isAttached ? 'Hermes controls this tab — click to detach' : 'Click to attach this tab to Hermes',
    });
  } catch {
  }
}

async function setBridgeOnline(online) {
  if (bridgeOnline === online) return;
  bridgeOnline = online;
  try {
    if (online) {
      await chrome.action.setBadgeText({ text: '' });
      await chrome.action.setTitle({ title: 'Hermes Browser — bridge connected; click to open extension options' });
      for (const tabId of attachedTabs.keys()) await updateBadge(tabId, true);
      return;
    }
    const title = bridgeOfflineTitle(BRIDGE_URL);
    await chrome.action.setBadgeText({ text: '!' });
    await chrome.action.setTitle({ title });
    for (const tabId of attachedTabs.keys()) {
      await chrome.action.setBadgeText({ tabId, text: '!' });
      await chrome.action.setTitle({ tabId, title });
    }
    const now = Date.now();
    if (now - lastOfflineWarning > 60_000) {
      lastOfflineWarning = now;
      console.warn(bridgeOfflineMessage(BRIDGE_URL));
    }
  } catch {
  }
}

async function attachActiveTab(tab, { select = true } = {}) {
  const tabId = tab?.id;
  if (!Number.isInteger(tabId) || tabId < 1) throw new Error('Chrome tab not found.');
  const current = await chrome.tabs.get(tabId);
  try { normalizeBrowserUrl(current.url); } catch { throw new Error('This Chrome page cannot be controlled. Select a regular website or file tab.'); }
  const target = { tabId };
  let attachResult;
  try {
    attachResult = await chrome.debugger.attach(target, '1.3');
  } catch (error) {
    if (!/already attached/i.test(String(error?.message ?? error))) throw error;
    // A discarded/restored tab can keep a stale debugger session from this or
    // another extension; release it once and retry the attach.
    await chrome.debugger.detach(target).catch(() => {});
    attachResult = await chrome.debugger.attach(target, '1.3');
  }
  let targetId;
  try {
    // chrome.debugger.attach resolves void, so the stable target id is resolved
    // explicitly and exactly (SEC-08). Failure here fails the attach closed.
    targetId = attachResult ? String(attachResult) : await resolvePageTargetId(tabId);
  } catch (error) {
    // Fail closed: never leave an attached session that would report a wrong or
    // absent stable target id (the server keys CDP connections off target_id).
    await chrome.debugger.detach(target).catch(() => {});
    throw error;
  }
  if (targetId) attachedTargets.set(tabId, targetId);
  try {
    await chrome.debugger.sendCommand(target, 'Page.enable');
    await chrome.debugger.sendCommand(target, 'Runtime.enable');
    await chrome.debugger.sendCommand(target, 'Network.enable');
    await chrome.debugger.sendCommand(target, 'Accessibility.enable').catch(() => {});
  } catch (error) {
    await chrome.debugger.detach(target).catch(() => {});
    throw error;
  }
  attachedTabs.set(tabId, true);
  if (select) selectedTabId = tabId;
  requestLogs.set(tabId, requestLogs.get(tabId) ?? createRequestLog());
  controlRefs.delete(tabId);
  isolatedContexts.delete(tabId);
  visualContexts.delete(tabId);
  await saveAttachedTabs();
  await updateBadge(tabId, true);
  await activateControlOverlay(tabId);
  await broadcastAttachedTabs();
}

async function resolvePageTargetId(tabId) {
  // SEC-08: chrome.debugger.attach returns void, so the stable target id must be
  // resolved explicitly and EXACTLY. Use the SESSION-SCOPED Target.getTargetInfo
  // (sent on this tab's own debugger session), which returns only the attached
  // tab's current target. Never use the browser-wide Target.getTargets first-page
  // pick — with multiple pages open it can select another tab's target — and
  // never match by URL/title. A missing, ambiguous, non-page, or stale current
  // target fails closed (throws) rather than guessing.
  const { targetInfo } = await chrome.debugger.sendCommand({ tabId }, 'Target.getTargetInfo');
  if (!targetInfo || typeof targetInfo.targetId !== 'string' || targetInfo.targetId.length === 0) {
    throw new Error('Could not resolve a stable target id for the attached tab (missing or ambiguous current target); refusing to guess.');
  }
  if (targetInfo.type !== 'page') {
    throw new Error(`Attached target is not a page (type=${String(targetInfo.type ?? 'unknown')}); refusing to use a non-page target.`);
  }
  return String(targetInfo.targetId);
}

async function ensureAttached(tabId) {
  if (attachedTabs.has(tabId)) return tabId;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) throw new Error(`Chrome tab ${tabId} no longer exists.`);
  await attachActiveTab(tab, { select: false });
  return tabId;
}

async function detachTab(tabId) {
  if (!attachedTabs.has(tabId)) return;
  await enqueueWsLifecycle(tabId, async () => {
    if (!attachedTabs.has(tabId)) return;
    await clearControlOverlay(tabId);
    // Restore WebSocket/WebTransport constructors in already-loaded pages before
    // the debugger session (and with it the ability to evaluate) goes away.
    if (wsIntercepts.has(tabId)) {
      await uninstallWsInterceptorLocked(tabId);
    } else {
      // A prior failed detach may have left only recovery storage. Make a
      // best-effort attempt before giving up the debugger session; if it
      // fails, retain that entry for a later recovery pass.
      try {
        const entry = await readWsRecovery(tabId);
        if (entry) {
          wsIntercepts.set(tabId, wsRecoveryState(entry));
          await uninstallWsInterceptorLocked(tabId);
        }
      } catch {
        // Detach remains best-effort; never discard the recovery evidence.
      }
    }
    await chrome.debugger.detach({ tabId }).catch(() => {});
    removeAttachedTab(tabId);
  });
}

function removeAttachedTab(tabId) {
  attachedTabs.delete(tabId);
  attachedTargets.delete(tabId);
  selectedTabId = reconcileSelectedTabId(selectedTabId, new Set(attachedTabs.keys()));
  requestLogs.delete(tabId);
  eventStreamTabs.delete(tabId);
  interceptRules.delete(tabId);
  interceptEnabled.delete(tabId);
  wsIntercepts.delete(tabId);
  runtimeTraceAlias.remove(tabId);
  controlRefs.delete(tabId);
  isolatedContexts.delete(tabId);
  visualContexts.delete(tabId);
  dialogState.delete(tabId);
  consoleLogs.delete(tabId);
  // Independent of CDP event-stream subscriptions: the server uses this to
  // finalize polling and event watchers on both controlled and unexpected detach.
  send({ type: 'browser_event', tab_id: tabId, method: 'Hermes.tabDetached', at: Date.now(), event: {} });
  void saveAttachedTabs();
  void updateBadge(tabId, false);
  void broadcastAttachedTabs();
}

function requireAttached(tabId) {
  if (!Number.isInteger(tabId) || !attachedTabs.has(tabId)) {
    throw new Error('This tab is not attached yet. Call browser_tabs and browser_select_tab to attach it for control.');
  }
  return tabId;
}

// SEC-09 matrix-driven tab router (docs/correction-plan.md SEC-09). This is the
// single enforcement point for arbitrary tab operations. Browser-level
// operations resolve no tab and attach nothing. Every other operation requires
// an already attached/approved tab and NEVER attaches on demand: unattached,
// ambiguous (multiple attached, none selected), stale, or duplicate-ID states
// fail closed via resolveOperationTab/assertUniqueTabIds. The narrow consent
// paths (browser.select tab branch, browser.tabs.open, the toolbar action) are
// the only code that may attach, and they do not route through here.
async function resolveRoutedTabId(method, params = {}) {
  const enforcement = operationEnforcement(method, params);
  if (enforcement === ENFORCEMENT_BROWSER) {
    return { enforcement, tabId: Number.isInteger(params.tab_id) ? params.tab_id : null, guard: null };
  }
  const tabs = await chrome.tabs.query({});
  const resolved = resolveOperationTab({
    method,
    params,
    attachedTabIds: new Set(attachedTabs.keys()),
    selectedTabId,
    tabs,
  });
  // SEC-09 detach-during-action: return a live guard bound to the attachedTabs
  // map so multi-step operations can re-validate attachment at each step
  // boundary and fail closed if the tab is detached mid-action.
  const guard = createAttachedTabGuard({ method, tabId: resolved.tabId, attachedTabIds: attachedTabs });
  return { ...resolved, guard };
}

// SEC-09: assert every id in a list targets an attached/approved tab, with
// duplicate-ID protection. Used by the multi-tab operations (close_many,
// group/ungroup, discard/restore) that take explicit tab_ids.
async function assertTabsAttached(tabIds, method) {
  const tabs = await chrome.tabs.query({});
  assertUniqueTabIds(tabs);
  for (const tabId of tabIds) {
    if (!attachedTabs.has(tabId)) {
      throw new Error(`This tab is not attached yet. Call browser_tabs and browser_select_tab to attach it for control before ${method}.`);
    }
  }
  return tabIds;
}

async function frameTreeInfo(tabId, requestedFrameId = null) {
  const target = { tabId };
  const { frameTree } = await chrome.debugger.sendCommand(target, 'Page.getFrameTree');
  const parentById = new Map();
  const walk = (node, parentId = null) => {
    if (!node?.frame) return;
    parentById.set(node.frame.id, parentId);
    for (const child of node.childFrames ?? []) walk(child, node.frame.id);
  };
  walk(frameTree);
  const frameId = requestedFrameId ?? frameTree?.frame?.id;
  const mainFrameId = frameTree?.frame?.id;
  if (!frameId || !parentById.has(frameId) || !mainFrameId) throw new Error('The requested frame does not belong to this tab. Call browser_frames for valid frame IDs.');
  return { frameId, mainFrameId, parentById };
}

async function isolatedContext(tabId, requestedFrameId = null) {
  const target = { tabId };
  const { frameId } = await frameTreeInfo(tabId, requestedFrameId);
  const cached = isolatedContexts.get(tabId);
  if (cached?.frameId === frameId) return cached.contextId;
  const world = await chrome.debugger.sendCommand(target, 'Page.createIsolatedWorld', {
    frameId,
    worldName: 'HermesBrowser',
    grantUniveralAccess: false,
  });
  // Bound the isolated-world context cache (defense-in-depth). Entries are
  // keyed by tabId and invalidated on navigation/detach, so this cap only
  // guards against a pathological accumulation; evict the oldest when full.
  if (!isolatedContexts.has(tabId) && isolatedContexts.size >= MAX_ISOLATED_CONTEXTS) {
    const oldest = isolatedContexts.keys().next().value;
    if (oldest !== undefined) isolatedContexts.delete(oldest);
  }
  isolatedContexts.set(tabId, { frameId, contextId: world.executionContextId });
  return world.executionContextId;
}

async function evaluateInContext(tabId, expression, contextId) {
  requireAttached(tabId);
  const response = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
    expression,
    contextId,
    returnByValue: true,
    awaitPromise: true,
  });
  if (response.exceptionDetails) {
    throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text ?? 'Page execution failed.');
  }
  return response.result?.value;
}

async function evaluate(tabId, expression, frameId = null) {
  const contextId = await isolatedContext(tabId, frameId);
  return evaluateInContext(tabId, expression, contextId);
}

async function evaluateVisual(tabId, expression) {
  if (!attachedTabs.has(tabId)) return false;
  let visualContext = visualContexts.get(tabId);
  if (!visualContext) {
    await activateControlOverlay(tabId);
    visualContext = visualContexts.get(tabId);
  }
  if (!visualContext) return false;
  return evaluateInContext(tabId, expression, visualContext.contextId);
}

async function setOverlayCaptureHidden(tabId, hidden) {
  if (!attachedTabs.has(tabId)) return false;
  const visualContext = visualContexts.get(tabId);
  if (!visualContext) return false;
  const expression = hidden ? visualCaptureHideExpression() : visualCaptureRestoreExpression();
  return evaluateInContext(tabId, expression, visualContext.contextId);
}

async function waitForOverlayPaint(tabId) {
  const visualContext = visualContexts.get(tabId);
  if (!attachedTabs.has(tabId) || !visualContext) return false;
  return evaluateInContext(tabId, `new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve(true);
    };
    requestAnimationFrame(() => requestAnimationFrame(finish));
    setTimeout(finish, 100);
  })`, visualContext.contextId);
}

async function activateControlOverlay(tabId) {
  if (!attachedTabs.has(tabId)) return false;
  try {
    const { mainFrameId } = await frameTreeInfo(tabId);
    const contextId = await isolatedContext(tabId, mainFrameId);
    visualContexts.set(tabId, { frameId: mainFrameId, contextId });
    const setup = await evaluateInContext(tabId, visualSetupExpression(), contextId);
    if (setup === false) return false;
    return (await evaluateInContext(tabId, visualShowExpression(), contextId)) !== false;
  } catch {
    visualContexts.delete(tabId);
    return false;
  }
}

async function clearControlOverlay(tabId) {
  if (!attachedTabs.has(tabId)) return false;
  try {
    const result = await evaluateVisual(tabId, visualCleanupExpression());
    visualContexts.delete(tabId);
    return result !== false;
  } catch {
    visualContexts.delete(tabId);
    return false;
  }
}

async function captureActiveState(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab || !Number.isInteger(tab.windowId)) return null;
    const activeTabs = await chrome.tabs.query({ windowId: tab.windowId, active: true }).catch(() => []);
    const window = await chrome.windows.get(tab.windowId).catch(() => null);
    return {
      tabId,
      windowId: tab.windowId,
      previousActiveTabId: activeTabs[0]?.id ?? null,
      previousWindowFocused: window?.focused ?? null,
    };
  } catch {
    return null;
  }
}

async function restoreActiveState(state) {
  if (!state) return;
  if (Number.isInteger(state.previousActiveTabId) && state.previousActiveTabId !== state.tabId) {
    await chrome.tabs.update(state.previousActiveTabId, { active: true }).catch(() => {});
  }
  if (Number.isInteger(state.windowId)) {
    await chrome.windows.update(state.windowId, { focused: state.previousWindowFocused ?? true }).catch(() => {});
  }
}

async function withPreparedAction(options) {
  const { tabId, foreground = false } = options;
  const activated = foreground ? await ensureInputFocus(tabId) : false;
  const activeState = foreground ? null : await captureActiveState(tabId);
  try {
    return await runVisualAction({
      ...options,
      foreground,
      run: async (rect, params) => {
        const result = await options.run(rect, params, foreground);
        if (typeof result === 'boolean') return result || activated;
        if (result && typeof result === 'object' && typeof result.activated === 'boolean') {
          return { ...result, activated: result.activated || activated };
        }
        return result;
      },
      show: async ({ action, rect, params }) => {
        const ok = await evaluateVisual(tabId, visualShowExpression({ action, rect, ...params }));
        if (ok !== false && action !== 'drag' && foreground) {
          await evaluateVisual(tabId, visualReadyExpression()).catch(() => {});
        }
        return ok;
      },
      end: ({ action }) => evaluateVisual(tabId, visualEndExpression({ action })),
    });
  } finally {
    if (!foreground) {
      await restoreActiveState(activeState);
      if (options.action === 'click') {
        // A click can commit a navigation/form submission after the command returns
        // and activate the control tab; restore the user's tab/window once more.
        await new Promise((resolve) => setTimeout(resolve, 500));
        await restoreActiveState(activeState);
      }
    }
  }
}


async function frameOwnerMetrics(tabId, frameId, parentFrameId) {
  await chrome.debugger.sendCommand({ tabId }, 'DOM.enable');
  const { backendNodeId } = await chrome.debugger.sendCommand({ tabId }, 'DOM.getFrameOwner', { frameId });
  if (!Number.isInteger(backendNodeId)) throw new Error('Could not locate the owner of the referenced frame.');
  const executionContextId = await isolatedContext(tabId, parentFrameId);
  const resolved = await chrome.debugger.sendCommand({ tabId }, 'DOM.resolveNode', { backendNodeId, executionContextId });
  const objectId = resolved.object?.objectId;
  if (!objectId) throw new Error('Could not resolve the owner of the referenced frame.');
  try {
    const result = await chrome.debugger.sendCommand({ tabId }, 'Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: `function() {
        const rect = this.getBoundingClientRect();
        let axisAligned = true;
        for (let node = this; node; node = node.parentElement || node.getRootNode()?.host || null) {
          const transform = getComputedStyle(node).transform;
          if (transform === 'none') continue;
          const matrix = new DOMMatrixReadOnly(transform);
          if (!matrix.is2D || Math.abs(matrix.b) > 0.000001 || Math.abs(matrix.c) > 0.000001 || matrix.a <= 0 || matrix.d <= 0) axisAligned = false;
        }
        return {
          x: rect.x, y: rect.y, width: rect.width, height: rect.height,
          clientLeft: this.clientLeft, clientTop: this.clientTop,
          offsetWidth: this.offsetWidth, offsetHeight: this.offsetHeight,
          axisAligned,
        };
      }`,
      returnByValue: true,
    });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? 'Could not read the owner of the referenced frame.');
    if (!result.result?.value) throw new Error('Could not read the owner of the referenced frame.');
    return result.result.value;
  } finally {
    await chrome.debugger.sendCommand({ tabId }, 'Runtime.releaseObject', { objectId }).catch(() => {});
  }
}

async function pageSnapshot(tabId, full, frameId = null, maxChars = 0) {
  const charLimit = Number.isInteger(maxChars) && maxChars > 0 ? Math.min(100000, maxChars) : 0;
  const frameInfo = await frameTreeInfo(tabId, frameId);
  const page = await evaluate(tabId, `(${collectPage.toString()})(${Boolean(full)}, ${MAX_CONTROLS}, null, ${charLimit})`, frameInfo.frameId);
  if (!page) throw new Error('Could not read this page.');
  const references = scopeControlReferences(
    page.refs.map((item) => ({ ...item, sensitive: isSensitiveField(item.meta) })),
    frameInfo.frameId,
    frameInfo.mainFrameId,
  );
  controlRefs.set(tabId, new Map(references.map(({ ref, index, fingerprint, meta, sensitive, frameId: targetFrameId, mainFrameId, isMainFrame }) => [
    ref,
    { index, fingerprint, meta, sensitive, frameId: targetFrameId, mainFrameId, isMainFrame },
  ])));
  return {
    tab_id: tabId,
    title: page.title,
    url: redactUrl(page.url).slice(0, 2000),
    frame_id: frameInfo.frameId,
    text: page.text.slice(0, maxChars > 0 ? Math.min(100000, maxChars) : full ? 30000 : 8000),
    elements: page.elements.map((element, index) => ({
      ...element,
      ref: references[index]?.ref,
      editable: references[index]?.meta.editable ?? false,
      sensitive: references[index]?.sensitive ?? false,
    })),
  };
}

async function targetMetrics(tabId, ref) {
  const references = controlRefs.get(tabId);
  const stored = references?.get(ref);
  if (!stored) throw new Error('Reference is missing or expired. Call browser_snapshot to get current references.');
  const frameInfo = await frameTreeInfo(tabId, stored.frameId);
  return resolveFrameControlTarget({
    reference: stored,
    frameInfo,
    evaluateTarget: (index, frameId) => evaluate(tabId, `(${collectPage.toString()})(false, ${MAX_CONTROLS}, ${index})`, frameId),
    getFrameOwner: (frameId, parentFrameId) => frameOwnerMetrics(tabId, frameId, parentFrameId),
  });
}

async function scrollControlIntoView(tabId, target) {
  const scrolled = await evaluate(
    tabId,
    `(${collectPage.toString()})(false, ${MAX_CONTROLS}, ${target.index}, 0, true)`,
    target.frameId,
  );
  if (!scrolled) throw new Error('The page changed after the snapshot. Call browser_snapshot and try again.');
  if (scrolled.inViewport !== true) throw new Error('browser_scroll_to could not bring the target into the viewport.');
  return scrolled;
}

async function ensureInputFocus(tabId, foreground = true) {
  if (!foreground) return false;
  return ensureTabForeground({
    tabId,
    getTab: (id) => chrome.tabs.get(id),
    updateTab: (id, props) => chrome.tabs.update(id, props),
    updateWindow: (id, props) => chrome.windows.update(id, props),
    getWindow: (id) => chrome.windows.get(id),
  });
}

async function clickAt(tabId, rect, { button = 'left', count = 1, modifiers = [], foreground = false } = {}) {
  const activated = foreground ? await ensureInputFocus(tabId) : false;
  const x = rect.x + rect.width / 2;
  const y = rect.y + rect.height / 2;
  const modifierBits = modifiers.reduce((bits, modifier) => bits | ({ Alt: 1, Control: 2, Meta: 4, Shift: 8 }[modifier] ?? 0), 0);
  const buttons = mouseButtonBits(button);
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 0, modifiers: modifierBits });
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons, clickCount: count, modifiers: modifierBits });
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: count, modifiers: modifierBits });
  return activated;
}

const CONTROL_ITEMS_EXPRESSION = `Array.from(document.querySelectorAll('a[href],button,input,textarea,select,[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="switch"],[tabindex]:not([tabindex="-1"])')).filter(el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0'; })`;

async function isDefaultActionControl(tabId, frameId, index) {
  return evaluate(tabId, `(() => { const items = ${CONTROL_ITEMS_EXPRESSION}; const el = items[${index}]; if (!el) return false; return Boolean((el.tagName === 'A' && el.getAttribute('href')) || (el.tagName === 'INPUT' && el.type === 'submit') || (el.tagName === 'BUTTON' && el.type === 'submit')); })()`, frameId);
}

async function isDownloadControl(tabId, frameId, index) {
  return evaluate(tabId, `(() => { const items = ${CONTROL_ITEMS_EXPRESSION}; const el = items[${index}]; return Boolean(el && el.tagName === 'A' && el.hasAttribute('download')); })()`, frameId);
}

async function isLinkControl(tabId, frameId, index) {
  return evaluate(tabId, `(() => { const items = ${CONTROL_ITEMS_EXPRESSION}; const el = items[${index}]; return Boolean(el && el.tagName === 'A' && el.getAttribute('href')); })()`, frameId);
}

async function activateDefaultControl(tabId, frameId, index) {
  const clicked = await evaluate(tabId, `(() => { const items = ${CONTROL_ITEMS_EXPRESSION}; const el = items[${index}]; if (!el) return false; el.focus({ preventScroll: true }); el.click(); return true; })()`, frameId);
  if (!clicked) throw new Error('Could not activate the link/submit control in the background.');
  return true;
}

async function steppedDrag(tabId, x1, y1, x2, y2) {
  const target = { tabId };
  const move = async (x, y) => chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
    type: 'mouseMoved', x, y, button: 'left', buttons: mouseButtonBits('left'), clickCount: 1,
  });
  await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: x1, y: y1, buttons: 0 });
  const steps = 12;
  let lastX = x1, lastY = y1;
  let failed = false;
  let failure;
  try {
    await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: x1, y: y1, button: 'left', buttons: mouseButtonBits('left'), clickCount: 1 });
    await new Promise((resolve) => setTimeout(resolve, 60));
    for (let index = 1; index <= steps; index += 1) {
      const progress = index / steps;
      const x = x1 + (x2 - x1) * progress;
      const y = y1 + (y2 - y1) * progress;
      await move(x, y);
      lastX = x;
      lastY = y;
      await new Promise((resolve) => setTimeout(resolve, 32));
    }
  } catch (error) {
    failed = true;
    failure = error;
  } finally {
    try {
      await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: lastX, y: lastY, button: 'left', buttons: 0, clickCount: 1 });
    } catch (error) {
      if (!failed) {
        failed = true;
        failure = error;
      }
    }
  }
  if (failed) throw failure;
}

async function pressKey(tabId, key, modifiers = []) {
  const modifierBits = modifiers.reduce((bits, modifier) => bits | ({ Alt: 1, Control: 2, Meta: 4, Shift: 8 }[modifier] ?? 0), 0);
  const code = ({ Enter: 'Enter', Escape: 'Escape', Tab: 'Tab', Backspace: 'Backspace', Delete: 'Delete', ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown', ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown', Space: 'Space' })[key]
    ?? (/^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : /^\d$/.test(key) ? `Digit${key}` : undefined);
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', { type: 'keyDown', key, code, modifiers: modifierBits });
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', { type: 'keyUp', key, code, modifiers: modifierBits });
}

async function waitForDocumentReady(tabId) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      if (await evaluate(tabId, 'document.readyState') === 'complete') return;
    } catch {
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function describeTab(tabId) {
  const page = await evaluate(tabId, '({ title: document.title, url: location.href })');
  return { id: tabId, title: redactTitleText(String(page?.title ?? ''), 300), url: redactUrl(String(page?.url ?? '')).slice(0, 2000), selected: tabId === selectedTabId, target_id: targetIdFor(tabId) };
}

function flattenFrames(node, depth = 0, parentId = null, rows = []) {
  if (!node?.frame || depth > MAX_FRAME_DEPTH || rows.length >= 200) return rows;
  const frame = node.frame;
  rows.push({ id: String(frame.id), parent_id: parentId, name: String(frame.name ?? '').slice(0, 200), url: redactUrl(String(frame.url ?? '')).slice(0, 2000), security_origin: String(frame.securityOrigin ?? '').slice(0, 300) });
  for (const child of node.childFrames ?? []) flattenFrames(child, depth + 1, frame.id, rows);
  return rows;
}

// PRIV-02: summarizeTab redacts URLs but leaves titles raw; titles are
// page-controlled untrusted text, so every tab-shaped result passes through
// the shared metadata policy (which also re-redacts URLs idempotently).
function summarizeTabRedacted(tab, options) {
  return redactTabRecord(summarizeTab(tab, options));
}

// SEC-08: stable CDP target id for a tab, when the extension has resolved it.
// Additive metadata only; never used to select a tab by URL/title.
function targetIdFor(tabId) {
  return attachedTargets.get(tabId) ?? null;
}

async function getTabMetadata() {
  const tabs = await chrome.tabs.query({});
  return tabs.map((tab) => summarizeTabRedacted(tab, { selectedTabId, attached: attachedTabs.has(tab.id), targetId: targetIdFor(tab.id) }));
}

async function frameList(tabId) {
  const { frameTree } = await chrome.debugger.sendCommand({ tabId }, 'Page.getFrameTree');
  return flattenFrames(frameTree);
}

async function pageFind(tabId, query, frameId, limit) {
  const serialized = JSON.stringify(query);
  return evaluate(tabId, `(() => {
    const needle = ${serialized}.toLocaleLowerCase();
    const text = document.body?.innerText ?? '';
    const lower = text.toLocaleLowerCase();
    const results = [];
    let offset = 0;
    while (results.length < ${limit}) {
      const index = lower.indexOf(needle, offset);
      if (index < 0) break;
      results.push({ index, text: text.slice(Math.max(0, index - 100), Math.min(text.length, index + needle.length + 100)).replace(/\\s+/g, ' ').trim() });
      offset = index + Math.max(needle.length, 1);
    }
    return { query: ${serialized}, matches: results, total_text_chars: text.length };
  })()`, frameId);
}

async function accessibilitySnapshot(tabId, maxNodes = 500) {
  const { nodes = [] } = await chrome.debugger.sendCommand({ tabId }, 'Accessibility.getFullAXTree');
  return nodes.slice(0, Math.min(2000, maxNodes)).map((node) => ({
    node_id: String(node.nodeId ?? ''),
    parent_id: node.parentId == null ? null : String(node.parentId),
    role: String(node.role?.value ?? '').slice(0, 100),
    name: String(node.name?.value ?? '').slice(0, 500),
    ignored: node.ignored === true,
    child_ids: (node.childIds ?? []).slice(0, 100).map(String),
  }));
}

async function waitForFieldValue(tabId, frameId, index, expected) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    try {
      const snapshot = await evaluate(tabId, `(${collectPage.toString()})(false, ${MAX_CONTROLS}, ${index}, 0, false, true)`, frameId);
      if (snapshot?.value === expected) return true;
    } catch {
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

async function setFileInputFiles(tabId, target, files) {
  const contextId = await isolatedContext(tabId, target.frameId);
  const selector = 'a[href],button,input,textarea,select,[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="switch"],[tabindex]:not([tabindex="-1"])';
  const visible = (element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
  };
  const resolve = `(async () => {
    const visible = (element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
    };
    const items = Array.from(document.querySelectorAll(${JSON.stringify(selector)})).filter(visible);
    const el = items[${target.index}];
    if (!el || el.tagName !== 'INPUT' || el.type.toLowerCase() !== 'file') throw new Error('File input expired. Call browser_snapshot to refresh references.');
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
    await new Promise((resolveWait) => setTimeout(resolveWait, 150));
    return el;
  })()`;
  const response = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
    expression: resolve,
    contextId,
    returnByValue: false,
    awaitPromise: true,
  });
  if (response.exceptionDetails) {
    throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text ?? 'Could not resolve the file input.');
  }
  const objectId = response.result?.objectId;
  if (!objectId) throw new Error('Could not resolve the file input.');
  try {
    await chrome.debugger.sendCommand({ tabId }, 'DOM.setFileInputFiles', { objectId, files: files.map((file) => String(file)) });
    await evaluate(tabId, `(() => {
      const visible = (element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
      };
      const items = Array.from(document.querySelectorAll(${JSON.stringify(selector)})).filter(visible);
      const el = items[${target.index}];
      if (!el || el.tagName !== 'INPUT' || el.type.toLowerCase() !== 'file') throw new Error('File input expired after upload.');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`, target.frameId);
    const uploaded = await evaluate(tabId, `(() => {
      const visible = (element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
      };
      const items = Array.from(document.querySelectorAll(${JSON.stringify(selector)})).filter(visible);
      const el = items[${target.index}];
      if (!el || el.tagName !== 'INPUT' || el.type.toLowerCase() !== 'file') throw new Error('File input expired after upload.');
      return Array.from(el.files).map((file) => ({ name: file.name, size: file.size }));
    })()`, target.frameId);
    if (!Array.isArray(uploaded) || uploaded.length !== files.length) throw new Error('The file input did not retain the selected files.');
    return uploaded;
  } finally {
    await chrome.debugger.sendCommand({ tabId }, 'Runtime.releaseObject', { objectId }).catch(() => {});
  }
}

async function fillControl(tabId, ref, text, clear = true, foreground = false) {
  if (typeof text !== 'string') throw new TypeError('text is required and must be a string.');
  if (typeof clear !== 'boolean') throw new TypeError('clear must be a boolean.');
  const value = text;
  if (value.length > 20000) throw new Error('Text exceeds the 20,000-character limit.');
  const target = await targetMetrics(tabId, ref);
  const sensitive = target.sensitive || isSensitiveField(target.meta);
  const { allowSensitiveFields = false } = await chrome.storage.local.get('allowSensitiveFields').catch(() => ({}));
  if (sensitive && allowSensitiveFields !== true) throw new Error('Typing into password, code, or financial-data fields is disabled in extension options.');
  if (!isWritableField(target.meta, { allowSensitive: allowSensitiveFields === true })) throw new Error('The reference does not identify a writable input field.');
  let verified = false;
  let activated = false;
  for (let attempt = 0; attempt < 2 && !verified; attempt += 1) {
    await scrollControlIntoView(tabId, target);
    const visibleTarget = await targetMetrics(tabId, ref);
    activated = await withPreparedAction({
      tabId,
      foreground,
      frameId: visibleTarget.frameId,
      rect: visibleTarget.rect,
      action: 'click',
      params: {},
      refresh: async () => ({ rect: (await targetMetrics(tabId, ref)).rect }),
      run: (currentRect, params, foreground) => clickAt(tabId, currentRect, { foreground }),
    });
    if (clear) {
      await withPreparedAction({
        tabId,
        foreground,
        frameId: visibleTarget.frameId,
        rect: visibleTarget.rect,
        action: 'type',
        params: { textLength: 0 },
        refresh: async () => ({ rect: (await targetMetrics(tabId, ref)).rect }),
        run: async (rect, params, foreground) => {
          if (foreground) {
            await ensureInputFocus(tabId, true);
            await pressKey(tabId, 'a', ['Control']);
            await pressKey(tabId, 'Backspace');
            return;
          }
          const cleared = await evaluate(tabId, `(() => { const items = Array.from(document.querySelectorAll('a[href],button,input,textarea,select,[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="switch"],[tabindex]:not([tabindex="-1"])')).filter(el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0'; }); const el = items[${visibleTarget.index}]; if (!el || !('value' in el)) return false; el.focus(); el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`, visibleTarget.frameId);
          if (!cleared) throw new Error('Could not clear the field in the background.');
        },
      });
    }
    await withPreparedAction({
      tabId,
      foreground,
      frameId: visibleTarget.frameId,
      rect: visibleTarget.rect,
      action: 'type',
      params: { textLength: value.length },
      refresh: async () => ({ rect: (await targetMetrics(tabId, ref)).rect }),
      run: async (rect, params, foreground) => {
          if (foreground) {
            await ensureInputFocus(tabId, true);
            await chrome.debugger.sendCommand({ tabId }, 'Input.insertText', { text: value });
            return;
          }
          const typed = await evaluate(tabId, `(() => { const items = Array.from(document.querySelectorAll('a[href],button,input,textarea,select,[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="switch"],[tabindex]:not([tabindex="-1"])')).filter(el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0'; }); const el = items[${visibleTarget.index}]; if (!el || !('value' in el)) return false; el.focus(); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`, visibleTarget.frameId);
          if (!typed) throw new Error('Could not set the field value in the background.');
        },
    });
    verified = await waitForFieldValue(tabId, visibleTarget.frameId, visibleTarget.index, value);
  }
  if (!verified) throw new Error('The page did not retain the value after filling. The page may normalize input or the reference may be stale; call browser_snapshot to refresh it.');
  return { ref, filled: true, verified: true, activated };
}

async function selectControl(tabId, ref, values, foreground = false) {
  validateStringValues(values, { operation: 'browser select action' });
  const target = await targetMetrics(tabId, ref);
  if (target.meta.tag !== 'select') throw new Error('The reference does not identify a select control.');
  const expression = `(() => { const items = Array.from(document.querySelectorAll('a[href],button,input,textarea,select,[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="switch"],[tabindex]:not([tabindex="-1"])')).filter(el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0'; }); const el = items[${target.index}]; if (!el || el.tagName !== 'SELECT') throw new Error('Select control expired.'); const wanted = ${JSON.stringify(values)}; for (const option of el.options) option.selected = wanted.includes(option.value); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return Array.from(el.selectedOptions).map(option => ({value: option.value, label: option.label})); })()`;
  const selected = await withPreparedAction({
    tabId,
    foreground,
    frameId: target.frameId,
    rect: target.rect,
    action: 'select',
    params: { values },
    refresh: async () => ({ rect: (await targetMetrics(tabId, ref)).rect }),
    run: () => evaluate(tabId, expression, target.frameId),
  });
  return { ref, selected };
}

async function setChecked(tabId, ref, checked, foreground = false) {
  if (typeof checked !== 'boolean') throw new TypeError('checked is required and must be a boolean.');
  const initial = await targetMetrics(tabId, ref);
  const controlType = initial.meta.type.toLowerCase();
  const controlRole = initial.meta.role.toLowerCase();
  if (!['checkbox', 'radio'].includes(controlType) && !['checkbox', 'radio'].includes(controlRole)) throw new Error('The reference is not a checkbox or radio control.');
  await scrollControlIntoView(tabId, initial);
  const target = await targetMetrics(tabId, ref);
  const expression = `(() => { const items = Array.from(document.querySelectorAll('a[href],button,input,textarea,select,[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="switch"],[tabindex]:not([tabindex="-1"])')).filter(el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0'; }); const el = items[${target.index}]; return Boolean(el?.checked ?? el?.getAttribute('aria-checked') === 'true'); })()`;
  const current = await evaluate(tabId, expression, target.frameId);
  const isRadio = controlType === 'radio' || controlRole === 'radio';
  let activated = false;
  let actual = current;
  for (let attempt = 0; attempt < 3 && actual !== checked; attempt += 1) {
    if (shouldClickForCheckedState({ current: actual, desired: checked, isRadio })) {
      activated = await withPreparedAction({
        tabId,
        foreground,
        frameId: target.frameId,
        rect: target.rect,
        action: 'check',
        params: { desired: checked },
        refresh: async () => ({ rect: (await targetMetrics(tabId, ref)).rect }),
        run: (currentRect, params, foreground) => clickAt(tabId, currentRect, { foreground }),
      });
    }
    if (actual !== checked) await new Promise((resolve) => setTimeout(resolve, 50));
    actual = await evaluate(tabId, expression, target.frameId);
  }
  if (actual !== checked) {
    actual = await evaluate(tabId, `(() => {
      const items = Array.from(document.querySelectorAll('a[href],button,input,textarea,select,[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="switch"],[tabindex]:not([tabindex="-1"])')).filter(el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0'; });
      const el = items[${target.index}];
      if (!el) return false;
      if ('checked' in el) el.checked = ${checked ? 'true' : 'false'};
      if (el.getAttribute?.('role') === 'checkbox' || el.getAttribute?.('role') === 'radio') el.setAttribute('aria-checked', ${checked ? 'true' : 'false'});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return Boolean(el.checked ?? el.getAttribute?.('aria-checked') === 'true');
    })()`, target.frameId);
  }
  if (actual !== checked) throw new Error('The control did not reach the requested checked state.');
  return { ref, checked: actual, activated };
}

async function waitForCondition(tabId, params = {}) {
  const condition = params.condition ?? 'load';
  const timeout = Math.min(30000, Math.max(100, Number(params.timeout_ms) || 10000));
  if (condition === 'delay') {
    const delay = Math.min(30000, Math.max(0, Number(params.delay_ms) || 0));
    await new Promise((resolve) => setTimeout(resolve, delay));
    return { condition, met: true };
  }
  const deadline = Date.now() + timeout;
  const expectedText = String(params.text ?? '').toLocaleLowerCase();
  const storedReference = typeof params.ref === 'string' ? controlRefs.get(tabId)?.get(params.ref) : null;
  if (params.ref && !storedReference) throw new Error('Reference is missing or expired. Call browser_snapshot to get current references.');
  if (storedReference && params.frame_id && params.frame_id !== storedReference.frameId) {
    throw new Error('The reference belongs to a different frame. Call browser_snapshot for the requested frame.');
  }
  const frameId = storedReference?.frameId ?? params.frame_id ?? null;
  while (Date.now() < deadline) {
    try {
      let met = false;
      if (condition === 'load') met = await evaluate(tabId, 'document.readyState === "complete"', frameId);
      else if (condition === 'text' || condition === 'textGone') {
        const hasText = await evaluate(tabId, `String(document.body?.innerText ?? '').toLocaleLowerCase().includes(${JSON.stringify(expectedText)})`, frameId);
        met = condition === 'text' ? hasText : !hasText;
      } else if (condition === 'element' || condition === 'elementGone') {
        const expression = storedReference
          ? `(${collectPage.toString()})(false, ${MAX_CONTROLS}, null).refs.some(item => item.index === ${storedReference.index} && item.fingerprint === ${JSON.stringify(storedReference.fingerprint)})`
          : `Boolean(document.querySelector(${JSON.stringify(params.selector)}))`;
        const exists = await evaluate(tabId, expression, frameId);
        met = condition === 'element' ? exists : !exists;
      } else if (condition === 'url') {
        const currentUrl = await evaluate(tabId, 'location.href', frameId);
        met = String(currentUrl).includes(String(params.url ?? ''));
      }
      if (met) return { condition, met: true };
    } catch {
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return { condition, met: false, timed_out: true };
}

function screenshotClip(content, maxWidth) {
  const width = Number(content?.width);
  const height = Number(content?.height);
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) return null;
  const x = Number.isFinite(Number(content?.x)) ? Number(content.x) : 0;
  const y = Number.isFinite(Number(content?.y)) ? Number(content.y) : 0;
  const scale = maxWidth === null ? 1 : Math.min(1, maxWidth / width);
  return { x, y, width, height, scale };
}

async function viewportScroll(tabId) {
  const scroll = await evaluate(tabId, '({ x: window.scrollX, y: window.scrollY })').catch(() => null);
  return { x: Number(scroll?.x) || 0, y: Number(scroll?.y) || 0 };
}

async function captureScreenshot(tabId, params = {}) {
  const format = ['png', 'jpeg', 'webp'].includes(params.format) ? params.format : 'png';
  const quality = Math.min(100, Math.max(1, Number(params.quality) || 85));
  const maxWidth = Number.isInteger(params.max_width) ? Math.min(4000, Math.max(100, params.max_width)) : null;
  // Clips are expressed in document coordinates. Use captureBeyondViewport for
  // full-page and element captures so the whole region is rendered even when the
  // target extends past the viewport, and add the scroll offsets for viewport
  // captures scaled with max_width.
  const options = { format, captureBeyondViewport: params.full_page === true || Boolean(params.ref), fromSurface: true };
  // A tab that is not active in its window may not produce a compositor frame,
  // so Page.captureScreenshot can wait indefinitely. Activate it for the capture
  // and restore the previously active tab of that window afterwards.
  let restoreTabId = null;
  let overlayHidden = false;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.active !== true && Number.isInteger(tab.windowId)) {
      const activeTabs = await chrome.tabs.query({ windowId: tab.windowId, active: true }).catch(() => []);
      restoreTabId = activeTabs[0]?.id ?? null;
      await chrome.tabs.update(tabId, { active: true });
      // Wait until the newly active tab has settled at the window viewport size;
      // capturing mid-resize yields a baseline with the wrong dimensions.
      let previousSize = '';
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const size = await evaluate(tabId, '`${innerWidth}x${innerHeight}`').catch(() => '');
        if (size && size === previousSize) break;
        previousSize = size;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    if (params.full_page === true || maxWidth !== null && !params.ref) {
      const metrics = await chrome.debugger.sendCommand({ tabId }, 'Page.getLayoutMetrics');
      const visual = metrics.cssVisualViewport;
      const content = params.full_page === true
        ? metrics.cssContentSize ?? metrics.contentSize
        : metrics.cssLayoutViewport && Number.isFinite(metrics.cssLayoutViewport.width) && Number.isFinite(metrics.cssLayoutViewport.height)
          ? metrics.cssLayoutViewport
          : visual ? { width: visual.clientWidth, height: visual.clientHeight } : metrics.cssLayoutViewport ?? visual;
      // Some CDP responses expose a viewport with width but no height; never emit an
      // incomplete clip object, which Page.captureScreenshot rejects as an invalid binding.
      const scroll = params.full_page === true ? { x: 0, y: 0 } : await viewportScroll(tabId);
      const clip = screenshotClip({
        x: (Number(content?.x) || 0) + scroll.x,
        y: (Number(content?.y) || 0) + scroll.y,
        width: content?.width,
        height: content?.height,
      }, maxWidth);
      if (clip) options.clip = clip;
    } else if (params.ref) {
      const target = await targetMetrics(tabId, params.ref);
      const scroll = await viewportScroll(tabId);
      const rect = target?.rect;
      const clip = rect
        ? screenshotClip({
            x: (Number(rect.x) || 0) + scroll.x,
            y: (Number(rect.y) || 0) + scroll.y,
            width: rect.width,
            height: rect.height,
          }, maxWidth)
        : null;
      if (clip) options.clip = clip;
    }
    if (format !== 'png') options.quality = quality;
    // Dev/verification mode: keep the Hermes overlay visible in the capture
    // instead of hiding and restoring it around Page.captureScreenshot.
    const keepOverlay = params.include_overlay === true;
    const overlayAttached = Boolean(visualContexts.get(tabId));
    if (!keepOverlay && overlayAttached) {
      await evaluateVisual(tabId, visualFlashExpression('start')).catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 180));
    }
    if (!keepOverlay && overlayAttached) {
      overlayHidden = await setOverlayCaptureHidden(tabId, true).catch(() => false);
      if (!overlayHidden) throw new Error('Could not hide the Hermes overlay before screenshot capture.');
      const painted = await waitForOverlayPaint(tabId);
      if (!painted) throw new Error('Could not confirm the Hermes overlay was hidden before screenshot capture.');
    }
    const result = await chrome.debugger.sendCommand({ tabId }, 'Page.captureScreenshot', options);
    if (result.data.length > 8_000_000) throw new Error('Screenshot exceeds the 8 MB transfer limit. Use a smaller viewport or omit full_page.');
    return { mimeType: format === 'jpeg' ? 'image/jpeg' : format === 'webp' ? 'image/webp' : 'image/png', data: result.data };
  } finally {
    if (overlayHidden) {
      await setOverlayCaptureHidden(tabId, false).catch(() => false);
      if (visualContexts.get(tabId)) {
        await evaluateVisual(tabId, visualFlashExpression('end')).catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 200));
        await evaluateVisual(tabId, visualEndExpression({ action: 'screenshot' })).catch(() => {});
      }
    }
    if (restoreTabId && restoreTabId !== tabId) {
      await chrome.tabs.update(restoreTabId, { active: true }).catch(() => {});
    }
  }
}

function recordTabRequest(tabId, requestId, patch) {
  let log = requestLogs.get(tabId);
  if (!log) {
    log = createRequestLog();
    requestLogs.set(tabId, log);
  }
  return recordLogRequest(log, requestId, patch);
}

function consoleArgument(value) {
  if (value && Object.hasOwn(value, 'value')) {
    const item = value.value;
    if (item && typeof item === 'object') return redactBodyText(JSON.stringify(item), 'application/json', 2000);
    return redactBodyText(String(item ?? ''), 'text/plain', 2000);
  }
  return redactBodyText(String(value?.description ?? value?.type ?? ''), 'text/plain', 2000);
}

function appendConsole(tabId, level, text) {
  const rows = consoleLogs.get(tabId) ?? [];
  rows.push({ timestamp: Date.now(), level, text: redactBodyText(text, 'text/plain', 4000) });
  if (rows.length > 500) rows.splice(0, rows.length - 500);
  consoleLogs.set(tabId, rows);
}

async function handleRequest(message) {
  const params = message.params && typeof message.params === 'object' ? message.params : {};
  const method = message.method;

  // SEC-13/REL-13 earliest boundary: an ephemeral watcher is memory-only.
  // This structured rejection precedes confirmation, dry-run planning, tab
  // inventory/attach, output-path resolution, state, and every Chrome API.
  if (method === 'browser.watch.events_start' && params.persist === false && params.output_dir) {
    const error = new Error('persist:false watchers are memory-only: output_dir requires persist:true (the default). Omit output_dir for an ephemeral watcher.');
    error.code = 'EPHEMERAL_OUTPUT_DIR_FORBIDDEN';
    error.category = 'tool';
    error.recoveryRequired = false;
    error.transient = false;
    throw error;
  }
  if (params.dry_run !== undefined && typeof params.dry_run !== 'boolean') {
    const error = new Error('dry_run must be a boolean.');
    error.code = 'VALIDATION_ERROR';
    error.category = 'tool';
    throw error;
  }

  // browser_batch is itself an approved automation exception, but every
  // nested target keeps its own policy. Validate and preflight the COMPLETE
  // batch before tab resolution or the first transient step, preventing a
  // later unconfirmed write from leaving earlier partial side effects.
  if (method === 'browser.batch') {
    const steps = validateBatchSteps(params);
    if (params.dry_run === true) {
      return {
        ok: true,
        dry_run: true,
        tool: 'browser_batch',
        action: null,
        confirm: params.confirm ?? null,
        confirm_required: false,
        completed: 0,
        total: steps.length,
        planned: steps.map((step, index) => ({
          index,
          action: step.action,
          planned: true,
          confirm_required: sec13BatchStepPolicy(step, params.tab_id).confirmationRequired,
        })),
        note: 'No batch step was executed.',
      };
    }
    assertSec13BatchConfirmed(steps, params.tab_id);
  }

  // Independent extension defense-in-depth. This is deliberately before all
  // operation-specific branches and resolveRoutedTabId: denial/dry-run cannot
  // perform inventory, attach, CDP, storage, process, token, or other writes.
  const sec13Policy = sec13BridgePolicy(method, params);
  if (params.dry_run === true && !sec13Policy.actionReadOnly) {
    return sec13DryRunPlan(sec13Policy, params);
  }
  assertSec13PolicyConfirmed(sec13Policy, params);

  if (method === 'browser.watch.events_start') {
    const { tabId } = await resolveRoutedTabId(method, params);
    eventStreamTabs.add(tabId);
    return { tab_id: tabId, mode: 'events', streaming: true };
  }
  if (method === 'browser.watch.events_stop') {
    const { tabId } = await resolveRoutedTabId(method, params);
    eventStreamTabs.delete(tabId);
    return { tab_id: tabId, mode: 'events', streaming: false };
  }

  if (method === 'browser.trace') {
    const { tabId } = await resolveRoutedTabId(method, params);
    return runtimeTraceAlias.handle(tabId, params);
  }

  if (method === 'browser.extension') {
    const action = params.action ?? 'status';
    if (action === 'status') {
      const manifest = chrome.runtime.getManifest();
      return {
        id: chrome.runtime.id,
        name: String(manifest.name ?? ''),
        version: String(manifest.version ?? ''),
        manifest_version: Number(manifest.manifest_version ?? 0),
        reload_available: true,
        manual_reload_required: true,
      };
    }
    if (action === 'open_page') {
      if (params.confirm !== true) throw new Error('browser_extension open_page requires confirm: true.');
      const url = `chrome://extensions/?id=${chrome.runtime.id}`;
      const tab = await chrome.tabs.create({ url, active: true });
      return { opened: true, tab_id: tab.id ?? null, url, manual_reload_required: true };
    }
    if (action === 'reload') {
      if (params.confirm !== true) throw new Error('browser_extension reload requires confirm: true.');
      setTimeout(() => chrome.runtime.reload(), 500);
      return { reloading: true, confirm: true, note: 'The extension will reload and reconnect; active extension state resets.' };
    }
    throw new Error('browser_extension action must be status, open_page, or reload.');
  }

  if (method === 'browser.tab_groups') {
    const action = params.action ?? 'list';
    if (action === 'list') {
      const groups = await loadSavedTabGroups();
      return { groups: groups.map(summarizeSavedGroup) };
    }
    if (action === 'save') {
      // Saving a group reads and persists every tab URL in it; gate the whole
      // action on explicit consent so the group_id path cannot bypass attach/
      // consent enforcement (adversarial review).
      if (params.confirm !== true) throw new Error('browser.tab_groups save requires confirm: true.');
      let groupId = Number.isInteger(params.group_id) ? params.group_id : null;
      if (groupId === null) {
        const { tabId } = await resolveRoutedTabId(method, { ...params, action: 'save' });
        const tab = await chrome.tabs.get(tabId);
        if (!Number.isInteger(tab.groupId) || tab.groupId < 0) throw new Error('The selected tab is not in a tab group.');
        groupId = tab.groupId;
      }
      const group = await chrome.tabGroups.get(groupId);
      const rows = await chrome.tabs.query({ groupId });
      const tabs = [];
      for (const tab of rows) {
        let url;
        try { url = normalizeBrowserUrl(tab.url); } catch { continue; }
        tabs.push({ url: String(url).slice(0, 4000), title: String(tab.title ?? '').slice(0, 300) });
        if (tabs.length >= 100) break;
      }
      if (!tabs.length) throw new Error('The tab group has no restorable http(s) or file tabs.');
      const groups = await loadSavedTabGroups();
      if (groups.length >= 50) throw new Error('At most 50 saved tab groups can be stored; delete one first.');
      const saved = {
        id: `group_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`,
        name: String(group.title ?? '').slice(0, 80),
        color: String(group.color ?? 'blue').slice(0, 20),
        tabs,
        createdAt: Date.now(),
      };
      groups.push(saved);
      await writeSavedTabGroups(groups);
      return { saved_id: saved.id, ...summarizeSavedGroup(saved) };
    }
    if (action === 'restore') {
      const groups = await loadSavedTabGroups();
      const saved = groups.find((group) => group.id === String(params.saved_id ?? ''));
      if (!saved) throw new Error('Saved tab group not found.');
      const tabIds = [];
      for (const entry of saved.tabs ?? []) {
        let url;
        try { url = normalizeBrowserUrl(entry.url); } catch { continue; }
        const tab = await chrome.tabs.create({ url, active: false });
        if (Number.isInteger(tab.id)) tabIds.push(tab.id);
        if (tabIds.length >= 100) break;
      }
      if (!tabIds.length) throw new Error('The saved tab group has no valid tabs to restore.');
      const groupId = await chrome.tabs.group({ tabIds });
      const color = ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'].includes(saved.color) ? saved.color : 'blue';
      await chrome.tabGroups.update(groupId, { title: String(saved.name || 'Restored group').slice(0, 80), color }).catch(() => {});
      return { saved_id: saved.id, group_id: groupId, opened: tabIds.length, tab_ids: tabIds, name: saved.name, color };
    }
    if (action === 'delete') {
      const savedId = String(params.saved_id ?? '');
      const groups = await loadSavedTabGroups();
      const next = groups.filter((group) => group.id !== savedId);
      if (next.length === groups.length) throw new Error('Saved tab group not found.');
      await writeSavedTabGroups(next);
      return { saved_id: savedId, deleted: true };
    }
    if (action === 'update') {
      const savedId = String(params.saved_id ?? '');
      const groups = await loadSavedTabGroups();
      const index = groups.findIndex((group) => group.id === savedId);
      if (index < 0) throw new Error('Saved tab group not found.');
      if (params.name !== undefined) groups[index].name = String(params.name).slice(0, 80);
      if (params.color !== undefined) groups[index].color = String(params.color).slice(0, 20);
      await writeSavedTabGroups(groups);
      return { saved_id: groups[index].id, ...summarizeSavedGroup(groups[index]) };
    }
    if (action === 'reorder') {
      const savedId = String(params.saved_id ?? '');
      const groups = await loadSavedTabGroups();
      const saved = groups.find((group) => group.id === savedId);
      if (!saved) throw new Error('Saved tab group not found.');
      const order = Array.isArray(params.tab_order) ? params.tab_order.filter((url) => typeof url === 'string') : [];
      if (!order.length) throw new Error('Provide tab_order with the saved tab URLs in the new order.');
      const existing = saved.tabs ?? [];
      // Never inject arbitrary/active URLs into a saved group: every requested
      // URL must already be one of the saved entries (adversarial review).
      const unknown = order.filter((url) => !existing.some((entry) => entry.url === url));
      if (unknown.length) throw new Error('tab_order contains URLs that are not part of the saved group.');
      saved.tabs = order.map((url) => existing.find((entry) => entry.url === url));
      await writeSavedTabGroups(groups);
      return { saved_id: saved.id, tab_urls: saved.tabs.map((entry) => redactUrl(String(entry.url ?? '')).slice(0, 4000)) };
    }
    throw new Error('browser_tab_groups action must be save, list, restore, delete, update, or reorder.');
  }

  if (method === 'browser.network_intercept') {
    return networkInterceptTools.run(method, params);
  }

  if (method === 'browser.tabs') {
    const tabs = await chrome.tabs.query({});
    const nextSelectedTabId = chooseDefaultTabId(selectedTabId, tabs);
    if (selectedTabId !== nextSelectedTabId) {
      selectedTabId = nextSelectedTabId;
      await saveAttachedTabs();
    }
    return getTabMetadata();
  }
  if (method === 'browser.tabs.open') {
    const url = normalizeBrowserUrl(params.url ?? 'about:blank');
    const tab = await chrome.tabs.create({ url, active: params.focus !== false });
    selectedTabId = tab.id;
    await waitForTabUrl({ tabId: tab.id, url, getTab: (id) => chrome.tabs.get(id), timeoutMs: 3000 });
    await attachActiveTab(tab);
    return summarizeTabRedacted(await chrome.tabs.get(tab.id), { selectedTabId, attached: true, targetId: targetIdFor(tab.id) });
  }
  if (method === 'browser.tabs.group' || method === 'browser.tabs.ungroup') {
    const tabIds = requireValidTabIds(params.tab_ids, { method });
    const openTabs = await Promise.all(tabIds.map((id) => chrome.tabs.get(id).catch(() => null)));
    if (openTabs.some((tab) => !tab)) throw new Error('One or more requested tabs no longer exist.');
    await assertTabsAttached(tabIds, method);
    if (method === 'browser.tabs.ungroup') {
      await chrome.tabs.ungroup(tabIds);
      return { tab_ids: tabIds, ungrouped: true };
    }
    const groupId = await chrome.tabs.group({ tabIds });
    const groupUpdate = { title: String(params.title ?? 'Hermes task').slice(0, 80) };
    if (params.color !== undefined) groupUpdate.color = params.color;
    if (params.collapsed !== undefined) groupUpdate.collapsed = params.collapsed !== false;
    await chrome.tabGroups.update(groupId, groupUpdate);
    return { tab_ids: tabIds, group_id: groupId };
  }
  if (method === 'browser.tabs.close') {
    if (!Number.isInteger(params.tab_id) || params.tab_id < 1) throw new Error('Provide a positive integer tab_id from browser_tabs.');
    // Fail closed on duplicate/ambiguous tab ids before closing anything.
    assertUniqueTabIds(await chrome.tabs.query({}));
    await chrome.tabs.get(params.tab_id);
    requireAttached(params.tab_id);
    await chrome.tabs.remove(params.tab_id);
    if (attachedTabs.has(params.tab_id)) removeAttachedTab(params.tab_id);
    return { tab_id: params.tab_id, closed: true };
  }
  if (method === 'browser.tabs.pin' || method === 'browser.tabs.unpin') {
    const { tabId } = await resolveRoutedTabId(method, params);
    const pinned = method === 'browser.tabs.pin';
    await chrome.tabs.update(tabId, { pinned });
    return { tab_id: tabId, pinned };
  }
  if (method === 'browser.tabs.duplicate') {
    const { tabId } = await resolveRoutedTabId(method, params);
    const duplicated = await chrome.tabs.duplicate(tabId);
    // SEC-09: the source tab must be attached, but the new copy is NOT
    // auto-attached (attach-on-demand is reserved for the select/open consent
    // paths). Report its real attachment state and stable target id.
    return {
      tab_id: tabId,
      new_tab_id: duplicated.id,
      tab: summarizeTabRedacted(await chrome.tabs.get(duplicated.id), { selectedTabId, attached: attachedTabs.has(duplicated.id), targetId: attachedTargets.get(duplicated.id) ?? null }),
    };
  }
  if (method === 'browser.tabs.move') {
    const { tabId } = await resolveRoutedTabId(method, params);
    const move = {};
    if (params.window_id !== undefined) {
      if (!Number.isInteger(params.window_id) || params.window_id < 1) throw new Error('window_id must be a positive tab window id.');
      move.windowId = params.window_id;
    }
    if (params.index !== undefined) {
      if (!Number.isInteger(params.index) || params.index < -1 || params.index > 100000) throw new Error('index must be -1 (append) or between 0 and 100000.');
      move.index = params.index;
    }
    if (move.windowId === undefined && move.index === undefined) throw new Error('Provide window_id and/or index to move a tab.');
    const moved = await chrome.tabs.move(tabId, move);
    return { tab_id: tabId, window_id: moved.windowId, index: moved.index };
  }
  if (method === 'browser.tabs.close_many') {
    const tabIds = requireValidTabIds(params.tab_ids, { method });
    const openTabs = await Promise.all(tabIds.map((id) => chrome.tabs.get(id).catch(() => null)));
    if (openTabs.some((tab) => !tab)) throw new Error('One or more requested tabs no longer exist.');
    await assertTabsAttached(tabIds, method);
    await chrome.tabs.remove(tabIds);
    for (const tabId of tabIds) if (attachedTabs.has(tabId)) removeAttachedTab(tabId);
    return { closed: tabIds.length, tab_ids: tabIds };
  }
  if (method === 'browser.tabs.discard' || method === 'browser.tabs.restore') {
    const rawIds = Array.isArray(params.tab_ids) ? params.tab_ids : (params.tab_id !== undefined && params.tab_id !== null ? [params.tab_id] : []);
    const tabIds = requireValidTabIds(rawIds, { method });
    const existingTabs = await chrome.tabs.query({});
    const existingIds = new Set(existingTabs.map((tab) => tab.id));
    const missingIds = tabIds.filter((id) => !existingIds.has(id));
    if (missingIds.length) {
      return { restored: 0, discarded: 0, tab_ids: tabIds, missing_ids: missingIds };
    }
    if (method === 'browser.tabs.discard') {
      // Arbitrary operation on live tabs: require attached/approved, then
      // detach + discard. Use the stable id Chrome returns; never re-map by
      // URL/title heuristics (adversarial review: URL mapping can pick wrong tab).
      await assertTabsAttached(tabIds, method);
      const discardedIds = [];
      const replaced = [];
      for (const tabId of tabIds) {
        if (attachedTabs.has(tabId)) await detachTab(tabId);
        const discarded = await chrome.tabs.discard(tabId).catch(() => null);
        const discardedId = Number.isInteger(discarded?.id) ? discarded.id : tabId;
        discardedIds.push(discardedId);
        if (discardedId !== tabId) replaced.push({ from: tabId, to: discardedId });
      }
      return { discarded: discardedIds.length, tab_ids: discardedIds, requested_tab_ids: tabIds, replaced, attached: false, note: 'Discarded tabs are detached; re-select with browser_select_tab before control.' };
    }
    // restore: re-activate DISCARDED tabs and return them UNATTACHED. Discarded
    // tabs are detached, so restore neither requires nor performs an attach; the
    // operator explicitly selects afterward (SEC-09 gates all later operations).
    // Only currently-discarded tabs are restored; stable ids come from Chrome.
    const restoredIds = [];
    for (const tabId of tabIds) {
      const tab = existingTabs.find((entry) => entry.id === tabId);
      if (!tab || tab.discarded !== true) continue;
      await chrome.tabs.update(tabId, { active: true }).catch(() => {});
      restoredIds.push(tabId);
    }
    return { restored: restoredIds.length, tab_ids: restoredIds, attached: false, note: 'Restored tabs are NOT attached; call browser_select_tab (confirm: true) to attach before control.' };
  }
  if (method === 'browser.tabs.search') {
    const query = String(params.query ?? '').trim().toLowerCase();
    const tabs = await chrome.tabs.query({ windowId: Number.isInteger(params.window_id) ? params.window_id : undefined });
    const rows = tabs.filter((tab) => {
      if (params.incognito !== undefined && tab.incognito !== Boolean(params.incognito)) return false;
      return !query || String(tab.title ?? '').toLowerCase().includes(query) || String(tab.url ?? '').toLowerCase().includes(query);
    });
    return { tabs: rows.slice(0, Math.min(100, Math.max(1, Number(params.limit) || 50))).map((tab) => summarizeTabRedacted(tab, { selectedTabId, attached: attachedTabs.has(tab.id), targetId: targetIdFor(tab.id) })) };
  }
  if (method === 'browser.downloads') {
    const rows = await chrome.downloads.search({ orderBy: ['-startTime'], limit: Math.min(100, Math.max(1, Number(params.limit) || 20)) });
    return rows.map((item) => ({
      id: item.id,
      state: item.state,
      mime: String(item.mime ?? '').slice(0, 160),
      start_time: item.startTime ?? null,
      end_time: item.endTime ?? null,
      total_bytes: Number.isFinite(item.totalBytes) ? item.totalBytes : null,
      received_bytes: Number.isFinite(item.bytesReceived) ? item.bytesReceived : null,
      paused: item.paused === true,
      danger: String(item.danger ?? '').slice(0, 80),
      interrupt_reason: item.interruptReason ? String(item.interruptReason).slice(0, 200) : null,
      url: redactUrl(String(item.finalUrl || item.url || '')).slice(0, 2000),
    }));
  }
  if (method === 'browser.downloads_cancel') {
    return downloadTools.cancel(params);
  }
  if (method === 'browser.downloads_show') {
    return downloadTools.show(params);
  }
  if (method === 'browser.downloads_clear') {
    return downloadTools.clear(params);
  }
  if (method === 'browser.downloads.file') {
    const id = Number(params.download_id);
    if (!Number.isInteger(id) || id < 1) throw new Error('Provide a positive download_id.');
    const rows = await chrome.downloads.search({ id });
    const item = rows[0];
    if (!item) throw new Error('Download not found. Call browser_downloads for a current download id.');
    return { download_id: String(id), filename: item.filename, state: item.state };
  }
  if (method === 'browser.downloads_pause' || method === 'browser.downloads_resume') {
    const id = Number(params.download_id);
    if (!Number.isInteger(id) || id < 1) throw new Error('Provide a positive download_id.');
    try {
      if (method === 'browser.downloads_pause') await chrome.downloads.pause(id);
      else await chrome.downloads.resume(id);
      const rows = await chrome.downloads.search({ id });
      const item = rows[0] ?? null;
      return { download_id: String(id), paused: item?.paused === true, state: item?.state ?? null };
    } catch (error) {
      const rows = await chrome.downloads.search({ id }).catch(() => []);
      const item = rows[0] ?? null;
      return {
        download_id: String(id),
        paused: item?.paused === true,
        state: item?.state ?? null,
        // PRIV-02: Chrome download errors can embed absolute local paths.
        error: sanitizeErrorText(error instanceof Error ? error.message : String(error), 200),
      };
    }
  }

  if (method === 'browser.select') {
    if (typeof params.ref === 'string') {
      const values = validateStringValues(params.values, { operation: 'browser.select', minLength: 1 });
      const { tabId } = await resolveRoutedTabId(method, params);
      return { tab_id: tabId, ...(await selectControl(tabId, String(params.ref), values, params.foreground === true)) };
    }
    if (!Number.isInteger(params.tab_id)) throw new Error('Provide tab_id from browser_tabs to select a tab.');
    // SEC-09 consent path: attaching a tab on demand is the narrow select/attach
    // flow and now requires explicit confirmation (coordinated with the server
    // owner, who adds confirm to the browser_select_tab schema).
    if (params.confirm !== true) throw new Error('browser.select requires confirm: true to attach a tab for control.');
    const tab = await chrome.tabs.get(params.tab_id);
    try { normalizeBrowserUrl(tab.url); } catch { throw new Error('This Chrome page cannot be selected for control. Choose a regular website or file tab.'); }
    await ensureAttached(params.tab_id);
    selectedTabId = params.tab_id;
    await saveAttachedTabs();
    await broadcastAttachedTabs();
    return { tab_id: params.tab_id, selected: true, target_id: targetIdFor(params.tab_id) };
  }

  if (method === 'browser.detach') {
    const tabId = params.tab_id;
    if (!Number.isInteger(tabId) || tabId < 1) throw new Error('Provide tab_id from browser_tabs to detach.');
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Error(`Chrome tab ${tabId} no longer exists.`);
    if (!attachedTabs.has(tabId)) return { tab_id: tabId, attached: false };
  }

  // SEC-09: route tab resolution through the operation matrix. Browser-level
  // operations resolve no tab and attach nothing; arbitrary tab operations
  // require an already attached/approved tab and never attach on demand. The
  // narrow consent paths (browser.select tab branch, browser.tabs.open) returned
  // above and are the only code that may attach.
  const { tabId, guard } = await resolveRoutedTabId(method, params);
  switch (method) {
    case 'browser.activate':
    case 'browser.tabs.focus': {
      const tab = await chrome.tabs.get(tabId);
      await chrome.windows.update(tab.windowId, { focused: true });
      await chrome.tabs.update(tabId, { active: true });
      selectedTabId = tabId;
      await saveAttachedTabs();
      await broadcastAttachedTabs();
      return { tab_id: tabId, activated: true };
    }
    case 'browser.detach': {
      if (!attachedTabs.has(tabId)) return { tab_id: tabId, attached: false };
      await detachTab(tabId);
      return { tab_id: tabId, attached: false };
    }
    case 'browser.pdf':
      return pdfTools.render(tabId, params);
    case 'browser.snapshot':
      return pageSnapshot(tabId, params.full === true, params.frame_id ?? null, params.max_chars ?? 0);
    case 'browser.frames':
      return frameList(tabId);
    case 'browser.find':
      return pageFind(tabId, String(params.query ?? ''), params.frame_id ?? null, Math.min(100, Math.max(1, Number(params.limit) || 20)));
    case 'browser.evaluate': {
      const result = await evaluate(tabId, String(params.script ?? ''), params.frame_id ?? null);
      return { tab_id: tabId, result: boundResult(result) };
    }
    case 'browser.accessibility_snapshot':
      return accessibilitySnapshot(tabId, Math.min(2000, Math.max(1, Number(params.max_nodes) || 500)));
    case 'browser.navigate': {
      const url = normalizeBrowserUrl(params.url);
      const result = await chrome.debugger.sendCommand({ tabId }, 'Page.navigate', { url });
      if (result.errorText) throw new Error(`Navigation failed: ${result.errorText}`);
      controlRefs.delete(tabId);
      isolatedContexts.delete(tabId);
      await waitForDocumentReady(tabId);
      return { tab_id: tabId, url: redactUrl(url) };
    }
    case 'browser.back':
    case 'browser.forward': {
      const history = await chrome.debugger.sendCommand({ tabId }, 'Page.getNavigationHistory');
      const offset = method === 'browser.back' ? -1 : 1;
      const entry = history.entries[history.currentIndex + offset];
      if (!entry) return { tab_id: tabId, navigated: false, reason: 'No history entry.' };
      await chrome.debugger.sendCommand({ tabId }, 'Page.navigateToHistoryEntry', { entryId: entry.id });
      controlRefs.delete(tabId);
      isolatedContexts.delete(tabId);
      await waitForDocumentReady(tabId);
      return { tab_id: tabId, navigated: true, url: redactUrl(entry.url) };
    }
    case 'browser.reload':
      await chrome.debugger.sendCommand({ tabId }, 'Page.reload', { ignoreCache: params.ignore_cache === true });
      await waitForDocumentReady(tabId);
      return { tab_id: tabId, reloaded: true };
    case 'browser.stop':
      await chrome.debugger.sendCommand({ tabId }, 'Page.stopLoading');
      return { tab_id: tabId, stopped: true };
    case 'browser.click': {
      const ref = String(params.ref ?? '');
      const target = await targetMetrics(tabId, ref);
      await scrollControlIntoView(tabId, target);
      const activated = await withPreparedAction({
        tabId,
        foreground: params.foreground === true,
        frameId: target.frameId,
        rect: target.rect,
        action: 'click',
        params: { button: params.button ?? 'left', count: params.count ?? 1 },
        refresh: async () => {
          const current = await targetMetrics(tabId, ref);
          return { rect: current.rect, params: { button: params.button ?? 'left', count: params.count ?? 1 } };
        },
        run: async (currentRect, params, foreground) => {
          if (foreground) {
            return clickAt(tabId, currentRect, {
              button: params.button ?? 'left',
              count: params.count ?? 1,
              modifiers: params.modifiers ?? [],
              foreground,
            });
          }
          if (params.button === 'left'
              && (params.count ?? 1) === 1
              && (params.modifiers ?? []).length === 0
              && await isDefaultActionControl(tabId, target.frameId, target.index)
              && await isLinkControl(tabId, target.frameId, target.index)
              && !(await isDownloadControl(tabId, target.frameId, target.index))) {
            await activateDefaultControl(tabId, target.frameId, target.index);
            return false;
          }
          return clickAt(tabId, currentRect, {
            button: params.button ?? 'left',
            count: params.count ?? 1,
            modifiers: params.modifiers ?? [],
            foreground,
          });
        },
      });
      return { tab_id: tabId, clicked: ref, activated };
    }
    case 'browser.hover': {
      const target = await targetMetrics(tabId, String(params.ref ?? ''));
      const activated = await withPreparedAction({
        tabId,
        foreground: params.foreground === true,
        frameId: target.frameId,
        rect: target.rect,
        action: 'hover',
        params: {},
        refresh: async () => ({ rect: (await targetMetrics(tabId, String(params.ref ?? ''))).rect }),
        run: async (currentRect, params, foreground) => {
          const activated = await ensureInputFocus(tabId, foreground);
          await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: currentRect.x + currentRect.width / 2,
            y: currentRect.y + currentRect.height / 2,
          });
          return activated;
        },
      });
      return { tab_id: tabId, hovered: params.ref, activated };
    }
    case 'browser.drag': {
      const fromTarget = await targetMetrics(tabId, String(params.from_ref ?? ''));
      await scrollControlIntoView(tabId, fromTarget);
      const toTarget = await targetMetrics(tabId, String(params.to_ref ?? ''));
      await scrollControlIntoView(tabId, toTarget);
      const from = await targetMetrics(tabId, String(params.from_ref ?? ''));
      const to = await targetMetrics(tabId, String(params.to_ref ?? ''));
      const activated = await withPreparedAction({
        tabId,
        foreground: params.foreground === true,
        frameId: from.frameId,
        rect: from.rect,
        action: 'drag',
        params: {
          from: from.rect,
          to: to.rect,
          fromFrame: from.frameId,
          toFrame: to.frameId,
        },
        refresh: async () => {
          const currentFrom = await targetMetrics(tabId, String(params.from_ref ?? ''));
          const currentTo = await targetMetrics(tabId, String(params.to_ref ?? ''));
          return {
            rect: currentTo.rect,
            params: {
              from: currentFrom.rect,
              to: currentTo.rect,
              fromFrame: currentFrom.frameId,
              toFrame: currentTo.frameId,
            },
          };
        },
        run: async (currentRect, currentParams, foreground) => {
          const activated = await ensureInputFocus(tabId, foreground);
          const start = currentParams.from ?? from.rect;
          const end = currentParams.to ?? to.rect;
          const x1 = start.x + start.width / 2;
          const y1 = start.y + start.height / 2;
          const x2 = end.x + end.width / 2;
          const y2 = end.y + end.height / 2;
          await steppedDrag(tabId, x1, y1, x2, y2);
          return activated;
        },
      });
      return { tab_id: tabId, dragged: true, from_ref: params.from_ref, to_ref: params.to_ref, activated };
    }
    case 'browser.fill':
    case 'browser.type':
      return { tab_id: tabId, ...(await fillControl(tabId, String(params.ref ?? ''), params.text, Object.hasOwn(params, 'clear') ? params.clear : true, params.foreground === true)) };
    case 'browser.upload': {
      const files = validateUploadRequest(params);
      // tabId was resolved (and attach-enforced) by the matrix router above.
      const target = await targetMetrics(tabId, String(params.ref ?? ''));
      if (target.meta.tag !== 'input' || target.meta.type.toLowerCase() !== 'file') throw new Error('The reference does not identify a file input.');
      const uploaded = await withPreparedAction({
        tabId,
        foreground: params.foreground === true,
        frameId: target.frameId,
        rect: target.rect,
        action: 'upload',
        params: { files: files.length },
        run: () => setFileInputFiles(tabId, target, files),
      });
      return { tab_id: tabId, ref: params.ref, uploaded: uploaded.length, files: uploaded };
    }
    case 'browser.fill_form': {
      const fields = validateFormFields(params);
      const foreground = params.foreground === true;
      const completed = [];
      for (const field of fields) {
        if (field.type === 'text') completed.push(await fillControl(tabId, field.ref, field.value, true, foreground));
        else if (field.type === 'select') completed.push(await selectControl(tabId, field.ref, field.values, foreground));
        else if (field.type === 'check') completed.push(await setChecked(tabId, field.ref, field.checked, foreground));
        else throw new Error(`Unsupported form field type: ${field.type}`);
      }
      return { tab_id: tabId, filled: completed.length, results: completed };
    }
    case 'browser.check':
      return { tab_id: tabId, ...(await setChecked(tabId, String(params.ref ?? ''), params.checked, params.foreground === true)) };
    case 'browser.press': {
      const chord = normalizeKeyChord(params.key, params.modifiers ?? []);
      const result = await withPreparedAction({
        tabId,
        foreground: params.foreground === true,
        frameId: null,
        rect: null,
        action: 'press',
        params: { key: params.key, modifiers: params.modifiers ?? [] },
        run: async (rect, params, foreground) => {
          const activated = await ensureInputFocus(tabId, foreground);
          await pressKey(tabId, chord.key, chord.modifiers);
          return { pressed: params.key, key: chord.key, modifiers: chord.modifiers, activated };
        },
      });
      return { tab_id: tabId, ...result };
    }
    case 'browser.scroll': {
      const amount = Math.min(10000, Math.max(100, Number(params.amount) || 800));
      const activated = await withPreparedAction({
        tabId,
        foreground: params.foreground === true,
        frameId: null,
        rect: null,
        action: 'scroll',
        params: { direction: params.direction, amount },
        run: async (rect, params, foreground) => {
          const activated = await ensureInputFocus(tabId, foreground);
          await evaluate(tabId, `window.scrollBy(0, ${params.direction === 'up' ? -amount : amount})`);
          return activated;
        },
      });
      return { tab_id: tabId, scrolled: params.direction, amount, activated };
    }
    case 'browser.scroll_to': {
      const ref = String(params.ref ?? '');
      const foreground = params.foreground === true;
      const target = await targetMetrics(tabId, ref);
      const activated = foreground ? await ensureInputFocus(tabId) : false;
      await scrollControlIntoView(tabId, target);
      const refreshed = await targetMetrics(tabId, ref);
      await withPreparedAction({
        tabId,
        foreground,
        frameId: refreshed.frameId,
        rect: refreshed.rect,
        action: 'scroll_to',
        params: { ref },
        run: async () => true,
      });
      return { tab_id: tabId, scrolled_to: ref, activated };
    }
    case 'browser.wait':
      return waitForCondition(tabId, params);
    case 'browser.screenshot':
      return captureScreenshot(tabId, params);
    case 'browser.dialog': {
      const dialog = dialogState.get(tabId);
      if (params.action === 'get') return dialog ?? { open: false };
      if (!dialog) throw new Error('No JavaScript dialog is currently open.');
      await chrome.debugger.sendCommand({ tabId }, 'Page.handleJavaScriptDialog', { accept: params.action === 'accept', ...(params.action === 'accept' && dialog.type === 'prompt' ? { promptText: String(params.prompt_text ?? '') } : {}) });
      dialogState.delete(tabId);
      return { open: false, handled: params.action };
    }
    case 'browser.requests':
    case 'browser.network.list': {
      const limit = Math.min(500, Math.max(1, Number(params.limit) || 50));
      const rows = recentRequests(requestLogs.get(tabId) ?? createRequestLog(), limit);
      return rows.filter((row) => (!params.url_contains || row.url.includes(String(params.url_contains))) && (!params.resource_type || row.type === params.resource_type));
    }
    case 'browser.network.get': {
      const log = requestLogs.get(tabId);
      const request = log?.byId.get(String(params.request_id));
      if (!request) throw new Error('Request is no longer retained. Call browser_network_list and use a current request_id.');
      const result = { ...recentRequests({ capacity: 1, rows: [request], byId: new Map([[request.requestId, request]]) }, 1)[0] };
      if (params.include_body === true) {
        const body = await chrome.debugger.sendCommand({ tabId }, 'Network.getResponseBody', { requestId: request.requestId }).catch(() => null);
        if (body) {
          const limit = Math.min(20000, Math.max(100, Number(params.max_body_chars) || 20000));
          const preview = previewResponseBody(body, request.mimeType, limit);
          result.response_body = redactBodyText(preview, request.mimeType, limit);
          result.response_body_truncated = isResponseBodyPreviewTruncated(body, request.mimeType, limit);
        }
      }
      if (params.include_request_body === true) {
        const body = await chrome.debugger.sendCommand({ tabId }, 'Network.getRequestPostData', { requestId: request.requestId }).catch(() => null);
        if (body?.postData) {
          const limit = Math.min(20000, Math.max(100, Number(params.max_body_chars) || 20000));
          const rawBody = String(body.postData);
          result.request_body = redactBodyText(rawBody.slice(0, limit * 10 + 1), request.requestMimeType ?? '', limit);
          result.request_body_truncated = rawBody.length > limit;
        }
      }
      return result;
    }
    case 'browser.clear_requests': {
      const log = requestLogs.get(tabId) ?? createRequestLog();
      requestLogs.set(tabId, log);
      clearRequestLog(log);
      return { tab_id: tabId, cleared: true };
    }
    case 'browser.console': {
      const levelOrder = { debug: 0, log: 0, info: 1, warn: 2, error: 3 };
      const requestedLevel = levelOrder[params.level] ?? 0;
      const rows = (consoleLogs.get(tabId) ?? []).filter((row) => levelOrder[row.level] >= requestedLevel);
      return rows.slice(-Math.min(500, Math.max(1, Number(params.limit) || 100)));
    }
    case 'browser.batch': {
      const steps = validateBatchSteps(params);
      const foreground = params.foreground === true;
      const results = [];
      for (let index = 0; index < steps.length; index += 1) {
        const step = steps[index];
        try {
          // SEC-09 detach-during-action: re-validate attachment at each step
          // boundary so a mid-batch detach fails the operation closed.
          guard?.assertActive();
          let result;
          if (step.action === 'navigate') {
            const url = normalizeBrowserUrl(step.url);
            const response = await chrome.debugger.sendCommand({ tabId }, 'Page.navigate', { url });
            if (response.errorText) throw new Error(response.errorText);
            controlRefs.delete(tabId); isolatedContexts.delete(tabId); await waitForDocumentReady(tabId);
            result = { navigated: true, url: redactUrl(url) };
          } else if (step.action === 'click') { const target = await targetMetrics(tabId, step.ref); const activated = await withPreparedAction({ tabId, foreground, frameId: target.frameId, rect: target.rect, action: 'click', params: { button: step.button ?? 'left', count: step.count ?? 1 }, refresh: async () => ({ rect: (await targetMetrics(tabId, step.ref)).rect, params: { button: step.button ?? 'left', count: step.count ?? 1 } }), run: (currentRect, params, foreground) => clickAt(tabId, currentRect, { button: step.button ?? 'left', count: step.count ?? 1, modifiers: step.modifiers ?? [], foreground }) }); result = { clicked: step.ref, activated }; }
          else if (step.action === 'fill') result = await fillControl(tabId, step.ref, step.text, Object.hasOwn(step, 'clear') ? step.clear : true, foreground);
          else if (step.action === 'drag') { const from = await targetMetrics(tabId, step.from_ref); const to = await targetMetrics(tabId, step.to_ref); const activated = await withPreparedAction({ tabId, foreground, frameId: from.frameId, rect: from.rect, action: 'drag', params: { from: from.rect, to: to.rect, fromFrame: from.frameId, toFrame: to.frameId }, refresh: async () => { const currentFrom = await targetMetrics(tabId, step.from_ref); const currentTo = await targetMetrics(tabId, step.to_ref); return { rect: currentTo.rect, params: { from: currentFrom.rect, to: currentTo.rect, fromFrame: currentFrom.frameId, toFrame: currentTo.frameId } }; }, run: async (currentRect, currentParams, foreground) => { const activated = await ensureInputFocus(tabId, foreground); const start = currentParams.from ?? from.rect; const end = currentParams.to ?? to.rect; const x1 = start.x + start.width / 2, y1 = start.y + start.height / 2; const x2 = end.x + end.width / 2, y2 = end.y + end.height / 2; await steppedDrag(tabId, x1, y1, x2, y2); return activated; } }); result = { dragged: true, from_ref: step.from_ref, to_ref: step.to_ref, activated }; }
          else if (step.action === 'press') { const chord = normalizeKeyChord(step.key, step.modifiers ?? []); const pressResult = await withPreparedAction({ tabId, foreground, frameId: null, rect: null, action: 'press', params: { key: step.key, modifiers: step.modifiers ?? [] }, run: async (rect, params, foreground) => { const activated = await ensureInputFocus(tabId, foreground); await pressKey(tabId, chord.key, chord.modifiers); return { pressed: step.key, key: chord.key, modifiers: chord.modifiers, activated }; } }); result = pressResult; }
          else if (step.action === 'scroll') { const amount = Math.min(10000, Math.max(100, Number(step.amount) || 800)); const activated = await withPreparedAction({ tabId, foreground, frameId: null, rect: null, action: 'scroll', params: { direction: step.direction, amount }, run: async (rect, params, foreground) => { const activated = await ensureInputFocus(tabId, foreground); const viewport = await evaluate(tabId, '({width:innerWidth,height:innerHeight})'); await chrome.debugger.sendCommand({tabId}, 'Input.dispatchMouseEvent', {type:'mouseWheel',x:viewport.width/2,y:viewport.height/2,deltaX:0,deltaY:step.direction === 'up' ? -amount : amount}); return activated; } }); result = {scrolled:step.direction,amount,activated}; }
          else if (step.action === 'scroll_to') { const target = await targetMetrics(tabId, step.ref); const activated = foreground ? await ensureInputFocus(tabId) : false; await scrollControlIntoView(tabId, target); const refreshed = await targetMetrics(tabId, step.ref); await withPreparedAction({ tabId, foreground, frameId: refreshed.frameId, rect: refreshed.rect, action: 'scroll_to', params: { ref: step.ref }, run: async () => true }); result = { scrolled_to: step.ref, activated }; }
          else if (step.action === 'hover') { const target = await targetMetrics(tabId, step.ref); const activated = await withPreparedAction({ tabId, foreground, frameId: target.frameId, rect: target.rect, action: 'hover', params: {}, refresh: async () => ({ rect: (await targetMetrics(tabId, step.ref)).rect }), run: async (currentRect, params, foreground) => { const activated = await ensureInputFocus(tabId, foreground); await chrome.debugger.sendCommand({tabId}, 'Input.dispatchMouseEvent', {type:'mouseMoved',x:currentRect.x+currentRect.width/2,y:currentRect.y+currentRect.height/2}); return activated; } }); result = {hovered:step.ref,activated}; }
          else if (step.action === 'select') result = await selectControl(tabId, step.ref, step.values, foreground);
          else if (step.action === 'check') result = await setChecked(tabId, step.ref, step.checked, foreground);
          else if (step.action === 'downloads_clear') { if (step.all !== true) throw new Error('browser_batch downloads_clear requires all: true.'); const removed = await chrome.downloads.erase({}); result = { cleared: true, removed }; }
          else if (step.action === 'back' || step.action === 'forward') { const history = await chrome.debugger.sendCommand({tabId}, 'Page.getNavigationHistory'); const entry = history.entries[history.currentIndex + (step.action === 'back' ? -1 : 1)]; if (!entry) throw new Error('No history entry.'); await chrome.debugger.sendCommand({tabId}, 'Page.navigateToHistoryEntry', {entryId:entry.id}); controlRefs.delete(tabId); isolatedContexts.delete(tabId); result={navigated:true,url:redactUrl(entry.url)}; }
          else if (step.action === 'reload') { await chrome.debugger.sendCommand({tabId}, 'Page.reload', {ignoreCache:false}); result={reloaded:true}; }
          else throw new Error(`Unsupported batch action: ${step.action}`);
          results.push({ index, action: step.action, ok: true, result });
        } catch (error) {
          return { tab_id: tabId, completed: results.length, results, failed: { index, action: step.action, error: error instanceof Error ? error.message : String(error) } };
        }
      }
      return { tab_id: tabId, completed: results.length, results };
    }
    case 'browser.emulate':
      return emulation.emulate(tabId, params);
    case 'browser.clear_emulation':
      return emulation.clearEmulation(tabId);
    case 'browser.network_conditions':
      return networkConditions.setConditions(tabId, params);
    case 'browser.clear_network_conditions':
      return networkConditions.clearConditions(tabId);
    case 'browser.cookies_list':
      return cookieTools.list(tabId, params);
    case 'browser.cookies_set':
      return cookieTools.set(tabId, params);
    case 'browser.cookies_clear':
      return cookieTools.clear(tabId, params);
    case 'browser.storage_kv':
      return storageKvTools.run(tabId, params);
    case 'browser.windows_list':
      return windowTools.list(params);
    case 'browser.windows_open':
      return windowTools.open(params);
    case 'browser.windows_focus':
      return windowTools.focus(params);
    case 'browser.windows_close':
      return windowTools.close(params);
    case 'browser.windows_set_bounds':
      return windowTools.setBounds(params);
    case 'browser.sessions':
      return sessionTools.run(params);
    case 'browser.bookmarks_list':
      return bookmarkTools.list(params);
    case 'browser.bookmarks_create':
      return bookmarkTools.create(params);
    case 'browser.bookmarks_remove':
      return bookmarkTools.remove(params);
    case 'browser.history_list':
      return historyTools.list(params);
    case 'browser.history_add':
      return historyTools.add(params);
    case 'browser.history_delete':
      return historyTools.delete(params);
    default:
      throw new Error(`Unknown command: ${method}`);
  }
}

chrome.action.onClicked.addListener((tab) => {
  void (async () => {
    if (!Number.isInteger(tab.id)) throw new Error('Chrome tab not found.');
    if (attachedTabs.has(tab.id)) await detachTab(tab.id);
    else {
      const { bridgeToken } = await chrome.storage.local.get('bridgeToken').catch(() => ({}));
      if (typeof bridgeToken !== 'string' || !/^[a-f0-9]{64}$/.test(bridgeToken)) {
        await chrome.runtime.openOptionsPage();
        return;
      }
      await attachActiveTab(tab);
      if (socket?.readyState !== WebSocket.OPEN) void setBridgeOnline(false);
    }
  })().catch((error) => {
    console.warn('Hermes Browser:', error);
    void updateBadge(tab.id, false, error instanceof Error ? error.message : String(error));
  });
});

chrome.runtime.onMessage.addListener((message, sender) => {
  if (sender.id !== chrome.runtime.id || message?.type !== 'hermes-browser-token-updated') return;
  reconnectDelay = 1000;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  if (socket?.readyState === WebSocket.OPEN || socket?.readyState === WebSocket.CONNECTING) {
    socket.close(4001, 'Pairing token updated.');
  } else {
    void connectBridge();
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return;
  if (message?.type === 'hermes-browser-status') {
    void chrome.storage.local.get('bridgeToken').then(({ bridgeToken }) => {
      sendResponse({
        online: bridgeAuthenticated && socket?.readyState === WebSocket.OPEN,
        paired: typeof bridgeToken === 'string' && /^[a-f0-9]{64}$/.test(bridgeToken),
        attachedTabs: [...attachedTabs.keys()],
      });
    });
    return true;
  }
  if (message?.type === 'hermes-browser-reconnect') {
    reconnectDelay = 1000;
    if (socket && socket.readyState !== WebSocket.CLOSED) socket.close(4002, 'Manual reconnect');
    else void connectBridge();
    sendResponse({ reconnected: true });
    return true;
  }
});

chrome.debugger.onDetach.addListener((source) => {
  if (Number.isInteger(source.tabId)) {
    // Join the same per-tab lifecycle queue as replacement and controlled
    // detach; when no session or target remains, recovery storage stays for a
    // later pass and no stale operation can reinsert live state afterwards.
    void enqueueWsLifecycle(source.tabId, async () => {
      try {
        await uninstallWsInterceptorLocked(source.tabId);
      } finally {
        removeAttachedTab(source.tabId);
      }
    });
  }
});

chrome.debugger.onEvent.addListener((source, method, params = {}) => {
  const tabId = source.tabId;
  if (!Number.isInteger(tabId) || !attachedTabs.has(tabId)) return;
  if (runtimeTraceAlias.onEvent(tabId, method, params)) return;
  if (method === 'Runtime.bindingCalled') {
    handleWsBinding(tabId, params);
    return;
  }
  if (method === 'Fetch.requestPaused') {
    void handleFetchPaused(tabId, params);
    return;
  }
  if (method.startsWith('Network.webSocket')) {
    // Browser-generated WebSocket evidence, used only to corroborate page
    // binding events (REL-11); a payload alone is never trusted.
    handleWsCdpEvent(tabId, method, params);
  }
  if (method === 'Page.frameNavigated' && !params.frame?.parentId) {
    isolatedContexts.delete(tabId);
    visualContexts.delete(tabId);
    controlRefs.delete(tabId);
    void activateControlOverlay(tabId);
  }
  if (method === 'Runtime.executionContextsCleared') {
    isolatedContexts.delete(tabId);
    visualContexts.delete(tabId);
    controlRefs.delete(tabId);
  }
  if (method === 'Page.javascriptDialogOpening') {
    dialogState.set(tabId, {
      open: true,
      type: String(params.type ?? 'alert').slice(0, 40),
      message: redactBodyText(String(params.message ?? ''), 'text/plain', 4000),
      default_prompt: redactBodyText(String(params.defaultPrompt ?? ''), 'text/plain', 1000),
      url: redactUrl(String(params.url ?? '')).slice(0, 2000),
    });
  } else if (method === 'Page.javascriptDialogClosed') {
    dialogState.delete(tabId);
  } else if (method === 'Runtime.consoleAPICalled') {
    const level = ({ warning: 'warn', error: 'error', assert: 'error', info: 'info', log: 'debug', debug: 'debug', trace: 'debug', dir: 'debug', dirxml: 'debug', table: 'debug', group: 'debug', groupCollapsed: 'debug', groupEnd: 'debug', clear: 'debug', count: 'debug', timeEnd: 'debug' })[params.type] ?? 'debug';
    const text = (params.args ?? []).slice(0, 20).map(consoleArgument).join(' ').slice(0, 4000);
    appendConsole(tabId, level, text);
  } else if (method === 'Runtime.exceptionThrown') {
    const details = params.exceptionDetails ?? {};
    const text = [details.text, details.exception?.description].filter(Boolean).join(': ');
    appendConsole(tabId, 'error', text || 'Uncaught page exception.');
  }
  if (method === 'Network.requestWillBeSent') {
    recordTabRequest(tabId, params.requestId, {
      url: params.request?.url ?? '',
      method: params.request?.method ?? 'GET',
      type: params.type ?? 'other',
      startedAt: Date.now(),
      requestHeaders: params.request?.headers ?? {},
      requestMimeType: params.request?.headers?.['content-type'] ?? params.request?.headers?.['Content-Type'] ?? '',
      failure: '',
    });
  } else if (method === 'Network.responseReceived') {
    recordTabRequest(tabId, params.requestId, {
      status: Number.isFinite(params.response?.status) ? params.response.status : null,
      mimeType: params.response?.mimeType ?? '',
      responseHeaders: params.response?.headers ?? {},
      type: params.type ?? 'other',
      url: params.response?.url ?? '',
    });
  } else if (method === 'Network.loadingFailed') {
    recordTabRequest(tabId, params.requestId, { failure: params.errorText ?? 'Network request failed.' });
  }
  sendStreamEvent(tabId, method, params);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void dropWsRecovery(tabId);
  if (attachedTabs.has(tabId)) removeAttachedTab(tabId);
  else if (selectedTabId === tabId) {
    selectedTabId = null;
    void saveAttachedTabs();
  }
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === BRIDGE_ALARM || alarm.name === RECONNECT_ALARM) void connectBridge();
});

chrome.runtime.onInstalled.addListener(() => {
  void chrome.alarms.create(BRIDGE_ALARM, { periodInMinutes: 0.5 });
  void connectBridge();
});

chrome.runtime.onStartup.addListener(() => {
  void chrome.alarms.create(BRIDGE_ALARM, { periodInMinutes: 0.5 });
  void recoverAttachedTabs().then(connectBridge);
});

void chrome.alarms.create(BRIDGE_ALARM, { periodInMinutes: 0.5 });
void recoverAttachedTabs().then(connectBridge);
