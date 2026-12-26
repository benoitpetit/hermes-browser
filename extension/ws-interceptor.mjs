const MAX_TEXT = 10000;
const MAX_URL = 2000;
const MAX_PAYLOAD = 20000;
const REGISTRY_KEY_PREFIX = '__hermesWsRestore_';
// Fixed marker tagged onto wrapped constructors so a later reinstall can find and
// unwrap a prior session WITHOUT relying on any fixed page-mutable window global.
const CONSTRUCTOR_MARKER = '__hermesWsSessionRestore__';
// Per-session restoration-handle key. The session id embeds a timestamp and a random
// suffix chosen at install time, so the key is unguessable BEFORE install (a page
// cannot pre-trap or pre-forge it). After install the handle is protected by a locked
// descriptor (see buildInterceptorSource), so knowing the key does not let page JS
// overwrite, redefine, or delete it.
const registryKeyForSession = (sessionId) =>
  REGISTRY_KEY_PREFIX + String(sessionId ?? '').replace(/[^A-Za-z0-9_]/g, '_');

const WS_EVENT_KINDS = new Set([
  'open',
  'close',
  'error',
  'send',
  'message',
  'send_dropped',
  'message_dropped',
  'close_call',
  'blocked',
  'redirected',
]);

const buildInterceptorSource = ({ bindingName, rules, sessionId, maxEvents = 500 }) => {
  const registryKey = registryKeyForSession(sessionId);
  return `(() => {
  const REGISTRY_KEY = ${JSON.stringify(registryKey)};
  const SESSION_ID = ${JSON.stringify(sessionId)};
  const CONSTRUCTOR_MARKER = ${JSON.stringify(CONSTRUCTOR_MARKER)};
  // Same-session reinstall is idempotent: this session's handle already exists.
  const existing = window[REGISTRY_KEY];
  if (existing && existing.sessionId === SESSION_ID) return;
  // Reinstall defense: if a prior session's wrapper is still installed, unwrap it via
  // the marker tagged on the constructor so wrappers never stack. This deliberately
  // does NOT read any fixed page-mutable window global (REL-11 M7).
  for (const ctorName of ['WebSocket', 'WebTransport']) {
    const current = window[ctorName];
    const priorRestore = current && current[CONSTRUCTOR_MARKER];
    if (typeof priorRestore === 'function' && priorRestore.sessionId !== SESSION_ID) {
      try { priorRestore(); } catch {}
    }
  }

  const bindingName = ${JSON.stringify(bindingName)};
  const configuredRules = Array.isArray(${JSON.stringify(rules)}) ? ${JSON.stringify(rules)} : [];
  const limit = Math.max(1, Math.min(2000, Number(${JSON.stringify(maxEvents)}) || 500));
  const seen = new Map();
  let seq = 0;

  const timers = new Set();
  const cleanups = [];
  const mocks = new Set();
  const registry = {
    sessionId: SESSION_ID,
    active: true,
    originals: { WebSocket: null, WebTransport: null },
    wrapped: { WebSocket: null, WebTransport: null },
    restore: null,
  };

  const later = (fn, ms) => {
    const id = setTimeout(() => {
      timers.delete(id);
      if (registry.active) fn();
    }, ms);
    timers.add(id);
    return id;
  };

  const truncate = (value) => String(value ?? '').slice(0, ${MAX_TEXT});
  const safeUrl = (value) => String(value ?? '').slice(0, ${MAX_URL});

  const report = (event) => {
    try {
      const payload = JSON.stringify(event);
      if (payload.length > ${MAX_PAYLOAD}) return;
      window[bindingName](payload);
    } catch {
      // The page may be navigating while the binding is being removed.
    }
  };

  const record = (event) => {
    if (!registry.active) return;
    if (seen.size >= limit) {
      const oldest = seen.keys().next().value;
      seen.delete(oldest);
    }
    seq += 1;
    const stored = { seq, session: SESSION_ID, at: new Date().toISOString(), ...event };
    seen.set(seq, stored);
    report(stored);
  };

  const originOf = (url) => {
    try { return new URL(url).origin; } catch { return ''; }
  };

  const matches = (rule, url, kind) => {
    const protocol = String(rule.protocol ?? 'auto').toLowerCase();
    if (protocol === 'websocket' && kind !== 'websocket') return false;
    if (protocol === 'webtransport' && kind !== 'webtransport') return false;
    if (protocol === 'http') return false;
    if (protocol === 'auto') {
      if (kind === 'websocket' && !/^wss?:/i.test(url)) return false;
      if (kind === 'webtransport' && !/^https?:/i.test(url)) return false;
    }
    if (rule.url_contains && !url.includes(rule.url_contains)) return false;
    if (rule.url_regex) {
      try { if (!new RegExp(rule.url_regex).test(url)) return false; } catch { return false; }
    }
    return true;
  };

  const findRule = (url, kind) => configuredRules.find((rule) => matches(rule, url, kind)) ?? null;

  const transform = (direction, data, rule) => {
    const modify = rule?.modify;
    if (!modify) return data;
    if (direction === 'in' && modify.drop_incoming) return null;
    if (modify.data == null || modify.data === '') return data;
    return modify.data;
  };

  const messageEvent = (data, origin) => {
    try {
      return new MessageEvent('message', { data, origin, lastEventId: '', source: null, ports: [] });
    } catch {
      return { type: 'message', data, origin };
    }
  };

  const reportFrame = (direction, url, data, rule, extra = {}) => {
    const value = typeof data === 'string' ? data : data instanceof ArrayBuffer ? Array.from(new Uint8Array(data)).join(',') : data && data.constructor?.name === 'Blob' ? '[blob]' : String(data);
    record({ kind: direction === 'out' ? 'send' : 'message', direction, url: safeUrl(url), rule_id: rule?.id ?? null, data: truncate(value), ...extra });
  };

  const handleIncoming = (socket, url, rule, listener, event) => {
    const transformed = transform('in', event.data, rule);
    if (transformed === null) {
      record({ kind: 'message_dropped', direction: 'in', url: safeUrl(url), rule_id: rule?.id ?? null, data: truncate(event.data) });
      return;
    }
    reportFrame('in', url, transformed, rule);
    listener(messageEvent(transformed, event.origin ?? originOf(url)));
  };

  const setOwn = (target, key, value) => {
    try {
      Object.defineProperty(target, key, { configurable: true, writable: true, value });
      return true;
    } catch {
      try {
        target[key] = value;
        return target[key] === value;
      } catch {
        return false;
      }
    }
  };

  const wrapSocket = (socket, url, rule) => {
    const originalSend = socket.send.bind(socket);
    const originalClose = socket.close.bind(socket);
    const originalAdd = socket.addEventListener.bind(socket);
    const originalRemove = socket.removeEventListener.bind(socket);
    const messageListeners = new Map();
    const lifecycleListeners = [];

    const sendOverride = function (data) {
      const transformed = transform('out', data, rule);
      if (transformed === null) {
        record({ kind: 'send_dropped', direction: 'out', url: safeUrl(url), rule_id: rule?.id ?? null, data: truncate(data) });
        return;
      }
      reportFrame('out', url, transformed, rule);
      return originalSend(transformed);
    };
    const closeOverride = function (code, reason) {
      record({ kind: 'close_call', url: safeUrl(url), rule_id: rule?.id ?? null, code, reason: truncate(reason) });
      return originalClose(code, reason);
    };
    setOwn(socket, 'send', sendOverride);
    setOwn(socket, 'close', closeOverride);

    for (const type of ['open', 'close', 'error']) {
      const listener = (event) => {
        record({ kind: type, url: safeUrl(url), rule_id: rule?.id ?? null, code: event?.code ?? null, reason: truncate(event?.reason ?? '') });
      };
      lifecycleListeners.push({ type, listener });
      originalAdd(type, listener);
    }

    const addOverride = function (type, listener, options) {
      if (type === 'message' && typeof listener === 'function') {
        const wrapped = (event) => handleIncoming(socket, url, rule, listener, event);
        messageListeners.set(listener, { wrapped, options });
        return originalAdd(type, wrapped, options);
      }
      return originalAdd(type, listener, options);
    };
    const removeOverride = function (type, listener, options) {
      if (type === 'message' && messageListeners.has(listener)) {
        const entry = messageListeners.get(listener);
        messageListeners.delete(listener);
        return originalRemove(type, entry.wrapped, options);
      }
      return originalRemove(type, listener, options);
    };
    setOwn(socket, 'addEventListener', addOverride);
    setOwn(socket, 'removeEventListener', removeOverride);

    const descriptor = Object.getOwnPropertyDescriptor(OriginalWebSocket.prototype, 'onmessage');
    let pageHandler = null;
    let onmessageGetter = null;
    if (descriptor?.set) {
      let handler = socket.onmessage;
      pageHandler = handler ?? null;
      onmessageGetter = () => handler;
      const onmessageSetter = (value) => {
        handler = value;
        pageHandler = value ?? null;
        descriptor.set.call(socket, value ? (event) => handleIncoming(socket, url, rule, value, event) : null);
      };
      try {
        Object.defineProperty(socket, 'onmessage', { configurable: true, get: onmessageGetter, set: onmessageSetter });
        if (handler) descriptor.set.call(socket, (event) => handleIncoming(socket, url, rule, handler, event));
      } catch {
        onmessageGetter = null;
      }
    }

    cleanups.push(() => {
      if (socket.send === sendOverride) { try { delete socket.send; } catch {} }
      if (socket.close === closeOverride) { try { delete socket.close; } catch {} }
      if (socket.addEventListener === addOverride) { try { delete socket.addEventListener; } catch {} }
      if (socket.removeEventListener === removeOverride) { try { delete socket.removeEventListener; } catch {} }
      for (const entry of lifecycleListeners.splice(0)) {
        try { originalRemove(entry.type, entry.listener); } catch {}
      }
      for (const [listener, entry] of messageListeners) {
        try { originalRemove('message', entry.wrapped, entry.options); } catch {}
        try { originalAdd('message', listener, entry.options); } catch {}
      }
      messageListeners.clear();
      if (onmessageGetter) {
        const own = Object.getOwnPropertyDescriptor(socket, 'onmessage');
        if (own?.get === onmessageGetter) { try { delete socket.onmessage; } catch {} }
        try { descriptor.set.call(socket, pageHandler); } catch {}
      }
    });
  };

  const createMockSocket = (url, rule) => {
    const listeners = new Map();
    const mock = {
      url: safeUrl(url),
      protocol: '',
      extensions: '',
      bufferedAmount: 0,
      binaryType: 'blob',
      readyState: 0,
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      send(data) {
        reportFrame('out', url, data, rule, { mocked: true });
      },
      close(code = 1000, reason = '') {
        if (mock.readyState === 3) return;
        mock.readyState = 3;
        record({ kind: 'close', url: safeUrl(url), rule_id: rule.id, code, reason: truncate(reason), mocked: true });
        mock.dispatch('close', { type: 'close', code, reason, wasClean: code === 1000 });
      },
      addEventListener(type, listener, options) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(listener);
        void options;
      },
      removeEventListener(type, listener) {
        listeners.get(type)?.delete(listener);
      },
      dispatch(type, event) {
        for (const listener of listeners.get(type) ?? []) listener(event);
        if (type === 'open') mock.onopen?.(event);
        if (type === 'message') mock.onmessage?.(event);
        if (type === 'error') mock.onerror?.(event);
        if (type === 'close') mock.onclose?.(event);
      },
    };
    Object.setPrototypeOf(mock, window.WebSocket.prototype);
    mocks.add(mock);
    later(() => {
      if (mock.readyState !== 0) return;
      mock.readyState = 1;
      record({ kind: 'open', url: safeUrl(url), rule_id: rule.id, mocked: true });
      mock.dispatch('open', { type: 'open' });
      for (const message of rule.messages ?? []) {
        later(() => {
          if (mock.readyState === 3) return;
          const data = message?.data != null ? String(message.data) : '';
          reportFrame('in', url, data, rule, { mocked: true });
          mock.dispatch('message', messageEvent(data, originOf(url)));
        }, Math.max(0, Number(message?.delay_ms) || 0));
      }
      if (Number(rule.close_after_ms) > 0) {
        later(() => mock.close(1000, 'mock'), Math.max(0, Number(rule.close_after_ms)));
      }
    }, 0);
    return mock;
  };

  const createMockTransport = (url, rule) => {
    const empty = new ReadableStream({ start(controller) { controller.close(); } });
    const transport = {
      url: safeUrl(url),
      readyState: 1,
      closed: Promise.resolve({ closeCode: 1000, reason: 'mock' }),
      incomingStreams: empty,
      datagramReadStream: empty,
      async close() {
        record({ kind: 'close', url: safeUrl(url), rule_id: rule.id, mocked: true });
      },
    };
    Object.setPrototypeOf(transport, window.WebTransport.prototype);
    mocks.add(transport);
    later(() => record({ kind: 'open', url: safeUrl(url), rule_id: rule.id, mocked: true }), 0);
    return transport;
  };

  const wrapTransport = (transport, url, rule) => {
    const originalClose = transport.close.bind(transport);
    const closeOverride = function (...args) {
      record({ kind: 'close_call', url: safeUrl(url), rule_id: rule?.id ?? null });
      return originalClose(...args);
    };
    setOwn(transport, 'close', closeOverride);
    const wrapReadable = (stream, direction) => {
      if (!stream || typeof stream.pipeThrough !== 'function') return stream;
      return stream.pipeThrough(new TransformStream({
        transform(chunk, controller) {
          const value = direction === 'out' ? chunk : chunk;
          const transformed = transform(direction, value, rule);
          if (transformed === null) {
            record({ kind: 'message_dropped', direction, url: safeUrl(url), rule_id: rule?.id ?? null });
            return;
          }
          reportFrame(direction, url, transformed, rule, { transport: true });
          controller.enqueue(transformed);
        },
      }));
    };
    let wrappedRead = null;
    if (transport.datagramReadStream) {
      wrappedRead = wrapReadable(transport.datagramReadStream, 'in');
      setOwn(transport, 'datagramReadStream', wrappedRead);
    }
    let wrappedIncoming = null;
    if (transport.incomingStreams && transport.incomingStreams.pipeThrough) {
      wrappedIncoming = transport.incomingStreams.pipeThrough(new TransformStream({
        transform(chunk, controller) {
          controller.enqueue(chunk?.readable ? wrapReadable(chunk.readable, 'in') : chunk);
        },
      }));
      setOwn(transport, 'incomingStreams', wrappedIncoming);
    }
    const writeOwner = transport.datagramWriteStream;
    let writeOverride = null;
    if (writeOwner?.write) {
      const originalWrite = writeOwner.write;
      writeOverride = (chunk) => {
        const transformed = transform('out', chunk, rule);
        if (transformed === null) {
          record({ kind: 'send_dropped', direction: 'out', url: safeUrl(url), rule_id: rule?.id ?? null });
          return;
        }
        reportFrame('out', url, transformed, rule, { transport: true });
        return originalWrite.call(writeOwner, transformed);
      };
      setOwn(writeOwner, 'write', writeOverride);
    }
    record({ kind: 'open', url: safeUrl(url), rule_id: rule?.id ?? null, transport: true });
    cleanups.push(() => {
      if (transport.close === closeOverride) { try { delete transport.close; } catch {} }
      if (wrappedRead && transport.datagramReadStream === wrappedRead) { try { delete transport.datagramReadStream; } catch {} }
      if (wrappedIncoming && transport.incomingStreams === wrappedIncoming) { try { delete transport.incomingStreams; } catch {} }
      if (writeOwner && writeOverride && writeOwner.write === writeOverride) { try { delete writeOwner.write; } catch {} }
    });
  };

  const OriginalWebSocket = window.WebSocket;
  const OriginalWebTransport = window.WebTransport;
  registry.originals.WebSocket = OriginalWebSocket ?? null;
  registry.originals.WebTransport = OriginalWebTransport ?? null;

  if (OriginalWebSocket) {
    const WrappedWebSocket = class extends OriginalWebSocket {
      constructor(url, protocols) {
        const target = String(url);
        const rule = findRule(target, 'websocket');
        if (!rule) return super(url, protocols);
        if (rule.action === 'block') {
          record({ kind: 'blocked', url: safeUrl(target), rule_id: rule.id });
          throw new Error(\`Blocked by Hermes Browser interception rule \${rule.id}.\`);
        }
        if (rule.action === 'mock') return createMockSocket(target, rule);
        if (rule.action === 'redirect') {
          const redirect = String(rule.redirect_url ?? target);
          record({ kind: 'redirected', url: safeUrl(target), redirect_url: safeUrl(redirect), rule_id: rule.id });
          const socket = super(redirect, protocols);
          wrapSocket(socket, redirect, rule);
          return socket;
        }
        const socket = super(target, protocols);
        wrapSocket(socket, target, rule);
        return socket;
      }
    };
    registry.wrapped.WebSocket = WrappedWebSocket;
    window.WebSocket = WrappedWebSocket;
  }

  if (OriginalWebTransport) {
    const WrappedWebTransport = class extends OriginalWebTransport {
      constructor(url, options) {
        const target = String(url);
        const rule = findRule(target, 'webtransport');
        if (!rule) return super(url, options);
        if (rule.action === 'block') {
          record({ kind: 'blocked', url: safeUrl(target), rule_id: rule.id });
          throw new Error(\`Blocked by Hermes Browser interception rule \${rule.id}.\`);
        }
        if (rule.action === 'mock') return createMockTransport(target, rule);
        if (rule.action === 'redirect') {
          const redirect = String(rule.redirect_url ?? target);
          record({ kind: 'redirected', url: safeUrl(target), redirect_url: safeUrl(redirect), rule_id: rule.id });
          const transport = super(redirect, options);
          wrapTransport(transport, redirect, rule);
          return transport;
        }
        const transport = super(target, options);
        wrapTransport(transport, target, rule);
        return transport;
      }
    };
    registry.wrapped.WebTransport = WrappedWebTransport;
    window.WebTransport = WrappedWebTransport;
  }

  registry.restore = () => {
    registry.active = false;
    for (const id of timers) {
      try { clearTimeout(id); } catch {}
    }
    timers.clear();
    // Identity-safe: only reassign constructors this session actually installed, and
    // never clobber a constructor the page replaced after install. Restoration does not
    // depend on any page-mutable flag, so a page cannot prevent it by flipping state.
    try {
      if (registry.wrapped.WebSocket && window.WebSocket === registry.wrapped.WebSocket) {
        window.WebSocket = registry.originals.WebSocket;
      }
    } catch {}
    try {
      if (registry.wrapped.WebTransport && window.WebTransport === registry.wrapped.WebTransport) {
        window.WebTransport = registry.originals.WebTransport;
      }
    } catch {}
    for (const cleanup of cleanups.splice(0)) {
      try { cleanup(); } catch {}
    }
    for (const mock of mocks) {
      try { mock.readyState = 3; } catch {}
    }
    mocks.clear();
    // Fail closed (REL-11 M7): report success only when no wrapper from this session
    // remains. If the page trapped a constructor descriptor so reassignment failed,
    // return false so the background retains the recovery entry instead of claiming a
    // restoration that did not happen.
    const wsStillWrapped = Boolean(registry.wrapped.WebSocket) && window.WebSocket === registry.wrapped.WebSocket;
    const wtStillWrapped = Boolean(registry.wrapped.WebTransport) && window.WebTransport === registry.wrapped.WebTransport;
    return !(wsStillWrapped || wtStillWrapped);
  };
  // Publish an opaque restoration handle (a closure) — never the mutable registry —
  // under a per-session key with a locked descriptor so page JS cannot overwrite,
  // redefine, or delete it, and cannot read or tamper the interception state.
  const restoreHandle = registry.restore;
  try {
    Object.defineProperty(restoreHandle, 'sessionId', { value: SESSION_ID, writable: false, configurable: false, enumerable: false });
  } catch {}
  for (const wrappedCtor of [registry.wrapped.WebSocket, registry.wrapped.WebTransport]) {
    if (!wrappedCtor) continue;
    try {
      Object.defineProperty(wrappedCtor, CONSTRUCTOR_MARKER, { value: restoreHandle, writable: false, configurable: false, enumerable: false });
    } catch {}
  }
  Object.defineProperty(window, REGISTRY_KEY, {
    value: restoreHandle,
    writable: false,
    configurable: false,
    enumerable: false,
  });
})()`;
};

