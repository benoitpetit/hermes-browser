import { WebSocket } from 'ws';
import { summarizeCpuProfile, summarizeTraceEvents } from '../extension/runtime-capture.mjs';
import { sanitizeErrorText } from '../extension/metadata-policy.mjs';
import { cdpAuthHeaders } from './cdp-broker.mjs';
import { CDP_BROKER_PROTOCOL } from './cdp-broker-protocol.mjs';
import {
  assertCdpBrokerProof,
  normalizeEndpoint,
  normalizePageSocketUrl,
} from './browser-remote.mjs';
import {
  RUNTIME_TRACE_DEADLINES,
  RUNTIME_TRACE_TTL_MS,
  resolveCommandDeadline,
  resolveDeadlines,
  resolveTtlMs,
} from './runtime-trace-deadlines-policy.mjs';
import {
  RUNTIME_TRACE_BOUNDS,
  RUNTIME_TRACE_DISCOVERY_MAX_BODY_BYTES,
  CaptureBudget,
  byteLengthOf,
  resolveBounds,
  utf8ByteLength,
} from './runtime-trace-bounds-policy.mjs';
import { RuntimeTraceTargetError, selectPageTarget } from './runtime-trace-targets-policy.mjs';

export { summarizeCpuProfile, summarizeTraceEvents, summarizeRuntimeCapture } from '../extension/runtime-capture.mjs';

// REL-12 ratified capture bounds live in the shared bounds-policy module:
// 50000 events AND 64 MiB of captured data per session, CPU profile included.

export {
  RUNTIME_TRACE_DEADLINES,
  RUNTIME_TRACE_TTL_MS,
  RUNTIME_TRACE_BOUNDS,
  RUNTIME_TRACE_DISCOVERY_MAX_BODY_BYTES,
  RuntimeTraceTargetError,
};

export class RuntimeTraceError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RuntimeTraceError';
    this.code = code;
  }
}

function abortError() {
  return new DOMException('The operation was aborted.', 'AbortError');
}

function isAbortError(error) {
  return error?.name === 'AbortError';
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError();
}

const defaultTimers = Object.freeze({
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
});

function resolveNow(now) {
  return typeof now === 'function' ? now : Date.now;
}

function resolveTimers(timers) {
  return timers ?? defaultTimers;
}

// Endpoint and credential factories are injectable so the parent SEC-08 broker
// wiring can supply the remote-debugging endpoint and its credentials without
// this module reading the environment itself. There is deliberately NO env or
// fixed-port (9222) fallback: a missing endpoint fails closed.
async function resolveEndpoint(endpoint) {
  const value = typeof endpoint === 'function' ? await endpoint() : endpoint;
  if (value === null || value === undefined || value === '') {
    throw new RuntimeTraceError('ENDPOINT_REQUIRED', 'A browser CDP endpoint is required; pass the ephemeral authenticating broker endpoint (for example via browser_launch). No environment or fixed-port fallback exists.');
  }
  try {
    return normalizeEndpoint(String(value));
  } catch (error) {
    throw new RuntimeTraceError('ENDPOINT_INVALID', sanitizeErrorText(error instanceof Error ? error.message : String(error), 300));
  }
}

// Credentials may be a per-call factory, a raw credential string (turned into
// cdpAuthHeaders from cdp-broker), a { credential } config value, a
// { headers } injectable map, or an already-resolved headers map.
async function resolveAuthHeaders(credentials) {
  const value = typeof credentials === 'function' ? await credentials() : credentials;
  if (value === null || value === undefined) return {};
  if (typeof value === 'string') return cdpAuthHeaders(value);
  if (typeof value === 'object') {
    if (typeof value.credential === 'string') return cdpAuthHeaders(value.credential);
    if (value.headers && typeof value.headers === 'object') return { ...value.headers };
    return { ...value };
  }
  return {};
}

// Resolve the session's endpoint and auth headers ONCE per open, so a lazy
// remoteConfig provider is consulted exactly once per operation and a null
// provider result fails closed instead of falling back to ambient config.
async function resolveSessionConfig(options) {
  let endpoint = options.endpoint;
  let credentials = options.credentials;
  if (options.config !== undefined && options.config !== null) {
    const provided = typeof options.config === 'function' ? await options.config() : options.config;
    if (provided === null || provided === undefined || provided === false) {
      throw new RuntimeTraceError('REMOTE_CONFIG_REQUIRED', 'Browser remote debugging is not active. Launch a browser with browser_launch and retry; ambient configuration is not used while a lazy config provider is configured.');
    }
    if (typeof provided !== 'object') {
      throw new RuntimeTraceError('REMOTE_CONFIG_REQUIRED', 'Invalid browser remote config provider result.');
    }
    endpoint ??= provided.endpoint;
    credentials ??= provided.credential ?? provided.credentials;
  }
  const endpointUrl = await resolveEndpoint(endpoint);
  const headers = await resolveAuthHeaders(credentials);
  return { endpointUrl, headers };
}

// ---------------------------------------------------------------------------
// Discovery (HTTP /json/list) with its own injectable 3s deadline
// ---------------------------------------------------------------------------

