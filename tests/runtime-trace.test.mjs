import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RuntimeTraceError,
  connectTarget,
  createCdpSession,
  createIsolatedWorldContext,
  createRuntimeTracer,
  discoverTargets,
  evaluateInIsolatedWorld,
  openPageSession,
  summarizeCpuProfile,
  summarizeRuntimeCapture,
  summarizeTraceEvents,
  withIsolatedWorld,
} from '../src/runtime-trace.mjs';
import { RUNTIME_TRACE_DEADLINES, RUNTIME_TRACE_TTL_MS } from '../src/runtime-trace-deadlines-policy.mjs';
import {
  CDP_BROKER_HEADER,
  CDP_BROKER_PROOF_PATH,
  CDP_BROKER_PROTOCOL,
  CDP_BROKER_VERSION,
  cdpBrokerProofBody,
} from '../src/cdp-broker-protocol.mjs';
import { registerIsolation } from './test-isolation.mjs';

// REL-12 behavioral tests for runtime tracing primitives. Every HTTP/CDP
// socket is a fake, every clock/timer is injected, and every fixture is
// synthetic: no real Chrome, no real network, no real Hermes home.

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

function fakeClock(startAt = 1000) {
  let current = startAt;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => current,
    timers: {
      setTimeout(fn, ms = 0) {
        const id = nextId;
        nextId += 1;
        timers.set(id, { fn, at: current + Number(ms) });
        return id;
      },
      clearTimeout(id) {
        timers.delete(id);
      },
    },
    // Move time without firing timers (exercises lazy expiry checks).
    elapse(ms) {
      current += ms;
    },
    // Move time and fire due timers in deadline order.
    advance(ms) {
      const target = current + ms;
      for (;;) {
        let dueId = null;
        let due = null;
        for (const [id, entry] of timers) {
          if (entry.at <= target && (due === null || entry.at < due.at)) {
            dueId = id;
            due = entry;
          }
        }
        if (due === null) break;
        timers.delete(dueId);
        current = Math.max(current, due.at);
        due.fn();
      }
      current = target;
    },
    pending: () => timers.size,
  };
}

class FakeSocket {
  constructor(url, options = {}) {
    this.url = url;
    this.options = options;
    this.protocol = options.negotiatedProtocol ?? '';
    this.handlers = new Map();
    this.sent = [];
    this.closeCalls = 0;
    this.responder = null;
  }

  on(event, fn) {
    const set = this.handlers.get(event) ?? new Set();
    set.add(fn);
    this.handlers.set(event, set);
    return this;
  }

  once(event, fn) {
    const wrapper = (...args) => {
      this.removeListener(event, wrapper);
      fn(...args);
    };
    return this.on(event, wrapper);
  }

  removeListener(event, fn) {
    this.handlers.get(event)?.delete(fn);
    return this;
  }

  listenerCount(event) {
    return this.handlers.get(event)?.size ?? 0;
  }

  emit(event, ...args) {
    for (const fn of [...(this.handlers.get(event) ?? [])]) fn(...args);
  }

  send(payload) {
    const message = JSON.parse(payload);
    this.sent.push(message);
    this.responder?.(message, this);
  }

  close() {
    this.closeCalls += 1;
    this.emit('close');
  }

  open() {
    this.emit('open');
  }

  respond(id, result = {}) {
    this.emit('message', JSON.stringify({ id, result }));
  }

  respondError(id, message, code = -32000) {
    this.emit('message', JSON.stringify({ id, error: { message, code } }));
  }

  emitEvent(method, params = {}) {
    this.emit('message', JSON.stringify({ method, params }));
  }

  sentMethods() {
    return this.sent.map((message) => message.method);
  }
}

// Loopback broker origin shared by the endpoint and every page socket, so the
// same-origin and exact-pathname validation has a consistent fixture.
const BROKER_ORIGIN = 'http://127.0.0.1:9222';
const BROKER_WS_ORIGIN = 'ws://127.0.0.1:9222';

const TARGETS = [
  { id: 'TARGET-1', type: 'page', url: 'https://dup.test/', title: 'Dup', webSocketDebuggerUrl: `${BROKER_WS_ORIGIN}/devtools/page/TARGET-1` },
  { id: 'TARGET-2', type: 'page', url: 'https://dup.test/', title: 'Dup', webSocketDebuggerUrl: `${BROKER_WS_ORIGIN}/devtools/page/TARGET-2` },
];

function proofResponse() {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ [CDP_BROKER_HEADER]: CDP_BROKER_VERSION }),
    json: () => Promise.resolve(cdpBrokerProofBody()),
  };
}

function fakeFetch(targets, { status = 200, proof = true } = {}) {
  const calls = [];
  const fetchImpl = (url, options = {}) => {
    calls.push({ url, options });
    if (options.signal?.aborted) return Promise.reject(options.signal.reason);
    if (String(url).endsWith(CDP_BROKER_PROOF_PATH)) {
      return proof
        ? Promise.resolve(proofResponse())
        : Promise.resolve({ ok: false, status: 404, headers: new Headers(), json: () => Promise.resolve({}) });
    }
    return Promise.resolve({
      ok: status >= 200 && status < 300,
      status,
      json: () => Promise.resolve(targets),
    });
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

function hangingFetch() {
  const calls = [];
  const fetchImpl = (url, options = {}) => {
    calls.push({ url, options });
    // The public proof route answers immediately; only the authenticated
    // discovery hangs so the discovery deadline is what fires.
    if (String(url).endsWith(CDP_BROKER_PROOF_PATH)) return Promise.resolve(proofResponse());
    return new Promise((resolve, reject) => {
      const signal = options.signal;
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      signal?.addEventListener('abort', () => reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')));
    });
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

function defaultProfile() {
  return {
    nodes: [
      { id: 1, callFrame: { functionName: 'work', url: 'https://dup.test/app.js', lineNumber: 10 }, hitCount: 5 },
      { id: 2, callFrame: { functionName: 'work', url: 'https://dup.test/app.js', lineNumber: 10 }, hitCount: 3 },
      { id: 3, callFrame: { functionName: 'idle', url: '', lineNumber: 0 }, hitCount: 1 },
    ],
    samples: [1, 2, 3],
  };
}

function autoResponder(options = {}) {
  const profile = options.profile ?? defaultProfile();
  return (message, socket) => {
    if (options.hold?.includes(message.method)) return;
    queueMicrotask(() => {
      if (message.method === 'Profiler.stop') socket.respond(message.id, { profile });
      else if (message.method === 'Tracing.end') {
        socket.respond(message.id, {});
        if (options.completeOnEnd !== false) socket.emitEvent('Tracing.tracingComplete');
      } else socket.respond(message.id, {});
    });
  };
}

function makeHarness(overrides = {}) {
  const clock = fakeClock();
  const sockets = [];
  const fetchImpl = overrides.fetchImpl ?? fakeFetch(overrides.targets ?? TARGETS, { proof: overrides.proof ?? true });
  const webSocketFactory = overrides.webSocketFactory ?? ((url, options) => {
    const socket = new FakeSocket(url, { ...options, negotiatedProtocol: overrides.negotiatedProtocol ?? CDP_BROKER_PROTOCOL });
    sockets.push(socket);
    overrides.onSocket?.(socket);
    if (overrides.autoOpen !== false) queueMicrotask(() => socket.open());
    return socket;
  });
  const tracerOptions = {
    endpoint: `${BROKER_ORIGIN}/`,
    fetchImpl,
    webSocketFactory,
    credentials: { headers: { authorization: 'Bearer synthetic-token' } },
    now: clock.now,
    timers: clock.timers,
    ...(overrides.tracerOptions ?? {}),
  };
  return { clock, sockets, fetchImpl, tracerOptions };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

// ---------------------------------------------------------------------------
// Canonical summarizers
// ---------------------------------------------------------------------------

test('canonical trace/CPU summarizers are exported with stable shapes', (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-summarizers-' });
  const cpu = summarizeCpuProfile(defaultProfile());
  assert.equal(cpu.samples_count, 3);
  assert.equal(cpu.node_count, 3);
  assert.deepEqual(cpu.top_functions.map((entry) => [entry.function, entry.hits]), [['work', 8], ['idle', 1]]);
  assert.equal(cpu.top_functions[0].url, 'https://dup.test/app.js');

  const events = [{ name: 'B' }, { name: 'A' }, { name: 'B' }];
  const trace = summarizeTraceEvents(events);
  assert.equal(trace.event_count, 3);
  assert.deepEqual(trace.top_events[0], { name: 'B', count: 2 });

  assert.deepEqual(summarizeRuntimeCapture({ mode: 'cpu', profile: defaultProfile() }), cpu);
  assert.deepEqual(summarizeRuntimeCapture({ mode: 'trace', events }), trace);
});

test('summarizeCpuProfile redacts credentials and secret parameters in frame URLs', (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-summarizer-redact-' });
  const profile = {
    nodes: [{ id: 1, callFrame: { functionName: 'f', url: 'https://user:secret@example.test/app.js?token=abc123', lineNumber: 1 }, hitCount: 2 }],
    samples: [1],
  };
  const serialized = JSON.stringify(summarizeCpuProfile(profile));
  assert.ok(!serialized.includes('user:secret'), 'credentials must not leak');
  assert.ok(!serialized.includes('token=abc123'), 'secret query parameters must not leak');
});

// ---------------------------------------------------------------------------
// Discovery / connect: injectable factories and separate deadlines
// ---------------------------------------------------------------------------

test('openPageSession uses the injected endpoint, credentials, and WebSocket factory', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-factories-' });
  const h = makeHarness();
  const session = await openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions });
  // The public proof is fetched first WITHOUT credentials; discovery second.
  assert.equal(h.fetchImpl.calls.length, 2);
  assert.equal(h.fetchImpl.calls[0].url, `${BROKER_ORIGIN}${CDP_BROKER_PROOF_PATH}`);
  assert.equal(h.fetchImpl.calls[0].options.headers?.authorization, undefined, 'proof must not carry credentials');
  assert.equal(h.fetchImpl.calls[1].url, `${BROKER_ORIGIN}/json/list`, 'trailing slash is stripped');
  assert.equal(h.fetchImpl.calls[1].options.headers.authorization, 'Bearer synthetic-token');
  assert.equal(h.sockets.length, 1);
  assert.equal(h.sockets[0].url, `${BROKER_WS_ORIGIN}/devtools/page/TARGET-1`);
  assert.equal(h.sockets[0].options.headers.authorization, 'Bearer synthetic-token');
  assert.deepEqual(h.sockets[0].options.protocols, [CDP_BROKER_PROTOCOL], 'the required subprotocol is offered');
  assert.equal(h.sockets[0].protocol, CDP_BROKER_PROTOCOL);
  session.close();
});

test('endpoint and credential factories are honored', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-factory-functions-' });
  let endpointCalls = 0;
  let credentialCalls = 0;
  const h = makeHarness({
    tracerOptions: {
      endpoint: () => { endpointCalls += 1; return BROKER_ORIGIN; },
      credentials: () => { credentialCalls += 1; return { headers: { authorization: 'Bearer factory-token' } }; },
    },
  });
  const session = await openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions });
  assert.ok(endpointCalls >= 1, 'the endpoint factory is resolved');
  assert.ok(credentialCalls >= 1, 'the credential factory is resolved');
  assert.equal(h.fetchImpl.calls[1].url, `${BROKER_ORIGIN}/json/list`);
  assert.equal(h.fetchImpl.calls[1].options.headers.authorization, 'Bearer factory-token');
  assert.equal(h.sockets[0].options.headers.authorization, 'Bearer factory-token');
  session.close();
});

