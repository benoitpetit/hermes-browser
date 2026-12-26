import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import * as wsInterceptor from '../extension/ws-interceptor.mjs';

const { buildInterceptorSource } = wsInterceptor;

class MessageEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.data = init.data;
    this.origin = init.origin ?? '';
  }
}

class FakeWebSocket {
  constructor(url, protocols) {
    this.url = String(url);
    this.protocols = protocols;
    this.readyState = 0;
    this.protocol = '';
    this.extensions = '';
    this.bufferedAmount = 0;
    this.sent = [];
    this.listeners = new Map();
    this._onmessage = null;
  }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(listener);
  }
  removeEventListener(type, listener) {
    this.listeners.get(type)?.delete(listener);
  }
  send(data) {
    this.sent.push(data);
  }
  close(code = 1000, reason = '') {
    this.readyState = 3;
    this.emit('close', { type: 'close', code, reason, wasClean: code === 1000 });
  }
  emit(type, event) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
    if (type === 'message' && this._onmessage) this._onmessage(event);
    if (type !== 'message' && this[`on${type}`]) this[`on${type}`](event);
  }
  open() {
    this.readyState = 1;
    this.emit('open', { type: 'open' });
  }
  emitMessage(data) {
    this.emit('message', { type: 'message', data, origin: 'https://example.test' });
  }
}

Object.defineProperty(FakeWebSocket.prototype, 'onmessage', {
  configurable: true,
  get() {
    return this._onmessage;
  },
  set(value) {
    this._onmessage = value;
  },
});

class FakeWebTransport {
  constructor(url, options) {
    this.url = String(url);
    this.options = options;
    this.readyState = 0;
    this.closed = Promise.resolve({ closeCode: 1000, reason: '' });
  }
  async close() {
    this.readyState = 3;
  }
}

function runSource(rules, { WebSocketImpl = FakeWebSocket, WebTransportImpl = null, sessionId = 'session-1', bindingName = 'hermesBinding' } = {}) {
  const events = [];
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    URL,
    Map,
    Set,
    Promise,
    JSON,
    Math,
    Array,
    MessageEvent,
    ReadableStream,
    TransformStream,
    window: null,
    self: null,
    WebSocket: WebSocketImpl,
    WebTransport: WebTransportImpl ?? undefined,
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox[bindingName] = (payload) => events.push(JSON.parse(payload));
  const context = vm.createContext(sandbox);
  const source = buildInterceptorSource({ bindingName, rules, sessionId, maxEvents: 100 });
  vm.runInContext(source, context, { filename: 'ws-interceptor.js' });
  return { sandbox, context, events };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate, timeoutMs = 1000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
    await sleep(5);
  }
}

test('REL-11 restore returns original WebSocket/WebTransport constructors by identity and stops interception without navigation', () => {
  const { sandbox, context, events } = runSource([
    { id: 'block-1', action: 'block', protocol: 'websocket', url_contains: 'blocked.test' },
    { id: 'tb-block', action: 'block', protocol: 'webtransport', url_contains: 'blocked.transport' },
  ], { WebTransportImpl: FakeWebTransport, sessionId: 'session-restore' });
  assert.throws(() => new sandbox.WebSocket('wss://blocked.test/socket'), /Blocked by Hermes Browser interception rule block-1/);
  assert.throws(() => new sandbox.WebTransport('https://blocked.transport/session'), /Blocked by Hermes Browser interception rule tb-block/);
  assert.notEqual(sandbox.WebSocket, FakeWebSocket, 'precondition: WebSocket is wrapped');
  assert.notEqual(sandbox.WebTransport, FakeWebTransport, 'precondition: WebTransport is wrapped');

  const restored = vm.runInContext(wsInterceptor.buildRestorationSource({ sessionId: 'session-restore' }), context);
  assert.equal(restored, true);
  assert.equal(sandbox.WebSocket, FakeWebSocket, 'WebSocket must be the saved original by identity');
  assert.equal(sandbox.WebTransport, FakeWebTransport, 'WebTransport must be the saved original by identity');

  // Same page, no navigation: new connections must behave natively and silently.
  const before = events.length;
  const socket = new sandbox.WebSocket('wss://blocked.test/socket');
  assert.ok(socket instanceof FakeWebSocket);
  assert.equal(socket.readyState, 0);
  const transport = new sandbox.WebTransport('https://blocked.transport/session');
  assert.ok(transport instanceof FakeWebTransport);
  assert.equal(events.length, before, 'a restored page must not report interception events');
});

test('REL-11 reinstall in the same page never wraps the previous session wrapper', () => {
  const rulesA = [{ id: 'rule-a', action: 'continue', protocol: 'websocket', url_contains: 'echo.test', modify: { data: 'AAA' } }];
  const rulesB = [{ id: 'rule-b', action: 'continue', protocol: 'websocket', url_contains: 'echo.test', modify: { data: 'BBB' } }];
  const { sandbox, context, events } = runSource(rulesA, { sessionId: 'session-a' });

  // Reinstall with a new session in the same document, with no navigation and
  // no explicit restore in between (the page must defend itself).
  const sourceB = buildInterceptorSource({ bindingName: 'hermesBinding', rules: rulesB, sessionId: 'session-b', maxEvents: 100 });
  vm.runInContext(sourceB, context, { filename: 'ws-interceptor.js' });

  const socket = new sandbox.WebSocket('wss://echo.test/socket');
  socket.open();
  socket.send('hi');
  assert.deepEqual(socket.sent, ['BBB'], 'exactly one transformation layer may apply after reinstall');
  const sends = events.filter((event) => event.kind === 'send');
  assert.equal(sends.length, 1, 'exactly one send event may be reported per send after reinstall');
  assert.equal(sends[0].data, 'BBB');
  assert.equal(sends[0].rule_id, 'rule-b');

  const restored = vm.runInContext(wsInterceptor.buildRestorationSource({ sessionId: 'session-b' }), context);
  assert.equal(restored, true);
  assert.equal(sandbox.WebSocket, FakeWebSocket, 'restore must return the true original, not a prior session wrapper');
});

test('REL-11 restore is identity-safe and never clobbers page-defined constructors', () => {
  const { sandbox, context } = runSource([
    { id: 'block-1', action: 'block', protocol: 'websocket', url_contains: 'blocked.test' },
  ], { sessionId: 'session-safe' });
  assert.notEqual(sandbox.WebSocket, FakeWebSocket);

  class PageOwnWebSocket {}
  sandbox.WebSocket = PageOwnWebSocket; // the page replaced the constructor after install
  const restored = vm.runInContext(wsInterceptor.buildRestorationSource({ sessionId: 'session-safe' }), context);
  assert.equal(restored, true);
  assert.equal(sandbox.WebSocket, PageOwnWebSocket, 'restore must not overwrite a constructor it did not install');
});

test('REL-11 restoration source refuses a stale session id', () => {
  const { sandbox, context } = runSource([
    { id: 'block-1', action: 'block', protocol: 'websocket', url_contains: 'blocked.test' },
  ], { sessionId: 'session-current' });
  const wrapped = sandbox.WebSocket;
  const restored = vm.runInContext(wsInterceptor.buildRestorationSource({ sessionId: 'session-old' }), context);
  assert.equal(restored, false);
  assert.equal(sandbox.WebSocket, wrapped, 'a stale restore must not unwrap a newer session');
  assert.throws(() => new sandbox.WebSocket('wss://blocked.test/socket'), /Blocked/);
});

test('REL-11 restoration source is a safe no-op when no interceptor is installed', () => {
  const sandbox = { window: null, self: null, WebSocket: FakeWebSocket };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  const context = vm.createContext(sandbox);
  const restored = vm.runInContext(wsInterceptor.buildRestorationSource({ sessionId: 'session-none' }), context);
  assert.equal(restored, false);
  assert.equal(sandbox.WebSocket, FakeWebSocket);
});

test('REL-11 restore clears pending mock timers and closes mock sockets', async () => {
  const { sandbox, context, events } = runSource([
    {
      id: 'mock-1',
      action: 'mock',
      protocol: 'websocket',
      url_contains: 'mock.test',
      messages: [{ data: 'late', delay_ms: 40 }],
      close_after_ms: 60,
    },
  ], { sessionId: 'session-timers' });
  const socket = new sandbox.WebSocket('wss://mock.test/socket');
  const restored = vm.runInContext(wsInterceptor.buildRestorationSource({ sessionId: 'session-timers' }), context);
  assert.equal(restored, true);
  await sleep(90);
  assert.equal(events.filter((event) => event.mocked).length, 0, 'no mocked lifecycle events may fire after restore');
  assert.equal(socket.readyState, 3, 'mock sockets must be closed on restore');
});