// F7: read the /json/list body with a hard byte bound BEFORE parsing. The
// content-length header is checked first (reject before reading), then the
// body itself is measured while reading; json() is only reached for synthetic
// responses that expose no text(), where the serialized result is checked as a
// best-effort backstop.
async function readDiscoveryBody(response) {
  const maxBytes = RUNTIME_TRACE_DISCOVERY_MAX_BODY_BYTES;
  const tooLarge = () => new RuntimeTraceError('DISCOVERY_FAILED', 'Target discovery response is too large.');
  const contentLength = Number(response.headers?.get?.('content-length') ?? NaN);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) throw tooLarge();
  if (typeof response.text === 'function') {
    const raw = await response.text();
    if (utf8ByteLength(raw) > maxBytes) throw tooLarge();
    try {
      return JSON.parse(raw);
    } catch {
      throw new RuntimeTraceError('DISCOVERY_FAILED', 'Target discovery returned invalid JSON.');
    }
  }
  // Synthetic fetch implementations may expose only json(); the bound is
  // enforced on the serialized result as a backstop.
  const body = await response.json();
  const serialized = JSON.stringify(body);
  if (typeof serialized === 'string' && utf8ByteLength(serialized) > maxBytes) throw tooLarge();
  return body;
}

export async function discoverTargets({
  endpoint,
  fetchImpl,
  credentials,
  deadlineMs = RUNTIME_TRACE_DEADLINES.discoveryMs,
  signal,
  timers,
  proofChecked = false,
} = {}) {
  const clock = resolveTimers(timers);
  if (!Number.isInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > RUNTIME_TRACE_DEADLINES.discoveryMs) {
    throw new RuntimeTraceError('DEADLINE_INVALID', `discovery deadline must be an integer between 1 and ${RUNTIME_TRACE_DEADLINES.discoveryMs} ms.`);
  }
  throwIfAborted(signal);
  const fetchFn = fetchImpl ?? globalThis.fetch?.bind(globalThis);
  if (typeof fetchFn !== 'function') {
    throw new RuntimeTraceError('DISCOVERY_FAILED', 'No fetch implementation is available for target discovery.');
  }
  const endpointUrl = await resolveEndpoint(endpoint);
  const headers = await resolveAuthHeaders(credentials);
  const controller = new AbortController();
  let timedOut = false;
  const timeoutError = new RuntimeTraceError('DISCOVERY_TIMEOUT', `Target discovery timed out after ${deadlineMs} ms.`);
  // F7: a settlement GATE races the whole operation (proof + fetch + body
  // read), so discovery settles at the deadline even when a fetch
  // implementation ignores the abort signal entirely.
  let rejectGate;
  const gate = new Promise((_, reject) => { rejectGate = reject; });
  const timer = clock.setTimeout(() => {
    timedOut = true;
    controller.abort(timeoutError);
    rejectGate(timeoutError);
  }, deadlineMs);
  const onCallerAbort = () => {
    const error = abortError();
    controller.abort(error);
    rejectGate(error);
  };
  signal?.addEventListener('abort', onCallerAbort);
  const operation = (async () => {
    // SEC-08 proof gate: the public broker proof is verified WITHOUT
    // credentials BEFORE any authenticated discovery request is made, so a
    // native-like endpoint never receives the credential and no socket is
    // opened against it.
    if (!proofChecked) {
      try {
        await assertCdpBrokerProof(endpointUrl, { fetchImpl: fetchFn, timeoutMs: deadlineMs, signal: controller.signal });
      } catch (error) {
        if (error === timeoutError || isAbortError(error) || isAbortError(controller.signal.reason)) throw error;
        const detail = sanitizeErrorText(error instanceof Error ? error.message : String(error), 300);
        throw new RuntimeTraceError('BROKER_PROOF_FAILED', sanitizeErrorText(`browser_trace requires the Hermes authenticating CDP broker at ${endpointUrl} (launch it with browser_launch). ${detail}`, 600));
      }
    }
    const response = await fetchFn(`${endpointUrl}/json/list`, {
      signal: controller.signal,
      headers,
    });
    if (!response.ok) {
      // PRIV-02: the endpoint can embed credentials or secret query parameters;
      // sanitize before the message reaches clients.
      throw new RuntimeTraceError('DISCOVERY_FAILED', sanitizeErrorText(`browser_trace requires the Hermes authenticating CDP broker at ${endpointUrl} (launch it with browser_launch). HTTP ${response.status}`, 600));
    }
    const targets = await readDiscoveryBody(response);
    return Array.isArray(targets) ? targets : [];
  })();
  // A late settlement after the gate won is ignored honestly and must never
  // surface as an unhandled rejection.
  operation.catch(() => {});
  try {
    return await Promise.race([operation, gate]);
  } catch (error) {
    if (timedOut) throw timeoutError;
    if (isAbortError(error) || isAbortError(controller.signal.reason)) throw abortError();
    if (error instanceof RuntimeTraceError) throw error;
    // PRIV-02: the endpoint and fetch failure text can embed credentials or
    // secret query parameters; sanitize before the message reaches clients.
    const detail = sanitizeErrorText(error instanceof Error ? error.message : String(error), 300);
    throw new RuntimeTraceError('DISCOVERY_FAILED', sanitizeErrorText(`browser_trace requires the Hermes authenticating CDP broker at ${endpointUrl} (launch it with browser_launch). ${detail}`, 600));
  } finally {
    clock.clearTimeout(timer);
    signal?.removeEventListener('abort', onCallerAbort);
  }
}