test('discovery fails honestly at the injected 3s deadline and creates no socket', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-discovery-timeout-' });
  const h = makeHarness({ fetchImpl: hangingFetch() });
  const pending = openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions });
  await flush();
  h.clock.advance(RUNTIME_TRACE_DEADLINES.discoveryMs - 1);
  let settled = false;
  pending.catch(() => { settled = true; });
  await flush();
  assert.equal(settled, false, 'still pending one ms before the deadline');
  h.clock.advance(1);
  await assert.rejects(pending, (error) => error.code === 'DISCOVERY_TIMEOUT');
  assert.equal(h.sockets.length, 0, 'no WebSocket is created when discovery times out');
  assert.equal(h.clock.pending(), 0, 'the discovery timer is cleaned up');
});

test('an injected lower discovery deadline is honored end-to-end', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-discovery-injected-' });
  const h = makeHarness({ fetchImpl: hangingFetch(), tracerOptions: { deadlines: { discoveryMs: 40 } } });
  const pending = openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions });
  await flush();
  h.clock.advance(40);
  await assert.rejects(pending, (error) => error.code === 'DISCOVERY_TIMEOUT');
});

test('discovery honors caller abort with an honest AbortError', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-discovery-abort-' });
  const h = makeHarness({ fetchImpl: hangingFetch() });
  const controller = new AbortController();
  const pending = openPageSession({ targetId: 'TARGET-1', signal: controller.signal, ...h.tracerOptions });
  await flush();
  controller.abort();
  await assert.rejects(pending, (error) => error.name === 'AbortError');
  assert.equal(h.clock.pending(), 0);
});

test('an already-aborted signal fails before any network access', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-preaborted-' });
  const h = makeHarness();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    openPageSession({ targetId: 'TARGET-1', signal: controller.signal, ...h.tracerOptions }),
    (error) => error.name === 'AbortError',
  );
  assert.equal(h.fetchImpl.calls.length, 0);
});

test('discovery failure text is sanitized (PRIV-02)', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-discovery-sanitize-' });
  const base = fakeFetch(TARGETS);
  const fetchImpl = (url, options = {}) => {
    if (String(url).endsWith(CDP_BROKER_PROOF_PATH)) return base(url, options);
    return Promise.reject(new Error('connect to https://user:pass@secret.test:9222/json/list?token=abc123 failed'));
  };
  fetchImpl.calls = base.calls;
  const h = makeHarness({ fetchImpl });
  await assert.rejects(openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions }), (error) => {
    assert.ok(!error.message.includes('user:pass'), 'credentials must not leak');
    assert.ok(!error.message.includes('token=abc123'), 'secret parameters must not leak');
    return true;
  });
});

test('connect fails honestly at the 5s deadline and closes the half-open socket exactly once', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-connect-timeout-' });
  const h = makeHarness({ autoOpen: false });
  const pending = openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions });
  await flush();
  assert.equal(h.sockets.length, 1);
  h.clock.advance(RUNTIME_TRACE_DEADLINES.connectMs);
  await assert.rejects(pending, (error) => error.code === 'CONNECT_TIMEOUT');
  assert.equal(h.sockets[0].closeCalls, 1, 'the half-open socket is closed exactly once');
  assert.equal(h.clock.pending(), 0);
});

test('connect honors caller abort and closes the socket exactly once', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-connect-abort-' });
  const h = makeHarness({ autoOpen: false });
  const controller = new AbortController();
  const pending = openPageSession({ targetId: 'TARGET-1', signal: controller.signal, ...h.tracerOptions });
  await flush();
  controller.abort();
  await assert.rejects(pending, (error) => error.name === 'AbortError');
  assert.equal(h.sockets[0].closeCalls, 1);
});

// ---------------------------------------------------------------------------
// Stable targetId selection (fail closed)
// ---------------------------------------------------------------------------

test('legacy positional (url, title) calls fail closed', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-legacy-' });
  await assert.rejects(
    openPageSession('https://dup.test/', 'Dup'),
    (error) => error.code === 'TARGET_ID_REQUIRED',
  );
});

test('a missing targetId fails closed before any network access', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-missing-target-' });
  const h = makeHarness();
  await assert.rejects(
    openPageSession({ ...h.tracerOptions }),
    (error) => error.code === 'TARGET_ID_REQUIRED',
  );
  assert.equal(h.fetchImpl.calls.length, 0, 'fail closed before discovery');
  assert.equal(h.sockets.length, 0);
});

test('stale and ambiguous targetIds fail closed', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-stale-ambiguous-' });
  const h = makeHarness();
  await assert.rejects(
    openPageSession({ targetId: 'TARGET-ZZZ', ...h.tracerOptions }),
    (error) => error.code === 'TARGET_STALE',
  );
  const h2 = makeHarness({ targets: [TARGETS[0], { ...TARGETS[0] }] });
  await assert.rejects(
    openPageSession({ targetId: 'TARGET-1', ...h2.tracerOptions }),
    (error) => error.code === 'TARGET_AMBIGUOUS',
  );
});

test('duplicate URL/title targets cannot select the wrong target', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-duplicate-url-' });
  const h = makeHarness();
  const session = await openPageSession({ targetId: 'TARGET-2', ...h.tracerOptions });
  assert.equal(h.sockets[0].url, `${BROKER_WS_ORIGIN}/devtools/page/TARGET-2`, 'the exact targetId wins over the first URL match');
  session.close();
});

// ---------------------------------------------------------------------------
// CDP session: per-command deadlines, late responses, abort, exactly-once
// ---------------------------------------------------------------------------

test('a command settles exactly once at the default 20s deadline; a late response is ignored', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-command-deadline-' });
  const h = makeHarness();
  const session = await openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions });
  const socket = h.sockets[0];
  let settlements = 0;
  const pending = session.send('Profiler.enable');
  pending.then(() => { settlements += 1; }, () => { settlements += 1; });
  const entry = socket.sent.find((message) => message.method === 'Profiler.enable');
  h.clock.advance(RUNTIME_TRACE_DEADLINES.commandMs);
  await assert.rejects(pending, (error) => error.code === 'CDP_COMMAND_TIMEOUT');
  assert.equal(settlements, 1);
  assert.equal(session.pendingCount, 0);
  socket.respond(entry.id, { late: true });
  await flush();
  assert.equal(settlements, 1, 'the late response cannot settle the promise again');
  session.close();
});

test('a per-command deadline may be raised up to the 60s max and no further', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-command-override-' });
  const h = makeHarness();
  const session = await openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions });
  let settled = false;
  const pending = session.send('Slow.command', {}, { deadlineMs: 60000 });
  pending.catch(() => { settled = true; });
  h.clock.advance(20000);
  await flush();
  assert.equal(settled, false, 'a 60s override outlives the 20s default');
  h.clock.advance(40000);
  await assert.rejects(pending, (error) => error.code === 'CDP_COMMAND_TIMEOUT');
  await assert.rejects(session.send('Bad.command', {}, { deadlineMs: 60001 }), (error) => error.code === 'DEADLINE_INVALID');
  await assert.rejects(session.send('Bad.command', {}, { deadlineMs: 0 }), (error) => error.code === 'DEADLINE_INVALID');
  session.close();
});

test('abort settles a command honestly and a late response is ignored', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-command-abort-' });
  const h = makeHarness();
  const session = await openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions });
  const socket = h.sockets[0];
  const controller = new AbortController();
  let settlements = 0;
  const pending = session.send('Abortable.command', {}, { signal: controller.signal });
  pending.then(() => { settlements += 1; }, () => { settlements += 1; });
  const entry = socket.sent.find((message) => message.method === 'Abortable.command');
  controller.abort();
  await assert.rejects(pending, (error) => error.name === 'AbortError');
  assert.equal(session.pendingCount, 0);
  socket.respond(entry.id, {});
  await flush();
  assert.equal(settlements, 1);
  session.close();
});

test('socket close rejects in-flight commands once and later sends fail fast', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-socket-close-' });
  const h = makeHarness();
  const session = await openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions });
  const socket = h.sockets[0];
  const pending = session.send('Never.answered');
  socket.emit('close');
  await assert.rejects(pending, (error) => error.code === 'CDP_CLOSED');
  const sentBefore = socket.sent.length;
  await assert.rejects(session.send('After.close'), (error) => error.code === 'CDP_CLOSED');
  assert.equal(socket.sent.length, sentBefore, 'no frame is written after close');
});

test('close is idempotent and removes socket listeners', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-close-idempotent-' });
  const h = makeHarness();
  const session = await openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions });
  const socket = h.sockets[0];
  const pending = session.send('Held.command');
  assert.ok(socket.listenerCount('message') > 0);
  session.close();
  await assert.rejects(pending, (error) => error.code === 'CDP_CLOSED');
  assert.equal(socket.listenerCount('message'), 0, 'message listener removed');
  assert.equal(socket.listenerCount('close'), 0, 'close listener removed');
  assert.equal(socket.closeCalls, 1);
  session.close();
  assert.equal(socket.closeCalls, 1, 'close() never closes the socket twice');
  assert.equal(session.closed, true);
});

test('a socket that closed itself is not closed again by session.close()', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-self-closed-' });
  const h = makeHarness();
  const session = await openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions });
  const socket = h.sockets[0];
  socket.emit('close');
  session.close();
  assert.equal(socket.closeCalls, 0, 'no redundant close on an already-closed socket');
});

test('CDP error responses are sanitized (PRIV-02)', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-cdp-error-sanitize-' });
  const h = makeHarness({
    onSocket: (socket) => {
      socket.responder = (message, self) => {
        queueMicrotask(() => self.respondError(message.id, 'failed for https://user:pass@secret.test/path?token=abc123'));
      };
    },
  });
  const session = await openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions });
  await assert.rejects(session.send('Secret.method'), (error) => {
    assert.ok(!error.message.includes('user:pass'));
    assert.ok(!error.message.includes('token=abc123'));
    return true;
  });
  session.close();
});