test('REL-11 restore unwraps live socket facades so page listeners keep working natively', () => {
  const { sandbox, context, events } = runSource([
    { id: 'continue-1', action: 'continue', protocol: 'websocket', url_contains: 'continue.test', modify: { data: 'rewritten' } },
  ], { sessionId: 'session-facade' });
  const socket = new sandbox.WebSocket('wss://continue.test/socket');
  socket.open();
  const received = [];
  socket.addEventListener('message', (event) => received.push(event.data));
  socket.emitMessage('before');
  assert.deepEqual(received, ['rewritten']);
  socket.send('before');
  assert.deepEqual(socket.sent, ['rewritten']);

  const restored = vm.runInContext(wsInterceptor.buildRestorationSource({ sessionId: 'session-facade' }), context);
  assert.equal(restored, true);

  // The same already-created socket now behaves natively: no rewriting, no reporting.
  const before = events.length;
  socket.send('after');
  assert.deepEqual(socket.sent, ['rewritten', 'after'], 'send must pass through unmodified after restore');
  socket.emitMessage('native');
  assert.deepEqual(received, ['rewritten', 'native'], 'page listeners must receive native messages after restore');
  assert.equal(events.length, before, 'restored sockets must not report events');
});

test('REL-11 interceptor events carry the session id for background correlation', () => {
  const { sandbox, events } = runSource([
    { id: 'block-1', action: 'block', protocol: 'websocket', url_contains: 'blocked.test' },
  ], { sessionId: 'session-42' });
  assert.throws(() => new sandbox.WebSocket('wss://blocked.test/socket'), /Blocked/);
  assert.ok(events.length > 0);
  assert.ok(events.every((event) => event.session === 'session-42'), 'every reported event must carry its session id');
});

function makeFakeStorage() {
  const data = new Map();
  return {
    data,
    get: async (keys) => {
      if (keys === null || keys === undefined) return Object.fromEntries(data);
      const list = Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const key of list) if (data.has(key)) out[key] = data.get(key);
      return out;
    },
    set: async (items) => {
      for (const [key, value] of Object.entries(items)) data.set(key, value);
    },
    remove: async (key) => {
      data.delete(key);
    },
  };
}

// Simulates one browser tab target: page JS state plus CDP-session state
// (new-document scripts, bindings, attachment). Shared across harness
// instances to simulate a service-worker restart with a surviving session.
function makeTarget(tabId = 7) {
  const target = {
    tabId,
    live: true,
    attached: true,
    calls: [],
    scripts: new Map(),
    bindings: new Set(),
    scriptCounter: 0,
    pageSandbox: null,
    pageContext: null,
    onBinding: null,
    runtimeEvaluateOverride: null,
    // Deterministic fake-CDP failure injection: { [method]: Error } thrown by
    // sendCommand for the named method, simulating a failed CDP command.
    methodErrors: null,
  };
  target.navigate = () => {
    target.pageSandbox = {
      console,
      setTimeout,
      clearTimeout,
      URL,
      Map,
      Set,
      Promise,
      JSON,
      Math,
      Array,
      MessageEvent,
      ReadableStream,
      TransformStream,
      window: null,
      self: null,
      WebSocket: FakeWebSocket,
      WebTransport: FakeWebTransport,
    };
    target.pageSandbox.window = target.pageSandbox;
    target.pageSandbox.self = target.pageSandbox;
    target.pageContext = vm.createContext(target.pageSandbox);
    for (const name of target.bindings) {
      target.pageSandbox[name] = (payload) => target.onBinding?.(name, payload);
    }
    for (const scriptSource of target.scripts.values()) {
      vm.runInContext(scriptSource, target.pageContext, { filename: 'new-document.js' });
    }
  };
  target.navigate();
  return target;
}

async function makeBackgroundHarness({ target = makeTarget(), storage = makeFakeStorage() } = {}) {
  const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8');
  const wsStart = source.indexOf('const wsRules');
  const wsEnd = source.indexOf('function redactWsEvent');
  const detachStart = source.indexOf('async function detachTab');
  const detachEnd = source.indexOf('function removeAttachedTab');
  assert.ok(wsStart >= 0 && wsEnd > wsStart && detachStart >= 0 && detachEnd > detachStart, 'background slices must be locatable');
  const slice = `${source.slice(wsStart, wsEnd)}\n${source.slice(detachStart, detachEnd)}\nthis.__ws = { installWsInterceptor, uninstallWsInterceptor, handleWsBinding, detachTab };`;

  const tabId = target.tabId;
  const context = {
    console,
    wsIntercepts: new Map(),
    MAX_WS_EVENTS: 500,
    attachedTabs: new Map(target.attached ? [[tabId, true]] : []),
    buildInterceptorSource: wsInterceptor.buildInterceptorSource,
    buildRestorationSource: wsInterceptor.buildRestorationSource,
    sanitizeWsEvent: wsInterceptor.sanitizeWsEvent,
    createWsCorroborator: wsInterceptor.createWsCorroborator,
    normalizeCdpWsEvent: wsInterceptor.normalizeCdpWsEvent,
    buildWsRecoveryEntry: wsInterceptor.buildWsRecoveryEntry,
    parseWsRecoveryEntries: wsInterceptor.parseWsRecoveryEntries,
    wsRecoveryKey: wsInterceptor.wsRecoveryKey,
    clearControlOverlay: async () => {},
    removeAttachedTabCalls: [],
    chrome: null,
  };
  context.removeAttachedTab = (id) => {
    context.removeAttachedTabCalls.push(id);
    context.attachedTabs.delete(id);
  };

  context.chrome = {
    debugger: {
      sendCommand: async (cdpTarget, method, params = {}) => {
        if (!target.attached) throw new Error('Not attached to the tab.');
        target.calls.push({ method, params });
        if (target.methodErrors?.[method]) throw target.methodErrors[method];
        if (method === 'Runtime.enable') return {};
        if (method === 'Runtime.addBinding') {
          target.bindings.add(params.name);
          if (target.pageSandbox) target.pageSandbox[params.name] = (payload) => target.onBinding?.(params.name, payload);
          return {};
        }
        if (method === 'Runtime.removeBinding') {
          target.bindings.delete(params.name);
          if (target.pageSandbox) delete target.pageSandbox[params.name];
          return {};
        }
        if (method === 'Page.addScriptToEvaluateOnNewDocument') {
          const identifier = `script-${++target.scriptCounter}`;
          target.scripts.set(identifier, params.source);
          // Real CDP returns the new-document script id as `identifier`
          // (NOT `scriptId`); the mock must match so regressions fail here.
          return { identifier };
        }
        if (method === 'Page.removeScriptToEvaluateOnNewDocument') {
          // Real CDP rejects anything but `identifier` with Invalid parameters.
          if (typeof params.identifier !== 'string' || !params.identifier) {
            throw new Error('Invalid parameters (-32602): Page.removeScriptToEvaluateOnNewDocument requires identifier');
          }
          target.scripts.delete(params.identifier);
          return {};
        }
        if (method === 'Runtime.evaluate') {
          if (target.runtimeEvaluateOverride) {
            const overridden = target.runtimeEvaluateOverride(params);
            // undefined means "delegate to the normal fake page evaluation";
            // this lets a test defer one selected restoration without
            // disabling evaluation for the other install/replacement steps.
            if (overridden !== undefined) return overridden;
          }
          if (!target.pageContext) throw new Error('No page to evaluate in.');
          const value = vm.runInContext(params.expression, target.pageContext);
          return { result: { type: typeof value, value } };
        }
        throw new Error(`Unexpected CDP method: ${method}`);
      },
      detach: async () => {
        target.calls.push({ method: 'detach', params: {} });
        target.attached = false;
      },
    },
    storage: { session: storage },
    tabs: {
      get: async (id) => {
        if (!target.live || id !== tabId) throw new Error(`No tab with id: ${id}`);
        return { id };
      },
    },
  };

  target.onBinding = (name, payload) => context.__ws.handleWsBinding(tabId, { name, payload });
  for (const name of target.bindings) {
    target.pageSandbox[name] = (payload) => target.onBinding?.(name, payload);
  }

  vm.createContext(context);
  vm.runInContext(slice, context, { filename: 'background-ws-slice.js' });
  return {
    context,
    target,
    storage,
    calls: target.calls,
    scripts: target.scripts,
    bindings: target.bindings,
    tabId,
    navigate: () => target.navigate(),
    isAttached: () => target.attached,
    emitCdp: (method, params) => context.handleWsCdpEvent(tabId, method, params),
    get page() { return target.pageSandbox; },
  };
}

