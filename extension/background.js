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
  redactBookmarkItem,
  redactCookie,
  redactHistoryItem,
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
import { assertStorageKvConfirmed, buildStorageKvExpression } from './storage-kv.mjs';
import {
  clearRequestLog,
  createRequestLog,
  recentRequests,
  recordRequest as recordLogRequest,
} from './request-log.mjs';
import { collectPage } from './page-controls.mjs';
import { buildInterceptorSource } from './ws-interceptor.mjs';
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
const traceSessions = new Map();
const controlRefs = new Map();
const isolatedContexts = new Map();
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
let lastOfflineWarning = 0;

function send(message) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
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

async function installWsInterceptor(tabId, rules) {
  const ws = wsRules(rules);
  if (ws.length === 0) {
    await uninstallWsInterceptor(tabId);
    return null;
  }
  await uninstallWsInterceptor(tabId);
  const bindingName = `hermes_ws_${tabId}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const sessionId = bindingName;
  const source = buildInterceptorSource({ bindingName, rules: ws, sessionId, maxEvents: MAX_WS_EVENTS });
  await chrome.debugger.sendCommand({ tabId }, 'Runtime.enable');
  await chrome.debugger.sendCommand({ tabId }, 'Runtime.addBinding', { name: bindingName });
  const { scriptId } = await chrome.debugger.sendCommand({ tabId }, 'Page.addScriptToEvaluateOnNewDocument', { source });
  await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', { expression: source, awaitPromise: false });
  const state = { bindingName, scriptId, sessionId, events: [], rules: ws };
  wsIntercepts.set(tabId, state);
  return { binding_name: bindingName, script_id: scriptId, session_id: sessionId, rules: ws };
}

async function uninstallWsInterceptor(tabId) {
  const state = wsIntercepts.get(tabId);
  if (!state) return;
  wsIntercepts.delete(tabId);
  await chrome.debugger.sendCommand({ tabId }, 'Page.removeScriptToEvaluateOnNewDocument', { scriptId: state.scriptId }).catch(() => {});
  await chrome.debugger.sendCommand({ tabId }, 'Runtime.removeBinding', { name: state.bindingName }).catch(() => {});
}

function handleWsBinding(tabId, params) {
  const state = wsIntercepts.get(tabId);
  if (!state || params?.name !== state.bindingName) return;
  try {
    const event = JSON.parse(String(params.payload ?? '{}'));
    if (!event || typeof event !== 'object') return;
    state.events.push({ ...event, at: new Date().toISOString() });
    if (state.events.length > MAX_WS_EVENTS) state.events.splice(0, state.events.length - MAX_WS_EVENTS);
  } catch {
    // Ignore malformed binding payloads; the interceptor stays usable.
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

function summarizeCpuProfile(profile) {
  const nodes = new Map((profile.nodes ?? []).map((node) => [node.id, node]));
  const totals = new Map();
  for (const node of profile.nodes ?? []) {
    const frame = node.callFrame ?? {};
    const key = `${String(frame.functionName || '(anonymous)')}\u0000${String(frame.url || '')}\u0000${String(frame.lineNumber ?? '')}`;
    const entry = totals.get(key) ?? { function: String(frame.functionName || '(anonymous)').slice(0, 200), url: redactUrl(String(frame.url || '')).slice(0, 500), line: Number(frame.lineNumber ?? 0), hits: 0 };
    entry.hits += Number(node.hitCount ?? 0);
    totals.set(key, entry);
  }
  const top_functions = [...totals.values()].sort((a, b) => b.hits - a.hits).slice(0, 20);
  return {
    samples_count: Array.isArray(profile.samples) ? profile.samples.length : 0,
    node_count: nodes.size,
    top_functions,
  };
}

function summarizeTraceEvents(events) {
  const counts = new Map();
  for (const event of events) {
    const name = String(event?.name ?? '').slice(0, 120);
    if (!name) continue;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const top_events = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([name, count]) => ({ name, count }));
  return { event_count: events.length, top_events };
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
    const valid = new Set(targets.filter((target) => target.attached && target.type === 'page' && Number.isInteger(target.tabId) && remembered.has(target.tabId)).map((target) => target.tabId));
    attachedTabs.clear();
    for (const tabId of valid) attachedTabs.set(tabId, true);
    selectedTabId = reconcileSelectedTabId(stored.selectedTabId, valid);
    await saveAttachedTabs();
    for (const tabId of valid) {
      await updateBadge(tabId, true);
      await activateControlOverlay(tabId);
    }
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
    candidate = new WebSocket(BRIDGE_URL, ['hermes-browser-v1', `hb.${bridgeToken}`]);
  } catch {
    connecting = false;
    void setBridgeOnline(false);
    scheduleReconnect();
    return;
  }
  socket = candidate;
  candidate.addEventListener('open', async () => {
    connecting = false;
    reconnectDelay = 1000;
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
    if (keepAliveTimer) clearInterval(keepAliveTimer);
    keepAliveTimer = setInterval(() => {
      if (candidate.readyState === WebSocket.OPEN) candidate.send(JSON.stringify({ type: 'ping' }));
    }, 20_000);
  });
  candidate.addEventListener('message', (event) => {
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message?.type !== 'request' || typeof message.id !== 'string' || typeof message.method !== 'string') return;
    void handleRequest(message).then(
      (result) => send({ type: 'response', id: message.id, ok: true, result }),
      (error) => send({ type: 'response', id: message.id, ok: false, error: error instanceof Error ? error.message : String(error) }),
    );
  });
  candidate.addEventListener('error', () => candidate.close());
  candidate.addEventListener('close', () => {
    connecting = false;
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
      tabs.push({ id: tabId, title: String(page.title ?? '').slice(0, 300), url: redactUrl(String(page.url ?? '')).slice(0, 2000), selected: tabId === selectedTabId });
    } catch {
      tabs.push({ id: tabId, title: '', url: '', selected: tabId === selectedTabId });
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
  const targetId = attachResult ? String(attachResult) : await resolvePageTargetId(tabId);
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
  try {
    const { targetInfos = [] } = await chrome.debugger.sendCommand({ tabId }, 'Target.getTargets');
    const page = targetInfos.find((info) => info.type === 'page' && info.targetId);
    return page ? String(page.targetId) : null;
  } catch {
    return null;
  }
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
  await clearControlOverlay(tabId);
  await chrome.debugger.detach({ tabId }).catch(() => {});
  removeAttachedTab(tabId);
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
  traceSessions.delete(tabId);
  controlRefs.delete(tabId);
  isolatedContexts.delete(tabId);
  visualContexts.delete(tabId);
  dialogState.delete(tabId);
  consoleLogs.delete(tabId);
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

async function resolveTabId(requestedTabId) {
  let tabId = Number.isInteger(requestedTabId) ? requestedTabId : selectedTabId;
  if (!Number.isInteger(tabId)) {
    const candidates = (await chrome.tabs.query({})).filter((tab) => {
      try { normalizeBrowserUrl(tab.url); return true; } catch { return false; }
    });
    const active = candidates.find((tab) => tab.active);
    if (active) tabId = active.id;
    else if (candidates.length === 1) tabId = candidates[0].id;
    else if (candidates.length > 1) throw new Error('Several browser tabs are available. Call browser_tabs and browser_select_tab with the intended tab_id.');
  }
  if (!Number.isInteger(tabId)) throw new Error('No controllable browser tab is open. Call browser_tabs, then open a tab or choose a regular website tab.');
  await ensureAttached(tabId);
  selectedTabId = tabId;
  await saveAttachedTabs();
  return tabId;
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
  return { id: tabId, title: String(page?.title ?? '').slice(0, 300), url: redactUrl(String(page?.url ?? '')).slice(0, 2000), selected: tabId === selectedTabId };
}

function flattenFrames(node, depth = 0, parentId = null, rows = []) {
  if (!node?.frame || depth > MAX_FRAME_DEPTH || rows.length >= 200) return rows;
  const frame = node.frame;
  rows.push({ id: String(frame.id), parent_id: parentId, name: String(frame.name ?? '').slice(0, 200), url: redactUrl(String(frame.url ?? '')).slice(0, 2000), security_origin: String(frame.securityOrigin ?? '').slice(0, 300) });
  for (const child of node.childFrames ?? []) flattenFrames(child, depth + 1, frame.id, rows);
  return rows;
}

async function getTabMetadata() {
  const tabs = await chrome.tabs.query({});
  return tabs.map((tab) => summarizeTab(tab, { selectedTabId, attached: attachedTabs.has(tab.id) }));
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

function boundResult(value, maxChars = 100000) {
  const serialized = JSON.stringify(value ?? null);
  if (serialized.length > maxChars) throw new Error(`Page result exceeds the ${maxChars}-character limit.`);
  return value ?? null;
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

  if (method === 'browser.watch.events_start') {
    const tabId = await resolveTabId(params.tab_id);
    eventStreamTabs.add(tabId);
    return { tab_id: tabId, mode: 'events', streaming: true };
  }
  if (method === 'browser.watch.events_stop') {
    const tabId = await resolveTabId(params.tab_id);
    eventStreamTabs.delete(tabId);
    return { tab_id: tabId, mode: 'events', streaming: false };
  }

  if (method === 'browser.trace') {
    const tabId = await resolveTabId(params.tab_id);
    const action = params.action ?? 'status';
    if (action === 'status') {
      const session = traceSessions.get(tabId);
      if (!session) return { tab_id: tabId, active: false };
      return { tab_id: tabId, active: true, mode: session.mode, started_at: session.startedAt, events: session.mode === 'trace' ? session.chunks.length : undefined };
    }
    if (action === 'start') {
      if (traceSessions.has(tabId)) throw new Error('A trace is already active for this tab. Stop it before starting another.');
      const mode = params.mode === 'trace' ? 'trace' : 'cpu';
      const session = { mode, startedAt: Date.now(), chunks: [], complete: false, waiters: [] };
      traceSessions.set(tabId, session);
      try {
        if (mode === 'cpu') {
          await chrome.debugger.sendCommand({ tabId }, 'Profiler.enable');
          const interval = Math.min(1000000, Math.max(100, Math.round(Number(params.sampling_interval_us ?? 1000))));
          await chrome.debugger.sendCommand({ tabId }, 'Profiler.setSamplingInterval', { interval });
          await chrome.debugger.sendCommand({ tabId }, 'Profiler.start');
        } else {
          const categories = String(params.categories ?? 'devtools.timeline,v8.execute').slice(0, 500);
          session.categories = categories;
          await chrome.debugger.sendCommand({ tabId }, 'Tracing.start', { categories, transferMode: 'ReportEvents' });
        }
      } catch (error) {
        traceSessions.delete(tabId);
        throw error;
      }
      return { tab_id: tabId, active: true, mode, started_at: session.startedAt };
    }
    if (action === 'stop') {
      const session = traceSessions.get(tabId);
      if (!session) throw new Error('No active trace for this tab. Start one with browser_trace action start.');
      const durationMs = Date.now() - session.startedAt;
      if (session.mode === 'cpu') {
        try {
          const { profile } = await chrome.debugger.sendCommand({ tabId }, 'Profiler.stop');
          await chrome.debugger.sendCommand({ tabId }, 'Profiler.disable').catch(() => {});
          const summary = summarizeCpuProfile(profile ?? {});
          return { tab_id: tabId, mode: 'cpu', active: false, duration_ms: durationMs, ...summary };
        } finally {
          traceSessions.delete(tabId);
        }
      }
      try {
        await chrome.debugger.sendCommand({ tabId }, 'Tracing.end');
        if (!session.complete) {
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, 5000);
            session.waiters.push(() => { clearTimeout(timer); resolve(); });
          });
        }
        const summary = summarizeTraceEvents(session.chunks);
        return {
          tab_id: tabId,
          mode: 'trace',
          active: false,
          duration_ms: durationMs,
          completed: session.complete,
          categories: session.categories,
          ...summary,
        };
      } finally {
        traceSessions.delete(tabId);
      }
    }
    throw new Error('browser_trace action must be start, stop, or status.');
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
      if (params.consent !== true) throw new Error('browser_extension open_page requires consent: true.');
      const url = `chrome://extensions/?id=${chrome.runtime.id}`;
      const tab = await chrome.tabs.create({ url, active: true });
      return { opened: true, tab_id: tab.id ?? null, url, manual_reload_required: true };
    }
    if (action === 'reload') {
      if (params.consent !== true) throw new Error('browser_extension reload requires consent: true.');
      setTimeout(() => chrome.runtime.reload(), 500);
      return { reloading: true, consent: true, note: 'The extension will reload and reconnect; active extension state resets.' };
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
      let groupId = Number.isInteger(params.group_id) ? params.group_id : null;
      if (groupId === null) {
        const tabId = await resolveTabId(params.tab_id);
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
      saved.tabs = order.map((url) => (saved.tabs ?? []).find((entry) => entry.url === url) ?? { url, title: '' });
      await writeSavedTabGroups(groups);
      return { saved_id: saved.id, tab_urls: saved.tabs.map((entry) => entry.url) };
    }
    throw new Error('browser_tab_groups action must be save, list, restore, delete, update, or reorder.');
  }

  if (method === 'browser.network_intercept') {
    const tabId = await resolveTabId(params.tab_id);
    const action = params.action;
    if (action === 'list' || action === 'status') {
      const interceptor = wsIntercepts.get(tabId);
      return {
        tab_id: tabId,
        enabled: interceptEnabled.has(tabId),
        rules: interceptRules.get(tabId) ?? [],
        interceptor: interceptor
          ? { installed: true, session_id: interceptor.sessionId, binding_name: interceptor.bindingName, script_id: interceptor.scriptId, event_count: interceptor.events.length, rules: interceptor.rules }
          : { installed: false, event_count: 0, rules: [] },
      };
    }
    if (action === 'events') {
      await ensureAttached(tabId);
      const interceptor = wsIntercepts.get(tabId);
      const limit = Number.isInteger(params.limit) ? Math.min(MAX_WS_EVENTS, Math.max(1, params.limit)) : 100;
      if (!interceptor) return { tab_id: tabId, count: 0, events: [] };
      const events = (params.redact === false ? interceptor.events : interceptor.events.map(redactWsEvent)).slice(-limit);
      return { tab_id: tabId, session_id: interceptor.sessionId, count: interceptor.events.length, events };
    }
    if (action === 'clear') {
      interceptRules.delete(tabId);
      await disableFetchInterception(tabId);
      await uninstallWsInterceptor(tabId);
      return { tab_id: tabId, enabled: false, rules: [], cleared: true, interceptor: { installed: false } };
    }
    if (action === 'remove') {
      if (!params.rule_id) throw new Error('remove requires rule_id.');
      const remaining = (interceptRules.get(tabId) ?? []).filter((rule) => rule.id !== String(params.rule_id));
      interceptRules.set(tabId, remaining);
      await ensureAttached(tabId);
      if (remaining.length === 0) await disableFetchInterception(tabId);
      const interceptor = await installWsInterceptor(tabId, remaining);
      return {
        tab_id: tabId,
        enabled: interceptEnabled.has(tabId),
        rules: remaining,
        removed: String(params.rule_id),
        interceptor: interceptor ? { installed: true, session_id: interceptor.session_id, event_count: 0 } : { installed: false, rule_count: 0 },
      };
    }
    if (action === 'set') {
      const rules = Array.isArray(params.rules) ? params.rules : [];
      if (rules.length < 1 || rules.length > 20) throw new Error('Provide between 1 and 20 intercept rules.');
      const normalized = rules.map((rule, index) => normalizeInterceptRule(rule, index));
      interceptRules.set(tabId, normalized);
      await ensureAttached(tabId);
      await enableFetchInterception(tabId);
      const interceptor = await installWsInterceptor(tabId, normalized);
      return {
        tab_id: tabId,
        enabled: true,
        rules: normalized,
        interceptor: interceptor
          ? { installed: true, session_id: interceptor.session_id, binding_name: interceptor.binding_name, script_id: interceptor.script_id, rule_count: interceptor.rules.length }
          : { installed: false, rule_count: 0 },
      };
    }
    throw new Error('browser_network_intercept action must be list, status, events, set, clear, or remove.');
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
    return summarizeTab(await chrome.tabs.get(tab.id), { selectedTabId, attached: true });
  }
  if (method === 'browser.tabs.group' || method === 'browser.tabs.ungroup') {
    const tabIds = [...new Set((Array.isArray(params.tab_ids) ? params.tab_ids : []).filter((id) => Number.isInteger(id) && id > 0))];
    if (!tabIds.length || tabIds.length > 100) throw new Error('Provide between 1 and 100 valid tab IDs.');
    const openTabs = await Promise.all(tabIds.map((id) => chrome.tabs.get(id).catch(() => null)));
    if (openTabs.some((tab) => !tab)) throw new Error('One or more requested tabs no longer exist.');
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
    if (!Number.isInteger(params.tab_id)) throw new Error('Provide tab_id from browser_tabs.');
    await chrome.tabs.get(params.tab_id);
    await chrome.tabs.remove(params.tab_id);
    if (attachedTabs.has(params.tab_id)) removeAttachedTab(params.tab_id);
    return { tab_id: params.tab_id, closed: true };
  }
  if (method === 'browser.tabs.pin' || method === 'browser.tabs.unpin') {
    const tabId = await resolveTabId(params.tab_id);
    const pinned = method === 'browser.tabs.pin';
    await chrome.tabs.update(tabId, { pinned });
    return { tab_id: tabId, pinned };
  }
  if (method === 'browser.tabs.duplicate') {
    const tabId = await resolveTabId(params.tab_id);
    const duplicated = await chrome.tabs.duplicate(tabId);
    await ensureAttached(duplicated.id);
    return {
      tab_id: tabId,
      new_tab_id: duplicated.id,
      tab: summarizeTab(await chrome.tabs.get(duplicated.id), { selectedTabId, attached: true }),
    };
  }
  if (method === 'browser.tabs.move') {
    const tabId = await resolveTabId(params.tab_id);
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
    const tabIds = [...new Set((Array.isArray(params.tab_ids) ? params.tab_ids : []).filter((id) => Number.isInteger(id) && id > 0))];
    if (!tabIds.length || tabIds.length > 100) throw new Error('Provide between 1 and 100 unique tab IDs.');
    const openTabs = await Promise.all(tabIds.map((id) => chrome.tabs.get(id).catch(() => null)));
    if (openTabs.some((tab) => !tab)) throw new Error('One or more requested tabs no longer exist.');
    await chrome.tabs.remove(tabIds);
    for (const tabId of tabIds) if (attachedTabs.has(tabId)) removeAttachedTab(tabId);
    return { closed: tabIds.length, tab_ids: tabIds };
  }
  if (method === 'browser.tabs.discard' || method === 'browser.tabs.restore') {
    const tabIds = [...new Set((Array.isArray(params.tab_ids) ? params.tab_ids : (Number.isInteger(params.tab_id) ? [params.tab_id] : [])).filter((id) => Number.isInteger(id) && id > 0))];
    if (!tabIds.length || tabIds.length > 100) throw new Error('Provide between 1 and 100 unique tab IDs.');
    const existingTabs = await chrome.tabs.query({});
    const existingIds = new Set(existingTabs.map((tab) => tab.id));
    const missingIds = tabIds.filter((id) => !existingIds.has(id));
    if (missingIds.length) {
      return { restored: 0, tab_ids: tabIds, missing_ids: missingIds };
    }
    if (method === 'browser.tabs.discard') {
      const originals = tabIds.map((id) => {
        const tab = existingTabs.find((entry) => entry.id === id);
        return { id, url: tab?.url ?? '' };
      });
      for (const tabId of tabIds) {
        if (attachedTabs.has(tabId)) await detachTab(tabId);
      }
      for (const tabId of tabIds) await chrome.tabs.discard(tabId);
      // Chrome may replace a discarded tab with a new placeholder tab id; map by URL.
      const after = await chrome.tabs.query({});
      const replaced = [];
      const survivingIds = originals.map((original) => {
        if (after.some((tab) => tab.id === original.id)) return original.id;
        const match = after.find((tab) => tab.url === original.url && tab.discarded);
        if (match) {
          replaced.push({ from: original.id, to: match.id });
          return match.id;
        }
        return original.id;
      });
      return { discarded: tabIds.length, tab_ids: survivingIds, requested_tab_ids: tabIds, replaced };
    }
    await Promise.all(tabIds.map((tabId) => chrome.tabs.update(tabId, { active: true })));
    for (const tabId of tabIds) {
      if (!attachedTabs.has(tabId)) {
        const tab = await chrome.tabs.get(tabId);
        await attachActiveTab(tab, { select: false }).catch(() => {});
      }
    }
    return { restored: tabIds.length, tab_ids: tabIds };
  }
  if (method === 'browser.tabs.search') {
    const query = String(params.query ?? '').trim().toLowerCase();
    const tabs = await chrome.tabs.query({ windowId: Number.isInteger(params.window_id) ? params.window_id : undefined });
    const rows = tabs.filter((tab) => {
      if (params.incognito !== undefined && tab.incognito !== Boolean(params.incognito)) return false;
      return !query || String(tab.title ?? '').toLowerCase().includes(query) || String(tab.url ?? '').toLowerCase().includes(query);
    });
    return { tabs: rows.slice(0, Math.min(100, Math.max(1, Number(params.limit) || 50))).map((tab) => summarizeTab(tab, { selectedTabId, attached: attachedTabs.has(tab.id) })) };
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
    const cancelled = await chrome.downloads.cancel(Number(params.download_id));
    return { download_id: params.download_id, cancelled: Boolean(cancelled) };
  }
  if (method === 'browser.downloads_show') {
    await chrome.downloads.show(Number(params.download_id));
    return { download_id: params.download_id, shown: true };
  }
  if (method === 'browser.downloads_clear') {
    const removed = await chrome.downloads.erase({});
    return { removed };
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
        error: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200),
      };
    }
  }

  if (method === 'browser.select') {
    if (typeof params.ref === 'string') {
      const values = validateStringValues(params.values, { operation: 'browser.select', minLength: 1 });
      const tabId = await resolveTabId(params.tab_id);
      return { tab_id: tabId, ...(await selectControl(tabId, String(params.ref), values, params.foreground === true)) };
    }
    if (!Number.isInteger(params.tab_id)) throw new Error('Provide tab_id from browser_tabs to select a tab.');
    const tab = await chrome.tabs.get(params.tab_id);
    try { normalizeBrowserUrl(tab.url); } catch { throw new Error('This Chrome page cannot be selected for control. Choose a regular website or file tab.'); }
    await ensureAttached(params.tab_id);
    selectedTabId = params.tab_id;
    await saveAttachedTabs();
    await broadcastAttachedTabs();
    return { tab_id: params.tab_id, selected: true };
  }

  if (method === 'browser.detach') {
    const tabId = params.tab_id;
    if (!Number.isInteger(tabId) || tabId < 1) throw new Error('Provide tab_id from browser_tabs to detach.');
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Error(`Chrome tab ${tabId} no longer exists.`);
    if (!attachedTabs.has(tabId)) return { tab_id: tabId, attached: false };
  }

  const tabId = await resolveTabId(params.tab_id);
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
    case 'browser.pdf': {
      const result = await chrome.debugger.sendCommand({ tabId }, 'Page.printToPDF', {
        print_background: Boolean(params.print_background ?? true),
        scale: Number(params.scale ?? 1),
        ...(params.page_range ? { page_range: params.page_range } : {}),
        ...(params.margin_top != null ? { margin_top: Number(params.margin_top) } : {}),
        ...(params.margin_bottom != null ? { margin_bottom: Number(params.margin_bottom) } : {}),
        ...(params.margin_left != null ? { margin_left: Number(params.margin_left) } : {}),
        ...(params.margin_right != null ? { margin_right: Number(params.margin_right) } : {}),
        ...(params.paper_width != null ? { paper_width: Number(params.paper_width) } : {}),
        ...(params.paper_height != null ? { paper_height: Number(params.paper_height) } : {}),
      });
      return { base64: result.data, tab_id: tabId };
    }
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
      const tabId = await resolveTabId(params.tab_id);
      const files = Array.isArray(params.files) ? params.files.map(String) : [];
      if (!files.length) throw new Error('Provide at least one local file path for browser_upload.');
      if (files.some((file) => file.length > 4000)) throw new Error('A file path exceeds the 4,000-character limit.');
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
    case 'browser.emulate': {
      const metrics = {};
      if (params.width != null) metrics.width = Math.max(1, Math.min(10000, Math.round(Number(params.width))));
      if (params.height != null) metrics.height = Math.max(1, Math.min(10000, Math.round(Number(params.height))));
      if (params.device_scale_factor != null) metrics.deviceScaleFactor = Math.max(0.1, Math.min(8, Number(params.device_scale_factor)));
      if (params.mobile != null) metrics.mobile = Boolean(params.mobile);
      if (params.screen_width != null) metrics.screenWidth = Math.max(1, Math.min(10000, Math.round(Number(params.screen_width))));
      if (params.screen_height != null) metrics.screenHeight = Math.max(1, Math.min(10000, Math.round(Number(params.screen_height))));
      if (params.position != null) metrics.position = { x: Number(params.position.x ?? 0), y: Number(params.position.y ?? 0) };
      const hasEmulation = Object.keys(metrics).length > 0 || params.touch
        || params.user_agent != null || params.accept_language != null || params.platform != null
        || params.locale != null || params.timezone != null || params.geolocation != null
        || params.script_execution != null || params.idle != null || params.features != null;
      if (!hasEmulation) throw new Error('browser_emulate requires an emulation option: viewport/metrics/touch or user agent/platform, locale, timezone, geolocation, script execution, idle, or features.');
      let result = {};
      if (Object.keys(metrics).length > 0) result = await chrome.debugger.sendCommand({ tabId }, 'Emulation.setDeviceMetricsOverride', metrics);
      if (params.touch) {
        await chrome.debugger.sendCommand({ tabId }, 'Emulation.setTouchEmulationEnabled', {
          enabled: true,
          maxTouchPoints: Math.max(1, Math.min(20, Number(params.max_touch_points ?? 5))),
        });
      }
      const emulated = { ...metrics, touch: Boolean(params.touch) };
      const warnings = [];
      if (params.user_agent != null || params.accept_language != null || params.platform != null) {
        await chrome.debugger.sendCommand({ tabId }, 'Emulation.setUserAgentOverride', {
          userAgent: params.user_agent ?? '',
          acceptLanguage: params.accept_language ?? '',
          platform: params.platform ?? '',
        });
        emulated.user_agent = params.user_agent ?? null;
        emulated.accept_language = params.accept_language ?? null;
        emulated.platform = params.platform ?? null;
      }
      if (params.locale != null) {
        try {
          await chrome.debugger.sendCommand({ tabId }, 'Emulation.setLocaleOverride', { locale: params.locale });
          emulated.locale = params.locale;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (!/trusted clients/i.test(message)) throw error;
          warnings.push(`Locale override is not available to this Chrome build (${message}); navigator.language follows accept_language when provided.`);
          if (params.accept_language != null) emulated.locale = params.locale;
        }
      }
      if (params.timezone != null) {
        try {
          await chrome.debugger.sendCommand({ tabId }, 'Emulation.setTimezoneOverride', { timezoneId: params.timezone });
          emulated.timezone = params.timezone;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (!/trusted clients/i.test(message)) throw error;
          warnings.push(`Timezone override is not available to this Chrome build (${message}); the system timezone applies.`);
        }
      }
      if (params.geolocation != null) {
        const geolocation = params.geolocation;
        try {
          await chrome.debugger.sendCommand({ tabId }, 'Emulation.setGeolocationOverride', {
            latitude: geolocation.latitude,
            longitude: geolocation.longitude,
            accuracy: geolocation.accuracy ?? 0,
          });
          emulated.geolocation = { latitude: geolocation.latitude, longitude: geolocation.longitude, accuracy: geolocation.accuracy ?? 0 };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (!/trusted clients/i.test(message)) throw error;
          warnings.push(`Geolocation override is not available to this Chrome build (${message}); requested values were not applied.`);
        }
      }
      if (params.script_execution != null) {
        await chrome.debugger.sendCommand({ tabId }, 'Emulation.setScriptExecutionDisabled', { value: !params.script_execution });
        emulated.script_execution = params.script_execution;
      }
      if (params.idle != null) {
        const idle = params.idle;
        const override = {};
        if (idle.active != null) override.isUserActive = idle.active;
        if (idle.screen_unlocked != null) override.isScreenUnlocked = idle.screen_unlocked;
        try {
          await chrome.debugger.sendCommand({ tabId }, 'Emulation.setIdleOverride', override);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (!/trusted clients/i.test(message)) throw error;
          warnings.push(`Idle override is not available to this Chrome build (${message}); requested values were not applied.`);
        }
        emulated.idle = { active: idle.active ?? null, screen_unlocked: idle.screen_unlocked ?? null };
      }
      if (params.features) {
        const requested = ['webrtc', 'webgpu', 'webxr'].filter((key) => params.features[key] === true);
        if (requested.length > 0) {
          warnings.push(`WebRTC/WebGPU/WebXR are browser/process features, not per-tab CDP emulation; requested but not applied: ${requested.join(', ')}. Use browser_launch/Chrome flags if they are required.`);
        }
      }
      let tab_info = {};
      try {
        const tab = await chrome.tabs.get(tabId);
        tab_info = { url: tab.url, title: tab.title };
      } catch {
        // The tab may already be closed; the emulation result is still valid.
      }
      let target_id = attachedTargets.get(tabId) ?? null;
      if (!target_id) target_id = await resolvePageTargetId(tabId);
      return { tab_id: tabId, target_id, emulated, warnings, ...tab_info, ...(result ?? {}) };
    }
    case 'browser.clear_emulation': {
      const cleared_items = [];
      await chrome.debugger.sendCommand({ tabId }, 'Emulation.clearDeviceMetricsOverride');
      cleared_items.push('metrics');
      await chrome.debugger.sendCommand({ tabId }, 'Emulation.setTouchEmulationEnabled', { enabled: false });
      cleared_items.push('touch');
      await chrome.debugger.sendCommand({ tabId }, 'Emulation.setScriptExecutionDisabled', { value: false });
      cleared_items.push('script_execution');
      try {
        await chrome.debugger.sendCommand({ tabId }, 'Emulation.clearIdleOverride');
        cleared_items.push('idle');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/trusted clients/i.test(message)) throw error;
      }
      try {
        await chrome.debugger.sendCommand({ tabId }, 'Emulation.clearGeolocationOverride');
        cleared_items.push('geolocation');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/trusted clients/i.test(message)) throw error;
      }
      try {
        await chrome.debugger.sendCommand({ tabId }, 'Emulation.setLocaleOverride', { locale: '' });
        cleared_items.push('locale');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/trusted clients/i.test(message)) throw error;
      }
      try {
        await chrome.debugger.sendCommand({ tabId }, 'Emulation.setTimezoneOverride', { timezoneId: '' });
        cleared_items.push('timezone');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/trusted clients/i.test(message)) throw error;
      }
      await chrome.debugger.sendCommand({ tabId }, 'Emulation.setUserAgentOverride', { userAgent: '', acceptLanguage: '', platform: '' });
      cleared_items.push('user_agent');
      return { tab_id: tabId, cleared: true, cleared_items };
    }
    case 'browser.network_conditions': {
      const conditions = {
        offline: Boolean(params.offline),
        latency: Math.max(0, Math.min(120000, Number(params.latency_ms ?? 0))),
        downloadThroughput: Math.max(-1, Math.min(100000000, Number(params.download_throughput_bps ?? -1))),
        uploadThroughput: Math.max(-1, Math.min(100000000, Number(params.upload_throughput_bps ?? -1))),
      };
      const result = await chrome.debugger.sendCommand({ tabId }, 'Network.emulateNetworkConditions', conditions);
      return {
        tab_id: tabId,
        offline: conditions.offline,
        latency_ms: conditions.latency,
        download_throughput_bps: conditions.downloadThroughput,
        upload_throughput_bps: conditions.uploadThroughput,
        ...(result ?? {}),
      };
    }
    case 'browser.clear_network_conditions': {
      await chrome.debugger.sendCommand({ tabId }, 'Network.emulateNetworkConditions', {
        offline: false,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      });
      return { tab_id: tabId, cleared: true };
    }
    case 'browser.cookies_list': {
      const tab = await chrome.tabs.get(tabId);
      const cookies = await chrome.debugger.sendCommand({ tabId }, 'Network.getCookies', { urls: tab.url ? [tab.url] : [] });
      const stored = Array.isArray(cookies) ? cookies : [];
      const result = stored.length === 0 && tab.url && /^https?:/i.test(tab.url)
        ? (await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', { expression: 'document.cookie', returnByValue: true })).result?.value?.split(';')
          .map((part) => part.trim())
          .filter(Boolean)
          .map((part) => {
            const index = part.indexOf('=');
            return { name: index === -1 ? part : part.slice(0, index), value: index === -1 ? '' : part.slice(index + 1), domain: new URL(tab.url).hostname, path: '/', httpOnly: false, secure: new URL(tab.url).protocol === 'https:' };
          })
        : stored;
      const filtered = result.filter((cookie) => (
        (!params.domain || cookie.domain === params.domain)
        && (!params.path || cookie.path === params.path)
        && (!params.name || cookie.name === params.name)
      ));
      return { tab_id: tabId, cookies: (params.redact === false ? filtered : filtered.map(redactCookie)) };
    }
    case 'browser.cookies_set': {
      const cookie = params.cookie ?? {};
      const result = await chrome.debugger.sendCommand({ tabId }, 'Storage.setCookies', { cookies: [cookie] });
      return {
        tab_id: tabId,
        set: true,
        name: String(cookie.name ?? ''),
        domain: String(cookie.domain ?? ''),
        path: String(cookie.path ?? '/'),
        ...(result ?? {}),
      };
    }
    case 'browser.cookies_clear': {
      if (params.origin) {
        await chrome.debugger.sendCommand({ tabId }, 'Storage.clearDataForOrigin', { origin: params.origin, storageTypes: 'cookies' });
        return { tab_id: tabId, origin: params.origin, cleared: true };
      }
      if (params.domain) {
        const domain = String(params.domain);
        for (const scheme of ['https', 'http']) {
          await chrome.debugger.sendCommand({ tabId }, 'Storage.clearDataForOrigin', { origin: `${scheme}://${domain}`, storageTypes: 'cookies' }).catch(() => {});
        }
        return { tab_id: tabId, domain, cleared: true };
      }
      if (params.all === true) {
        await chrome.debugger.sendCommand({ tabId }, 'Storage.clearCookies', {});
        return { tab_id: tabId, cleared: true, all: true };
      }
      throw new Error('browser_cookies_clear requires all: true, origin, or domain.');
    }
    case 'browser.storage_kv': {
      assertStorageKvConfirmed(params.action, params.confirm);
      const tabId = await resolveTabId(params.tab_id);
      const tab = await chrome.tabs.get(tabId);
      if (!/^https?:/i.test(tab.url ?? '')) throw new Error('browser.storage_kv requires a tab on an http(s) origin.');
      const origin = new URL(tab.url).origin;
      if (params.origin && params.origin !== origin) throw new Error('browser.storage_kv origin does not match the tab URL.');
      const result = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
        expression: buildStorageKvExpression({
          storage: params.storage ?? 'local_storage',
          action: params.action,
          store: params.store,
          key: params.key,
          value: params.value,
          limit: params.limit ?? 100,
          maxChars: params.max_chars ?? 20000,
          redact: params.redact !== false,
        }),
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      });
      if (result?.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'storage KV evaluation failed.');
      }
      const value = result?.result?.value;
      if (value && value.ok === false) throw new Error(value.error ?? 'storage KV failed.');
      return { tab_id: tabId, origin, ...value };
    }
    case 'browser.windows_list': {
      const windows = await chrome.windows.getAll({ populate: false });
      return {
        windows: windows.map((window) => ({
          window_id: window.id,
          focused: Boolean(window.focused),
          incognito: Boolean(window.incognito),
          state: window.state ?? 'normal',
          type: window.type ?? 'normal',
          left: window.left ?? null,
          top: window.top ?? null,
          width: window.width ?? null,
          height: window.height ?? null,
        })),
      };
    }
    case 'browser.windows_open': {
      const created = await chrome.windows.create({
        url: params.url ?? 'about:blank',
        incognito: Boolean(params.incognito),
        ...(params.width != null ? { width: Math.max(1, Math.min(10000, Math.round(Number(params.width)))) } : {}),
        ...(params.height != null ? { height: Math.max(1, Math.min(10000, Math.round(Number(params.height)))) } : {}),
        ...(params.left != null ? { left: Math.max(0, Math.min(10000, Math.round(Number(params.left)))) } : {}),
        ...(params.top != null ? { top: Math.max(0, Math.min(10000, Math.round(Number(params.top)))) } : {}),
        ...(params.state ? { state: params.state } : {}),
      });
      return { window_id: created.id, window: created };
    }
    case 'browser.windows_focus': {
      const window = await chrome.windows.update(params.window_id, { focused: true });
      return { window_id: window.id ?? params.window_id, focused: true };
    }
    case 'browser.windows_close': {
      await chrome.windows.remove(params.window_id);
      return { window_id: params.window_id, closed: true };
    }
    case 'browser.windows_set_bounds': {
      const window = await chrome.windows.update(params.window_id, {
        ...(params.width != null ? { width: Math.max(1, Math.min(10000, Math.round(Number(params.width)))) } : {}),
        ...(params.height != null ? { height: Math.max(1, Math.min(10000, Math.round(Number(params.height)))) } : {}),
        ...(params.left != null ? { left: Math.max(0, Math.min(10000, Math.round(Number(params.left)))) } : {}),
        ...(params.top != null ? { top: Math.max(0, Math.min(10000, Math.round(Number(params.top)))) } : {}),
        ...(params.state ? { state: params.state } : {}),
      });
      return { window_id: window.id ?? params.window_id, window: { ...window, state: window.state ?? params.state ?? 'normal' } };
    }
    case 'browser.sessions': {
      const action = params.action ?? 'list';
      if (action === 'list') {
        const maxResults = Math.min(25, Math.max(1, Number(params.max_results) || 10));
        const closed = await chrome.sessions.getRecentlyClosed({ maxResults });
        const sessions = [];
        for (const entry of closed) {
          if (entry.tab) {
            sessions.push({
              kind: 'tab',
              session_id: entry.tab.sessionId,
              title: String(entry.tab.title ?? '').slice(0, 300),
              url: redactUrl(String(entry.tab.url ?? '')).slice(0, 2000),
              window_id: Number.isInteger(entry.tab.windowId) ? entry.tab.windowId : null,
            });
          } else if (entry.window) {
            sessions.push({
              kind: 'window',
              session_id: entry.window.sessionId,
              tabs: (entry.window.tabs ?? []).slice(0, 50).map((tab) => ({
                title: String(tab.title ?? '').slice(0, 300),
                url: redactUrl(String(tab.url ?? '')).slice(0, 2000),
              })),
            });
          }
        }
        return { sessions };
      }
      if (action === 'restore') {
        const sessionId = String(params.session_id ?? '');
        if (!sessionId) throw new Error('Provide session_id from browser_sessions list.');
        const restored = await chrome.sessions.restore(sessionId);
        const tab = restored?.tab ?? null;
        const window = restored?.window ?? null;
        return {
          session_id: sessionId,
          restored: true,
          tab_id: tab?.id ?? null,
          window_id: window?.id ?? null,
          opened: tab ? 1 : (window?.tabs?.length ?? 0),
        };
      }
      throw new Error('browser_sessions action must be list or restore.');
    }
    case 'browser.bookmarks_list': {
      const redact = params.redact !== false;
      if (params.query) {
        const bookmarks = await chrome.bookmarks.search(params.query);
        return { bookmarks: redact ? bookmarks.map(redactBookmarkItem) : bookmarks };
      }
      const tree = await chrome.bookmarks.getTree();
      const bookmarks = [];
      const walk = (nodes, parentId = null) => {
        for (const node of nodes) {
          bookmarks.push({
            id: node.id,
            title: node.title ?? '',
            url: node.url ?? null,
            parent_id: node.parentId ?? parentId,
            type: node.url ? 'bookmark' : 'folder',
          });
          if (Array.isArray(node.children)) walk(node.children, node.id);
        }
      };
      walk(tree);
      return { bookmarks: redact ? bookmarks.map(redactBookmarkItem) : bookmarks };
    }
    case 'browser.bookmarks_create': {
      const node = await chrome.bookmarks.create({
        title: params.title,
        ...(params.url ? { url: params.url } : {}),
        ...(params.parentId ? { parentId: params.parentId } : {}),
      });
      return { id: node.id, title: node.title ?? '', url: node.url ?? null, parent_id: node.parentId ?? null };
    }
    case 'browser.bookmarks_remove': {
      if (params.recursive) await chrome.bookmarks.removeTree(params.id);
      else await chrome.bookmarks.remove(params.id);
      return { id: params.id, removed: true, recursive: Boolean(params.recursive) };
    }
    case 'browser.history_list': {
      const history = await chrome.history.search({
        ...(params.query ? { text: params.query } : {}),
        ...(params.startTime != null ? { startTime: Number(params.startTime) } : {}),
        ...(params.endTime != null ? { endTime: Number(params.endTime) } : {}),
        maxResults: Math.max(1, Math.min(1000, Number(params.maxResults ?? 100))),
      });
      const redact = params.redact !== false;
      return { history: history.map((item) => redact ? redactHistoryItem({
        id: item.id,
        url: item.url,
        title: item.title ?? '',
        visit_count: item.visitCount ?? 0,
        last_visit_time: item.lastVisitTime ?? 0,
      }) : {
        id: item.id,
        url: item.url,
        title: item.title ?? '',
        visit_count: item.visitCount ?? 0,
        last_visit_time: item.lastVisitTime ?? 0,
      }) };
    }
    case 'browser.history_add': {
      const url = normalizeBrowserUrl(params.url);
      await chrome.history.addUrl({ url });
      return { url: redactUrl(url), added: true };
    }
    case 'browser.history_delete': {
      if (params.url) await chrome.history.deleteUrl({ url: params.url });
      else await chrome.history.deleteRange({ startTime: Number(params.startTime), endTime: Number(params.endTime) });
      return {
        deleted: true,
        url: params.url ?? null,
        range: params.url ? null : { startTime: Number(params.startTime), endTime: Number(params.endTime) },
      };
    }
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
        online: socket?.readyState === WebSocket.OPEN,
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
  if (Number.isInteger(source.tabId)) removeAttachedTab(source.tabId);
});

chrome.debugger.onEvent.addListener((source, method, params = {}) => {
  const tabId = source.tabId;
  if (!Number.isInteger(tabId) || !attachedTabs.has(tabId)) return;
  if (method === 'Runtime.bindingCalled') {
    handleWsBinding(tabId, params);
    return;
  }
  if (method === 'Fetch.requestPaused') {
    void handleFetchPaused(tabId, params);
    return;
  }
  if (method === 'Tracing.dataCollected') {
    const session = traceSessions.get(tabId);
    if (session?.mode === 'trace') {
      for (const item of params.value ?? []) {
        if (session.chunks.length >= 50000) break;
        session.chunks.push(item);
      }
    }
    return;
  }
  if (method === 'Tracing.tracingComplete') {
    const session = traceSessions.get(tabId);
    if (session?.mode === 'trace') {
      session.complete = true;
      const waiters = session.waiters.splice(0);
      for (const resolve of waiters) resolve();
    }
    return;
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