// ---------------------------------------------------------------------------
// Tracer: CPU mode
// ---------------------------------------------------------------------------

test('tracer start fails closed without a stable targetId and leaks nothing', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-start-no-target-' });
  const h = makeHarness();
  const tracer = createRuntimeTracer(h.tracerOptions);
  await assert.rejects(
    tracer.start({ tab_id: 1, tab: { url: 'https://dup.test/', title: 'Dup' }, mode: 'cpu' }),
    (error) => error.code === 'TARGET_ID_REQUIRED',
  );
  assert.equal(h.fetchImpl.calls.length, 0);
  assert.deepEqual(await tracer.status({ tab_id: 1 }), { tab_id: 1, active: false });
  assert.equal(h.clock.pending(), 0, 'no TTL timer is armed for a failed start');
});

test('cpu start/stop runs the bounded Profiler sequence and cleans up exactly once', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-cpu-lifecycle-' });
  const h = makeHarness({ onSocket: (socket) => { socket.responder = autoResponder(); } });
  const tracer = createRuntimeTracer(h.tracerOptions);
  const started = await tracer.start({ tab_id: 1, targetId: 'TARGET-1', mode: 'cpu' });
  assert.equal(started.active, true);
  assert.equal(started.mode, 'cpu');
  assert.equal(started.expires_at - started.started_at, RUNTIME_TRACE_TTL_MS);
  assert.equal(started.ttl_ms, RUNTIME_TRACE_TTL_MS);
  const socket = h.sockets[0];
  assert.deepEqual(socket.sentMethods(), ['Profiler.enable', 'Profiler.setSamplingInterval', 'Profiler.start']);
  assert.deepEqual(socket.sent[1].params, { interval: 1000 });
  const status = await tracer.status({ tab_id: 1 });
  assert.equal(status.active, true);
  assert.equal(status.mode, 'cpu');
  assert.equal(status.expires_at, started.expires_at);

  const stopped = await tracer.stop({ tab_id: 1 });
  assert.equal(stopped.mode, 'cpu');
  assert.equal(stopped.active, false);
  assert.equal(stopped.samples_count, 3);
  assert.equal(stopped.node_count, 3);
  assert.equal(stopped.top_functions[0].function, 'work');
  assert.equal(stopped.top_functions[0].hits, 8);
  assert.equal(stopped.capture.truncated, false);
  assert.ok(socket.sentMethods().includes('Profiler.stop'));
  assert.ok(socket.sentMethods().includes('Profiler.disable'));
  assert.equal(socket.closeCalls, 1, 'socket closed exactly once');
  assert.equal(h.clock.pending(), 0, 'TTL timer cleared on stop');
  assert.deepEqual(await tracer.status({ tab_id: 1 }), { tab_id: 1, active: false });
});

test('sampling interval is clamped to the ratified 100..1000000 range', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-sampling-clamp-' });
  const h = makeHarness({ onSocket: (socket) => { socket.responder = autoResponder(); } });
  const tracer = createRuntimeTracer(h.tracerOptions);
  await tracer.start({ tab_id: 1, targetId: 'TARGET-1', mode: 'cpu', sampling_interval_us: 50 });
  await tracer.start({ tab_id: 2, targetId: 'TARGET-2', mode: 'cpu', sampling_interval_us: 2000000 });
  assert.deepEqual(h.sockets[0].sent[1].params, { interval: 100 });
  assert.deepEqual(h.sockets[1].sent[1].params, { interval: 1000000 });
  await tracer.stop({ tab_id: 1 });
  await tracer.stop({ tab_id: 2 });
});

test('a duplicate start on an active tab is rejected', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-duplicate-start-' });
  const h = makeHarness({ onSocket: (socket) => { socket.responder = autoResponder(); } });
  const tracer = createRuntimeTracer(h.tracerOptions);
  await tracer.start({ tab_id: 1, targetId: 'TARGET-1', mode: 'cpu' });
  await assert.rejects(tracer.start({ tab_id: 1, targetId: 'TARGET-1', mode: 'cpu' }), /already active/);
  await tracer.stop({ tab_id: 1 });
});

test('stop without an active trace fails honestly', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-stop-missing-' });
  const h = makeHarness();
  const tracer = createRuntimeTracer(h.tracerOptions);
  await assert.rejects(tracer.stop({ tab_id: 1 }), /No active trace/);
});

test('a failed start cleans up exactly once and leaves no session or timer behind', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-start-failure-' });
  let failures = 1;
  const h = makeHarness({
    onSocket: (socket) => {
      socket.responder = (message, self) => {
        if (message.method === 'Profiler.enable' && failures > 0) {
          failures -= 1;
          queueMicrotask(() => self.respondError(message.id, 'profiler unavailable'));
          return;
        }
        queueMicrotask(() => self.respond(message.id, message.method === 'Profiler.stop' ? { profile: defaultProfile() } : {}));
      };
    },
  });
  const tracer = createRuntimeTracer(h.tracerOptions);
  await assert.rejects(tracer.start({ tab_id: 1, targetId: 'TARGET-1', mode: 'cpu' }), /profiler unavailable/);
  assert.equal(h.sockets[0].closeCalls, 1, 'the failed session socket is closed exactly once');
  assert.equal(h.clock.pending(), 0, 'no TTL timer leaks from a failed start');
  assert.deepEqual(await tracer.status({ tab_id: 1 }), { tab_id: 1, active: false });
  const restarted = await tracer.start({ tab_id: 1, targetId: 'TARGET-1', mode: 'cpu' });
  assert.equal(restarted.active, true, 'a fresh start works after the failure cleanup');
  await tracer.stop({ tab_id: 1 });
});

test('an injected command deadline bounds tracer start commands', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-start-deadline-' });
  const h = makeHarness({
    tracerOptions: { deadlines: { commandMs: 50 } },
    onSocket: (socket) => {
      socket.responder = (message, self) => {
        if (message.method === 'Profiler.enable') return;
        queueMicrotask(() => self.respond(message.id, {}));
      };
    },
  });
  const tracer = createRuntimeTracer(h.tracerOptions);
  const pending = tracer.start({ tab_id: 1, targetId: 'TARGET-1', mode: 'cpu' });
  await flush();
  h.clock.advance(50);
  await assert.rejects(pending, (error) => error.code === 'CDP_COMMAND_TIMEOUT');
  assert.equal(h.sockets[0].closeCalls, 1, 'failed start cleans up exactly once');
  assert.equal(h.clock.pending(), 0);
});

test('cpu stop enforces the captured-data byte bound at the exact boundary and limit + 1', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-cpu-byte-bound-' });
  const base = JSON.stringify({ nodes: [], samples: [], padding: '' }).length;
  const exactProfile = { nodes: [], samples: [], padding: 'x'.repeat(100 - base) };
  assert.equal(JSON.stringify(exactProfile).length, 100, 'fixture must be exactly 100 ASCII bytes');

  const h = makeHarness({
    tracerOptions: { bounds: { maxEvents: 50000, maxCaptureBytes: 100 } },
    onSocket: (socket) => { socket.responder = autoResponder({ profile: exactProfile }); },
  });
  const tracer = createRuntimeTracer(h.tracerOptions);
  await tracer.start({ tab_id: 1, targetId: 'TARGET-1', mode: 'cpu' });
  const stopped = await tracer.stop({ tab_id: 1 });
  assert.equal(stopped.capture.bytes, 100, 'exactly at the bound is accepted');
  assert.equal(stopped.capture.truncated, false);
  assert.equal(h.sockets[0].closeCalls, 1);

  const overProfile = { nodes: [], samples: [], padding: 'x'.repeat(101 - base) };
  assert.equal(JSON.stringify(overProfile).length, 101);
  const h2 = makeHarness({
    tracerOptions: { bounds: { maxEvents: 50000, maxCaptureBytes: 100 } },
    onSocket: (socket) => { socket.responder = autoResponder({ profile: overProfile }); },
  });
  const tracer2 = createRuntimeTracer(h2.tracerOptions);
  await tracer2.start({ tab_id: 1, targetId: 'TARGET-1', mode: 'cpu' });
  await assert.rejects(tracer2.stop({ tab_id: 1 }), (error) => error.code === 'CAPTURE_TOO_LARGE');
  assert.equal(h2.sockets[0].closeCalls, 1, 'cleanup happens exactly once even when the capture is rejected');
  assert.equal(h2.clock.pending(), 0);
  assert.deepEqual(await tracer2.status({ tab_id: 1 }), { tab_id: 1, active: false });
});

// ---------------------------------------------------------------------------
// Tracer: trace mode
// ---------------------------------------------------------------------------

test('trace start/stop captures events and summarizes them canonically', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-trace-lifecycle-' });
  const h = makeHarness({ onSocket: (socket) => { socket.responder = autoResponder(); } });
  const tracer = createRuntimeTracer(h.tracerOptions);
  const started = await tracer.start({ tab_id: 1, targetId: 'TARGET-1', mode: 'trace', categories: 'devtools.timeline' });
  assert.equal(started.mode, 'trace');
  const socket = h.sockets[0];
  assert.deepEqual(socket.sentMethods(), ['Tracing.start']);
  assert.equal(socket.sent[0].params.categories, 'devtools.timeline');
  assert.equal(socket.sent[0].params.transferMode, 'ReportEvents');
  socket.emitEvent('Tracing.dataCollected', { value: [{ name: 'RunTask' }, { name: 'RunTask' }, { name: 'FunctionCall' }] });
  const stopped = await tracer.stop({ tab_id: 1 });
  assert.equal(stopped.mode, 'trace');
  assert.equal(stopped.completed, true);
  assert.equal(stopped.event_count, 3);
  assert.deepEqual(stopped.top_events[0], { name: 'RunTask', count: 2 });
  assert.equal(stopped.categories, 'devtools.timeline');
  assert.equal(stopped.capture.events, 3);
  assert.equal(stopped.capture.truncated, false);
  assert.ok(socket.sentMethods().includes('Tracing.end'));
  assert.equal(socket.closeCalls, 1);
  assert.equal(h.clock.pending(), 0);
});

