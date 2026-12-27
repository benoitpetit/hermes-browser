import { stat } from 'node:fs/promises';
import path from 'node:path';

// Behavioral harness for extension/background.js.
//
// background.js is a module service worker that talks to Chrome through the
// global `chrome` object and to the MCP server through a WebSocket bridge. This
// harness installs a synthetic, in-memory `chrome` (plus fake WebSocket/fetch)
// on globalThis, imports a FRESH copy of background.js (cache-busted query so
// each call gets independent module state), and drives the real
// `handleRequest` message path through the captured bridge socket.
//
// No real Chrome, profile, credential, cookie, or Hermes home is touched: every
// API is a synthetic fixture rooted in this file. The page main world and the
// isolated world are modelled as separate JS global scopes so tests can
// monkey-patch main-world globals and prove the isolated world cannot be forged
// (SEC-12).
//
// This file intentionally does NOT match *.test.mjs; the test runner never
// executes it as a suite. Import it from the owned test files.

let importCounter = 0;

function createEvent() {
  const listeners = [];
  return {
    listeners,
    addListener(fn) { listeners.push(fn); },
    removeListener(fn) {
      const index = listeners.indexOf(fn);
      if (index >= 0) listeners.splice(index, 1);
    },
    hasListener(fn) { return listeners.includes(fn); },
    fire(...args) { for (const fn of [...listeners]) fn(...args); },
  };
}

class SyntheticEvent {
  constructor(type, init = {}) {
    this.type = String(type);
    this.bubbles = init.bubbles === true;
  }
}

// Minimal synthetic DOM controls for page-controls.mjs and upload execution.
// Worlds share these elements, just as main and isolated worlds share a DOM,
// while their document/window facades and JS globals remain distinct.
function createSyntheticControl(definition = {}) {
  const tagName = String(definition.tagName ?? 'INPUT').toUpperCase();
  const attributes = { ...(definition.attributes ?? {}) };
  const element = {
    tagName,
    id: String(definition.id ?? ''),
    type: String(definition.type ?? (tagName === 'INPUT' ? 'text' : '')),
    name: String(definition.name ?? ''),
    value: String(definition.value ?? ''),
    disabled: definition.disabled === true,
    isContentEditable: definition.isContentEditable === true,
    innerText: String(definition.label ?? definition.innerText ?? ''),
    textContent: String(definition.label ?? definition.textContent ?? ''),
    labels: [],
    files: [],
    events: [],
    scrollCalls: 0,
    // Opt-in checked state (lot 5 slice 5.4): setChecked's fallback assigns
    // el.checked only when 'checked' in el, so checkbox fixtures must declare
    // it. Absent unless the definition owns the key, leaving every prior
    // fixture byte-identical.
    ...(Object.hasOwn(definition, 'checked') ? { checked: definition.checked === true } : {}),
    rect: { x: 10, y: 10, width: 200, height: 24, ...(definition.rect ?? {}) },
    style: { visibility: 'visible', display: 'block', opacity: '1', ...(definition.style ?? {}) },
    getAttribute(name) {
      if (name === 'id') return this.id || null;
      if (name === 'type') return this.type || null;
      if (name === 'name') return this.name || null;
      return Object.hasOwn(attributes, name) ? String(attributes[name]) : null;
    },
    // Additive DOM surface for action-domain dispatch tests (lot 5 slice 5.4):
    // background fill/click paths call el.focus()/el.click() and link detection
    // calls el.hasAttribute(). None of these existed before; no prior test
    // depended on their absence.
    hasAttribute(name) { return this.getAttribute(name) !== null; },
    focus() { this.focused = true; },
    click() { this.dispatchEvent(new SyntheticEvent('click', { bubbles: true })); },
    getBoundingClientRect() { return { ...this.rect }; },
    scrollIntoView() { this.scrollCalls += 1; },
    dispatchEvent(event) {
      this.events.push(String(event?.type ?? ''));
      return true;
    },
  };
  // Opt-in select options (lot 5 slice 5.8): selectControl iterates
  // el.options and reads el.selectedOptions. Defined AFTER construction via
  // defineProperty: an object-literal spread would invoke an accessor getter
  // once and freeze the initial selection as a plain data property.
  if (Array.isArray(definition.options)) {
    element.options = definition.options.map((option) => ({
      value: String(option.value ?? ''),
      label: String(option.label ?? option.value ?? ''),
      selected: option.selected === true,
    }));
    Object.defineProperty(element, 'selectedOptions', {
      configurable: true,
      get() { return this.options.filter((option) => option.selected); },
    });
  }
  return element;
}