const buildRestorationSource = ({ sessionId }) => {
  const key = registryKeyForSession(sessionId);
  return `(() => {
  const handle = window[${JSON.stringify(key)}];
  if (typeof handle !== 'function') return false;
  if (handle.sessionId !== ${JSON.stringify(String(sessionId ?? ''))}) return false;
  try {
    return handle() === true;
  } catch {
    return false;
  }
})()`;
};

// Defense-in-depth validation for page-binding payloads. This bounds and
// shapes what the background stores, but it is NOT proof of origin: any page
// script can call the binding directly with a well-formed payload. Events that
// pass this filter are still stored as untrusted (trusted: false); see the
// REL-11 accepted-risk hook for CDP-correlated corroboration.
const sanitizeWsEvent = (payload, sessionId) => {
  if (typeof payload !== 'string' || payload.length === 0 || payload.length > MAX_PAYLOAD) return null;
  let event;
  try {
    event = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!event || typeof event !== 'object' || Array.isArray(event)) return null;
  if (event.session !== sessionId) return null;
  if (!WS_EVENT_KINDS.has(event.kind)) return null;
  const clean = { kind: event.kind, session: sessionId };
  if (typeof event.seq === 'number' && Number.isFinite(event.seq)) clean.seq = event.seq;
  if (event.direction === 'in' || event.direction === 'out') clean.direction = event.direction;
  if (typeof event.url === 'string') clean.url = event.url.slice(0, MAX_URL);
  if (typeof event.redirect_url === 'string') clean.redirect_url = event.redirect_url.slice(0, MAX_URL);
  if (typeof event.data === 'string') clean.data = event.data.slice(0, MAX_TEXT);
  if (typeof event.reason === 'string') clean.reason = event.reason.slice(0, MAX_TEXT);
  if (typeof event.rule_id === 'string') clean.rule_id = event.rule_id.slice(0, 80);
  if (typeof event.code === 'number' && Number.isFinite(event.code)) clean.code = event.code;
  if (event.mocked === true) clean.mocked = true;
  if (event.transport === true) clean.transport = true;
  return clean;
};