test('REL-11 background clear/uninstall restores the already-loaded page before removing script and binding', async () => {
  const harness = await makeBackgroundHarness();
  const { context, tabId } = harness;
  await context.__ws.installWsInterceptor(tabId, [
    { id: 'block-1', action: 'block', protocol: 'websocket', url_contains: 'blocked.test' },
  ]);
  assert.throws(() => new harness.page.WebSocket('wss://blocked.test/socket'), /Blocked/);
  assert.notEqual(harness.page.WebSocket, FakeWebSocket, 'precondition: page is wrapped');

  const sessionId = context.wsIntercepts.get(tabId)?.sessionId;
  const marker = harness.calls.length;
  await context.__ws.uninstallWsInterceptor(tabId);
  const lifecycle = harness.calls.slice(marker).map((call) => call.method);
  assert.deepEqual(lifecycle, ['Runtime.evaluate', 'Page.removeScriptToEvaluateOnNewDocument', 'Runtime.removeBinding']);
  // The first lifecycle step must be exactly this session's restoration source
  // (behavioral identity/restoration is asserted below; no brittle substring match).
  assert.equal(harness.calls[marker].params.expression, wsInterceptor.buildRestorationSource({ sessionId }));

  // Same document, no navigation: constructors restored by identity.
  assert.equal(harness.page.WebSocket, FakeWebSocket);
  assert.equal(harness.page.WebTransport, FakeWebTransport);
  assert.equal(context.wsIntercepts.has(tabId), false);
  const socket = new harness.page.WebSocket('wss://blocked.test/socket');
  assert.ok(socket instanceof FakeWebSocket);

  // Future documents are clean too: new-document script and binding are gone.
  assert.equal(harness.scripts.size, 0);
  assert.equal(harness.bindings.size, 0);
  harness.navigate();
  assert.equal(harness.page.WebSocket, FakeWebSocket);
  assert.equal(harness.page.WebTransport, FakeWebTransport);
});

test('REL-11 background reads the CDP identifier field so removal and restart recovery get a real script id', async () => {
  const harness = await makeBackgroundHarness();
  const { context, tabId } = harness;
  await context.__ws.installWsInterceptor(tabId, [
    { id: 'block-1', action: 'block', protocol: 'websocket', url_contains: 'blocked.test' },
  ]);
  const state = context.wsIntercepts.get(tabId);
  assert.ok(state.scriptId, 'install must capture the CDP identifier as a non-empty script id');
  const stored = harness.storage.data.get(`hermesWsRecovery:${tabId}`);
  assert.ok(stored, 'recovery entry must be persisted at install');
  assert.equal(stored.scriptId, state.scriptId, 'persisted recovery entry must carry the real script identifier');
  assert.ok(stored.scriptId.length > 0, 'a non-empty script id is required or recovery parsing rejects the entry');

  await context.__ws.uninstallWsInterceptor(tabId);
  const removeCall = harness.calls.find((call) => call.method === 'Page.removeScriptToEvaluateOnNewDocument');
  assert.ok(removeCall, 'uninstall must attempt new-document script removal');
  assert.equal(removeCall.params.identifier, state.scriptId, 'removal must pass the CDP identifier param');
  assert.equal('scriptId' in removeCall.params, false, 'removal must not use the legacy scriptId param name');
  assert.equal(harness.scripts.size, 0, 'new-document script must actually be removed');
});

test('REL-11 install rolls back the binding when addScriptToEvaluateOnNewDocument fails after addBinding', async () => {
  const harness = await makeBackgroundHarness();
  const { context, tabId, target } = harness;
  target.methodErrors = { 'Page.addScriptToEvaluateOnNewDocument': new Error('fake CDP: addScript failed') };

  await assert.rejects(
    context.__ws.installWsInterceptor(tabId, [
      { id: 'block-1', action: 'block', protocol: 'websocket', url_contains: 'blocked.test' },
    ]),
    /fake CDP: addScript failed/,
    'the original addScript error must be preserved',
  );

  const addBindingCall = target.calls.find((call) => call.method === 'Runtime.addBinding');
  assert.ok(addBindingCall, 'precondition: addBinding was attempted');
  const removeBindingCall = target.calls.find((call) => call.method === 'Runtime.removeBinding');
  assert.ok(removeBindingCall, 'rollback must remove the orphaned binding');
  assert.equal(removeBindingCall.params.name, addBindingCall.params.name, 'rollback must remove the exact binding that was added');

  assert.equal(target.bindings.size, 0, 'no orphaned binding may remain after a failed install');
  assert.equal(target.scripts.size, 0, 'no new-document script may remain after a failed install');
  assert.equal(context.wsIntercepts.has(tabId), false, 'no in-memory interceptor state may remain');
  assert.equal(harness.storage.data.has(`hermesWsRecovery:${tabId}`), false, 'no recovery entry may remain');
  assert.equal(harness.page.WebSocket, FakeWebSocket, 'the current document must not be wrapped');
  harness.navigate();
  assert.equal(harness.page.WebSocket, FakeWebSocket, 'future documents must not be wrapped');
});

test('REL-11 install rolls back script and binding when Runtime.evaluate fails after a successful addScript', async () => {
  const harness = await makeBackgroundHarness();
  const { context, tabId, target } = harness;
  target.methodErrors = { 'Runtime.evaluate': new Error('fake CDP: evaluate failed') };

  await assert.rejects(
    context.__ws.installWsInterceptor(tabId, [
      { id: 'block-1', action: 'block', protocol: 'websocket', url_contains: 'blocked.test' },
    ]),
    /fake CDP: evaluate failed/,
    'the original evaluate error must be preserved',
  );
  target.methodErrors = null;

  // addScript succeeded, so its identifier is known and rollback must use it.
  const removeScriptCall = target.calls.find((call) => call.method === 'Page.removeScriptToEvaluateOnNewDocument');
  assert.ok(removeScriptCall, 'rollback must remove the new-document script added before the evaluate failure');
  assert.equal(typeof removeScriptCall.params.identifier, 'string');
  assert.ok(removeScriptCall.params.identifier.length > 0, 'rollback must pass the CDP identifier field');
  assert.equal('scriptId' in removeScriptCall.params, false, 'rollback must not use the legacy scriptId param name');
  assert.ok(target.calls.some((call) => call.method === 'Runtime.removeBinding'), 'rollback must remove the binding');

  assert.equal(target.scripts.size, 0, 'the added new-document script must be removed by identifier');
  assert.equal(target.bindings.size, 0, 'no orphaned binding may remain');
  assert.equal(context.wsIntercepts.has(tabId), false, 'no in-memory interceptor state may remain');
  assert.equal(harness.storage.data.has(`hermesWsRecovery:${tabId}`), false, 'no recovery entry may remain');
  assert.equal(harness.page.WebSocket, FakeWebSocket, 'the current document must not be wrapped');
  harness.navigate();
  assert.equal(harness.page.WebSocket, FakeWebSocket, 'future documents must start clean after the rolled-back install');
  assert.doesNotThrow(() => new harness.page.WebSocket('wss://blocked.test/socket'), 'no block rule may leak into future documents');
});

test('REL-11 install rollback is best-effort and preserves the original error when a rollback step also fails', async () => {
  const harness = await makeBackgroundHarness();
  const { context, tabId, target } = harness;
  target.methodErrors = {
    'Runtime.evaluate': new Error('fake CDP: evaluate failed'),
    'Runtime.removeBinding': new Error('fake CDP: removeBinding failed during rollback'),
  };

  await assert.rejects(
    context.__ws.installWsInterceptor(tabId, [
      { id: 'block-1', action: 'block', protocol: 'websocket', url_contains: 'blocked.test' },
    ]),
    /fake CDP: evaluate failed/,
    'the original evaluate error must be preserved even when a rollback step fails',
  );
  target.methodErrors = null;

  // The script removal (which succeeds) must still run; the failing binding
  // removal must not mask the original error or skip the other rollback step.
  assert.ok(target.calls.some((call) => call.method === 'Page.removeScriptToEvaluateOnNewDocument'), 'rollback must still attempt script removal');
  assert.equal(target.scripts.size, 0, 'the script must be removed even when the binding removal fails');
  assert.ok(target.calls.some((call) => call.method === 'Runtime.removeBinding'), 'rollback must still attempt binding removal');
  assert.equal(context.wsIntercepts.has(tabId), false, 'no in-memory interceptor state may remain');
  assert.equal(harness.storage.data.has(`hermesWsRecovery:${tabId}`), false, 'no recovery entry may remain');
});

test('REL-11 background uninstall restores both the current document and future documents', async () => {
  const harness = await makeBackgroundHarness();
  const { context, tabId } = harness;
  await context.__ws.installWsInterceptor(tabId, [
    { id: 'block-1', action: 'block', protocol: 'websocket', url_contains: 'blocked.test' },
  ]);
  harness.navigate();
  assert.notEqual(harness.page.WebSocket, FakeWebSocket, 'a new document must be wrapped while installed');
  assert.throws(() => new harness.page.WebSocket('wss://blocked.test/socket'), /Blocked/);

  await context.__ws.uninstallWsInterceptor(tabId);
  assert.equal(harness.page.WebSocket, FakeWebSocket, 'the already-loaded document must be restored without navigation');
  assert.doesNotThrow(() => new harness.page.WebSocket('wss://blocked.test/socket'));
  harness.navigate();
  assert.equal(harness.page.WebSocket, FakeWebSocket, 'future documents must start clean');
  assert.doesNotThrow(() => new harness.page.WebSocket('wss://blocked.test/socket'));
});