// A per-world Storage facade over a SHARED underlying Map. Chrome isolated
// worlds share origin storage with the page but have separate JS intrinsics, so
// each world gets its own facade object: monkey-patching the main world's
// facade (e.g. localStorage.getItem = () => 'FORGED') does not change the
// isolated world's facade, which still reads the real shared bytes.
function storageFacade(sharedMap) {
  return {
    getItem: (key) => (sharedMap.has(key) ? sharedMap.get(key) : null),
    setItem: (key, value) => { sharedMap.set(key, String(value)); },
    removeItem: (key) => { sharedMap.delete(key); },
    clear: () => sharedMap.clear(),
    key: (index) => Array.from(sharedMap.keys())[index] ?? null,
    get length() { return sharedMap.size; },
  };
}

// A simulated JS "world" (main or isolated). Each world has its OWN window /
// document / location / storage objects wrapping shared underlying state, which
// mirrors Chrome: isolated worlds share the DOM and origin storage with the
// page but have separate JS globals and intrinsics, so monkey-patching a
// main-world global does not change the isolated world's view.
function createWorld(shared, kind) {
  const localStorage = storageFacade(shared.localStorageMap);
  const sessionStorage = storageFacade(shared.sessionStorageMap);
  const document = {
    readyState: 'complete',
    title: shared.title,
    body: { innerText: shared.bodyText ?? '' },
    get cookie() { return shared.cookieJar; },
    set cookie(value) { shared.cookieJar = String(value); },
  };
  if (shared.controls) {
    document.querySelectorAll = () => [...shared.controls];
    document.getElementById = (id) => shared.controls.find((element) => element.id === id) ?? null;
  }
  const location = {
    get origin() { return shared.origin; },
    get href() { return shared.href; },
  };
  const window = {
    localStorage,
    sessionStorage,
    document,
    location,
    innerWidth: 1024,
    innerHeight: 768,
    scrollBy() {},
    scrollTo() {},
  };
  return { kind, window, document, location, localStorage, sessionStorage, indexedDB: shared.indexedDB, innerWidth: 1024, innerHeight: 768 };
}

function createMockState(options = {}) {
  const tabs = new Map();
  for (const tab of options.tabs ?? []) {
    tabs.set(tab.id, {
      id: tab.id,
      url: tab.url ?? 'https://example.test/',
      title: tab.title ?? `Tab ${tab.id}`,
      active: tab.active === true,
      windowId: tab.windowId ?? 1,
      groupId: tab.groupId ?? -1,
      incognito: tab.incognito === true,
      discarded: tab.discarded === true,
      pinned: tab.pinned === true,
    });
  }
  const state = {
    tabs,
    nextTabId: options.nextTabId ?? 100,
    discardIdMap: options.discardIdMap ?? new Map(),
    attached: new Set(), // tabIds with a live debugger session (mock)
    targetIds: new Map(), // tabId -> stable CDP target id
    storageLocal: { ...(options.storageLocal ?? {}) },
    storageSession: { ...(options.storageSession ?? {}) },
    bookmarks: options.bookmarks ?? [],
    history: options.history ?? [],
    windows: options.windows ?? [{ id: 1, focused: true, incognito: false, state: 'normal', type: 'normal' }],
    downloads: options.downloads ?? [],
    sessions: options.sessions ?? [],
    tabGroups: new Map(),
    cookieJar: options.cookieJar ?? '',
    cookies: options.cookies ?? [],
    // Per-tab page state shared between the main and isolated worlds.
    pages: new Map(),
    // Optional synthetic control definitions, keyed by tab id. Tests pass
    // these as loadBackground({ controls: { 1: [...] } }).
    controlFixtures: options.controls ?? {},
    // Captured CDP commands for assertions.
    commands: [],
    evaluateCalls: [],
    runtimeObjects: new Map(),
    resolvedObjects: [],
    releasedObjects: [],
    fileAssignments: [],
    nextRuntimeObjectId: 1,
    createdIsolatedWorlds: [],
    fetchImpl: options.fetchImpl ?? (async () => ({ ok: true, json: async () => ({ ok: true }) })),
    bridgeToken: options.bridgeToken === undefined ? 'ab'.repeat(32) : options.bridgeToken,
    bridgePort: options.bridgePort ?? 8766,
    seedLocalStorage: options.seedLocalStorage ?? {},
    seedSessionStorage: options.seedSessionStorage ?? {},
    sockets: [],
    events: {
      actionClicked: createEvent(),
      runtimeMessage: createEvent(),
      debuggerDetach: createEvent(),
      debuggerEvent: createEvent(),
      tabsRemoved: createEvent(),
      alarm: createEvent(),
      installed: createEvent(),
      startup: createEvent(),
    },
  };
  if (state.bridgeToken) state.storageLocal.bridgeToken = state.bridgeToken;
  if (state.bridgePort) state.storageLocal.bridgePort = state.bridgePort;
  return state;
}

