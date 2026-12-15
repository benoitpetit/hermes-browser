import {
  isSensitiveField,
  isWritableField,
  normalizeHttpUrl,
  reconcileSelectedTabId,
  resolveAttachedTabId,
} from './helpers.mjs';
import {
  clearRequestLog,
  createRequestLog,
  recentRequests,
  recordRequest as recordLogRequest,
} from './request-log.mjs';

const BRIDGE_URL = 'ws://127.0.0.1:8766';
const BRIDGE_ALARM = 'hermes-browser-reconnect';
const RECONNECT_ALARM = 'hermes-browser-reconnect-once';
const MAX_CONTROLS = 150;
const attachedTabs = new Map();
const requestLogs = new Map();
const controlRefs = new Map();
const isolatedContexts = new Map();
let socket = null;
let reconnectTimer = null;
let keepAliveTimer = null;
let reconnectDelay = 1000;
let connecting = false;
let selectedTabId = null;

function send(message) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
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
    for (const tabId of valid) await updateBadge(tabId, true);
  } catch (error) {
    console.warn('Hermes Browser: restauration des onglets attachés impossible.', error);
  }
}

async function saveAttachedTabs() {
  try {
    await chrome.storage.session.set({
      attachedTabIds: [...attachedTabs.keys()],
      selectedTabId: reconcileSelectedTabId(selectedTabId, new Set(attachedTabs.keys())),
    });
  } catch (error) {
    console.warn('Hermes Browser: état de session non sauvegardé.', error);
  }
}

async function connectBridge() {
  if (connecting || socket?.readyState === WebSocket.OPEN || socket?.readyState === WebSocket.CONNECTING) return;
  connecting = true;
  const candidate = new WebSocket(BRIDGE_URL);
  socket = candidate;
  candidate.addEventListener('open', async () => {
    connecting = false;
    reconnectDelay = 1000;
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
      tabs.push({ id: tabId, title: String(page.title ?? '').slice(0, 300), url: String(page.url ?? '').slice(0, 2000), selected: tabId === selectedTabId });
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
      title: error ? `Hermes Browser — erreur : ${error}` : isAttached ? 'Hermes contrôle cet onglet — cliquer pour détacher' : 'Cliquer pour attacher cet onglet à Hermes',
    });
  } catch {
    // The tab may have closed before its badge could be updated.
  }
}

async function attachActiveTab(tab) {
  const tabId = tab?.id;
  if (!Number.isInteger(tabId) || tabId < 1) throw new Error('Onglet Chrome introuvable.');
  if (!['http:', 'https:'].includes(new URL(tab.url ?? '').protocol)) {
    throw new Error('Cette page Chrome interne ne peut pas être contrôlée. Ouvrez un site HTTP(S).');
  }
  const target = { tabId };
  await chrome.debugger.attach(target, '1.3');
  try {
    await chrome.debugger.sendCommand(target, 'Page.enable');
    await chrome.debugger.sendCommand(target, 'Runtime.enable');
    await chrome.debugger.sendCommand(target, 'Network.enable');
  } catch (error) {
    await chrome.debugger.detach(target).catch(() => {});
    throw error;
  }
  attachedTabs.set(tabId, true);
  selectedTabId = tabId;
  requestLogs.set(tabId, createRequestLog());
  controlRefs.delete(tabId);
  isolatedContexts.delete(tabId);
  await saveAttachedTabs();
  await updateBadge(tabId, true);
  await broadcastAttachedTabs();
}

async function detachTab(tabId) {
  if (!attachedTabs.has(tabId)) return;
  await chrome.debugger.detach({ tabId }).catch(() => {});
  removeAttachedTab(tabId);
}

function removeAttachedTab(tabId) {
  attachedTabs.delete(tabId);
  selectedTabId = reconcileSelectedTabId(selectedTabId, new Set(attachedTabs.keys()));
  requestLogs.delete(tabId);
  controlRefs.delete(tabId);
  isolatedContexts.delete(tabId);
  void saveAttachedTabs();
  void updateBadge(tabId, false);
  void broadcastAttachedTabs();
}