// ---------------------------------------------------------------------------
// CDP session: per-command deadlines, honest late/abort settlement, and
// exactly-once cleanup.
// ---------------------------------------------------------------------------

export function createCdpSession(socket, { deadlines, now, timers, target } = {}) {
  const clock = resolveTimers(timers);
  const config = resolveDeadlines(deadlines);
  let nextId = 0;
  const pending = new Map();
  const listeners = new Map();
  let closed = false;
  let socketCloseCalled = false;
  let socketClosed = false;

  function settleEntry(entry, fn, value) {
    if (entry.settled) return;
    entry.settled = true;
    clock.clearTimeout(entry.timer);
    entry.signal?.removeEventListener('abort', entry.onAbort);
    pending.delete(entry.id);
    fn(value);
  }

  function rejectAllPending(error) {
    for (const entry of [...pending.values()]) settleEntry(entry, entry.reject, error);
  }

  function removeSocketListeners() {
    socket.removeListener?.('message', onMessage);
    socket.removeListener?.('close', onSocketClose);
    socket.removeListener?.('error', onSocketError);
  }

  function onMessage(raw) {
    let message;
    try { message = JSON.parse(raw.toString()); } catch { return; }
    if (message.id !== undefined && pending.has(message.id)) {
      const entry = pending.get(message.id);
      if (message.error) {
        // PRIV-02: CDP error text is page-controlled; sanitize it.
        settleEntry(entry, entry.reject, new RuntimeTraceError('CDP_COMMAND_FAILED', sanitizeErrorText(`${message.error.message} (${message.error.code ?? 'CDP error'})`, 500)));
      } else {
        settleEntry(entry, entry.resolve, message.result ?? {});
      }
      return;
    }
    // Late/deferred responses for already-settled commands land here and are
    // ignored: the promise already settled exactly once.
    if (message.method) {
      for (const listener of listeners.get(message.method) ?? []) {
        try { listener(message.params ?? {}); } catch { /* listener errors never break the channel */ }
      }
    }
  }

  function onSocketClose() {
    if (closed) return;
    closed = true;
    socketClosed = true;
    rejectAllPending(new RuntimeTraceError('CDP_CLOSED', 'Page CDP connection closed.'));
    removeSocketListeners();
  }

  function onSocketError(error) {
    // ws emits 'error' before 'close'; settle pending honestly now and let the
    // close event (or close()) finish cleanup exactly once.
    const detail = sanitizeErrorText(error instanceof Error ? error.message : String(error), 300);
    rejectAllPending(new RuntimeTraceError('CDP_CLOSED', sanitizeErrorText(`Page CDP connection error: ${detail}`, 300)));
  }

  socket.on('message', onMessage);
  socket.on('close', onSocketClose);
  socket.on('error', onSocketError);

  function close() {
    if (closed) return;
    closed = true;
    rejectAllPending(new RuntimeTraceError('CDP_CLOSED', 'Page CDP connection closed.'));
    removeSocketListeners();
    if (!socketCloseCalled && !socketClosed) {
      socketCloseCalled = true;
      try { socket.close(); } catch { /* already gone */ }
    }
  }

  return {
    target: target ?? null,
    get closed() { return closed; },
    get pendingCount() { return pending.size; },
    send(method, params = {}, { deadlineMs, signal } = {}) {
      if (closed) return Promise.reject(new RuntimeTraceError('CDP_CLOSED', 'Page CDP connection closed.'));
      let deadline;
      try {
        deadline = resolveCommandDeadline(config, deadlineMs);
      } catch (error) {
        return Promise.reject(error);
      }
      if (signal?.aborted) return Promise.reject(abortError());
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        const entry = { id, resolve, reject, settled: false, timer: null, signal, onAbort: null };
        entry.onAbort = () => settleEntry(entry, reject, abortError());
        // F8: register the pending entry BEFORE arming the timer, so even a
        // synchronously-firing injected clock cannot leak a settled entry.
        pending.set(id, entry);
        signal?.addEventListener('abort', entry.onAbort);
        // F8: post-registration recheck — addEventListener does not replay an
        // abort that happened during registration, and no frame may be written
        // once the caller has aborted.
        if (signal?.aborted) {
          entry.onAbort();
          return;
        }
        entry.timer = clock.setTimeout(() => {
          // PRIV-02: the method name is caller-controlled; sanitize it.
          const label = sanitizeErrorText(String(method).slice(0, 120), 200);
          settleEntry(entry, reject, new RuntimeTraceError('CDP_COMMAND_TIMEOUT', `${label} timed out after ${deadline} ms.`));
        }, deadline);
        if (entry.settled) return; // an injected clock may have fired synchronously
        try {
          socket.send(JSON.stringify({ id, method, params }));
        } catch (error) {
          // PRIV-02: socket failure text can embed credentials or local paths.
          const detail = sanitizeErrorText(error instanceof Error ? error.message : String(error), 300);
          settleEntry(entry, reject, new RuntimeTraceError('CDP_COMMAND_FAILED', sanitizeErrorText(`CDP command failed: ${detail}`, 400)));
        }
      });
    },
    on(method, listener) {
      const set = listeners.get(method) ?? new Set();
      set.add(listener);
      listeners.set(method, set);
      return () => {
        set.delete(listener);
        if (set.size === 0) listeners.delete(method);
      };
    },
    close,
  };
}