test('trace capture drops events beyond the exact event bound (boundary and limit + 1)', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-trace-event-bound-' });
  const h = makeHarness({
    tracerOptions: { bounds: { maxEvents: 3, maxCaptureBytes: 1024 * 1024 } },
    onSocket: (socket) => { socket.responder = autoResponder(); },
  });
  const tracer = createRuntimeTracer(h.tracerOptions);
  await tracer.start({ tab_id: 1, targetId: 'TARGET-1', mode: 'trace' });
  h.sockets[0].emitEvent('Tracing.dataCollected', { value: [{ name: 'A' }, { name: 'B' }, { name: 'C' }] });
  const atBoundary = await tracer.stop({ tab_id: 1 });
  assert.equal(atBoundary.event_count, 3);
  assert.equal(atBoundary.capture.dropped_events, 0);
  assert.equal(atBoundary.capture.truncated, false);

  await tracer.start({ tab_id: 1, targetId: 'TARGET-1', mode: 'trace' });
  h.sockets[1].emitEvent('Tracing.dataCollected', { value: [{ name: 'A' }, { name: 'B' }, { name: 'C' }, { name: 'D' }] });
  const over = await tracer.stop({ tab_id: 1 });
  assert.equal(over.event_count, 3, 'the 4th event (limit + 1) is dropped');
  assert.equal(over.capture.dropped_events, 1);
  assert.equal(over.capture.truncated, true);
});

test('trace capture enforces the byte bound at the exact boundary', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-trace-byte-bound-' });
  const exactEvent = { n: 'x'.repeat(92) };
  assert.equal(JSON.stringify(exactEvent).length, 100);
  const h = makeHarness({
    tracerOptions: { bounds: { maxEvents: 50000, maxCaptureBytes: 100 } },
    onSocket: (socket) => { socket.responder = autoResponder(); },
  });
  const tracer = createRuntimeTracer(h.tracerOptions);
  await tracer.start({ tab_id: 1, targetId: 'TARGET-1', mode: 'trace' });
  const socket = h.sockets[0];
  socket.emitEvent('Tracing.dataCollected', { value: [exactEvent] });
  socket.emitEvent('Tracing.dataCollected', { value: [{ n: 'y' }] });
  const stopped = await tracer.stop({ tab_id: 1 });
  assert.equal(stopped.event_count, 1, 'the over-budget event is dropped');
  assert.equal(stopped.capture.bytes, 100);
  assert.equal(stopped.capture.dropped_events, 1);
  assert.equal(stopped.capture.truncated, true);
});

test('trace stop settles honestly at the 45s deadline when tracingComplete never arrives', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-trace-stop-timeout-' });
  const h = makeHarness({ onSocket: (socket) => { socket.responder = autoResponder({ completeOnEnd: false }); } });
  const tracer = createRuntimeTracer(h.tracerOptions);
  await tracer.start({ tab_id: 1, targetId: 'TARGET-1', mode: 'trace' });
  const socket = h.sockets[0];
  socket.emitEvent('Tracing.dataCollected', { value: [{ name: 'A' }] });
  const pending = tracer.stop({ tab_id: 1 });
  await flush();
  h.clock.advance(RUNTIME_TRACE_DEADLINES.traceStopMs);
  await assert.rejects(pending, (error) => error.code === 'TRACE_STOP_TIMEOUT');
  assert.equal(socket.closeCalls, 1, 'cleanup exactly once');
  assert.equal(h.clock.pending(), 0);
  assert.deepEqual(await tracer.status({ tab_id: 1 }), { tab_id: 1, active: false });
  socket.emitEvent('Tracing.tracingComplete');
  await flush();
  assert.equal(socket.closeCalls, 1, 'a late tracingComplete cannot trigger a second cleanup');
});

test('trace stop rejects with AbortError on caller abort and cleans up once', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-trace-stop-abort-' });
  const h = makeHarness({ onSocket: (socket) => { socket.responder = autoResponder({ completeOnEnd: false }); } });
  const tracer = createRuntimeTracer(h.tracerOptions);
  await tracer.start({ tab_id: 1, targetId: 'TARGET-1', mode: 'trace' });
  const socket = h.sockets[0];
  const controller = new AbortController();
  const pending = tracer.stop({ tab_id: 1, signal: controller.signal });
  await flush();
  controller.abort();
  await assert.rejects(pending, (error) => error.name === 'AbortError');
  assert.equal(socket.closeCalls, 1);
  assert.equal(h.clock.pending(), 0);
});

// ---------------------------------------------------------------------------
// Tracer: 15-minute TTL auto-stop (idle and active) with injected clock
// ---------------------------------------------------------------------------

test('TTL auto-stop fires at 15 minutes for an idle session and retires it honestly', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-ttl-idle-' });
  const h = makeHarness({ onSocket: (socket) => { socket.responder = autoResponder(); } });
  const tracer = createRuntimeTracer(h.tracerOptions);
  await tracer.start({ tab_id: 1, targetId: 'TARGET-1', mode: 'cpu' });
  const socket = h.sockets[0];
  assert.equal(h.clock.pending(), 1, 'exactly one TTL timer is armed');
  h.clock.advance(RUNTIME_TRACE_TTL_MS - 1);
  await flush();
  assert.equal(socket.closeCalls, 0, 'not stopped one ms before the TTL');
  h.clock.advance(1);
  await flush();
  await flush();
  assert.ok(socket.sentMethods().includes('Profiler.stop'), 'auto-stop stops the profiler');
  assert.equal(socket.closeCalls, 1, 'auto-stop cleans up exactly once');
  assert.equal(h.clock.pending(), 0);
  const status = await tracer.status({ tab_id: 1 });
  assert.equal(status.active, false);
  assert.equal(status.auto_stopped, true);
  assert.equal(status.auto_stop_reason, 'ttl');
  await assert.rejects(tracer.stop({ tab_id: 1 }), (error) => error.code === 'TRACE_AUTO_STOPPED');
});

test('TTL lazy expiry via the injected clock auto-stops on status and stays exactly-once when the timer later fires', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-ttl-lazy-' });
  const h = makeHarness({ onSocket: (socket) => { socket.responder = autoResponder(); } });
  const tracer = createRuntimeTracer(h.tracerOptions);
  await tracer.start({ tab_id: 1, targetId: 'TARGET-1', mode: 'cpu' });
  const socket = h.sockets[0];
  h.clock.elapse(RUNTIME_TRACE_TTL_MS + 1);
  const status = await tracer.status({ tab_id: 1 });
  assert.equal(status.active, false);
  assert.equal(status.auto_stopped, true);
  assert.equal(status.auto_stop_reason, 'ttl');
  assert.equal(socket.closeCalls, 1);
  h.clock.advance(0);
  await flush();
  await flush();
  assert.equal(socket.closeCalls, 1, 'the queued TTL timer cannot clean up twice');
  assert.equal(h.clock.pending(), 0);
});

test('TTL auto-stop during an active stop settles both honestly and cleans up exactly once', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-ttl-active-' });
  let heldStops = 1;
  const h = makeHarness({
    onSocket: (socket) => {
      socket.responder = (message, self) => {
        if (message.method === 'Profiler.stop' && heldStops > 0) {
          heldStops -= 1;
          return;
        }
        queueMicrotask(() => self.respond(message.id, message.method === 'Profiler.stop' ? { profile: defaultProfile() } : {}));
      };
    },
  });
  const tracer = createRuntimeTracer(h.tracerOptions);
  await tracer.start({ tab_id: 1, targetId: 'TARGET-1', mode: 'cpu' });
  const socket = h.sockets[0];
  h.clock.elapse(RUNTIME_TRACE_TTL_MS - 10000);
  const stopPromise = tracer.stop({ tab_id: 1 });
  // Attach the rejection assertion immediately: the auto-stop cleanup rejects
  // the in-flight stop asynchronously, and a late handler would look like an
  // unhandled rejection to the test runner.
  const rejection = assert.rejects(stopPromise, (error) => error.code === 'CDP_CLOSED', 'the in-flight stop is rejected honestly by the auto-stop cleanup');
  await flush();
  assert.ok(socket.sentMethods().includes('Profiler.stop'), 'the explicit stop is in flight');
  h.clock.advance(10000);
  await flush();
  await flush();
  await rejection;
  assert.equal(socket.closeCalls, 1, 'exactly one cleanup across the stop/TTL race');
  assert.equal(h.clock.pending(), 0);
  const status = await tracer.status({ tab_id: 1 });
  assert.equal(status.active, false);
  assert.equal(status.auto_stopped, true);
});

test('start on an expired session auto-stops the old one and starts fresh', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-ttl-restart-' });
  const h = makeHarness({ onSocket: (socket) => { socket.responder = autoResponder(); } });
  const tracer = createRuntimeTracer(h.tracerOptions);
  await tracer.start({ tab_id: 1, targetId: 'TARGET-1', mode: 'cpu' });
  h.clock.elapse(RUNTIME_TRACE_TTL_MS + 1);
  const started = await tracer.start({ tab_id: 1, targetId: 'TARGET-1', mode: 'cpu' });
  assert.equal(started.active, true);
  assert.equal(h.sockets.length, 2);
  assert.equal(h.sockets[0].closeCalls, 1, 'the expired session was cleaned up exactly once');
  await tracer.stop({ tab_id: 1 });
  assert.equal(h.sockets[1].closeCalls, 1);
});

test('dispose auto-stops every active session exactly once', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-dispose-' });
  const h = makeHarness({ onSocket: (socket) => { socket.responder = autoResponder(); } });
  const tracer = createRuntimeTracer(h.tracerOptions);
  await tracer.start({ tab_id: 1, targetId: 'TARGET-1', mode: 'cpu' });
  await tracer.start({ tab_id: 2, targetId: 'TARGET-2', mode: 'cpu' });
  await tracer.dispose();
  await flush();
  assert.equal(h.sockets[0].closeCalls, 1);
  assert.equal(h.sockets[1].closeCalls, 1);
  assert.equal(h.clock.pending(), 0);
  const status = await tracer.status({ tab_id: 1 });
  assert.equal(status.active, false);
  assert.equal(status.auto_stopped, true);
  assert.equal(status.auto_stop_reason, 'dispose');
});

test('MAIN-01 tracer.measure composes start, bounded wait, and one canonical stop', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-measure-success-' });
  const h = makeHarness({ onSocket: (socket) => { socket.responder = autoResponder(); } });
  const tracer = createRuntimeTracer(h.tracerOptions);
  const pending = tracer.measure({ tab_id: 1, targetId: 'TARGET-1', mode: 'cpu', durationMs: 1000 });
  await flush();
  await flush();
  await flush();
  assert.equal(h.clock.pending(), 2, 'one measurement timer and one TTL timer are armed');
  h.clock.advance(1000);
  const result = await pending;
  assert.equal(result.active, false);
  assert.equal(result.mode, 'cpu');
  assert.equal(result.duration_ms, 1000);
  assert.equal(result.samples_count, 3);
  assert.equal(h.sockets[0].closeCalls, 1);
  assert.equal(h.sockets[0].sentMethods().filter((method) => method === 'Profiler.stop').length, 1);
  assert.equal(h.clock.pending(), 0);
});