function requireAttached(tabId) {
  if (!Number.isInteger(tabId) || !attachedTabs.has(tabId)) {
    throw new Error('Cet onglet n’est pas attaché. Cliquez sur l’icône Hermes Browser dans Chrome, puis réessayez.');
  }
  return tabId;
}

function resolveTabId(tabId) {
  return resolveAttachedTabId(tabId, new Set(attachedTabs.keys()), selectedTabId);
}

async function isolatedContext(tabId) {
  const target = { tabId };
  const { frameTree } = await chrome.debugger.sendCommand(target, 'Page.getFrameTree');
  const frameId = frameTree?.frame?.id;
  if (!frameId) throw new Error('Impossible de trouver le cadre principal de la page.');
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

async function evaluate(tabId, expression) {
  requireAttached(tabId);
  const contextId = await isolatedContext(tabId);
  const response = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
    expression,
    contextId,
    returnByValue: true,
    awaitPromise: true,
  });
  if (response.exceptionDetails) {
    throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text ?? 'Erreur d’exécution dans la page.');
  }
  return response.result?.value;
}

function collectPage(full, maxControls, targetIndex = null) {
  const selector = 'a[href],button,input,textarea,select,[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="switch"],[tabindex]:not([tabindex="-1"])';
  const visible = (element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
  };
  const label = (element) => {
    const labelled = element.getAttribute('aria-labelledby')
      ?.split(/\s+/).map((id) => document.getElementById(id)?.innerText ?? '').join(' ');
    const labels = element.labels ? Array.from(element.labels).map((item) => item.innerText ?? item.textContent ?? '').join(' ') : '';
    return String(element.getAttribute('aria-label') || labelled || labels || element.innerText || element.textContent || element.getAttribute('placeholder') || element.getAttribute('title') || '')
      .replace(/\s+/g, ' ').trim().slice(0, 180);
  };
  const describe = (element) => ({
    tag: element.tagName.toLowerCase(),
    role: element.getAttribute('role') ?? '',
    type: element.getAttribute('type') ?? '',
    name: element.getAttribute('name') ?? '',
    id: element.id ?? '',
    placeholder: element.getAttribute('placeholder') ?? '',
    autocomplete: element.getAttribute('autocomplete') ?? '',
    editable: element.isContentEditable || element.getAttribute('role') === 'textbox' || element.tagName.toLowerCase() === 'textarea' || (element.tagName.toLowerCase() === 'input' && ['text', 'search', 'email', 'url', 'tel', 'number', 'date', 'month', 'week', 'time', 'datetime-local'].includes((element.getAttribute('type') || 'text').toLowerCase())),
    label: label(element),
  });
  const elements = Array.from(document.querySelectorAll(selector)).filter(visible).slice(0, maxControls);
  const itemFor = (element, index) => {
    const meta = describe(element);
    return {
      ref: `e${index + 1}`,
      index,
      fingerprint: JSON.stringify(meta),
      meta,
      label: meta.label || meta.placeholder || `${meta.tag} ${index + 1}`,
      disabled: Boolean(element.disabled || element.getAttribute('aria-disabled') === 'true'),
      sensitive: meta.type.toLowerCase() === 'password' || /(?:password|secret|token|auth|otp|credit|card|cvv|cvc|pin)/i.test(`${meta.name} ${meta.id} ${meta.placeholder} ${meta.label} ${meta.autocomplete}`),
    };
  };
  if (Number.isInteger(targetIndex)) {
    const element = elements[targetIndex];
    if (!element) return null;
    const item = itemFor(element, targetIndex);
    const rect = element.getBoundingClientRect();
    return { ...item, rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } };
  }
  const controls = elements.map((element, index) => {
    const item = itemFor(element, index);
    return { ref: item.ref, label: item.label, tag: item.meta.tag, role: item.meta.role, type: item.meta.type, placeholder: item.meta.placeholder, disabled: item.disabled, sensitive: item.sensitive };
  });
  return {
    title: String(document.title ?? '').slice(0, 300),
    url: String(location.href ?? '').slice(0, 2000),
    text: String(document.body?.innerText ?? '').slice(0, full ? 30_000 : 8_000),
    elements: controls,
    refs: elements.map((element, index) => itemFor(element, index)),
  };
}