test('REL-11 background remove of the last rule restores the page and returns null', async () => {
  const harness = await makeBackgroundHarness();
  const { context, tabId } = harness;
  await context.__ws.installWsInterceptor(tabId, [
    { id: 'block-1', action: 'block', protocol: 'websocket', url_contains: 'blocked.test' },
  ]);
  assert.throws(() => new harness.page.WebSocket('wss://blocked.test/socket'), /Blocked/);

  const result = await context.__ws.installWsInterceptor(tabId, []);
  assert.equal(result, null);
  assert.equal(context.wsIntercepts.has(tabId), false);
  assert.equal(harness.page.WebSocket, FakeWebSocket);
  assert.doesNotThrow(() => new harness.page.WebSocket('wss://blocked.test/socket'));
});

test('REL-11 background reinstall (rule set replacement) keeps a single wrapper layer', async () => {
  const harness = await makeBackgroundHarness();
  const { context, tabId } = harness;
  await context.__ws.installWsInterceptor(tabId, [
    { id: 'rule-a', action: 'continue', protocol: 'websocket', url_contains: 'echo.test', modify: { data: 'AAA' } },
  ]);
  await context.__ws.installWsInterceptor(tabId, [
    { id: 'rule-b', action: 'continue', protocol: 'websocket', url_contains: 'echo.test', modify: { data: 'BBB' } },
  ]);

  const socket = new harness.page.WebSocket('wss://echo.test/socket');
  socket.open();
  socket.send('hi');
  assert.deepEqual(socket.sent, ['BBB'], 'exactly one transformation layer may apply after reinstall');
  const state = context.wsIntercepts.get(tabId);
  const sends = state.events.filter((event) => event.kind === 'send');
  assert.equal(sends.length, 1, 'exactly one send event may be stored per send after reinstall');
  assert.equal(sends[0].data, 'BBB');

  await context.__ws.uninstallWsInterceptor(tabId);
  assert.equal(harness.page.WebSocket, FakeWebSocket, 'final restore must reach the true original constructor');
});

test('REL-11 failed restoration rejects replacement and preserves the old recovery session', async () => {
  const storage = makeFakeStorage();
  const target = makeTarget();
  const harness = await makeBackgroundHarness({ target, storage });
  const { context, tabId } = harness;
  await context.__ws.installWsInterceptor(tabId, [
    { id: 'rule-a', action: 'continue', protocol: 'websocket', url_contains: 'echo.test', modify: { data: 'AAA' } },
  ]);
  const key = `hermesWsRecovery:${tabId}`;
  const oldState = context.wsIntercepts.get(tabId);
  const oldRecovery = storage.data.get(key);
  const wrapped = harness.page.WebSocket;
  const callMarker = target.calls.length;
  target.runtimeEvaluateOverride = () => ({ result: { type: 'boolean', value: false } });

  try {
    await assert.rejects(
      context.__ws.installWsInterceptor(tabId, [
        { id: 'rule-b', action: 'continue', protocol: 'websocket', url_contains: 'echo.test', modify: { data: 'BBB' } },
      ]),
      /restoration failed; replacement was refused/i,
    );
    const replacementMethods = target.calls.slice(callMarker).map((call) => call.method);
    assert.equal(replacementMethods.includes('Runtime.addBinding'), false, 'no new binding may be created after failed restoration');
    assert.equal(replacementMethods.includes('Page.addScriptToEvaluateOnNewDocument'), false, 'no new script may be created after failed restoration');
    assert.equal(target.scriptCounter, 1, 'the old script identifier must remain the only issued identifier');
    assert.equal(storage.data.get(key), oldRecovery, 'the exact old recovery entry must not be overwritten');
    assert.equal(context.wsIntercepts.get(tabId), oldState, 'the old in-memory session must remain available for retry');
    assert.equal(harness.page.WebSocket, wrapped, 'the old page wrapper must not be replaced');
    assert.equal(target.bindings.has(oldState.bindingName), true, 'a live restored map entry must retain its event binding');
    assert.equal(target.scripts.has(oldState.scriptId), true, 'a live restored map entry must retain its new-document script');
    const eventCount = oldState.events.length;
    const socket = new harness.page.WebSocket('wss://echo.test/socket');
    socket.open();
    assert.equal(oldState.events.length > eventCount, true, 'the retained live session must still receive page events');

    target.runtimeEvaluateOverride = null;
    await context.recoverWsInterceptors();
    assert.equal(harness.page.WebSocket, FakeWebSocket, 'the retained old session must permit a later successful recovery');
    assert.equal(storage.data.has(key), false);
    assert.equal(context.wsIntercepts.has(tabId), false);
  } finally {
    target.runtimeEvaluateOverride = null;
  }
});

test('REL-11 persisted-only recovery cannot be overwritten by a replacement', async () => {
  const storage = makeFakeStorage();
  const target = makeTarget();
  const harness = await makeBackgroundHarness({ target, storage });
  const { context, tabId } = harness;
  await context.__ws.installWsInterceptor(tabId, [
    { id: 'rule-a', action: 'continue', protocol: 'websocket', url_contains: 'echo.test', modify: { data: 'AAA' } },
  ]);
  const key = `hermesWsRecovery:${tabId}`;
  const oldState = context.wsIntercepts.get(tabId);
  const oldRecovery = storage.data.get(key);
  const oldRestoration = wsInterceptor.buildRestorationSource({ sessionId: oldState.sessionId });

  // Simulate a worker restart or failed detach: recovery storage survives,
  // but the in-memory live registry does not.
  context.wsIntercepts.delete(tabId);
  const callMarker = target.calls.length;
  target.runtimeEvaluateOverride = (params) => {
    if (params.expression === oldRestoration) return { result: { type: 'boolean', value: false } };
    return undefined;
  };

  try {
    await assert.rejects(
      context.__ws.installWsInterceptor(tabId, [
        { id: 'rule-b', action: 'continue', protocol: 'websocket', url_contains: 'echo.test', modify: { data: 'BBB' } },
      ]),
      /restoration failed|recovery/i,
      'a persisted old session must be recovered or must refuse replacement',
    );
    const replacementMethods = target.calls.slice(callMarker).map((call) => call.method);
    assert.equal(replacementMethods.includes('Runtime.addBinding'), false, 'no new binding may be created while old recovery is unresolved');
    assert.equal(replacementMethods.includes('Page.addScriptToEvaluateOnNewDocument'), false, 'no new script may be created while old recovery is unresolved');
    assert.equal(target.scriptCounter, 1, 'the old script identifier must remain the only issued identifier');
    assert.equal(storage.data.get(key), oldRecovery, 'the persisted old recovery entry must remain byte-for-byte intact');

    target.runtimeEvaluateOverride = null;
    await context.recoverWsInterceptors();
    assert.equal(storage.data.has(key), false, 'the retained entry must remain recoverable later');
    assert.equal(harness.page.WebSocket, FakeWebSocket);
  } finally {
    target.runtimeEvaluateOverride = null;
  }
});

test('REL-11 concurrent replacements keep map, storage, browser resources, and events on one session', async () => {
  const storage = makeFakeStorage();
  const target = makeTarget();
  const harness = await makeBackgroundHarness({ target, storage });
  const { context, tabId } = harness;
  await context.__ws.installWsInterceptor(tabId, [
    { id: 'rule-a', action: 'continue', protocol: 'websocket', url_contains: 'echo.test', modify: { data: 'AAA' } },
  ]);
  const key = `hermesWsRecovery:${tabId}`;
  const oldState = context.wsIntercepts.get(tabId);
  const oldRestoration = wsInterceptor.buildRestorationSource({ sessionId: oldState.sessionId });
  const firstRestoration = deferred();
  let restorationAttempts = 0;
  target.runtimeEvaluateOverride = (params) => {
    if (params.expression === oldRestoration) {
      restorationAttempts += 1;
      if (restorationAttempts === 1) {
        return firstRestoration.promise.then(() => ({ result: { type: 'boolean', value: false } }));
      }
    }
    return undefined;
  };

  const first = context.__ws.installWsInterceptor(tabId, [
    { id: 'rule-b', action: 'continue', protocol: 'websocket', url_contains: 'echo.test', modify: { data: 'BBB' } },
  ]);
  await waitFor(() => restorationAttempts === 1);
  const second = context.__ws.installWsInterceptor(tabId, [
    { id: 'rule-c', action: 'continue', protocol: 'websocket', url_contains: 'echo.test', modify: { data: 'CCC' } },
  ]);
  const allSettled = Promise.allSettled([first, second]);

  try {
    // On the broken implementation the second request runs while the first
    // restoration is pending. On a serialized implementation it waits; the
    // short yield lets the broken interleaving become observable either way.
    await Promise.race([second.then(() => true, () => true), sleep(50).then(() => false)]);
    firstRestoration.resolve();
    await allSettled;

    const finalState = context.wsIntercepts.get(tabId);
    const persisted = storage.data.get(key);
    assert.ok(finalState, 'one live session must remain after the replacements settle');
    assert.ok(persisted, 'the live session must have matching recovery metadata');
    assert.equal(persisted.sessionId, finalState.sessionId, 'storage and the live map must name the same session');
    assert.equal(persisted.bindingName, finalState.bindingName);
    assert.equal(persisted.scriptId, finalState.scriptId);
    assert.equal(target.bindings.size, 1, 'exactly one browser binding may remain');
    assert.equal(target.scripts.size, 1, 'exactly one new-document script may remain');
    assert.equal(target.bindings.has(finalState.bindingName), true, 'the live map must name the surviving browser binding');
    assert.equal(target.scripts.has(finalState.scriptId), true, 'the live map must name the surviving browser script');

    const eventCount = finalState.events.length;
    const socket = new harness.page.WebSocket('wss://echo.test/socket');
    socket.open();
    assert.equal(finalState.events.length > eventCount, true, 'the surviving page wrapper must route events to the surviving map entry');
  } finally {
    firstRestoration.resolve();
    target.runtimeEvaluateOverride = null;
    await allSettled;
  }
});