test('MAIN-01 tracer.measure validates duration before any network access', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-measure-validation-' });
  const h = makeHarness();
  const tracer = createRuntimeTracer(h.tracerOptions);
  await assert.rejects(tracer.measure({ tab_id: 1, targetId: 'TARGET-1', durationMs: 99 }), /durationMs/);
  await assert.rejects(tracer.measure({ tab_id: 1, targetId: 'TARGET-1', durationMs: 10001 }), /durationMs/);
  assert.equal(h.fetchImpl.calls.length, 0);
  assert.equal(h.sockets.length, 0);
});

test('MAIN-01 tracer.measure abort cleans up once and preserves the primary AbortError', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-measure-abort-' });
  const h = makeHarness({ onSocket: (socket) => { socket.responder = autoResponder(); } });
  const tracer = createRuntimeTracer(h.tracerOptions);
  const controller = new AbortController();
  const pending = tracer.measure({ tab_id: 1, targetId: 'TARGET-1', mode: 'cpu', durationMs: 10000, signal: controller.signal });
  await flush();
  await flush();
  await flush();
  controller.abort();
  await assert.rejects(pending, (error) => error.name === 'AbortError');
  assert.equal(h.sockets[0].closeCalls, 1);
  assert.equal(h.sockets[0].sentMethods().filter((method) => method === 'Profiler.stop').length, 1);
  assert.equal(h.clock.pending(), 0);
  assert.deepEqual(await tracer.status({ tab_id: 1 }), { tab_id: 1, active: false });
});

test('MAIN-01 a concurrent measure that loses start cannot stop the winning session', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-measure-concurrent-' });
  const h = makeHarness({ onSocket: (socket) => { socket.responder = autoResponder(); } });
  const tracer = createRuntimeTracer(h.tracerOptions);
  const winner = tracer.measure({ tab_id: 1, targetId: 'TARGET-1', mode: 'cpu', durationMs: 1000 });
  await flush();
  await flush();
  await flush();
  await assert.rejects(
    tracer.measure({ tab_id: 1, targetId: 'TARGET-1', mode: 'cpu', durationMs: 100 }),
    /already active/,
  );
  assert.equal(h.sockets[0].closeCalls, 0, 'the failed contender must not clean up another call\'s session');
  assert.equal(h.sockets[0].sentMethods().includes('Profiler.stop'), false);
  h.clock.advance(1000);
  const result = await winner;
  assert.equal(result.active, false);
  assert.equal(h.sockets[0].closeCalls, 1);
  assert.equal(h.sockets[0].sentMethods().filter((method) => method === 'Profiler.stop').length, 1);
});

test('MAIN-01 tracer.measure reports TTL expiry honestly with exactly-once cleanup', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-measure-ttl-' });
  const h = makeHarness({
    tracerOptions: { ttlMs: 50 },
    onSocket: (socket) => { socket.responder = autoResponder(); },
  });
  const tracer = createRuntimeTracer(h.tracerOptions);
  const pending = tracer.measure({ tab_id: 1, targetId: 'TARGET-1', mode: 'cpu', durationMs: 100 });
  await flush();
  await flush();
  await flush();
  h.clock.advance(50);
  await flush();
  await flush();
  h.clock.advance(50);
  await assert.rejects(pending, (error) => error.code === 'TRACE_AUTO_STOPPED');
  assert.equal(h.sockets[0].closeCalls, 1);
  assert.equal(h.clock.pending(), 0);
});

test('MAIN-01 tracer.measure does not retry a failed stop', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-measure-stopfail-' });
  const h = makeHarness({
    tracerOptions: { deadlines: { commandMs: 50 } },
    onSocket: (socket) => {
      socket.responder = (message, self) => {
        if (message.method === 'Profiler.stop') return;
        queueMicrotask(() => self.respond(message.id, {}));
      };
    },
  });
  const tracer = createRuntimeTracer(h.tracerOptions);
  const pending = tracer.measure({ tab_id: 1, targetId: 'TARGET-1', mode: 'cpu', durationMs: 100 });
  await flush();
  await flush();
  await flush();
  h.clock.advance(100);
  await flush();
  h.clock.advance(50);
  await assert.rejects(pending, (error) => error.code === 'CDP_COMMAND_TIMEOUT');
  assert.equal(h.sockets[0].sentMethods().filter((method) => method === 'Profiler.stop').length, 1);
  assert.equal(h.sockets[0].closeCalls, 1);
  assert.equal(h.clock.pending(), 0);
});

test('RuntimeTraceError carries a stable name and code', (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-error-shape-' });
  const error = new RuntimeTraceError('CDP_CLOSED', 'Page CDP connection closed.');
  assert.equal(error.name, 'RuntimeTraceError');
  assert.equal(error.code, 'CDP_CLOSED');
  assert.ok(error instanceof Error);
});

// ---------------------------------------------------------------------------
// SEC-08 adversarial client requirements: proof gate, subprotocol, exact
// socket identity, no env/fixed fallback, per-call lazy config.
// ---------------------------------------------------------------------------

test('a missing endpoint fails closed and the ambient env is never read', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-no-endpoint-' });
  process.env.HERMES_BROWSER_REMOTE_DEBUG_URL = BROKER_ORIGIN;
  t.after(() => { delete process.env.HERMES_BROWSER_REMOTE_DEBUG_URL; });
  const h = makeHarness({ tracerOptions: { endpoint: undefined } });
  await assert.rejects(
    openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions }),
    (error) => error.code === 'ENDPOINT_REQUIRED',
  );
  assert.equal(h.fetchImpl.calls.length, 0, 'no network access without an explicit endpoint');
  assert.equal(h.sockets.length, 0);
});

test('a non-loopback endpoint is rejected before any network access', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-non-loopback-' });
  const h = makeHarness({ tracerOptions: { endpoint: 'http://example.test:9222' } });
  await assert.rejects(
    openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions }),
    (error) => error.code === 'ENDPOINT_INVALID' || error.code === 'ENDPOINT_REQUIRED',
  );
  assert.equal(h.fetchImpl.calls.length, 0);
});

test('a lazy config provider returning null fails closed without reading env', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-config-null-' });
  process.env.HERMES_BROWSER_REMOTE_DEBUG_URL = BROKER_ORIGIN;
  t.after(() => { delete process.env.HERMES_BROWSER_REMOTE_DEBUG_URL; });
  const h = makeHarness({ tracerOptions: { endpoint: undefined, credentials: undefined, config: () => null } });
  await assert.rejects(
    openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions }),
    (error) => error.code === 'REMOTE_CONFIG_REQUIRED' || error.code === 'ENDPOINT_REQUIRED',
  );
  assert.equal(h.fetchImpl.calls.length, 0, 'ambient env must not be read when the provider returns null');
});

test('a lazy config provider is resolved once per session open and never cached', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-config-per-call-' });
  let calls = 0;
  const h = makeHarness({
    tracerOptions: {
      endpoint: undefined,
      credentials: undefined,
      config: () => {
        calls += 1;
        return { endpoint: BROKER_ORIGIN, credential: 'ab'.repeat(32), tokenFile: null };
      },
    },
  });
  const first = await openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions });
  first.close();
  const second = await openPageSession({ targetId: 'TARGET-2', ...h.tracerOptions });
  second.close();
  assert.equal(calls, 2, 'each session open resolves the provider exactly once');
  // The string credential is turned into cdpAuthHeaders shape.
  const discovery = h.fetchImpl.calls.find((call) => String(call.url).endsWith('/json/list'));
  assert.equal(discovery.options.headers.authorization, `Bearer ${'ab'.repeat(32)}`);
  assert.equal(discovery.options.headers['x-hermes-cdp-credential'], 'ab'.repeat(32));
});

test('a native-like endpoint without the broker proof is rejected before credentials are sent', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-no-proof-' });
  const h = makeHarness({ proof: false });
  await assert.rejects(
    openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions }),
    (error) => error.code === 'BROKER_PROOF_FAILED',
  );
  assert.equal(h.fetchImpl.calls.length, 1, 'only the unauthenticated proof request was made');
  assert.equal(h.fetchImpl.calls[0].url, `${BROKER_ORIGIN}${CDP_BROKER_PROOF_PATH}`);
  assert.equal(h.fetchImpl.calls[0].options.headers?.authorization, undefined, 'no credential may be disclosed');
  assert.equal(h.sockets.length, 0, 'no WebSocket connection is attempted');
});

test('a page target socket for a DIFFERENT target id is rejected before connecting', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-wrong-target-socket-' });
  const wrongTargets = [
    { id: 'TARGET-1', type: 'page', url: 'https://dup.test/', title: 'Dup', webSocketDebuggerUrl: `${BROKER_WS_ORIGIN}/devtools/page/TARGET-2` },
  ];
  const h = makeHarness({ targets: wrongTargets });
  await assert.rejects(
    openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions }),
    (error) => error.code === 'TARGET_SOCKET_MISMATCH',
  );
  assert.equal(h.sockets.length, 0, 'target A must never dial target B socket');
});

test('a cross-origin page socket URL is rejected and the credential stays on the broker origin', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-cross-origin-socket-' });
  const foreignTargets = [
    { id: 'TARGET-1', type: 'page', url: 'https://dup.test/', title: 'Dup', webSocketDebuggerUrl: 'ws://127.0.0.1:9999/devtools/page/TARGET-1' },
  ];
  const h = makeHarness({ targets: foreignTargets });
  await assert.rejects(
    openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions }),
    (error) => error.code === 'TARGET_SOCKET_MISMATCH',
  );
  assert.equal(h.sockets.length, 0, 'a socket on another origin is never dialed');
});

test('a socket that negotiates the wrong or no subprotocol is closed and rejected', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-wrong-subprotocol-' });
  const wrong = makeHarness({ negotiatedProtocol: 'native-chrome-v0' });
  await assert.rejects(
    openPageSession({ targetId: 'TARGET-1', ...wrong.tracerOptions }),
    (error) => error.code === 'CONNECT_FAILED' && /subprotocol/i.test(error.message),
  );
  assert.equal(wrong.sockets[0].closeCalls, 1, 'the wrong-subprotocol socket is closed');

  const none = makeHarness({ negotiatedProtocol: '' });
  await assert.rejects(
    openPageSession({ targetId: 'TARGET-1', ...none.tracerOptions }),
    (error) => error.code === 'CONNECT_FAILED' && /subprotocol/i.test(error.message),
  );
  assert.equal(none.sockets[0].closeCalls, 1);
});