async function pageSnapshot(tabId, full) {
  const page = await evaluate(tabId, `(${collectPage.toString()})(${Boolean(full)}, ${MAX_CONTROLS}, null)`);
  if (!page) throw new Error('Impossible de lire cette page.');
  const references = page.refs.map((item) => ({ ...item, sensitive: isSensitiveField(item.meta) }));
  controlRefs.set(tabId, new Map(references.map(({ ref, index, fingerprint, meta, sensitive }) => [ref, { index, fingerprint, meta, sensitive }])));
  return {
    tab_id: tabId,
    title: page.title,
    url: page.url,
    text: page.text,
    elements: page.elements.map((element, index) => ({
      ...element,
      editable: references[index]?.meta.editable ?? false,
      sensitive: references[index]?.sensitive ?? false,
    })),
  };
}

async function targetMetrics(tabId, ref) {
  const references = controlRefs.get(tabId);
  const stored = references?.get(ref);
  if (!stored) throw new Error('Référence absente ou expirée. Appelez browser_snapshot pour obtenir des références à jour.');
  const metrics = await evaluate(tabId, `(${collectPage.toString()})(false, ${MAX_CONTROLS}, ${stored.index})`);
  if (!metrics || metrics.fingerprint !== stored.fingerprint) {
    throw new Error('La page a changé depuis le snapshot. Appelez browser_snapshot puis réessayez.');
  }
  if (metrics.disabled) throw new Error('Ce contrôle est désactivé.');
  return { ...metrics, sensitive: stored.sensitive || metrics.sensitive };
}

async function clickAt(tabId, rect) {
  const x = rect.x + rect.width / 2;
  const y = rect.y + rect.height / 2;
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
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
      // A navigation can destroy the current isolated world; retry in the new frame.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function describeTab(tabId) {
  const page = await evaluate(tabId, '({ title: document.title, url: location.href })');
  return { id: tabId, title: String(page?.title ?? '').slice(0, 300), url: String(page?.url ?? '').slice(0, 2000), selected: tabId === selectedTabId };
}

function recordTabRequest(tabId, requestId, patch) {
  let log = requestLogs.get(tabId);
  if (!log) {
    log = createRequestLog();
    requestLogs.set(tabId, log);
  }
  return recordLogRequest(log, requestId, patch);
}

