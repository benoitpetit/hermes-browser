import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { buildInterceptorSource } from '../extension/ws-interceptor.mjs';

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

function runSource(rules, { WebSocketImpl = FakeWebSocket, WebTransportImpl = null, sessionId = 'session-1' } = {}) {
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
  sandbox.hermesBinding = (payload) => events.push(JSON.parse(payload));
  const source = buildInterceptorSource({
    bindingName: 'hermesBinding',
    rules,
    sessionId,
    maxEvents: 100,
  });
  vm.runInNewContext(source, sandbox, { filename: 'ws-interceptor.js' });
  return { sandbox, events };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('WS block reports the rule and throws without connecting', () => {
  const { sandbox, events } = runSource([
    { id: 'block-1', action: 'block', protocol: 'websocket', url_contains: 'blocked.test' },
  ]);
  assert.throws(() => new sandbox.WebSocket('wss://blocked.test/socket'), /Blocked by Hermes Browser interception rule block-1/);
  assert.ok(events.some((event) => event.kind === 'blocked' && event.url.includes('blocked.test')));
});

test('WS mock reports lifecycle and scripted messages, and supports send/close', async () => {
  const { sandbox, events } = runSource([
    {
      id: 'mock-1',
      action: 'mock',
      protocol: 'websocket',
      url_contains: 'mock.test',
      messages: [{ data: 'hello', delay_ms: 0 }],
    },
  ]);
  const socket = new sandbox.WebSocket('wss://mock.test/socket');
  assert.ok(socket instanceof sandbox.WebSocket);
  await sleep(30);
  assert.equal(socket.readyState, 1);
  assert.ok(events.some((event) => event.kind === 'open' && event.mocked));
  assert.ok(events.some((event) => event.kind === 'message' && event.data === 'hello'));
  socket.send('ping');
  assert.ok(events.some((event) => event.kind === 'send' && event.data === 'ping' && event.mocked));
  socket.close(1000, 'done');
  assert.ok(events.some((event) => event.kind === 'close' && event.code === 1000 && event.mocked));
});

test('WS continue rewrites outgoing and incoming messages and reports both directions', () => {
  const { sandbox, events } = runSource([
    {
      id: 'continue-1',
      action: 'continue',
      protocol: 'websocket',
      url_contains: 'continue.test',
      modify: { data: 'rewritten' },
    },
  ]);
  const socket = new sandbox.WebSocket('wss://continue.test/socket');
  assert.ok(socket instanceof sandbox.WebSocket);
  socket.open();
  socket.send('hello');
  assert.deepEqual(socket.sent, ['rewritten']);

  const received = [];
  socket.addEventListener('message', (event) => received.push(event.data));
  socket.emitMessage('incoming');
  assert.deepEqual(received, ['rewritten']);
  assert.ok(events.some((event) => event.kind === 'message' && event.direction === 'in' && event.data === 'rewritten'));
  assert.ok(events.some((event) => event.kind === 'send' && event.direction === 'out' && event.data === 'rewritten'));
});

test('WS redirect connects to the replacement URL and reports the redirect', () => {
  const { sandbox, events } = runSource([
    {
      id: 'redirect-1',
      action: 'redirect',
      protocol: 'websocket',
      url_contains: 'from.test',
      redirect_url: 'wss://to.test/socket',
    },
  ]);
  const socket = new sandbox.WebSocket('wss://from.test/socket');
  assert.equal(socket.url, 'wss://to.test/socket');
  assert.ok(events.some((event) => event.kind === 'redirected' && event.url.includes('from.test') && event.redirect_url.includes('to.test')));
});

test('WebTransport block and mock are handled with lifecycle events', async () => {
  const { sandbox, events } = runSource([
    { id: 'tb-block', action: 'block', protocol: 'webtransport', url_contains: 'block.transport' },
    { id: 'tb-mock', action: 'mock', protocol: 'webtransport', url_contains: 'mock.transport' },
  ], { WebTransportImpl: FakeWebTransport });
  assert.throws(() => new sandbox.WebTransport('https://block.transport/session'), /Blocked by Hermes Browser interception rule tb-block/);
  const transport = new sandbox.WebTransport('https://mock.transport/session');
  assert.ok(transport instanceof sandbox.WebTransport);
  assert.equal(transport.readyState, 1);
  await sleep(10);
  assert.ok(events.some((event) => event.kind === 'open' && event.mocked && event.url.includes('mock.transport')));
  await transport.close();
  assert.ok(events.some((event) => event.kind === 'close' && event.mocked && event.url.includes('mock.transport')));
});

test('interceptor is idempotent per session and skips unrelated URLs', () => {
  const rules = [
    { id: 'only-1', action: 'mock', protocol: 'websocket', url_contains: 'only.test', messages: [{ data: 'x', delay_ms: 0 }] },
  ];
  const source = buildInterceptorSource({ bindingName: 'hermesBinding', rules, sessionId: 'same-session', maxEvents: 10 });
  const sandbox = {
    window: null,
    self: null,
    WebSocket: FakeWebSocket,
    MessageEvent,
    setTimeout,
    clearTimeout,
    URL,
    Map,
    Set,
    Promise,
    JSON,
    Math,
    Array,
    ReadableStream,
    TransformStream,
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.hermesBinding = () => {};
  vm.runInNewContext(source, sandbox, { filename: 'ws-interceptor.js' });
  vm.runInNewContext(source, sandbox, { filename: 'ws-interceptor.js' });
  const socket = new sandbox.WebSocket('wss://other.test/socket');
  assert.equal(socket.url, 'wss://other.test/socket');
  assert.equal(socket.readyState, 0);
});