// ---------------------------------------------------------------------------
// SEC-12: isolated-world Runtime.evaluate for server-side sensitive evaluation
// ---------------------------------------------------------------------------

function isolatedResponder(options = {}) {
  // Models a page whose MAIN world is monkey-patched: any Runtime.evaluate
  // WITHOUT a contextId returns forged data; isolated-world calls (contextId
  // present) return the real data. Also records every evaluate call.
  const evaluateCalls = [];
  const responder = (message, socket) => {
    if (message.method === 'Page.getFrameTree') {
      queueMicrotask(() => socket.respond(message.id, { frameTree: { frame: { id: 'FRAME-MAIN' } } }));
      return;
    }
    if (message.method === 'Page.createIsolatedWorld') {
      queueMicrotask(() => socket.respond(message.id, { executionContextId: 77 }));
      return;
    }
    if (message.method === 'Runtime.evaluate') {
      evaluateCalls.push(message.params);
      queueMicrotask(() => {
        if (options.holdEvaluate) return;
        const isolated = Number.isInteger(message.params.contextId);
        socket.respond(message.id, {
          result: { value: isolated ? (options.isolatedValue ?? { real: true }) : { forged: true } },
        });
      });
      return;
    }
    queueMicrotask(() => socket.respond(message.id, {}));
  };
  responder.evaluateCalls = evaluateCalls;
  return responder;
}

test('SEC-12 createIsolatedWorldContext creates a named isolated world on the main frame', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-isolated-create-' });
  const responder = isolatedResponder();
  const h = makeHarness({ onSocket: (socket) => { socket.responder = responder; } });
  const session = await openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions });
  const world = await createIsolatedWorldContext(session, { worldName: 'HermesTestWorld' });
  assert.equal(world.contextId, 77);
  assert.equal(world.frameId, 'FRAME-MAIN');
  const create = h.sockets[0].sent.find((message) => message.method === 'Page.createIsolatedWorld');
  assert.equal(create.params.frameId, 'FRAME-MAIN');
  assert.equal(create.params.worldName, 'HermesTestWorld');
  assert.equal(create.params.grantUniveralAccess, false);
  session.close();
});

test('SEC-12 evaluateInIsolatedWorld always passes a contextId and never falls back to the main world', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-isolated-eval-' });
  const responder = isolatedResponder({ isolatedValue: { real: true } });
  const h = makeHarness({ onSocket: (socket) => { socket.responder = responder; } });
  const session = await openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions });
  const value = await evaluateInIsolatedWorld(session, 77, '1+1');
  assert.deepEqual(value, { real: true }, 'the isolated-world result is returned, not the forged main-world one');
  assert.ok(responder.evaluateCalls.length > 0);
  for (const call of responder.evaluateCalls) {
    assert.equal(call.contextId, 77, 'every evaluation carries the isolated-world contextId');
  }
  await assert.rejects(evaluateInIsolatedWorld(session, null, '1+1'), (error) => error.code === 'ISOLATED_WORLD_FAILED');
  session.close();
});

test('SEC-12 withIsolatedWorld runs inject/run/cleanup in ONE isolated world under the 60s axe budget', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-isolated-axe-' });
  const responder = isolatedResponder({ isolatedValue: { violations: [] } });
  const h = makeHarness({ onSocket: (socket) => { socket.responder = responder; } });
  const session = await openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions });
  const value = await withIsolatedWorld(session, async ({ contextId, remaining, deadlines }) => {
    await evaluateInIsolatedWorld(session, contextId, '/* axe source */', { awaitPromise: false, returnByValue: false, deadlineMs: remaining(), deadlines });
    return evaluateInIsolatedWorld(session, contextId, 'axe.run(document)', { awaitPromise: true, returnByValue: true, deadlineMs: remaining(), deadlines });
  }, {
    worldName: 'HermesAxeTest',
    cleanupExpression: 'try { delete window.axe; } catch (e) {}',
    deadlineMs: RUNTIME_TRACE_DEADLINES.axeMs,
    now: h.clock.now,
    deadlines: h.tracerOptions.deadlines,
  });
  assert.deepEqual(value, { violations: [] });
  const evaluates = responder.evaluateCalls;
  assert.equal(evaluates.length, 3, 'inject + run + cleanup');
  for (const call of evaluates) {
    assert.equal(call.contextId, 77, 'inject, run, and cleanup all share the isolated world');
  }
  assert.equal(evaluates[2].expression.includes('delete window.axe'), true, 'cleanup runs in the same isolated world');
  session.close();
});

test('SEC-12 the axe budget bounds a hanging isolated evaluation at the ratified 60s', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-isolated-deadline-' });
  const responder = isolatedResponder({ holdEvaluate: true });
  const h = makeHarness({ onSocket: (socket) => { socket.responder = responder; } });
  const session = await openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions });
  const pending = withIsolatedWorld(session, async ({ contextId, remaining, deadlines }) => {
    await evaluateInIsolatedWorld(session, contextId, '/* inject */', { awaitPromise: false, returnByValue: false, deadlineMs: remaining(), deadlines });
    return evaluateInIsolatedWorld(session, contextId, 'axe.run(document)', { awaitPromise: true, returnByValue: true, deadlineMs: remaining(), deadlines });
  }, { deadlineMs: RUNTIME_TRACE_DEADLINES.axeMs, now: h.clock.now });
  await flush();
  h.clock.advance(RUNTIME_TRACE_DEADLINES.axeMs - 1);
  let settled = false;
  pending.catch(() => { settled = true; });
  await flush();
  assert.equal(settled, false, 'still pending one ms before the axe deadline');
  h.clock.advance(1);
  await assert.rejects(pending, (error) => error.code === 'CDP_COMMAND_TIMEOUT');
  session.close();
});

test('SEC-12 caller abort rejects an isolated evaluation honestly', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-isolated-abort-' });
  const responder = isolatedResponder({ holdEvaluate: true });
  const h = makeHarness({ onSocket: (socket) => { socket.responder = responder; } });
  const session = await openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions });
  const controller = new AbortController();
  const pending = withIsolatedWorld(session, async ({ contextId, remaining, deadlines, signal }) => (
    evaluateInIsolatedWorld(session, contextId, 'axe.run(document)', { deadlineMs: remaining(), deadlines, signal })
  ), { deadlineMs: RUNTIME_TRACE_DEADLINES.axeMs, now: h.clock.now, signal: controller.signal });
  await flush();
  controller.abort();
  await assert.rejects(pending, (error) => error.name === 'AbortError');
  session.close();
});

test('composition: openPageSession composes with the real createCdpBroker page socket (proof + subprotocol + exact target path)', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-composition-' });
  const { EventEmitter } = await import('node:events');
  const { createCdpBroker } = await import('../src/cdp-broker.mjs');
  const CREDENTIAL = 'ab'.repeat(32);
  class Upstream extends EventEmitter {
    send(raw) {
      const message = typeof raw === 'string' ? JSON.parse(raw) : raw;
      queueMicrotask(() => {
        let result = {};
        if (message.method === 'Browser.getVersion') result = { product: 'SyntheticChrome' };
        else if (message.method === 'Target.getTargets') {
          result = { targetInfos: [{ targetId: 'stable-target-1', type: 'page', title: 'Synthetic', url: 'https://example.test/', attached: false }] };
        } else if (message.method === 'Target.attachToTarget') {
          result = { sessionId: `session-${message.params?.targetId}` };
        } else if (message.method === 'Runtime.evaluate') {
          result = { result: { type: 'number', value: 42 } };
        }
        this.emit('message', JSON.stringify({ id: message.id, ...(message.sessionId ? { sessionId: message.sessionId } : {}), result }));
      });
    }
    close() {}
  }
  const broker = await createCdpBroker({ transport: new Upstream(), credential: CREDENTIAL });
  t.after(() => broker.close());
  // Real fetch + real WebSocket against the loopback broker; string credential
  // is turned into cdpAuthHeaders by the client.
  const session = await openPageSession({ targetId: 'stable-target-1', endpoint: broker.endpoint, credentials: CREDENTIAL });
  const response = await session.send('Runtime.evaluate', { expression: '1+1', returnByValue: true });
  assert.equal(response?.result?.value, 42, 'the page session round-trips through the real broker');
  session.close();

  // A wrong target id fails closed before any socket is dialed.
  await assert.rejects(
    openPageSession({ targetId: 'stable-target-OTHER', endpoint: broker.endpoint, credentials: CREDENTIAL }),
    (error) => error.code === 'TARGET_STALE',
  );
});

// ---------------------------------------------------------------------------
// F3: concurrent start must serialize per tab and never orphan/overwrite
// ---------------------------------------------------------------------------

test('F3: concurrent starts on an expired tab serialize per tab and never orphan or overwrite live sessions', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-f3-expired-race-' });
  const h = makeHarness({ onSocket: (socket) => { socket.responder = autoResponder(); } });
  const tracer = createRuntimeTracer(h.tracerOptions);
  await tracer.start({ tab_id: 1, targetId: 'TARGET-1', mode: 'cpu' });
  h.clock.elapse(RUNTIME_TRACE_TTL_MS + 1);
  const results = await Promise.allSettled([
    tracer.start({ tab_id: 1, targetId: 'TARGET-1', mode: 'cpu' }),
    tracer.start({ tab_id: 1, targetId: 'TARGET-1', mode: 'cpu' }),
  ]);
  const fulfilled = results.filter((r) => r.status === 'fulfilled');
  const rejected = results.filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 1, 'exactly one concurrent start wins on an expired tab');
  assert.equal(rejected.length, 1, 'the loser fails closed instead of overwriting the winner');
  assert.match(rejected[0].reason.message, /already active/);
  assert.equal(h.sockets.length, 2, 'only the winner dialed a new socket (no orphan session)');
  assert.equal(h.sockets[0].closeCalls, 1, 'the expired session was cleaned exactly once');
  const status = await tracer.status({ tab_id: 1 });
  assert.equal(status.active, true);
  await tracer.stop({ tab_id: 1 });
  assert.equal(h.sockets[1].closeCalls, 1, 'the winning session stops cleanly');
  assert.equal(h.clock.pending(), 0, 'no orphaned TTL timer remains');
});