function pageSharedFor(state, tabId) {
  if (!state.pages.has(tabId)) {
    const tab = state.tabs.get(tabId);
    let origin = 'https://example.test';
    let href = tab?.url ?? 'https://example.test/';
    try { origin = new URL(href).origin; } catch {}
    const hasControls = Object.hasOwn(state.controlFixtures, tabId);
    state.pages.set(tabId, {
      origin,
      href,
      title: tab?.title ?? '',
      bodyText: '',
      cookieJar: state.cookieJar,
      localStorageMap: new Map(Object.entries(state.seedLocalStorage ?? {})),
      sessionStorageMap: new Map(Object.entries(state.seedSessionStorage ?? {})),
      indexedDB: undefined,
      controls: hasControls ? state.controlFixtures[tabId].map((definition) => createSyntheticControl(definition)) : null,
      mainWorld: null,
      isolatedWorld: null,
    });
  }
  return state.pages.get(tabId);
}

function worldFor(state, tabId, kind) {
  const shared = pageSharedFor(state, tabId);
  if (kind === 'isolated') {
    // A fresh isolated world per creation, mirroring Page.createIsolatedWorld.
    shared.isolatedWorld = createWorld(shared, 'isolated');
    return shared.isolatedWorld;
  }
  shared.mainWorld ??= createWorld(shared, 'main');
  return shared.mainWorld;
}

// Execute a Runtime.evaluate expression inside a simulated world. Returns the
// CDP-shaped response. Best-effort: expressions are run with the world's
// globals in scope; Node globals (btoa, TextEncoder, JSON, setTimeout, ...)
// remain available, matching a real JS realm.
async function runExpression(state, tabId, expression, contextId, returnByValue = true) {
  const isolated = contextId !== undefined && contextId !== null;
  const world = isolated ? (pageSharedFor(state, tabId).isolatedWorld ?? worldFor(state, tabId, 'isolated')) : worldFor(state, tabId, 'main');
  const call = { tabId, expression, contextId: contextId ?? null, world: world.kind, returnByValue };
  state.evaluateCalls.push(call);
  try {
    const factory = new Function(
      'window', 'document', 'location', 'localStorage', 'sessionStorage', 'indexedDB', 'navigator', 'innerWidth', 'innerHeight', 'getComputedStyle', 'Event',
      `return (async () => (${expression}))();`,
    );
    const value = await factory(
      world.window, world.document, world.location,
      world.localStorage, world.sessionStorage, world.indexedDB,
      { language: 'en-US', userAgent: 'harness' },
      world.innerWidth ?? 1024, world.innerHeight ?? 768,
      (element) => ({
        visibility: element?.style?.visibility ?? 'visible',
        display: element?.style?.display ?? 'block',
        opacity: String(element?.style?.opacity ?? '1'),
      }),
      SyntheticEvent,
    );
    if (returnByValue === false && value !== null && (typeof value === 'object' || typeof value === 'function')) {
      const objectId = `synthetic-object-${state.nextRuntimeObjectId++}`;
      const resolved = {
        objectId,
        tabId,
        value,
        elementId: value?.id ?? null,
        world: world.kind,
        contextId: contextId ?? null,
      };
      state.runtimeObjects.set(objectId, resolved);
      state.resolvedObjects.push(resolved);
      call.objectId = objectId;
      return { result: { type: 'object', objectId }, world: world.kind, call };
    }
    return { result: { type: typeof value, value: value === undefined ? null : value }, world: world.kind, call };
  } catch (error) {
    return {
      exceptionDetails: { text: error instanceof Error ? error.message : String(error), exception: { description: String(error?.stack ?? error) } },
      world: world.kind,
      call,
    };
  }
}