// --- REL-11 browser/CDP corroboration -------------------------------------
// Page binding payloads are page-attested and always start trusted:false.
// Only a matching browser-generated CDP Network WebSocket event for the same
// tab/session can corroborate a claim. Each piece of browser evidence
// corroborates at most one binding event (1:1 consumption), so forged claims
// cannot amplify real activity; a racing forgery may consume evidence meant
// for a genuine event, but the number of trusted events never exceeds the
// number of real browser-observed actions. No page-readable secret is used.

const CDP_WS_KINDS = new Map([
  ['Network.webSocketCreated', 'open'],
  ['Network.webSocketFrameSent', 'send'],
  ['Network.webSocketFrameReceived', 'message'],
  ['Network.webSocketClosed', 'close'],
]);

const CORROBORATABLE_KINDS = new Set(['open', 'send', 'message', 'close']);

// Normalizes one browser-generated CDP Network WebSocket event into evidence.
// Returns null for anything that is not one of the four corroborating events.
const normalizeCdpWsEvent = (method, params) => {
  const kind = CDP_WS_KINDS.get(method);
  if (!kind) return null;
  const requestId = String(params?.requestId ?? '');
  if (!requestId) return null;
  const evidence = { kind, requestId };
  if (kind === 'open') {
    const url = String(params?.url ?? '');
    if (!url) return null;
    evidence.url = url;
  }
  if (kind === 'send' || kind === 'message') {
    const data = params?.response?.payloadData;
    if (typeof data !== 'string') return null;
    evidence.data = data;
  }
  return evidence;
};