// ---------------------------------------------------------------------------
// Connect (WebSocket open) with its own injectable 5s deadline
// ---------------------------------------------------------------------------

const defaultWebSocketFactory = (url, options = {}) => {
  const { protocols, ...rest } = options;
  return new WebSocket(url, protocols ?? [CDP_BROKER_PROTOCOL], rest);
};

export async function connectTarget(target, {
  webSocketFactory = defaultWebSocketFactory,
  credentials,
  endpoint,
  deadlineMs = RUNTIME_TRACE_DEADLINES.connectMs,
  signal,
  deadlines,
  now,
  timers,
} = {}) {
  const clock = resolveTimers(timers);
  // F6: the exported connect edge validates its own deadline against the
  // ratified 5s connect bound (lower-only) BEFORE any endpoint resolution or
  // socket dial, so it cannot be bypassed by direct callers.
  if (!Number.isInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > RUNTIME_TRACE_DEADLINES.connectMs) {
    throw new RuntimeTraceError('DEADLINE_INVALID', `connect deadline must be an integer between 1 and ${RUNTIME_TRACE_DEADLINES.connectMs} ms.`);
  }
  const url = target?.webSocketDebuggerUrl;
  if (typeof url !== 'string' || url.length === 0) {
    throw new RuntimeTraceTargetError('TARGET_NO_SOCKET', 'The page target exposes no WebSocket debugger URL.');
  }
  throwIfAborted(signal);
  // SEC-08: the page socket must belong to the SAME loopback broker origin as
  // the endpoint and to THIS target's exact stable id, so target A can never
  // dial target B's socket and credentials never go cross-origin.
  const endpointUrl = await resolveEndpoint(endpoint);
  let socketUrl;
  try {
    socketUrl = normalizePageSocketUrl(url, endpointUrl, target?.id);
  } catch (error) {
    throw new RuntimeTraceTargetError('TARGET_SOCKET_MISMATCH', sanitizeErrorText(error instanceof Error ? error.message : String(error), 300));
  }
  const headers = await resolveAuthHeaders(credentials);
  const socket = webSocketFactory(socketUrl, { headers, protocols: [CDP_BROKER_PROTOCOL] });
  let closeCalled = false;
  const closeSocket = () => {
    if (closeCalled) return;
    closeCalled = true;
    try { socket.close(); } catch { /* already gone */ }
  };
  await new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clock.clearTimeout(timer);
      socket.removeListener?.('open', onOpen);
      socket.removeListener?.('error', onError);
      socket.removeListener?.('close', onClose);
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };
    const onOpen = () => settle(resolve);
    const onError = (error) => {
      // PRIV-02: connect failure text can embed credentials; sanitize it.
      const detail = sanitizeErrorText(error instanceof Error ? error.message : String(error), 300);
      settle(reject, new RuntimeTraceError('CONNECT_FAILED', sanitizeErrorText(`Page CDP connect failed: ${detail}`, 400)));
      closeSocket();
    };
    const onClose = () => {
      settle(reject, new RuntimeTraceError('CONNECT_FAILED', 'Page CDP connection closed before it opened.'));
      closeSocket();
    };
    const onAbort = () => {
      settle(reject, abortError());
      closeSocket();
    };
    timer = clock.setTimeout(() => {
      settle(reject, new RuntimeTraceError('CONNECT_TIMEOUT', `Page CDP connect timed out after ${deadlineMs} ms.`));
      closeSocket();
    }, deadlineMs);
    socket.on('open', onOpen);
    socket.on('error', onError);
    socket.on('close', onClose);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort);
  });
  // Verify the NEGOTIATED subprotocol, not just the offered one: a native-like
  // or wrong broker that answers without hermes-cdp-v1 is closed and rejected.
  if (socket.protocol !== CDP_BROKER_PROTOCOL) {
    closeSocket();
    throw new RuntimeTraceError('CONNECT_FAILED', `Page CDP WebSocket subprotocol mismatch (expected ${CDP_BROKER_PROTOCOL}).`);
  }
  return createCdpSession(socket, { deadlines, now, timers: clock, target });
}

// ---------------------------------------------------------------------------
// Composed open: discover -> select by exact stable targetId -> connect.
// URL/title selection is removed; a missing targetId fails closed BEFORE any
// network access, and stale/ambiguous targets fail closed in selectPageTarget.
// ---------------------------------------------------------------------------