function createMockChrome(state) {
  const getTab = (tabId) => {
    const tab = state.tabs.get(tabId);
    if (!tab) throw new Error(`No tab with id: ${tabId}.`);
    return { ...tab };
  };
  const sendCommand = async (target, method, params = {}) => {
    const tabId = target?.tabId;
    state.commands.push({ tabId, method, params });
    // Test hook: lets a test inject side effects (e.g. a mid-action detach)
    // at a precise CDP command boundary.
    if (typeof state.commandHook === 'function') {
      await state.commandHook({ tabId, method, params, count: state.commands.length });
    }
    // Faithful to real Chrome: a tab-scoped CDP command fails once that tab's
    // debugger session has been detached (e.g. mid-action). The mock previously
    // let commands succeed on detached tabs, which masked detach-during-action.
    // `targetIds` is populated at attach time, so "has a target id but is no
    // longer attached" means the session was detached after being established.
    // Browser-wide Target.getTargets needs no per-tab session and is exempt.
    // Self-detaching ops (tabs.close/discard/detach) close via tabs.remove /
    // debugger.detach rather than sendCommand, so they do not trip this check.
    if (method !== 'Target.getTargets' && state.targetIds.has(tabId) && !state.attached.has(tabId)) {
      throw new Error(`Debugger is not attached to the tab with id: ${tabId}.`);
    }
    switch (method) {
      case 'Page.enable':
      case 'Runtime.enable':
      case 'Network.enable':
      case 'Accessibility.enable':
      case 'DOM.enable':
      case 'Profiler.enable':
      case 'Profiler.disable':
      case 'Fetch.enable':
      case 'Fetch.disable':
      case 'Tracing.end':
      case 'Page.stopLoading':
      case 'Emulation.clearDeviceMetricsOverride':
      case 'Emulation.clearIdleOverride':
      case 'Emulation.clearGeolocationOverride':
      case 'Storage.clearCookies':
        return {};
      case 'Target.getTargets': {
        // Browser-wide CDP: returns ALL page targets across EVERY tab, not just
        // the requesting tab. A caller that picks the first page therefore gets
        // the WRONG target when multiple tabs are open — this is the SEC-08
        // hazard. Tests rely on this to prove the fix uses session-scoped lookup.
        const targetInfos = [...state.tabs.keys()].map((id) => {
          const targetId = state.targetIds.get(id) ?? `TARGET_${id}`;
          state.targetIds.set(id, targetId);
          return { type: 'page', targetId, tabId: id, url: state.tabs.get(id)?.url ?? '', attached: state.attached.has(id) };
        });
        return { targetInfos };
      }
      case 'Target.getTargetInfo': {
        // Session-scoped CDP: returns ONLY the current target for the session
        // this command was sent on (the requesting tab). state.targetInfoBehavior
        // simulates missing / ambiguous / non-page / stale current targets so
        // tests can prove the extension fails closed instead of guessing.
        const behavior = state.targetInfoBehavior ?? { mode: 'normal' };
        if (behavior.mode === 'stale') throw new Error('Session with given id does not exist (stale target).');
        if (behavior.mode === 'missing') return {};
        if (behavior.mode === 'notpage') return { targetInfo: { type: 'iframe', targetId: `TARGET_${tabId}`, tabId } };
        if (behavior.mode === 'ambiguous') return { targetInfo: { type: 'page', targetId: '', tabId } };
        const targetId = state.targetIds.get(tabId) ?? `TARGET_${tabId}`;
        state.targetIds.set(tabId, targetId);
        const tab = state.tabs.get(tabId);
        return { targetInfo: { type: 'page', targetId, tabId, url: tab?.url ?? '', attached: true } };
      }
      case 'Page.getFrameTree': {
        const tab = state.tabs.get(tabId);
        return { frameTree: { frame: { id: 'MAIN', url: tab?.url ?? '', securityOrigin: pageSharedFor(state, tabId).origin }, childFrames: [] } };
      }
      case 'Page.createIsolatedWorld': {
        const contextId = 1000 + state.createdIsolatedWorlds.length + 1;
        state.createdIsolatedWorlds.push({ tabId, frameId: params.frameId, contextId });
        worldFor(state, tabId, 'isolated');
        return { executionContextId: contextId };
      }
      case 'Runtime.evaluate': {
        const response = await runExpression(state, tabId, params.expression, params.contextId, params.returnByValue !== false);
        if (response.exceptionDetails) return { exceptionDetails: response.exceptionDetails, result: { type: 'object' } };
        return { result: response.result };
      }
      case 'DOM.setFileInputFiles': {
        const resolved = state.runtimeObjects.get(params.objectId);
        if (!resolved || resolved.tabId !== tabId) throw new Error('No synthetic runtime object matches objectId.');
        const element = resolved.value;
        if (element?.tagName !== 'INPUT' || String(element?.type).toLowerCase() !== 'file') {
          throw new Error('DOM.setFileInputFiles requires a file input objectId.');
        }
        if (!Array.isArray(params.files)) throw new Error('DOM.setFileInputFiles requires a files array.');
        const files = await Promise.all(params.files.map(async (file) => {
          const filePath = String(file);
          const metadata = await stat(filePath);
          return { name: path.basename(filePath), size: metadata.size, path: filePath };
        }));
        element.files = files;
        state.fileAssignments.push({
          tabId,
          objectId: params.objectId,
          elementId: element.id,
          files: params.files.map((file) => String(file)),
        });
        return {};
      }
      case 'Runtime.releaseObject': {
        const resolved = state.runtimeObjects.get(params.objectId);
        if (!resolved || resolved.tabId !== tabId) throw new Error('No synthetic runtime object matches objectId.');
        state.runtimeObjects.delete(params.objectId);
        state.releasedObjects.push(params.objectId);
        return {};
      }
      case 'Page.navigate': {
        // Opt-in override so dispatch tests can exercise the CDP errorText path.
        if (state.navigationError) return { errorText: state.navigationError };
        const tab = state.tabs.get(tabId);
        if (tab) {
          tab.url = params.url;
          const shared = pageSharedFor(state, tabId);
          shared.href = params.url;
          try { shared.origin = new URL(params.url).origin; } catch {}
        }
        return { frameId: 'MAIN' };
      }
      case 'Page.reload':
        return {};
      case 'Page.getNavigationHistory':
        // Opt-in override so dispatch tests can exercise back/forward success
        // paths; defaults to a single-entry history (no back/forward target).
        if (state.navigationHistory) return state.navigationHistory;
        return { entries: [{ id: 1, url: state.tabs.get(tabId)?.url ?? '' }], currentIndex: 0 };
      case 'Page.navigateToHistoryEntry':
        return {};
      case 'Page.printToPDF':
        return { data: Buffer.from('%PDF-1.4 fake').toString('base64') };
      case 'Page.captureScreenshot':
        return { data: Buffer.from('png').toString('base64') };
      case 'Network.getCookies':
        return { cookies: state.cookies };
      case 'Storage.setCookies':
        state.cookies.push(...(params.cookies ?? []));
        return {};
      case 'Storage.clearDataForOrigin':
        state.clearedOrigins = state.clearedOrigins ?? [];
        state.clearedOrigins.push(params.origin);
        return {};
      case 'Accessibility.getFullAXTree':
        return { nodes: [] };
      case 'Profiler.start':
      case 'Profiler.setSamplingInterval':
        return {};
      case 'Profiler.stop':
        return { profile: { nodes: [], samples: [] } };
      case 'Tracing.start':
        return {};
      case 'Network.emulateNetworkConditions':
      case 'Emulation.setDeviceMetricsOverride':
      case 'Emulation.setTouchEmulationEnabled':
      case 'Emulation.setUserAgentOverride':
      case 'Emulation.setScriptExecutionDisabled':
      case 'Emulation.setLocaleOverride':
      case 'Emulation.setTimezoneOverride':
      case 'Emulation.setGeolocationOverride':
      case 'Emulation.setIdleOverride':
        return {};
      case 'Input.dispatchMouseEvent':
      case 'Input.dispatchKeyEvent':
      case 'Input.insertText':
        return {};
      case 'Runtime.addBinding':
      case 'Runtime.removeBinding':
      case 'Page.addScriptToEvaluateOnNewDocument':
        return { identifier: `script_${state.commands.length}` };
      case 'Page.removeScriptToEvaluateOnNewDocument':
        return {};
      case 'Fetch.continueRequest':
      case 'Fetch.failRequest':
      case 'Fetch.fulfillRequest':
        return {};
      default:
        return {};
    }
  };

  const chrome = {
    runtime: {
      id: 'harnessextensionid00000000000000',
      getManifest: () => ({ name: 'Hermes Browser', version: '0.2.15', manifest_version: 3 }),
      openOptionsPage: async () => {},
      reload: () => {},
      onMessage: state.events.runtimeMessage,
      onInstalled: state.events.installed,
      onStartup: state.events.startup,
    },
    action: {
      onClicked: state.events.actionClicked,
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {},
    },
    alarms: {
      create: async () => {},
      onAlarm: state.events.alarm,
    },
    storage: {
      local: {
        get: async (keys) => {
          if (keys === null || keys === undefined) return { ...state.storageLocal };
          const list = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const key of list) if (key in state.storageLocal) out[key] = state.storageLocal[key];
          return out;
        },
        set: async (items) => { Object.assign(state.storageLocal, items); },
        remove: async (keys) => { for (const key of Array.isArray(keys) ? keys : [keys]) delete state.storageLocal[key]; },
      },
      session: {
        get: async (keys) => {
          if (keys === null || keys === undefined) return { ...state.storageSession };
          const list = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const key of list) if (key in state.storageSession) out[key] = state.storageSession[key];
          return out;
        },
        set: async (items) => { Object.assign(state.storageSession, items); },
        remove: async (keys) => { for (const key of Array.isArray(keys) ? keys : [keys]) delete state.storageSession[key]; },
      },
    },
    debugger: {
      attach: async (target) => {
        state.attached.add(target.tabId);
        if (!state.targetIds.has(target.tabId)) state.targetIds.set(target.tabId, `TARGET_${target.tabId}`);
        return undefined; // real chrome.debugger.attach resolves void
      },
      detach: async (target) => { state.attached.delete(target?.tabId); },
      getTargets: async () => [...state.attached].map((tabId) => ({
        tabId, type: 'page', attached: true, targetId: state.targetIds.get(tabId) ?? `TARGET_${tabId}`, url: state.tabs.get(tabId)?.url ?? '',
      })),
      sendCommand,
      onDetach: state.events.debuggerDetach,
      onEvent: state.events.debuggerEvent,
    },
    tabs: {
      query: async (query = {}) => {
        let rows = [...state.tabs.values()];
        if (Number.isInteger(query.windowId)) rows = rows.filter((tab) => tab.windowId === query.windowId);
        if (query.active !== undefined) rows = rows.filter((tab) => tab.active === query.active);
        if (Number.isInteger(query.groupId)) rows = rows.filter((tab) => tab.groupId === query.groupId);
        const result = rows.map((tab) => ({ ...tab }));
        // Test fixture: inject a duplicate tab ID to prove the policy fails
        // closed instead of resolving by URL/title heuristics (SEC-09).
        if (Number.isInteger(state.injectDuplicateTabId)) {
          const original = state.tabs.get(state.injectDuplicateTabId);
          if (original) result.push({ ...original, url: 'https://duplicate-clone.test/' });
        }
        return result;
      },
      get: async (tabId) => getTab(tabId),
      create: async (props = {}) => {
        const id = state.nextTabId++;
        const tab = {
          id, url: props.url ?? 'about:blank', title: '', active: props.active !== false,
          windowId: props.windowId ?? 1, groupId: -1, incognito: false, discarded: false, pinned: false,
        };
        state.tabs.set(id, tab);
        return { ...tab };
      },
      update: async (tabId, props = {}) => {
        const tab = state.tabs.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}.`);
        Object.assign(tab, props);
        // Mirror Chrome: activating a discarded tab un-discards (reloads) it.
        if (props.active === true) tab.discarded = false;
        return { ...tab };
      },
      remove: async (tabIds) => {
        for (const id of Array.isArray(tabIds) ? tabIds : [tabIds]) state.tabs.delete(id);
      },
      duplicate: async (tabId) => {
        const tab = getTab(tabId);
        const id = state.nextTabId++;
        const copy = { ...tab, id, active: false };
        state.tabs.set(id, copy);
        return { ...copy };
      },
      move: async (tabId, move = {}) => {
        const tab = getTab(tabId);
        if (Number.isInteger(move.windowId)) tab.windowId = move.windowId;
        return { ...tab, index: move.index ?? 0 };
      },
      group: async ({ tabIds }) => {
        const groupId = state.tabGroups.size + 1;
        state.tabGroups.set(groupId, { id: groupId, title: '', color: 'grey' });
        for (const id of tabIds) { const tab = state.tabs.get(id); if (tab) tab.groupId = groupId; }
        return groupId;
      },
      ungroup: async (tabIds) => {
        for (const id of Array.isArray(tabIds) ? tabIds : [tabIds]) { const tab = state.tabs.get(id); if (tab) tab.groupId = -1; }
      },
      discard: async (tabId) => {
        const tab = state.tabs.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}.`);
        const replacementId = state.discardIdMap.get(tabId);
        if (Number.isInteger(replacementId) && replacementId !== tabId) {
          if (state.tabs.has(replacementId)) throw new Error(`Duplicate replacement tab id: ${replacementId}.`);
          state.tabs.delete(tabId);
          const replacement = { ...tab, id: replacementId, discarded: true };
          state.tabs.set(replacementId, replacement);
          return { ...replacement };
        }
        tab.discarded = true;
        return { ...tab };
      },
      onRemoved: state.events.tabsRemoved,
    },
    windows: {
      get: async (windowId) => state.windows.find((win) => win.id === windowId) ?? { id: windowId, focused: true },
      getAll: async () => state.windows.map((win) => ({ ...win })),
      create: async (props = {}) => {
        const win = { id: state.windows.length + 1, focused: true, incognito: Boolean(props.incognito), state: props.state ?? 'normal', type: 'normal', ...props };
        state.windows.push(win);
        return { ...win, tabs: [] };
      },
      update: async (windowId, props = {}) => {
        const win = state.windows.find((entry) => entry.id === windowId) ?? { id: windowId };
        Object.assign(win, props);
        return { ...win };
      },
      remove: async (windowId) => { state.windows = state.windows.filter((win) => win.id !== windowId); },
    },
    tabGroups: {
      get: async (groupId) => state.tabGroups.get(groupId) ?? { id: groupId, title: '', color: 'grey' },
      update: async (groupId, props = {}) => {
        const group = state.tabGroups.get(groupId) ?? { id: groupId };
        Object.assign(group, props);
        state.tabGroups.set(groupId, group);
        return { ...group };
      },
    },
    bookmarks: {
      getTree: async () => state.bookmarks,
      search: async (query) => state.bookmarks.filter((node) => String(node.title ?? '').includes(query) || String(node.url ?? '').includes(query)),
      create: async (props) => {
        const node = { id: `bm_${state.bookmarks.length + 1}`, title: props.title ?? '', url: props.url, parentId: props.parentId };
        state.bookmarks.push(node);
        return node;
      },
      remove: async (id) => { state.bookmarks = state.bookmarks.filter((node) => node.id !== id); },
      removeTree: async (id) => { state.bookmarks = state.bookmarks.filter((node) => node.id !== id); },
    },
    history: {
      search: async (query = {}) => state.history.slice(0, query.maxResults ?? 100),
      addUrl: async ({ url }) => { state.history.push({ id: String(state.history.length + 1), url, title: '', visitCount: 1, lastVisitTime: Date.now() }); },
      deleteUrl: async ({ url }) => { state.history = state.history.filter((item) => item.url !== url); },
      deleteRange: async () => {},
    },
    downloads: {
      search: async () => state.downloads,
      cancel: async () => true,
      erase: async () => [],
      pause: async () => {},
      resume: async () => {},
      show: async () => {},
    },
    sessions: {
      getRecentlyClosed: async () => state.sessions,
      restore: async (sessionId) => ({ tab: { id: state.nextTabId++, sessionId } }),
    },
  };
  return chrome;
}

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  constructor(url, protocols) {
    this.url = url;
    this.protocols = protocols;
    // Mark OPEN immediately and deliberately never fire the 'open' event: the
    // background.js open handler starts a 20s keepAlive setInterval (and the
    // close handler schedules reconnect timers) that would keep the Node event
    // loop alive forever and prevent the test process from exiting. The
    // 'message' listener is registered synchronously by connectBridge, and
    // send() only checks readyState === OPEN, so requests work without the
    // handshake timers. Tests that need the open/close side effects fire them
    // explicitly via dispatch().
    this.readyState = FakeWebSocket.OPEN;
    this.sent = [];
    this.listeners = new Map();
    this.closed = false;
    this.constructor.instances.push(this);
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }

  removeEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    const index = list.indexOf(fn);
    if (index >= 0) list.splice(index, 1);
  }

  dispatch(type, event) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event);
  }

  send(value) { this.sent.push(value); }

  close() {
    this.closed = true;
    this.readyState = FakeWebSocket.CLOSED;
    this.dispatch('close', {});
  }

  // Test helper: inject a bridge request message and return the response promise.
  request(id, method, params) {
    return new Promise((resolve) => {
      const onMessage = (this.listeners.get('message') ?? [])[0];
      if (!onMessage) { resolve({ ok: false, error: 'no message listener' }); return; }
      const before = this.sent.length;
      onMessage({ data: JSON.stringify({ type: 'request', id, method, params }) });
      const flush = () => {
        for (let index = before; index < this.sent.length; index += 1) {
          let parsed;
          try { parsed = JSON.parse(this.sent[index]); } catch { continue; }
          if (parsed?.type === 'response' && parsed?.id === id) { resolve(parsed); return; }
        }
        setTimeout(flush, 5);
      };
      flush();
    });
  }
}
FakeWebSocket.instances = [];