test('F3: a failed start releases the per-tab lock so a queued concurrent start proceeds', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-f3-lock-release-' });
  let failures = 1;
  const h = makeHarness({
    onSocket: (socket) => {
      socket.responder = (message, self) => {
        if (message.method === 'Profiler.enable' && failures > 0) {
          failures -= 1;
          queueMicrotask(() => self.respondError(message.id, 'profiler unavailable'));
          return;
        }
        queueMicrotask(() => self.respond(message.id, message.method === 'Profiler.stop' ? { profile: defaultProfile() } : {}));
      };
    },
  });
  const tracer = createRuntimeTracer(h.tracerOptions);
  const results = await Promise.allSettled([
    tracer.start({ tab_id: 1, targetId: 'TARGET-1', mode: 'cpu' }),
    tracer.start({ tab_id: 1, targetId: 'TARGET-1', mode: 'cpu' }),
  ]);
  assert.equal(results[0].status, 'rejected', 'the first start fails');
  assert.match(results[0].reason.message, /profiler unavailable/);
  assert.equal(results[1].status, 'fulfilled', 'the queued start proceeds after the failure released the lock');
  assert.equal(h.sockets.length, 2);
  await tracer.stop({ tab_id: 1 });
});

// ---------------------------------------------------------------------------
// F6: exported edges cannot bypass ratified upper bounds
// ---------------------------------------------------------------------------

test('F6: connectTarget rejects an over-ratified connect deadline before dialing', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-f6-connect-deadline-' });
  const h = makeHarness();
  for (const bad of [5001, 60000, 0, -1, 1.5, '5000']) {
    await assert.rejects(
      connectTarget(TARGETS[0], {
        endpoint: BROKER_ORIGIN,
        webSocketFactory: h.tracerOptions.webSocketFactory,
        deadlineMs: bad,
        now: h.clock.now,
        timers: h.clock.timers,
      }),
      (error) => error.code === 'DEADLINE_INVALID',
      `expected DEADLINE_INVALID for connect deadlineMs=${String(bad)}`,
    );
  }
  assert.equal(h.sockets.length, 0, 'an invalid connect deadline is rejected before any socket is dialed');
});

test('F6: connectTarget honors a lowered connect deadline end-to-end', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-f6-connect-lowered-' });
  const h = makeHarness({ autoOpen: false });
  const pending = connectTarget(TARGETS[0], {
    endpoint: BROKER_ORIGIN,
    webSocketFactory: h.tracerOptions.webSocketFactory,
    deadlineMs: 50,
    now: h.clock.now,
    timers: h.clock.timers,
  });
  await flush();
  h.clock.advance(50);
  await assert.rejects(pending, (error) => error.code === 'CONNECT_TIMEOUT');
  assert.equal(h.sockets[0].closeCalls, 1);
});

test('F6: discoverTargets rejects an over-ratified discovery deadline before any fetch', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-f6-discovery-deadline-' });
  const h = makeHarness();
  await assert.rejects(
    discoverTargets({ endpoint: BROKER_ORIGIN, fetchImpl: h.fetchImpl, deadlineMs: 3001, timers: h.clock.timers }),
    (error) => error.code === 'DEADLINE_INVALID',
  );
  assert.equal(h.fetchImpl.calls.length, 0);
});

// ---------------------------------------------------------------------------
// F7: discovery settles at 3s even with a signal-ignoring fetch, and the
// /json/list body is bounded before json()
// ---------------------------------------------------------------------------

test('F7: discovery settles at the 3s deadline even when the /json/list fetch ignores the abort signal', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-f7-signal-ignoring-list-' });
  const h = makeHarness();
  const baseFetch = h.fetchImpl;
  let resolveListLate;
  h.tracerOptions.fetchImpl = (url, options) => {
    if (String(url).endsWith(CDP_BROKER_PROOF_PATH)) return baseFetch(url, options);
    return new Promise((resolve) => {
      resolveListLate = () => resolve({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: () => Promise.resolve(JSON.stringify(TARGETS)),
        json: () => Promise.resolve(TARGETS),
      });
    });
  };
  const pending = openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions });
  await flush();
  h.clock.advance(RUNTIME_TRACE_DEADLINES.discoveryMs);
  const outcome = await Promise.race([
    pending.then(() => 'resolved', (error) => error.code),
    flush().then(() => 'still-pending'),
  ]);
  assert.equal(outcome, 'DISCOVERY_TIMEOUT', 'the deadline gate settles the call without relying on the fetch honoring the signal');
  assert.equal(h.sockets.length, 0);
  resolveListLate();
  await flush();
  await flush();
  assert.equal(h.sockets.length, 0, 'a late fetch settlement after the gate won is ignored honestly');
});

test('F7: the discovery gate also bounds a signal-ignoring broker proof fetch', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-f7-signal-ignoring-proof-' });
  const h = makeHarness();
  const baseFetch = h.fetchImpl;
  let rejectProofLate;
  h.tracerOptions.fetchImpl = (url, options) => {
    if (String(url).endsWith(CDP_BROKER_PROOF_PATH)) {
      return new Promise((resolve, reject) => { rejectProofLate = () => reject(new Error('late proof failure')); });
    }
    return baseFetch(url, options);
  };
  const pending = openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions });
  await flush();
  h.clock.advance(RUNTIME_TRACE_DEADLINES.discoveryMs);
  const outcome = await Promise.race([
    pending.then(() => 'resolved', (error) => error.code),
    flush().then(() => 'still-pending'),
  ]);
  assert.equal(outcome, 'DISCOVERY_TIMEOUT', 'the gate covers the proof phase too');
  rejectProofLate();
  await flush();
  await flush();
});

test('F7: an over-bound /json/list content-length is rejected before the body is read or parsed', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-f7-content-length-' });
  const { RUNTIME_TRACE_DISCOVERY_MAX_BODY_BYTES } = await import('../src/runtime-trace-bounds-policy.mjs');
  const h = makeHarness();
  const baseFetch = h.fetchImpl;
  let textCalled = false;
  let jsonCalled = false;
  h.tracerOptions.fetchImpl = (url, options) => {
    if (String(url).endsWith(CDP_BROKER_PROOF_PATH)) return baseFetch(url, options);
    return Promise.resolve({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': String(RUNTIME_TRACE_DISCOVERY_MAX_BODY_BYTES + 1) }),
      text: () => { textCalled = true; return Promise.resolve('x'.repeat(RUNTIME_TRACE_DISCOVERY_MAX_BODY_BYTES + 1)); },
      json: () => { jsonCalled = true; return Promise.resolve(TARGETS); },
    });
  };
  await assert.rejects(
    openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions }),
    (error) => error.code === 'DISCOVERY_FAILED' && /too large/i.test(error.message),
  );
  assert.equal(textCalled, false, 'the content-length pre-check rejects before reading the body');
  assert.equal(jsonCalled, false, 'json() is never reached');
});

test('F7: an over-bound /json/list body without content-length is rejected while reading, before parse', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-f7-body-bound-' });
  const { RUNTIME_TRACE_DISCOVERY_MAX_BODY_BYTES } = await import('../src/runtime-trace-bounds-policy.mjs');
  const h = makeHarness();
  const baseFetch = h.fetchImpl;
  let jsonCalled = false;
  h.tracerOptions.fetchImpl = (url, options) => {
    if (String(url).endsWith(CDP_BROKER_PROOF_PATH)) return baseFetch(url, options);
    return Promise.resolve({
      ok: true,
      status: 200,
      headers: new Headers(),
      text: () => Promise.resolve('x'.repeat(RUNTIME_TRACE_DISCOVERY_MAX_BODY_BYTES + 1)),
      json: () => { jsonCalled = true; return Promise.resolve(TARGETS); },
    });
  };
  await assert.rejects(
    openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions }),
    (error) => error.code === 'DISCOVERY_FAILED' && /too large/i.test(error.message),
  );
  assert.equal(jsonCalled, false, 'the bound is enforced before json() parses the body');
});

test('F7: a /json/list body at the exact byte bound is accepted and bound+1 is rejected', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-f7-exact-bound-' });
  const { RUNTIME_TRACE_DISCOVERY_MAX_BODY_BYTES } = await import('../src/runtime-trace-bounds-policy.mjs');
  assert.equal(typeof RUNTIME_TRACE_DISCOVERY_MAX_BODY_BYTES, 'number');
  const padTarget = (k) => [{
    id: 'TARGET-1',
    type: 'page',
    url: 'https://dup.test/',
    title: 'Dup',
    webSocketDebuggerUrl: `${BROKER_WS_ORIGIN}/devtools/page/TARGET-1`,
    pad: 'x'.repeat(k),
  }];
  const baseLen = JSON.stringify(padTarget(0)).length;
  const exactBody = JSON.stringify(padTarget(RUNTIME_TRACE_DISCOVERY_MAX_BODY_BYTES - baseLen));
  assert.equal(exactBody.length, RUNTIME_TRACE_DISCOVERY_MAX_BODY_BYTES, 'fixture must be exactly at the bound');

  const h = makeHarness();
  const baseFetch = h.fetchImpl;
  h.tracerOptions.fetchImpl = (url, options) => (String(url).endsWith(CDP_BROKER_PROOF_PATH)
    ? baseFetch(url, options)
    : Promise.resolve({ ok: true, status: 200, headers: new Headers(), text: () => Promise.resolve(exactBody) }));
  const session = await openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions });
  session.close();

  const overBody = JSON.stringify(padTarget(RUNTIME_TRACE_DISCOVERY_MAX_BODY_BYTES - baseLen + 1));
  assert.equal(overBody.length, RUNTIME_TRACE_DISCOVERY_MAX_BODY_BYTES + 1);
  const h2 = makeHarness();
  const baseFetch2 = h2.fetchImpl;
  h2.tracerOptions.fetchImpl = (url, options) => (String(url).endsWith(CDP_BROKER_PROOF_PATH)
    ? baseFetch2(url, options)
    : Promise.resolve({ ok: true, status: 200, headers: new Headers(), text: () => Promise.resolve(overBody) }));
  await assert.rejects(
    openPageSession({ targetId: 'TARGET-1', ...h2.tracerOptions }),
    (error) => error.code === 'DISCOVERY_FAILED' && /too large/i.test(error.message),
    'bound+1 must be rejected',
  );
});

// ---------------------------------------------------------------------------
// F8: send post-registration abort recheck, timer/pending ordering, sanitized
// errors
// ---------------------------------------------------------------------------

test('F8: send rechecks abort after listener registration and writes no frame', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-f8-abort-recheck-' });
  const h = makeHarness();
  const session = await openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions });
  const socket = h.sockets[0];
  // A duck-typed signal that aborts BETWEEN the pre-check and the
  // post-registration recheck (addEventListener does not replay past aborts).
  let reads = 0;
  const signal = {
    get aborted() { reads += 1; return reads >= 2; },
    addEventListener() {},
    removeEventListener() {},
  };
  const pending = session.send('Profiler.enable', {}, { signal });
  const outcome = await Promise.race([
    pending.then(() => 'resolved', (error) => (error.name === 'AbortError' ? 'aborted' : `rejected:${error.code}`)),
    flush().then(() => 'still-pending'),
  ]);
  assert.equal(outcome, 'aborted', 'the post-registration recheck must settle the send as aborted');
  assert.equal(socket.sent.length, 0, 'no frame is written once the signal has aborted');
  assert.equal(session.pendingCount, 0);
  session.close();
});