const createWsCorroborator = ({ windowMs = 10000, maxPending = 1000, maxConnections = 1000, now = () => Date.now() } = {}) => {
  const pendingEvidence = [];
  const pendingBindings = [];
  const connections = new Map();

  const purge = (at) => {
    while (pendingEvidence.length > 0 && at - pendingEvidence[0].at > windowMs) pendingEvidence.shift();
    while (pendingBindings.length > 0 && at - pendingBindings[0].at > windowMs) pendingBindings.shift();
  };

  const rememberConnection = (requestId, url) => {
    if (!connections.has(requestId) && connections.size >= maxConnections) {
      connections.delete(connections.keys().next().value);
    }
    connections.set(requestId, url);
  };

  const evidenceUrl = (evidence) => evidence.url ?? connections.get(evidence.requestId);

  const matches = (binding, evidence) => {
    if (binding.kind !== evidence.kind) return false;
    if (Math.abs(binding.at - evidence.at) > windowMs) return false;
    const url = evidenceUrl(evidence);
    if (!url || url !== binding.url) return false;
    if (binding.kind === 'send' || binding.kind === 'message') {
      if (typeof evidence.data !== 'string' || evidence.data !== binding.data) return false;
    }
    return true;
  };

  // Registers a stored page-binding event. Returns {trusted:true, requestId}
  // only when unconsumed browser evidence already matches; otherwise the event
  // pends (bounded) so later browser evidence can corroborate it via addCdp.
  const addBinding = (event) => {
    const at = now();
    purge(at);
    const corroboratable = CORROBORATABLE_KINDS.has(event.kind)
      && event.mocked !== true
      && event.transport !== true
      && typeof event.url === 'string'
      && event.url.length > 0;
    if (!corroboratable) return { trusted: false };
    const binding = { event, kind: event.kind, url: event.url, data: typeof event.data === 'string' ? event.data : undefined, at };
    const index = pendingEvidence.findIndex((evidence) => matches(binding, evidence));
    if (index >= 0) {
      const [evidence] = pendingEvidence.splice(index, 1);
      return { trusted: true, requestId: evidence.requestId };
    }
    if (pendingBindings.length >= maxPending) pendingBindings.shift();
    pendingBindings.push(binding);
    return { trusted: false };
  };

  // Registers browser-generated evidence. Returns the stored binding events
  // it corroborates (the caller marks them trusted); otherwise buffers the
  // evidence (bounded) for a later binding event.
  const addCdp = (evidence) => {
    const at = now();
    purge(at);
    if (evidence.kind === 'open' && evidence.url) rememberConnection(evidence.requestId, evidence.url);
    const stamped = { ...evidence, at };
    const index = pendingBindings.findIndex((binding) => matches(binding, stamped));
    if (index >= 0) {
      const [binding] = pendingBindings.splice(index, 1);
      return [binding.event];
    }
    if (pendingEvidence.length >= maxPending) pendingEvidence.shift();
    pendingEvidence.push(stamped);
    return [];
  };

  const pending = () => ({
    evidence: pendingEvidence.length,
    bindings: pendingBindings.length,
    connections: connections.size,
  });

  return { addBinding, addCdp, pending };
};