/**
 * Load a fresh background.js with synthetic globals and return a harness API.
 * Each call re-installs globalThis.chrome/WebSocket/fetch and imports a
 * cache-busted copy so module state (attachedTabs, selectedTabId, ...) is
 * independent per call. Tests run sequentially (the runner uses
 * --test-concurrency=1), so the dynamic global lookup background.js performs
 * always resolves to the current test's fixtures.
 */
export async function loadBackground(options = {}) {
  // Pass an existing state to model an MV3 worker restart: Chrome's debugger
  // sessions and storage.session survive, while background.js module state does
  // not. A fresh cache-busted import below recreates all in-memory maps.
  const state = options.state ?? createMockState(options);
  const chrome = createMockChrome(state);
  FakeWebSocket.instances = [];
  globalThis.chrome = chrome;
  globalThis.WebSocket = FakeWebSocket;
  globalThis.fetch = state.fetchImpl;

  const url = new URL('../extension/background.js', import.meta.url);
  url.search = `?harness=${++importCounter}`;
  await import(url.href);

  // Wait for connectBridge to create the bridge socket (token + healthy fetch).
  const deadline = Date.now() + 2000;
  while (FakeWebSocket.instances.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const socket = FakeWebSocket.instances[0] ?? null;

  let requestCounter = 0;
  const api = {
    state,
    chrome,
    socket,
    // Drive the real handleRequest path through the bridge socket.
    async request(method, params = {}) {
      if (!socket) throw new Error('bridge socket was not created (check bridgeToken/fetch mocks)');
      const id = `req_${++requestCounter}`;
      const response = await socket.request(id, method, params);
      if (response.ok === false) {
        const error = new Error(response.error ?? 'request failed');
        error.code = response.code;
        throw error;
      }
      return response.result;
    },
    // Raw request that resolves to the full response envelope (ok:true/false).
    async requestRaw(method, params = {}) {
      const id = `req_${++requestCounter}`;
      return socket.request(id, method, params);
    },
    // Simulate the debugger detaching from a tab (user clicked the toolbar icon
    // to detach, the tab crashed, or Chrome revoked the session mid-action).
    simulateDetach(tabId) {
      state.attached.delete(tabId);
      state.events.debuggerDetach.fire({ tabId, reason: 'canceled_by_user' });
    },
    simulateTabRemoved(tabId) {
      state.tabs.delete(tabId);
      state.events.tabsRemoved.fire(tabId, {});
    },
    // The simulated page main world for a tab (test may monkey-patch it).
    mainWorld(tabId) { return worldFor(state, tabId, 'main'); },
    isolatedWorld(tabId) { return pageSharedFor(state, tabId).isolatedWorld; },
    pageShared(tabId) { return pageSharedFor(state, tabId); },
    evaluateCalls: state.evaluateCalls,
    commands: state.commands,
  };
  return api;
}