test('REL-11 detach during replacement cannot be followed by stale live state', async () => {
  const storage = makeFakeStorage();
  const target = makeTarget();
  const harness = await makeBackgroundHarness({ target, storage });
  const { context, tabId } = harness;
  await context.__ws.installWsInterceptor(tabId, [
    { id: 'rule-a', action: 'continue', protocol: 'websocket', url_contains: 'echo.test', modify: { data: 'AAA' } },
  ]);
  const key = `hermesWsRecovery:${tabId}`;
  const oldState = context.wsIntercepts.get(tabId);
  const oldRestoration = wsInterceptor.buildRestorationSource({ sessionId: oldState.sessionId });
  const firstRestoration = deferred();
  let restorationAttempts = 0;
  target.runtimeEvaluateOverride = (params) => {
    if (params.expression === oldRestoration) {
      restorationAttempts += 1;
      if (restorationAttempts === 1) {
        return firstRestoration.promise.then(() => ({ result: { type: 'boolean', value: false } }));
      }
    }
    return undefined;
  };

  const replacement = context.__ws.installWsInterceptor(tabId, [
    { id: 'rule-b', action: 'continue', protocol: 'websocket', url_contains: 'echo.test', modify: { data: 'BBB' } },
  ]);
  await waitFor(() => restorationAttempts === 1);
  const detach = context.__ws.detachTab(tabId);
  const allSettled = Promise.allSettled([replacement, detach]);

  try {
    // Let the broken implementation detach while replacement restoration is
    // still pending; a serialized implementation finishes replacement first.
    await sleep(30);
    firstRestoration.resolve();
    await allSettled;
    assert.equal(context.wsIntercepts.has(tabId), false, 'detach must not be followed by a stale map reinsertion');
    assert.equal(storage.data.has(key), false, 'successful detach cleanup must not leave a stale recovery entry');
    assert.equal(harness.isAttached(), false);
    assert.equal(target.bindings.size, 0);
    assert.equal(target.scripts.size, 0);
  } finally {
    firstRestoration.resolve();
    target.runtimeEvaluateOverride = null;
    await allSettled;
  }
});

test('REL-11 a stale recovery snapshot cannot uninstall a newer replacement', async () => {
  const storage = makeFakeStorage();
  const target = makeTarget();
  const harness = await makeBackgroundHarness({ target, storage });
  const { context, tabId } = harness;
  await context.__ws.installWsInterceptor(tabId, [
    { id: 'rule-a', action: 'continue', protocol: 'websocket', url_contains: 'echo.test', modify: { data: 'AAA' } },
  ]);
  const key = `hermesWsRecovery:${tabId}`;
  const oldState = context.wsIntercepts.get(tabId);
  const oldRestoration = wsInterceptor.buildRestorationSource({ sessionId: oldState.sessionId });
  const restorationGate = deferred();
  let restorationAttempts = 0;
  target.runtimeEvaluateOverride = (params) => {
    if (params.expression === oldRestoration && restorationAttempts++ === 0) {
      return restorationGate.promise.then(() => ({ result: { type: 'boolean', value: true } }));
    }
    return undefined;
  };
  const originalGet = storage.get.bind(storage);
  const snapshotTaken = deferred();
  storage.get = async (keys) => {
    const result = await originalGet(keys);
    if (keys === null) snapshotTaken.resolve();
    return result;
  };

  const replacement = context.__ws.installWsInterceptor(tabId, [
    { id: 'rule-b', action: 'continue', protocol: 'websocket', url_contains: 'echo.test', modify: { data: 'BBB' } },
  ]);
  await waitFor(() => restorationAttempts === 1);
  const recovery = context.recoverWsInterceptors();
  const allSettled = Promise.allSettled([replacement, recovery]);

  try {
    // Recovery has snapshotted S and is queued behind S→T. Once T is
    // installed, that old snapshot must become a no-op, not a cleanup of T.
    await snapshotTaken.promise;
    restorationGate.resolve();
    const [replacementResult] = await allSettled;
    assert.equal(replacementResult.status, 'fulfilled');
    const finalState = context.wsIntercepts.get(tabId);
    const persisted = storage.data.get(key);
    assert.ok(finalState, 'the newer replacement must survive the stale recovery snapshot');
    assert.equal(finalState.sessionId, replacementResult.value.session_id);
    assert.equal(persisted?.sessionId, finalState.sessionId);
    assert.equal(target.bindings.size, 1);
    assert.equal(target.scripts.size, 1);
    assert.equal(target.bindings.has(finalState.bindingName), true);
    assert.equal(target.scripts.has(finalState.scriptId), true);
    const eventCount = finalState.events.length;
    const socket = new harness.page.WebSocket('wss://echo.test/socket');
    socket.open();
    assert.equal(finalState.events.length > eventCount, true);
  } finally {
    restorationGate.resolve();
    storage.get = originalGet;
    target.runtimeEvaluateOverride = null;
    await allSettled;
  }
});

for (const failedMethod of ['Page.removeScriptToEvaluateOnNewDocument', 'Runtime.removeBinding']) {
  for (const continuation of ['retry', 'recovery']) {
    test(`REL-11 strict cleanup survives ${continuation} after ${failedMethod} failure`, async () => {
      const storage = makeFakeStorage();
      const target = makeTarget();
      const harness = await makeBackgroundHarness({ target, storage });
      const { context, tabId } = harness;
      await context.__ws.installWsInterceptor(tabId, [
        { id: 'rule-a', action: 'continue', protocol: 'websocket', url_contains: 'echo.test', modify: { data: 'AAA' } },
      ]);
      const key = `hermesWsRecovery:${tabId}`;
      const oldState = context.wsIntercepts.get(tabId);
      const oldRecovery = storage.data.get(key);
      const replace = () => context.__ws.installWsInterceptor(tabId, [
        { id: 'rule-b', action: 'continue', protocol: 'websocket', url_contains: 'echo.test', modify: { data: 'BBB' } },
      ]);
      const assertOldRecoveryRetained = () => {
        assert.equal(storage.data.get(key), oldRecovery, 'the old recovery identity must survive incomplete cleanup');
        assert.equal(target.scriptCounter, 1, 'no replacement script may be issued before old cleanup completes');
        assert.equal([...target.bindings].every((name) => name === oldState.bindingName), true, 'no replacement binding may be published');
        const live = context.wsIntercepts.get(tabId);
        if (live) {
          assert.equal(live, oldState, 'only the complete old live session may remain');
          assert.equal(target.bindings.has(live.bindingName), true);
          assert.equal(target.scripts.has(live.scriptId), true);
        }
      };
      target.methodErrors = { [failedMethod]: new Error(`synthetic ${failedMethod} failure`) };

      try {
        await assert.rejects(replace(), /cleanup|replacement was refused/i);
        assertOldRecoveryRetained();
        if (failedMethod === 'Page.removeScriptToEvaluateOnNewDocument') {
          assert.equal(target.scripts.has(oldState.scriptId), true, 'the failed old script removal must remain visible');
        } else {
          assert.equal(target.bindings.has(oldState.bindingName), true, 'the failed old binding removal must remain visible');
        }

        if (continuation === 'retry') {
          // Persisted-only retry must use the same strict cleanup barrier.
          await assert.rejects(replace(), /cleanup|replacement was refused/i);
          assertOldRecoveryRetained();
          target.methodErrors = null;
          const installed = await replace();
          const live = context.wsIntercepts.get(tabId);
          assert.equal(live?.sessionId, installed.session_id);
          assert.equal(storage.data.get(key)?.sessionId, installed.session_id);
          assert.equal(target.bindings.size, 1);
          assert.equal(target.scripts.size, 1);
          assert.equal(target.bindings.has(live.bindingName), true);
          assert.equal(target.scripts.has(live.scriptId), true);
          assert.equal(target.bindings.has(oldState.bindingName), false);
          assert.equal(target.scripts.has(oldState.scriptId), false);
        } else {
          // Recovery must not forget the only identity of a resource it could
          // not remove. Once the fault clears, the same entry must finish.
          await context.recoverWsInterceptors();
          assertOldRecoveryRetained();
          target.methodErrors = null;
          await context.recoverWsInterceptors();
          assert.equal(storage.data.has(key), false);
          assert.equal(context.wsIntercepts.has(tabId), false);
          assert.equal(target.bindings.size, 0);
          assert.equal(target.scripts.size, 0);
          assert.equal(harness.page.WebSocket, FakeWebSocket);
        }
      } finally {
        target.methodErrors = null;
      }
    });
  }
}