async function handleRequest(message) {
  const params = message.params && typeof message.params === 'object' ? message.params : {};
  const tabId = resolveTabId(params.tab_id);
  switch (message.method) {
    case 'browser.tabs':
      return Promise.all([...attachedTabs.keys()].map((id) => describeTab(id)));
    case 'browser.select':
      if (!Number.isInteger(params.tab_id)) throw new Error('Indiquez tab_id depuis browser_tabs pour sélectionner un onglet.');
      selectedTabId = tabId;
      await saveAttachedTabs();
      await broadcastAttachedTabs();
      return { tab_id: tabId, selected: true };
    case 'browser.activate':
      await chrome.debugger.sendCommand({ tabId }, 'Page.bringToFront');
      selectedTabId = tabId;
      await saveAttachedTabs();
      await broadcastAttachedTabs();
      return { tab_id: tabId, activated: true };
    case 'browser.snapshot':
      return pageSnapshot(tabId, params.full === true);
    case 'browser.navigate': {
      const url = normalizeHttpUrl(params.url);
      const result = await chrome.debugger.sendCommand({ tabId }, 'Page.navigate', { url });
      if (result.errorText) throw new Error(`Navigation impossible : ${result.errorText}`);
      controlRefs.delete(tabId);
      isolatedContexts.delete(tabId);
      await waitForDocumentReady(tabId);
      return { tab_id: tabId, url };
    }
    case 'browser.click': {
      const ref = String(params.ref ?? '');
      const target = await targetMetrics(tabId, ref);
      await clickAt(tabId, target.rect);
      return { tab_id: tabId, clicked: ref };
    }
    case 'browser.type': {
      const ref = String(params.ref ?? '');
      const text = String(params.text ?? '');
      if (text.length > 20_000) throw new Error('Le texte dépasse la limite de 20 000 caractères.');
      const target = await targetMetrics(tabId, ref);
      if (target.sensitive || isSensitiveField(target.meta)) throw new Error('La saisie dans un champ de mot de passe, code ou donnée financière est bloquée.');
      if (!isWritableField(target.meta)) throw new Error('La référence ne correspond pas à un champ de saisie modifiable.');
      await clickAt(tabId, target.rect);
      if (params.clear !== false) {
        await pressKey(tabId, 'a', ['Control']);
        await pressKey(tabId, 'Backspace');
      }
      await chrome.debugger.sendCommand({ tabId }, 'Input.insertText', { text });
      return { tab_id: tabId, typed: true, ref };
    }
    case 'browser.press': {
      const key = String(params.key ?? '');
      if (!key || key.length > 32) throw new Error('Touche clavier invalide.');
      const modifiers = Array.isArray(params.modifiers) ? params.modifiers.filter((item) => ['Alt', 'Control', 'Meta', 'Shift'].includes(item)) : [];
      await pressKey(tabId, key, modifiers);
      return { tab_id: tabId, pressed: key };
    }
    case 'browser.scroll': {
      const amount = Math.min(5000, Math.max(100, Number(params.amount) || 800));
      const viewport = await evaluate(tabId, '({ width: innerWidth, height: innerHeight })');
      await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
        type: 'mouseWheel', x: Math.max(1, viewport.width / 2), y: Math.max(1, viewport.height / 2),
        deltaX: 0, deltaY: params.direction === 'up' ? -amount : amount,
      });
      return { tab_id: tabId, scrolled: params.direction, amount };
    }
    case 'browser.requests': {
      const limit = Math.min(200, Math.max(1, Number(params.limit) || 50));
      return recentRequests(requestLogs.get(tabId) ?? createRequestLog(), limit);
    }
    case 'browser.clear_requests': {
      const log = requestLogs.get(tabId) ?? createRequestLog();
      requestLogs.set(tabId, log);
      clearRequestLog(log);
      return { tab_id: tabId, cleared: true };
    }
    default:
      throw new Error(`Commande inconnue : ${message.method}`);
  }
}

chrome.action.onClicked.addListener((tab) => {
  void (async () => {
    if (!Number.isInteger(tab.id)) throw new Error('Onglet Chrome introuvable.');
    if (attachedTabs.has(tab.id)) await detachTab(tab.id);
    else await attachActiveTab(tab);
  })().catch((error) => {
    console.warn('Hermes Browser:', error);
    void updateBadge(tab.id, false, error instanceof Error ? error.message : String(error));
  });
});

chrome.debugger.onDetach.addListener((source) => {
  if (Number.isInteger(source.tabId)) removeAttachedTab(source.tabId);
});

chrome.debugger.onEvent.addListener((source, method, params = {}) => {
  const tabId = source.tabId;
  if (!Number.isInteger(tabId) || !attachedTabs.has(tabId)) return;
  if (method === 'Page.frameNavigated' && !params.frame?.parentId) {
    isolatedContexts.delete(tabId);
    controlRefs.delete(tabId);
  }
  if (method === 'Runtime.executionContextsCleared') {
    isolatedContexts.delete(tabId);
    controlRefs.delete(tabId);
  }
  if (method === 'Network.requestWillBeSent') {
    recordTabRequest(tabId, params.requestId, {
      url: params.request?.url ?? '',
      method: params.request?.method ?? 'GET',
      type: params.type ?? 'other',
      startedAt: Date.now(),
      requestHeaders: params.request?.headers ?? {},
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
    recordTabRequest(tabId, params.requestId, { failure: params.errorText ?? 'Échec réseau.' });
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (attachedTabs.has(tabId)) removeAttachedTab(tabId);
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