// --- REL-11 worker-restart recovery metadata -------------------------------
// Only the non-secret metadata needed to restore a page is persisted:
// version, tabId, bindingName, scriptId, sessionId. Rules, event payloads,
// URLs, and tokens are never written to storage.

const WS_RECOVERY_PREFIX = 'hermesWsRecovery:';
const WS_RECOVERY_VERSION = 1;
const WS_RECOVERY_FIELD_MAX = 200;

const wsRecoveryKey = (tabId) => `${WS_RECOVERY_PREFIX}${tabId}`;

const buildWsRecoveryEntry = (tabId, state) => ({
  version: WS_RECOVERY_VERSION,
  tabId,
  bindingName: String(state?.bindingName ?? '').slice(0, WS_RECOVERY_FIELD_MAX),
  scriptId: String(state?.scriptId ?? '').slice(0, WS_RECOVERY_FIELD_MAX),
  sessionId: String(state?.sessionId ?? '').slice(0, WS_RECOVERY_FIELD_MAX),
});

const parseWsRecoveryEntries = (stored) => {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return [];
  const entries = [];
  for (const [key, value] of Object.entries(stored)) {
    if (!key.startsWith(WS_RECOVERY_PREFIX)) continue;
    const tabId = Number(key.slice(WS_RECOVERY_PREFIX.length));
    if (!Number.isInteger(tabId) || tabId < 1) continue;
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    if (value.version !== WS_RECOVERY_VERSION || value.tabId !== tabId) continue;
    const { bindingName, scriptId, sessionId } = value;
    if (typeof bindingName !== 'string' || !bindingName || bindingName.length > WS_RECOVERY_FIELD_MAX) continue;
    if (typeof scriptId !== 'string' || !scriptId || scriptId.length > WS_RECOVERY_FIELD_MAX) continue;
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > WS_RECOVERY_FIELD_MAX) continue;
    entries.push({ version: WS_RECOVERY_VERSION, tabId, bindingName, scriptId, sessionId });
  }
  return entries;
};

export {
  buildInterceptorSource,
  buildRestorationSource,
  registryKeyForSession,
  sanitizeWsEvent,
  normalizeCdpWsEvent,
  createWsCorroborator,
  wsRecoveryKey,
  buildWsRecoveryEntry,
  parseWsRecoveryEntries,
  WS_RECOVERY_PREFIX,
};