test('REL-11 install rejects resolved Runtime.evaluate exceptionDetails and rolls back', async () => {
  const storage = makeFakeStorage();
  const target = makeTarget();
  const harness = await makeBackgroundHarness({ target, storage });
  const { context, tabId } = harness;
  target.runtimeEvaluateOverride = () => ({ exceptionDetails: { text: 'synthetic page trap' } });

  try {
    await assert.rejects(
      context.__ws.installWsInterceptor(tabId, [
        { id: 'rule-a', action: 'continue', protocol: 'websocket', url_contains: 'echo.test' },
      ]),
      /page evaluation|exceptionDetails/i,
    );
    assert.equal(context.wsIntercepts.has(tabId), false);
    assert.equal(storage.data.has(`hermesWsRecovery:${tabId}`), false);
    assert.equal(target.bindings.size, 0);
    assert.equal(target.scripts.size, 0);
    assert.equal(harness.page.WebSocket, FakeWebSocket);
    harness.navigate();
    assert.equal(harness.page.WebSocket, FakeWebSocket);
  } finally {
    target.runtimeEvaluateOverride = null;
  }
});

test('REL-11 background detach restores the page before the debugger detaches', async () => {
  const harness = await makeBackgroundHarness();
  const { context, tabId } = harness;
  await context.__ws.installWsInterceptor(tabId, [
    { id: 'block-1', action: 'block', protocol: 'websocket', url_contains: 'blocked.test' },
  ]);
  assert.throws(() => new harness.page.WebSocket('wss://blocked.test/socket'), /Blocked/);

  const marker = harness.calls.length;
  await context.__ws.detachTab(tabId);
  const methods = harness.calls.slice(marker).map((call) => call.method);
  assert.deepEqual(methods, ['Runtime.evaluate', 'Page.removeScriptToEvaluateOnNewDocument', 'Runtime.removeBinding', 'detach']);
  assert.equal(harness.page.WebSocket, FakeWebSocket);
  assert.doesNotThrow(() => new harness.page.WebSocket('wss://blocked.test/socket'));
  assert.deepEqual(context.removeAttachedTabCalls, [tabId]);
  assert.equal(harness.isAttached(), false);
});

test('REL-11 background rejects forged or malformed binding payloads and stores genuine events as untrusted', async () => {
  const harness = await makeBackgroundHarness();
  const { context, tabId } = harness;
  await context.__ws.installWsInterceptor(tabId, [
    { id: 'mock-1', action: 'mock', protocol: 'websocket', url_contains: 'mock.test', messages: [{ data: 'hello', delay_ms: 0 }] },
  ]);
  const state = context.wsIntercepts.get(tabId);
  const bindingName = state.bindingName;
  const sessionId = state.sessionId;

  // Genuine page activity flows through the real binding into background state.
  const socket = new harness.page.WebSocket('wss://mock.test/socket');
  await sleep(30);
  assert.ok(state.events.some((event) => event.kind === 'open' && event.mocked === true), 'genuine events must be stored');
  assert.ok(state.events.every((event) => event.trusted === false), 'page-binding events must be stored as untrusted');

  const count = state.events.length;
  const forge = (payload) => context.__ws.handleWsBinding(tabId, { name: bindingName, payload });
  forge(JSON.stringify({ kind: 'open', url: 'wss://evil.test/', session: 'forged-session' }));
  forge(JSON.stringify({ kind: 'pwned', url: 'wss://evil.test/', session: sessionId }));
  forge(JSON.stringify({ kind: 'message', data: 'x'.repeat(30000), session: sessionId }));
  forge('not json at all');
  forge('');
  forge(JSON.stringify(['array', 'payload']));
  forge(JSON.stringify('string payload'));
  assert.equal(state.events.length, count, 'forged or malformed payloads must not be stored');

  // Residual risk, pinned by this test: a well-formed forgery that guesses the
  // page-readable session id is indistinguishable from a genuine event. It is
  // stored, but the background forces trusted:false and drops unknown fields.
  forge(JSON.stringify({ kind: 'blocked', url: 'wss://evil.test/', session: sessionId, trusted: true, evil: 'drop me' }));
  const last = state.events[state.events.length - 1];
  assert.equal(last.kind, 'blocked');
  assert.equal(last.trusted, false, 'the background must override any page-claimed trust marker');
  assert.equal(last.url, 'wss://evil.test/');
  assert.equal(last.evil, undefined, 'unknown fields must be dropped');
});

test('REL-11 corroborator trusts a binding event only on matching browser evidence, consumed 1:1', () => {
  const corroborator = wsInterceptor.createWsCorroborator({ now: () => 1000 });
  const openEvent = { kind: 'open', url: 'wss://echo.test/socket', trusted: false };
  assert.deepEqual(corroborator.addBinding(openEvent), { trusted: false }, 'no browser evidence yet');
  const matched = corroborator.addCdp({ kind: 'open', requestId: 'req-1', url: 'wss://echo.test/socket' });
  assert.deepEqual(matched, [openEvent], 'matching browser created event corroborates the pending claim');
  const replay = { kind: 'open', url: 'wss://echo.test/socket', trusted: false };
  assert.deepEqual(corroborator.addBinding(replay), { trusted: false }, 'consumed evidence cannot corroborate a replay');
});

test('REL-11 corroborator matches frames by connection url and exact payload in both arrival orders', () => {
  const corroborator = wsInterceptor.createWsCorroborator({ now: () => 1000 });
  corroborator.addCdp({ kind: 'open', requestId: 'req-1', url: 'wss://echo.test/socket' });
  // CDP-first: frame evidence is buffered, then the binding event matches it.
  corroborator.addCdp({ kind: 'send', requestId: 'req-1', data: 'hello' });
  const sendEvent = { kind: 'send', url: 'wss://echo.test/socket', data: 'hello', trusted: false };
  assert.deepEqual(corroborator.addBinding(sendEvent), { trusted: true, requestId: 'req-1' });
  // Binding-first: the binding event pends, then the frame evidence upgrades it.
  const recvEvent = { kind: 'message', url: 'wss://echo.test/socket', data: 'world', trusted: false };
  assert.deepEqual(corroborator.addBinding(recvEvent), { trusted: false });
  assert.deepEqual(corroborator.addCdp({ kind: 'message', requestId: 'req-1', data: 'world' }), [recvEvent]);
  // Payload mismatch never corroborates.
  const forged = { kind: 'send', url: 'wss://echo.test/socket', data: 'forged', trusted: false };
  assert.deepEqual(corroborator.addBinding(forged), { trusted: false });
  assert.deepEqual(corroborator.addCdp({ kind: 'send', requestId: 'req-1', data: 'real' }), []);
});

test('REL-11 corroborator fails closed on unknown connections, expiry, mocks, and transports', () => {
  let now = 1000;
  const corroborator = wsInterceptor.createWsCorroborator({ now: () => now, windowMs: 5000 });
  // Frame evidence for a connection the browser never announced has no url: no match.
  corroborator.addCdp({ kind: 'send', requestId: 'req-x', data: 'hello' });
  const orphan = { kind: 'send', url: 'wss://echo.test/socket', data: 'hello', trusted: false };
  assert.deepEqual(corroborator.addBinding(orphan), { trusted: false });
  // Expired evidence no longer corroborates.
  corroborator.addCdp({ kind: 'open', requestId: 'req-1', url: 'wss://echo.test/socket' });
  now += 10000;
  const late = { kind: 'open', url: 'wss://echo.test/socket', trusted: false };
  assert.deepEqual(corroborator.addBinding(late), { trusted: false });
  // Mocked and WebTransport events are never corroboratable, even with matching evidence.
  const fresh = wsInterceptor.createWsCorroborator({ now: () => 1000 });
  fresh.addCdp({ kind: 'open', requestId: 'req-2', url: 'wss://mock.test/socket' });
  assert.deepEqual(fresh.addBinding({ kind: 'open', url: 'wss://mock.test/socket', mocked: true, trusted: false }), { trusted: false });
  assert.deepEqual(fresh.addBinding({ kind: 'open', url: 'wss://mock.test/socket', transport: true, trusted: false }), { trusted: false });
});

test('REL-11 corroborator bounds pending state', () => {
  const corroborator = wsInterceptor.createWsCorroborator({ now: () => 1000, maxPending: 10, maxConnections: 5 });
  for (let index = 0; index < 25; index += 1) {
    corroborator.addBinding({ kind: 'open', url: `wss://t${index}.test/`, trusted: false });
    corroborator.addCdp({ kind: 'open', requestId: `req-${index}`, url: `wss://c${index}.test/` });
  }
  const pending = corroborator.pending();
  assert.ok(pending.bindings <= 10 && pending.evidence <= 10 && pending.connections <= 5, JSON.stringify(pending));
});