export async function openPageSession(options = {}) {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new RuntimeTraceTargetError('TARGET_ID_REQUIRED', 'openPageSession requires an options object with an exact stable targetId. URL/title target selection was removed; pass { targetId }.');
  }
  const {
    targetId,
    signal,
    fetchImpl,
    webSocketFactory,
    deadlines: deadlineOverrides,
    now,
    timers,
  } = options;
  const config = resolveDeadlines(deadlineOverrides);
  const clock = resolveTimers(timers);
  if (typeof targetId !== 'string' || targetId.length === 0) {
    throw new RuntimeTraceTargetError('TARGET_ID_REQUIRED', 'An exact stable targetId is required. URL/title target selection was removed because duplicate URLs and titles can select the wrong target.');
  }
  throwIfAborted(signal);
  // Resolve the lazy endpoint/credential config exactly ONCE per session open;
  // a null provider result fails closed before any network access.
  const { endpointUrl, headers } = await resolveSessionConfig(options);
  const targets = await discoverTargets({
    endpoint: endpointUrl,
    fetchImpl,
    credentials: headers,
    deadlineMs: config.discoveryMs,
    signal,
    timers: clock,
  });
  const target = selectPageTarget(targets, { targetId });
  return connectTarget(target, {
    webSocketFactory,
    endpoint: endpointUrl,
    credentials: headers,
    deadlineMs: config.connectMs,
    signal,
    deadlines: config,
    now,
    timers: clock,
  });
}

// ---------------------------------------------------------------------------
// SEC-12: isolated-world Runtime.evaluate for server-side sensitive evaluation
// (axe injection/run/cleanup). Every evaluation runs inside a Page-created
// isolated world via its contextId, so monkey-patched main-world page globals
// (for example a forged window.axe) cannot affect results. There is no
// main-world fallback: a missing contextId fails closed.
// ---------------------------------------------------------------------------

export async function createIsolatedWorldContext(session, {
  frameId = null,
  worldName = 'HermesBrowserSec12',
  signal,
  deadlineMs,
  deadlines,
} = {}) {
  const config = resolveDeadlines(deadlines);
  const deadline = resolveCommandDeadline(config, deadlineMs);
  let targetFrameId = frameId;
  if (typeof targetFrameId !== 'string' || targetFrameId.length === 0) {
    const tree = await session.send('Page.getFrameTree', {}, { signal, deadlineMs: deadline });
    targetFrameId = tree?.frameTree?.frame?.id;
    if (typeof targetFrameId !== 'string' || targetFrameId.length === 0) {
      throw new RuntimeTraceError('ISOLATED_WORLD_FAILED', 'The page exposed no main frame for isolated-world creation.');
    }
  }
  const world = await session.send('Page.createIsolatedWorld', {
    frameId: targetFrameId,
    worldName: String(worldName).slice(0, 120),
    grantUniveralAccess: false,
  }, { signal, deadlineMs: deadline });
  const contextId = world?.executionContextId;
  if (!Number.isInteger(contextId)) {
    throw new RuntimeTraceError('ISOLATED_WORLD_FAILED', 'Page.createIsolatedWorld returned no executionContextId.');
  }
  return { contextId, frameId: targetFrameId };
}

export async function evaluateInIsolatedWorld(session, contextId, expression, {
  awaitPromise = true,
  returnByValue = true,
  signal,
  deadlineMs,
  deadlines,
} = {}) {
  if (!Number.isInteger(contextId)) {
    throw new RuntimeTraceError('ISOLATED_WORLD_FAILED', 'An isolated-world contextId is required; sensitive evaluation never falls back to the page main world.');
  }
  const config = resolveDeadlines(deadlines);
  const deadline = resolveCommandDeadline(config, deadlineMs);
  const response = await session.send('Runtime.evaluate', {
    expression: String(expression),
    contextId,
    awaitPromise,
    returnByValue,
  }, { signal, deadlineMs: deadline });
  if (response?.exceptionDetails) {
    // PRIV-02: exception text is page-controlled; sanitize it.
    const detail = response.exceptionDetails?.exception?.description ?? response.exceptionDetails?.text ?? 'Page execution failed.';
    throw new RuntimeTraceError('ISOLATED_EVAL_FAILED', sanitizeErrorText(String(detail), 500));
  }
  return response?.result?.value;
}

/**
 * Composed isolated-world scope: create one named isolated world, run the
 * caller's inject/run steps inside it under a SINGLE shared deadline budget
 * (the ratified 60s axe deadline for axe), and best-effort evaluate a cleanup
 * expression inside the SAME world before returning. `run` receives
 * { contextId, frameId, remaining, signal, deadlines } where remaining() is the
 * ms left in the shared budget for each subsequent command.
 */
export async function withIsolatedWorld(session, run, {
  frameId = null,
  worldName = 'HermesBrowserSec12',
  cleanupExpression = null,
  signal,
  deadlineMs,
  deadlines,
  now,
} = {}) {
  const config = resolveDeadlines(deadlines);
  const timeNow = resolveNow(now);
  const budgetMs = resolveCommandDeadline(config, deadlineMs ?? config.commandMs);
  const deadlineAt = timeNow() + budgetMs;
  const remaining = () => Math.max(1, deadlineAt - timeNow());
  const { contextId, frameId: resolvedFrameId } = await createIsolatedWorldContext(session, {
    frameId,
    worldName,
    signal,
    deadlineMs: remaining(),
    deadlines: config,
  });
  try {
    return await run({ contextId, frameId: resolvedFrameId, remaining, signal, deadlines: config });
  } finally {
    if (typeof cleanupExpression === 'string' && cleanupExpression.length > 0) {
      try {
        await evaluateInIsolatedWorld(session, contextId, cleanupExpression, {
          awaitPromise: false,
          returnByValue: false,
          signal,
          deadlineMs: remaining(),
          deadlines: config,
        });
      } catch { /* best-effort cleanup; the session close finishes teardown */ }
    }
  }
}