test('F8: pending registration precedes timer arming so a synchronously-firing clock cannot leak an entry', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-f8-timer-ordering-' });
  const socket = new FakeSocket(`${BROKER_WS_ORIGIN}/devtools/page/TARGET-1`, {});
  const immediateTimers = {
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout: () => {},
  };
  const session = createCdpSession(socket, { timers: immediateTimers });
  await assert.rejects(session.send('Profiler.enable'), (error) => error.code === 'CDP_COMMAND_TIMEOUT');
  assert.equal(session.pendingCount, 0, 'no settled entry leaks in the pending map');
  assert.equal(socket.sent.length, 0, 'no frame is written for a command that already settled');
  session.close();
});

test('F8: a synchronous socket.send failure is sanitized before it reaches the caller', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-f8-send-sanitized-' });
  const h = makeHarness();
  const session = await openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions });
  const socket = h.sockets[0];
  socket.send = () => { throw new Error('write failed for https://user:pass@secret.test/path?token=abc123'); };
  await assert.rejects(session.send('Profiler.enable'), (error) => {
    assert.ok(!error.message.includes('user:pass'), 'credentials must not leak');
    assert.ok(!error.message.includes('token=abc123'), 'secret parameters must not leak');
    return true;
  });
  assert.equal(session.pendingCount, 0);
  session.close();
});

test('F8: the command timeout message sanitizes the method name', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-f8-timeout-sanitized-' });
  const h = makeHarness();
  const session = await openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions });
  const pending = session.send('M https://user:pass@secret.test/ x');
  h.clock.advance(RUNTIME_TRACE_DEADLINES.commandMs);
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, 'CDP_COMMAND_TIMEOUT');
    assert.ok(!error.message.includes('user:pass'), 'the method name must be sanitized in timeout errors');
    return true;
  });
  session.close();
});

// ---------------------------------------------------------------------------
// F9: one time authority for the TTL (reported expires_at == actual auto-stop)
// ---------------------------------------------------------------------------

test('F9: reported expires_at and the actual TTL auto-stop cannot diverge by start-phase latency', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-f9-one-clock-' });
  const h = makeHarness({ onSocket: (socket) => { socket.responder = autoResponder(); } });
  const baseFetch = h.fetchImpl;
  let delayed = false;
  h.tracerOptions.fetchImpl = (url, options) => {
    if (!delayed && String(url).endsWith('/json/list')) {
      delayed = true;
      h.clock.elapse(8000); // simulate 8s of discovery latency inside the start phase
    }
    return baseFetch(url, options);
  };
  const tracer = createRuntimeTracer(h.tracerOptions);
  const started = await tracer.start({ tab_id: 1, targetId: 'TARGET-1', mode: 'cpu' });
  assert.equal(started.expires_at - started.started_at, RUNTIME_TRACE_TTL_MS);
  const socket = h.sockets[0];
  // Advance to exactly the reported expires_at with NO status/stop call: the
  // armed TTL timer itself must fire at that instant.
  h.clock.advance(started.expires_at - h.clock.now());
  await flush();
  await flush();
  assert.equal(h.clock.now(), started.expires_at);
  assert.equal(socket.closeCalls, 1, 'the TTL timer fires exactly at the reported expires_at, not expires_at + start latency');
  assert.ok(socket.sentMethods().includes('Profiler.stop'), 'the auto-stop ran at expires_at');
  const status = await tracer.status({ tab_id: 1 });
  assert.equal(status.active, false);
  assert.equal(status.auto_stopped, true);
});

// ---------------------------------------------------------------------------
// F10: status/dispose accept a signal and cannot block uncancellably
// ---------------------------------------------------------------------------

test('F10: status accepts a signal and settles promptly on abort during the expiry auto-stop', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-f10-status-signal-' });
  const h = makeHarness({
    onSocket: (socket) => {
      socket.responder = (message, self) => {
        if (message.method === 'Profiler.stop') return; // hold the auto-stop command
        queueMicrotask(() => self.respond(message.id, {}));
      };
    },
  });
  const tracer = createRuntimeTracer(h.tracerOptions);
  await tracer.start({ tab_id: 1, targetId: 'TARGET-1', mode: 'cpu' });
  const socket = h.sockets[0];
  h.clock.elapse(RUNTIME_TRACE_TTL_MS + 1);
  const controller = new AbortController();
  const pending = tracer.status({ tab_id: 1, signal: controller.signal });
  await flush();
  controller.abort();
  const outcome = await Promise.race([
    pending.then(() => 'resolved', (error) => (error.name === 'AbortError' ? 'aborted' : `rejected:${error.code}`)),
    flush().then(() => 'still-pending'),
  ]);
  assert.equal(outcome, 'aborted', 'status must settle promptly on abort without waiting for command deadlines');
  assert.equal(socket.closeCalls, 1, 'cleanup still completed exactly once');
  assert.equal(h.clock.pending(), 0);
});

test('F10: status with a pre-aborted signal rejects immediately and touches nothing', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-f10-status-preaborted-' });
  const h = makeHarness({ onSocket: (socket) => { socket.responder = autoResponder(); } });
  const tracer = createRuntimeTracer(h.tracerOptions);
  await tracer.start({ tab_id: 1, targetId: 'TARGET-1', mode: 'cpu' });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(tracer.status({ tab_id: 1, signal: controller.signal }), (error) => error.name === 'AbortError');
  const status = await tracer.status({ tab_id: 1 });
  assert.equal(status.active, true, 'the session is untouched');
  await tracer.stop({ tab_id: 1 });
});

test('F10: dispose accepts a signal and settles promptly on abort mid-dispose', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-f10-dispose-signal-' });
  let heldStops = 1;
  const h = makeHarness({
    onSocket: (socket) => {
      socket.responder = (message, self) => {
        if (message.method === 'Profiler.stop' && heldStops > 0) {
          heldStops -= 1;
          return; // hold only the FIRST auto-stop command
        }
        queueMicrotask(() => self.respond(message.id, message.method === 'Profiler.stop' ? { profile: defaultProfile() } : {}));
      };
    },
  });
  const tracer = createRuntimeTracer(h.tracerOptions);
  await tracer.start({ tab_id: 1, targetId: 'TARGET-1', mode: 'cpu' });
  await tracer.start({ tab_id: 2, targetId: 'TARGET-2', mode: 'cpu' });
  const controller = new AbortController();
  const pending = tracer.dispose({ signal: controller.signal });
  await flush();
  controller.abort();
  const outcome = await Promise.race([
    pending.then(() => 'resolved', (error) => (error.name === 'AbortError' ? 'aborted' : `rejected:${error.code}`)),
    flush().then(() => 'still-pending'),
  ]);
  assert.equal(outcome, 'aborted', 'dispose must not block uncancellably');
  assert.equal(h.sockets[0].closeCalls, 1, 'the in-flight session was cleaned exactly once');
  const remaining = await tracer.status({ tab_id: 2 });
  assert.equal(remaining.active, true, 'the not-yet-reached session honestly remains active (TTL-bounded)');
  await tracer.stop({ tab_id: 2 });
});

test('F10: dispose with a pre-aborted signal rejects before touching any session', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-f10-dispose-preaborted-' });
  const h = makeHarness({ onSocket: (socket) => { socket.responder = autoResponder(); } });
  const tracer = createRuntimeTracer(h.tracerOptions);
  await tracer.start({ tab_id: 1, targetId: 'TARGET-1', mode: 'cpu' });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(tracer.dispose({ signal: controller.signal }), (error) => error.name === 'AbortError');
  const status = await tracer.status({ tab_id: 1 });
  assert.equal(status.active, true, 'no session was touched');
  assert.equal(h.sockets[0].closeCalls, 0);
  await tracer.stop({ tab_id: 1 });
});

// ---------------------------------------------------------------------------
// F14: no env/fixed endpoint fallback; loopback/same-origin validated before
// credentials
// ---------------------------------------------------------------------------

test('F14: with a clean env and no endpoint there is no fixed-port fallback', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-f14-no-fallback-' });
  delete process.env.HERMES_BROWSER_REMOTE_DEBUG_URL;
  const h = makeHarness({ tracerOptions: { endpoint: undefined } });
  await assert.rejects(
    openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions }),
    (error) => error.code === 'ENDPOINT_REQUIRED',
  );
  assert.equal(h.fetchImpl.calls.length, 0, 'no request is made without an explicit endpoint');
  assert.equal(h.sockets.length, 0);
});

test('F14: an endpoint URL with embedded credentials is rejected before any network access', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-f14-credential-url-' });
  const h = makeHarness({ tracerOptions: { endpoint: 'http://user:pass@127.0.0.1:9222' } });
  await assert.rejects(
    openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions }),
    (error) => error.code === 'ENDPOINT_INVALID',
  );
  assert.equal(h.fetchImpl.calls.length, 0);
  assert.equal(h.sockets.length, 0);
});

test('F14: a non-loopback endpoint is rejected before the credential is used anywhere', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-f14-nonloopback-credential-' });
  const credential = 'cd'.repeat(32);
  const h = makeHarness({ tracerOptions: { endpoint: 'http://192.168.1.5:9222', credentials: credential } });
  await assert.rejects(
    openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions }),
    (error) => error.code === 'ENDPOINT_INVALID',
  );
  assert.equal(h.fetchImpl.calls.length, 0, 'no request (and therefore no credential) leaves the process');
  assert.equal(h.sockets.length, 0);
});

test('F14: a transport-mismatched page socket is rejected before the credential is attached to a socket', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rt-f14-transport-mismatch-' });
  const credential = 'cd'.repeat(32);
  const h = makeHarness({
    targets: [{
      id: 'TARGET-1',
      type: 'page',
      url: 'https://dup.test/',
      title: 'Dup',
      webSocketDebuggerUrl: `${BROKER_WS_ORIGIN}/devtools/page/TARGET-1`,
    }],
    tracerOptions: { endpoint: 'https://127.0.0.1:9222', credentials: credential },
  });
  await assert.rejects(
    openPageSession({ targetId: 'TARGET-1', ...h.tracerOptions }),
    (error) => error.code === 'TARGET_SOCKET_MISMATCH',
    'an https endpoint requires a wss:// page socket',
  );
  assert.equal(h.sockets.length, 0, 'the socket is never dialed, so the credential is never attached to one');
});