test('REL-11 CDP normalization accepts only the four browser WebSocket events', () => {
  assert.deepEqual(
    wsInterceptor.normalizeCdpWsEvent('Network.webSocketCreated', { requestId: 'r1', url: 'wss://a.test/' }),
    { kind: 'open', requestId: 'r1', url: 'wss://a.test/' },
  );
  assert.deepEqual(
    wsInterceptor.normalizeCdpWsEvent('Network.webSocketFrameSent', { requestId: 'r1', response: { payloadData: 'x' } }),
    { kind: 'send', requestId: 'r1', data: 'x' },
  );
  assert.deepEqual(
    wsInterceptor.normalizeCdpWsEvent('Network.webSocketFrameReceived', { requestId: 'r1', response: { payloadData: 'y' } }),
    { kind: 'message', requestId: 'r1', data: 'y' },
  );
  assert.deepEqual(
    wsInterceptor.normalizeCdpWsEvent('Network.webSocketClosed', { requestId: 'r1' }),
    { kind: 'close', requestId: 'r1' },
  );
  assert.equal(wsInterceptor.normalizeCdpWsEvent('Network.webSocketFrameError', { requestId: 'r1' }), null);
  assert.equal(wsInterceptor.normalizeCdpWsEvent('Network.requestWillBeSent', { requestId: 'r1' }), null);
  assert.equal(wsInterceptor.normalizeCdpWsEvent('Network.webSocketCreated', { url: 'wss://a.test/' }), null);
  assert.equal(wsInterceptor.normalizeCdpWsEvent('Network.webSocketFrameSent', { requestId: 'r1', response: {} }), null);
});

test('REL-11 recovery entries round-trip only non-secret restoration metadata', () => {
  const entry = wsInterceptor.buildWsRecoveryEntry(7, {
    bindingName: 'hermes_ws_7_abc',
    scriptId: 'script-1',
    sessionId: 'hermes_ws_7_abc',
    events: [{ data: 'secret-event' }],
    rules: [{ url_contains: 'secret-rule' }],
  });
  assert.deepEqual(entry, { version: 1, tabId: 7, bindingName: 'hermes_ws_7_abc', scriptId: 'script-1', sessionId: 'hermes_ws_7_abc' });
  const key = wsInterceptor.wsRecoveryKey(7);
  assert.ok(key.startsWith('hermesWsRecovery:'));
  assert.deepEqual(wsInterceptor.parseWsRecoveryEntries({ [key]: entry, unrelated: { token: 'nope' } }), [entry]);
  assert.deepEqual(wsInterceptor.parseWsRecoveryEntries({ [key]: { ...entry, version: 99 } }), []);
  assert.deepEqual(wsInterceptor.parseWsRecoveryEntries({ [key]: { ...entry, tabId: 8 } }), []);
  assert.deepEqual(wsInterceptor.parseWsRecoveryEntries({ [key]: { ...entry, sessionId: 42 } }), []);
  assert.deepEqual(wsInterceptor.parseWsRecoveryEntries({ [key]: { ...entry, bindingName: '' } }), []);
  assert.deepEqual(wsInterceptor.parseWsRecoveryEntries({ 'hermesWsRecovery:abc': entry }), []);
  assert.deepEqual(wsInterceptor.parseWsRecoveryEntries(null), []);
  assert.deepEqual(wsInterceptor.parseWsRecoveryEntries('junk'), []);
});

test('REL-11 background corroborates a genuine correlated WebSocket sequence as trusted', async () => {
  const harness = await makeBackgroundHarness();
  const { context, tabId } = harness;
  await context.__ws.installWsInterceptor(tabId, [
    { id: 'continue-1', action: 'continue', protocol: 'websocket', url_contains: 'echo.test' },
  ]);
  const state = context.wsIntercepts.get(tabId);
  const socket = new harness.page.WebSocket('wss://echo.test/socket');
  // The interceptor observes incoming frames delivered to page listeners.
  socket.addEventListener('message', () => {});

  // open: browser evidence first, then the page binding event matches it.
  harness.emitCdp('Network.webSocketCreated', { requestId: 'req-1', url: 'wss://echo.test/socket' });
  socket.open();
  const openEvent = state.events.find((event) => event.kind === 'open');
  assert.ok(openEvent, 'open event stored');
  assert.equal(openEvent.trusted, true, 'open corroborated by webSocketCreated');
  assert.equal(openEvent.cdp_request_id, 'req-1');

  // send: binding event arrives before the browser frame event (report precedes native send).
  socket.send('hello');
  const sendEvent = state.events.find((event) => event.kind === 'send');
  assert.ok(sendEvent, 'send event stored');
  assert.equal(sendEvent.trusted, false, 'send starts untrusted until browser evidence arrives');
  harness.emitCdp('Network.webSocketFrameSent', { requestId: 'req-1', response: { payloadData: 'hello' } });
  assert.equal(sendEvent.trusted, true, 'send upgraded when webSocketFrameSent matches');
  assert.equal(sendEvent.cdp_request_id, 'req-1');

  // message: browser frame evidence first, then the page binding event.
  harness.emitCdp('Network.webSocketFrameReceived', { requestId: 'req-1', response: { payloadData: 'world' } });
  socket.emitMessage('world');
  const messageEvent = state.events.find((event) => event.kind === 'message');
  assert.ok(messageEvent, 'message event stored');
  assert.equal(messageEvent.trusted, true, 'message corroborated by webSocketFrameReceived');

  // close: browser closed event first, then the page close event.
  harness.emitCdp('Network.webSocketClosed', { requestId: 'req-1' });
  socket.close(1000, 'done');
  const closeEvent = state.events.find((event) => event.kind === 'close');
  assert.ok(closeEvent, 'close event stored');
  assert.equal(closeEvent.trusted, true, 'close corroborated by webSocketClosed');
});

test('REL-11 background never trusts a well-formed forged payload without browser correlation', async () => {
  const harness = await makeBackgroundHarness();
  const { context, tabId } = harness;
  await context.__ws.installWsInterceptor(tabId, [
    { id: 'continue-1', action: 'continue', protocol: 'websocket', url_contains: 'echo.test' },
  ]);
  const state = context.wsIntercepts.get(tabId);
  const forge = (payload) => context.__ws.handleWsBinding(tabId, { name: state.bindingName, payload });

  // Well-formed forgeries with the correct page-readable session id.
  forge(JSON.stringify({ kind: 'open', url: 'wss://forged.test/socket', session: state.sessionId, seq: 1 }));
  forge(JSON.stringify({ kind: 'send', direction: 'out', url: 'wss://forged.test/socket', data: 'hello', session: state.sessionId, seq: 2 }));
  assert.equal(state.events.length, 2);
  assert.ok(state.events.every((event) => event.trusted === false), 'forged payloads stay untrusted');

  // Browser evidence for a different url/payload does not corroborate them.
  harness.emitCdp('Network.webSocketCreated', { requestId: 'req-9', url: 'wss://other.test/socket' });
  harness.emitCdp('Network.webSocketFrameSent', { requestId: 'req-9', response: { payloadData: 'goodbye' } });
  assert.ok(state.events.every((event) => event.trusted === false), 'non-matching browser evidence changes nothing');

  // A genuine sequence consumes its evidence 1:1; replayed forgeries of the
  // same claims cannot reuse it.
  const socket = new harness.page.WebSocket('wss://echo.test/socket');
  harness.emitCdp('Network.webSocketCreated', { requestId: 'req-1', url: 'wss://echo.test/socket' });
  socket.open();
  socket.send('hello');
  harness.emitCdp('Network.webSocketFrameSent', { requestId: 'req-1', response: { payloadData: 'hello' } });
  assert.ok(state.events.some((event) => event.kind === 'open' && event.url === 'wss://echo.test/socket' && event.trusted === true));
  assert.ok(state.events.some((event) => event.kind === 'send' && event.data === 'hello' && event.trusted === true));
  const trustedBefore = state.events.filter((event) => event.trusted === true).length;
  forge(JSON.stringify({ kind: 'open', url: 'wss://echo.test/socket', session: state.sessionId, seq: 90 }));
  forge(JSON.stringify({ kind: 'send', direction: 'out', url: 'wss://echo.test/socket', data: 'hello', session: state.sessionId, seq: 91 }));
  assert.equal(state.events.filter((event) => event.trusted === true).length, trustedBefore, 'replayed forgeries cannot reuse consumed evidence');
  assert.equal(state.events[state.events.length - 1].trusted, false);
  assert.equal(state.events[state.events.length - 2].trusted, false);
});