// ---------------------------------------------------------------------------
// Tracer: per-tab CPU/trace sessions with a 15-minute TTL auto-stop, bounded
// capture (50000 events AND 64 MiB including the CPU profile), and exactly-once
// cleanup on stop, abort, failure, TTL expiry, and dispose.
// ---------------------------------------------------------------------------

export function createRuntimeTracer(options = {}) {
  const config = resolveDeadlines(options.deadlines);
  const bounds = resolveBounds(options.bounds);
  const ttlMs = resolveTtlMs(options.ttlMs);
  const now = resolveNow(options.now);
  const clock = resolveTimers(options.timers);
  const sessions = new Map();
  const retired = new Map();
  const RETIRED_LIMIT = 32;
  // F3: per-tab serialization. Every caller-driven operation (start/stop/
  // status/dispose) on one tab runs through this promise-chain lock so
  // concurrent starts can never orphan or overwrite a live session. Timer-
  // driven autoStop deliberately stays OUTSIDE the lock (it carries its own
  // exactly-once guards) so it can never deadlock a lock holder.
  const tabTails = new Map();

  function raceAbort(promise, signal) {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(abortError());
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        signal.removeEventListener('abort', onAbort);
        reject(abortError());
      };
      signal.addEventListener('abort', onAbort);
      promise.then(
        (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
        (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
      );
    });
  }

  async function withTabLock(tabId, signal, fn) {
    const previous = tabTails.get(tabId) ?? Promise.resolve();
    let release;
    const tail = new Promise((resolve) => { release = resolve; });
    tabTails.set(tabId, tail);
    let acquired = false;
    try {
      // A queued caller that is aborted settles honestly instead of waiting
      // uncancellably for its predecessor (F10).
      await raceAbort(previous, signal);
      acquired = true;
      return await fn();
    } finally {
      if (acquired) {
        release();
        if (tabTails.get(tabId) === tail) tabTails.delete(tabId);
      } else {
        // Aborted while queued: never jump the queue — this tail still
        // resolves only after the predecessor, so later callers stay
        // serialized, and the map entry is removed when it resolves.
        previous.then(() => {
          release();
          if (tabTails.get(tabId) === tail) tabTails.delete(tabId);
        });
      }
    }
  }

  function retire(tabId, session, reason) {
    retired.delete(tabId);
    retired.set(tabId, { reason, at: now(), mode: session.mode });
    while (retired.size > RETIRED_LIMIT) retired.delete(retired.keys().next().value);
  }

  function cleanupSession(tabId, session) {
    if (session.cleanedUp) return false;
    session.cleanedUp = true;
    if (session.ttlTimer !== null) {
      clock.clearTimeout(session.ttlTimer);
      session.ttlTimer = null;
    }
    // Wake anyone waiting for tracingComplete so no caller hangs; the wait also
    // carries its own deadline, so this is an honest wake-up, not a hang fix.
    for (const waiter of session.waiters.splice(0)) waiter.resolve();
    try { session.cdp?.close(); } catch { /* already closed */ }
    if (sessions.get(tabId) === session) sessions.delete(tabId);
    return true;
  }

  async function autoStop(tabId, session, reason, signal) {
    if (session.cleanedUp || session.autoStopped) return;
    session.autoStopped = true;
    try {
      const cdp = session.cdp;
      if (cdp && !cdp.closed) {
        if (session.mode === 'cpu') {
          await cdp.send('Profiler.stop', {}, { deadlineMs: config.commandMs, signal }).catch(() => {});
          await cdp.send('Profiler.disable', {}, { deadlineMs: config.commandMs, signal }).catch(() => {});
        } else {
          await cdp.send('Tracing.end', {}, { deadlineMs: config.traceStopMs, signal }).catch(() => {});
        }
      }
    } finally {
      if (cleanupSession(tabId, session)) retire(tabId, session, reason);
    }
  }

  function armTtl(tabId, session) {
    // F9: ONE time authority. The timer is armed for the REMAINING time until
    // the already-reported expiresAt, so the reported expires_at and the
    // actual auto-stop instant cannot diverge by start-phase latency.
    const remaining = Math.max(0, session.expiresAt - now());
    session.ttlTimer = clock.setTimeout(() => { void autoStop(tabId, session, 'ttl'); }, remaining);
    // Never hold the process open just because a trace session exists.
    if (typeof session.ttlTimer?.unref === 'function') session.ttlTimer.unref();
  }

  function waitForTracingComplete(session, deadlineAt, signal) {
    return new Promise((resolve, reject) => {
      if (session.complete) {
        resolve();
        return;
      }
      let settled = false;
      let timer = null;
      const settle = (fn, value) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clock.clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        fn(value);
      };
      const onAbort = () => settle(reject, abortError());
      const remaining = deadlineAt - now();
      if (remaining <= 0) {
        reject(new RuntimeTraceError('TRACE_STOP_TIMEOUT', `Tracing did not complete within ${config.traceStopMs} ms.`));
        return;
      }
      timer = clock.setTimeout(() => {
        settle(reject, new RuntimeTraceError('TRACE_STOP_TIMEOUT', `Tracing did not complete within ${config.traceStopMs} ms.`));
      }, remaining);
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort);
      session.waiters.push({ resolve: () => settle(resolve), reject: (error) => settle(reject, error) });
    });
  }

  async function start(args = {}) {
    const tabId = args?.tab_id;
    if (!Number.isInteger(tabId) || tabId < 1) throw new Error('browser_trace requires a tab_id.');
    // F3: serialize the whole start per tab so concurrent starts can never
    // orphan or overwrite a live session.
    return withTabLock(tabId, args?.signal, () => startLocked(args));
  }

  async function startLocked({ tab_id: tabId, tab, targetId, mode = 'cpu', sampling_interval_us: intervalUs, categories, signal, config: sessionConfig } = {}) {
    const existing = sessions.get(tabId);
    if (existing) {
      if (now() < existing.expiresAt) throw new Error('A trace is already active for this tab. Stop it before starting another.');
      await autoStop(tabId, existing, 'ttl', signal);
    }
    const traceMode = mode === 'trace' ? 'trace' : 'cpu';
    const startedAt = now();
    const session = {
      mode: traceMode,
      startedAt,
      expiresAt: startedAt + ttlMs,
      chunks: [],
      budget: new CaptureBudget(bounds),
      complete: false,
      waiters: [],
      cdp: null,
      categories: null,
      ttlTimer: null,
      cleanedUp: false,
      autoStopped: false,
    };
    sessions.set(tabId, session);
    try {
      session.cdp = await openPageSession({
        targetId: targetId ?? tab?.targetId ?? tab?.target_id ?? null,
        config: sessionConfig ?? options.config,
        endpoint: options.endpoint,
        fetchImpl: options.fetchImpl,
        credentials: options.credentials,
        webSocketFactory: options.webSocketFactory,
        deadlines: options.deadlines,
        now,
        timers: clock,
        signal,
      });
      const cdp = session.cdp;
      if (traceMode === 'cpu') {
        await cdp.send('Profiler.enable', {}, { signal });
        const interval = Math.min(1000000, Math.max(100, Math.round(Number(intervalUs ?? 1000))));
        await cdp.send('Profiler.setSamplingInterval', { interval }, { signal });
        await cdp.send('Profiler.start', {}, { signal });
      } else {
        session.categories = String(categories ?? 'devtools.timeline,v8.execute').slice(0, 500);
        cdp.on('Tracing.dataCollected', (params) => {
          for (const item of params.value ?? []) {
            const result = session.budget.tryAddEvent(item);
            if (result.accepted) session.chunks.push(item);
          }
        });
        cdp.on('Tracing.tracingComplete', () => {
          session.complete = true;
          for (const waiter of session.waiters.splice(0)) waiter.resolve();
        });
        await cdp.send('Tracing.start', { categories: session.categories, transferMode: 'ReportEvents' }, { signal });
      }
      armTtl(tabId, session);
      return {
        tab_id: tabId,
        active: true,
        mode: traceMode,
        started_at: session.startedAt,
        expires_at: session.expiresAt,
        ttl_ms: ttlMs,
      };
    } catch (error) {
      cleanupSession(tabId, session);
      throw error;
    }
  }

  async function stop(args = {}) {
    const tabId = args?.tab_id;
    if (!Number.isInteger(tabId) || tabId < 1) throw new Error('browser_trace requires a tab_id.');
    return withTabLock(tabId, args?.signal, () => stopLocked(args));
  }

  async function stopLocked({ tab_id: tabId, signal } = {}) {
    const session = sessions.get(tabId);
    if (!session) {
      const retiredInfo = retired.get(tabId);
      if (retiredInfo) {
        throw new RuntimeTraceError('TRACE_AUTO_STOPPED', `The trace for this tab was already auto-stopped (${retiredInfo.reason}). Start a new trace with browser_trace action start.`);
      }
      throw new Error('No active trace for this tab. Start one with browser_trace action start.');
    }
    if (now() >= session.expiresAt) {
      await autoStop(tabId, session, 'ttl', signal);
      throw new RuntimeTraceError('TRACE_AUTO_STOPPED', `The trace for this tab reached its ${ttlMs} ms TTL and was auto-stopped. Start a new trace with browser_trace action start.`);
    }
    throwIfAborted(signal);
    const durationMs = now() - session.startedAt;
    try {
      if (session.mode === 'cpu') {
        const { profile } = await session.cdp.send('Profiler.stop', {}, { signal, deadlineMs: config.commandMs });
        await session.cdp.send('Profiler.disable', {}, { signal, deadlineMs: config.commandMs }).catch(() => {});
        const profileBytes = byteLengthOf(profile ?? {});
        const capture = session.budget.tryAddCaptureBytes(profileBytes);
        if (!capture.accepted) {
          throw new RuntimeTraceError('CAPTURE_TOO_LARGE', `The CPU profile captures ${profileBytes} bytes, exceeding the ${bounds.maxCaptureBytes}-byte captured-data bound.`);
        }
        return {
          tab_id: tabId,
          mode: 'cpu',
          active: false,
          duration_ms: durationMs,
          capture: session.budget.snapshot(),
          ...summarizeCpuProfile(profile ?? {}),
        };
      }
      const stopDeadlineAt = now() + config.traceStopMs;
      const remaining = stopDeadlineAt - now();
      if (remaining <= 0) {
        throw new RuntimeTraceError('TRACE_STOP_TIMEOUT', `Tracing did not complete within ${config.traceStopMs} ms.`);
      }
      await session.cdp.send('Tracing.end', {}, { signal, deadlineMs: remaining });
      if (!session.complete) await waitForTracingComplete(session, stopDeadlineAt, signal);
      return {
        tab_id: tabId,
        mode: 'trace',
        active: false,
        duration_ms: durationMs,
        completed: session.complete,
        categories: session.categories,
        capture: session.budget.snapshot(),
        ...summarizeTraceEvents(session.chunks),
      };
    } finally {
      cleanupSession(tabId, session);
    }
  }

  async function status(args = {}) {
    const tabId = args?.tab_id;
    if (!Number.isInteger(tabId) || tabId < 1) throw new Error('browser_trace requires a tab_id.');
    return withTabLock(tabId, args?.signal, () => statusLocked(args));
  }

  async function statusLocked({ tab_id: tabId, signal } = {}) {
    // F10: status accepts a caller signal and never blocks uncancellably.
    throwIfAborted(signal);
    const session = sessions.get(tabId);
    if (!session) {
      const retiredInfo = retired.get(tabId);
      return {
        tab_id: tabId,
        active: false,
        ...(retiredInfo ? { auto_stopped: true, auto_stop_reason: retiredInfo.reason, auto_stopped_at: retiredInfo.at } : {}),
      };
    }
    if (now() >= session.expiresAt) {
      await autoStop(tabId, session, 'ttl', signal);
      // The auto-stop completed its exactly-once cleanup even on abort; now
      // settle the caller's abort honestly instead of blocking on it.
      throwIfAborted(signal);
      return { tab_id: tabId, active: false, auto_stopped: true, auto_stop_reason: 'ttl' };
    }
    return {
      tab_id: tabId,
      active: true,
      mode: session.mode,
      started_at: session.startedAt,
      expires_at: session.expiresAt,
      ttl_ms: ttlMs,
      events: session.mode === 'trace' ? session.chunks.length : undefined,
      captured_bytes: session.budget.byteCount,
      truncated: session.budget.truncated,
    };
  }

  function waitForMeasurement(durationMs, signal) {
    throwIfAborted(signal);
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const settle = (fn, value) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clock.clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        fn(value);
      };
      const onAbort = () => settle(reject, abortError());
      signal?.addEventListener('abort', onAbort);
      if (signal?.aborted) {
        onAbort();
        return;
      }
      timer = clock.setTimeout(() => settle(resolve), durationMs);
    });
  }

  async function measure(args = {}) {
    const tabId = args?.tab_id;
    if (!Number.isInteger(tabId) || tabId < 1) throw new Error('browser_trace requires a tab_id.');
    const durationMs = args?.durationMs ?? args?.duration_ms ?? 1000;
    if (!Number.isInteger(durationMs) || durationMs < 100 || durationMs > 10000) {
      throw new RangeError('durationMs must be an integer between 100 and 10000 ms.');
    }
    const mode = args?.mode === 'trace' ? 'trace' : 'cpu';
    const callerSignal = args?.signal ?? null;
    let startCompleted = false;
    let stopPromise = null;
    let abortCleanupPromise = null;
    const stopTracer = (signal = callerSignal) => {
      if (signal === null && callerSignal?.aborted) {
        abortCleanupPromise ??= Promise.resolve().then(() => stop({ tab_id: tabId, signal: null }));
        return abortCleanupPromise;
      }
      stopPromise ??= Promise.resolve().then(() => stop({ tab_id: tabId, signal }));
      return stopPromise;
    };
    try {
      await start({ ...args, tab_id: tabId, mode, signal: callerSignal });
      startCompleted = true;
      await waitForMeasurement(durationMs, callerSignal);
      return await stopTracer();
    } finally {
      // A contender whose start failed does not own the active session and must
      // never stop a concurrent winner. Once this call did start, cleanup is
      // memoized and an aborted caller gets a separate unaborted best-effort
      // stop while the original AbortError remains primary.
      if (startCompleted) {
        await stopTracer(callerSignal?.aborted ? null : callerSignal).catch(() => {});
      }
    }
  }

  async function dispose({ signal, reason = 'dispose' } = {}) {
    // F10: dispose accepts a caller signal, serializes per tab, and settles
    // promptly on abort. Sessions not yet reached honestly remain active and
    // TTL-bounded rather than blocking the caller uncancellably. `reason` is
    // recorded in the retired tombstone (the composition root passes its own
    // dispose reason, e.g. server_shutdown).
    for (const [tabId, session] of [...sessions.entries()]) {
      await withTabLock(tabId, signal, () => autoStop(tabId, session, reason, signal));
      throwIfAborted(signal);
    }
  }

  return { start, stop, status, measure, dispose };
}