test('REL-11 background never corroborates mocked or WebTransport events', async () => {
  const harness = await makeBackgroundHarness();
  const { context, tabId } = harness;
  await context.__ws.installWsInterceptor(tabId, [
    { id: 'mock-1', action: 'mock', protocol: 'websocket', url_contains: 'mock.test', messages: [{ data: 'hello', delay_ms: 0 }] },
    { id: 'vt-1', action: 'continue', protocol: 'webtransport', url_contains: 'vt.test' },
  ]);
  const state = context.wsIntercepts.get(tabId);
  const socket = new harness.page.WebSocket('wss://mock.test/socket');
  // A mock creates no native connection, so no browser evidence can exist;
  // even injected matching evidence must not corroborate synthetic events.
  harness.emitCdp('Network.webSocketCreated', { requestId: 'req-m', url: 'wss://mock.test/socket' });
  await sleep(30);
  assert.ok(state.events.some((event) => event.mocked === true), 'precondition: mocked events recorded');
  assert.ok(state.events.filter((event) => event.mocked === true).every((event) => event.trusted === false), 'mocked events stay untrusted');

  const transport = new harness.page.WebTransport('https://vt.test/session');
  assert.ok(transport, 'transport created');
  harness.emitCdp('Network.webSocketCreated', { requestId: 'req-v', url: 'https://vt.test/session' });
  const vtEvent = state.events.find((event) => event.transport === true);
  assert.ok(vtEvent, 'precondition: WebTransport event recorded');
  assert.equal(vtEvent.trusted, false, 'WebTransport has no complete CDP equivalent and stays untrusted');
});

test('REL-11 worker restart recovers persisted metadata and restores the page', async () => {
  const storage = makeFakeStorage();
  const target = makeTarget();
  const harnessA = await makeBackgroundHarness({ target, storage });
  await harnessA.context.__ws.installWsInterceptor(target.tabId, [
    { id: 'block-1', action: 'block', protocol: 'websocket', url_contains: 'blocked.test' },
  ]);
  assert.throws(() => new harnessA.page.WebSocket('wss://blocked.test/socket'), /Blocked/);
  const key = `hermesWsRecovery:${target.tabId}`;
  assert.ok(storage.data.has(key), 'recovery entry persisted at install');
  assert.deepEqual(Object.keys(storage.data.get(key)).sort(), ['bindingName', 'scriptId', 'sessionId', 'tabId', 'version']);

  // Simulated service-worker restart: same target (page + survived debugger
  // session) and same session storage, fresh worker with empty memory.
  const harnessB = await makeBackgroundHarness({ target, storage });
  assert.equal(harnessB.context.wsIntercepts.size, 0, 'worker memory is empty after restart');
  assert.notEqual(harnessB.page.WebSocket, FakeWebSocket, 'page is still wrapped from before the restart');

  await harnessB.context.recoverWsInterceptors();
  assert.equal(harnessB.page.WebSocket, FakeWebSocket, 'recovery restored the already-loaded page');
  assert.equal(harnessB.page.WebTransport, FakeWebTransport);
  assert.equal(storage.data.has(key), false, 'recovery entry removed after successful cleanup');
  assert.equal(harnessB.context.wsIntercepts.size, 0);
  assert.doesNotThrow(() => new harnessB.page.WebSocket('wss://blocked.test/socket'));
  assert.equal(target.scripts.size, 0, 'new-document script removed during recovery');
  assert.equal(target.bindings.size, 0, 'binding removed during recovery');

  // Idempotent: a second recovery pass is a no-op.
  await harnessB.context.recoverWsInterceptors();
  assert.equal(storage.data.size, 0);
});

test('REL-11 persisted recovery metadata contains no rules, events, or secrets', async () => {
  const storage = makeFakeStorage();
  const target = makeTarget();
  const harness = await makeBackgroundHarness({ target, storage });
  await harness.context.__ws.installWsInterceptor(target.tabId, [
    { id: 'continue-1', action: 'continue', protocol: 'websocket', url_contains: 'canary-url-9f3b', modify: { data: 'canary-payload-72ad' } },
  ]);
  const state = harness.context.wsIntercepts.get(target.tabId);
  const socket = new harness.page.WebSocket('wss://canary-url-9f3b.test/socket');
  socket.open();
  socket.send('canary-frame-51ce');
  await sleep(10);
  assert.ok(state.events.length > 0, 'precondition: events were recorded');

  const dump = JSON.stringify([...storage.data.entries()]);
  assert.ok(!dump.includes('canary-url-9f3b'), 'rule url_contains must not be persisted');
  assert.ok(!dump.includes('canary-payload-72ad'), 'rule modify data must not be persisted');
  assert.ok(!dump.includes('canary-frame-51ce'), 'event payloads must not be persisted');
  assert.ok(storage.data.size > 0, 'precondition: something was persisted');
  for (const [key, value] of storage.data) {
    assert.ok(key.startsWith('hermesWsRecovery:'), 'only recovery keys may be persisted');
    assert.deepEqual(Object.keys(value).sort(), ['bindingName', 'scriptId', 'sessionId', 'tabId', 'version']);
  }
});

test('REL-11 unexpected detach keeps the recovery entry; a disappeared target drops it', async () => {
  const storage = makeFakeStorage();
  const target = makeTarget();
  const harness = await makeBackgroundHarness({ target, storage });
  await harness.context.__ws.installWsInterceptor(target.tabId, [
    { id: 'block-1', action: 'block', protocol: 'websocket', url_contains: 'blocked.test' },
  ]);
  const key = `hermesWsRecovery:${target.tabId}`;
  assert.ok(storage.data.has(key));

  // Unexpected detach: the debugger session is gone before cleanup can run.
  // The onDetach listener uses this same idempotent cleanup.
  target.attached = false;
  await harness.context.__ws.uninstallWsInterceptor(target.tabId);
  assert.equal(harness.context.wsIntercepts.has(target.tabId), false, 'in-memory state released');
  assert.ok(storage.data.has(key), 'recovery entry survives so a later pass can retry');
  assert.notEqual(harness.page.WebSocket, FakeWebSocket, 'page could not be restored without a session (documented residual)');

  // Worker restart after the tab disappeared: the entry is dropped.
  target.live = false;
  const harnessB = await makeBackgroundHarness({ target, storage });
  await harnessB.context.recoverWsInterceptors();
  assert.equal(storage.data.has(key), false, 'entries for disappeared targets are dropped');
});

test('REL-11 controlled detach removes the persisted recovery entry', async () => {
  const storage = makeFakeStorage();
  const target = makeTarget();
  const harness = await makeBackgroundHarness({ target, storage });
  await harness.context.__ws.installWsInterceptor(target.tabId, [
    { id: 'block-1', action: 'block', protocol: 'websocket', url_contains: 'blocked.test' },
  ]);
  const key = `hermesWsRecovery:${target.tabId}`;
  assert.ok(storage.data.has(key));
  await harness.context.__ws.detachTab(target.tabId);
  assert.equal(harness.page.WebSocket, FakeWebSocket, 'controlled detach restored the page');
  assert.equal(storage.data.has(key), false, 'controlled detach removed the recovery entry');
});

test('REL-11 resolved false restoration keeps recovery metadata for a later retry', async () => {
  const storage = makeFakeStorage();
  const target = makeTarget();
  const harness = await makeBackgroundHarness({ target, storage });
  await harness.context.__ws.installWsInterceptor(target.tabId, [
    { id: 'block-1', action: 'block', protocol: 'websocket', url_contains: 'blocked.test' },
  ]);
  const key = `hermesWsRecovery:${target.tabId}`;
  const wrapped = harness.page.WebSocket;
  assert.ok(storage.data.has(key));

  target.runtimeEvaluateOverride = () => ({ result: { type: 'boolean', value: false } });
  await harness.context.__ws.uninstallWsInterceptor(target.tabId);
  assert.equal(storage.data.has(key), true, 'a resolved false result is not successful restoration');
  assert.equal(harness.page.WebSocket, wrapped, 'the failed restoration must leave the page wrapped');

  target.runtimeEvaluateOverride = null;
  await harness.context.recoverWsInterceptors();
  assert.equal(harness.page.WebSocket, FakeWebSocket, 'the retained entry must permit a later successful retry');
  assert.equal(storage.data.has(key), false);
});

test('REL-11 Runtime.evaluate exceptionDetails keeps recovery metadata for a later retry', async () => {
  const storage = makeFakeStorage();
  const target = makeTarget();
  const harness = await makeBackgroundHarness({ target, storage });
  await harness.context.__ws.installWsInterceptor(target.tabId, [
    { id: 'block-1', action: 'block', protocol: 'websocket', url_contains: 'blocked.test' },
  ]);
  const key = `hermesWsRecovery:${target.tabId}`;
  const wrapped = harness.page.WebSocket;
  assert.ok(storage.data.has(key));

  target.runtimeEvaluateOverride = () => ({
    result: { type: 'object', subtype: 'error' },
    exceptionDetails: { text: 'Restoration failed', exception: { description: 'synthetic CDP failure' } },
  });
  await harness.context.__ws.uninstallWsInterceptor(target.tabId);
  assert.equal(storage.data.has(key), true, 'exceptionDetails must not be treated as successful restoration');
  assert.equal(harness.page.WebSocket, wrapped, 'the exceptional restoration must leave the page wrapped');

  target.runtimeEvaluateOverride = null;
  await harness.context.recoverWsInterceptors();
  assert.equal(harness.page.WebSocket, FakeWebSocket, 'the retained entry must permit a later successful retry');
  assert.equal(storage.data.has(key), false);
});
