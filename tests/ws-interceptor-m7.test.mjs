import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import * as wsInterceptor from '../extension/ws-interceptor.mjs';

const { buildInterceptorSource, buildRestorationSource } = wsInterceptor;

// REL-11 M7: the interceptor registry must not be a fixed, page-mutable global
// that a hostile page can trap (pre-install) or forge/overwrite (post-install)
// to prevent or fake restoration. These tests drive the REAL generated sources
// inside a vm main-world sandbox and attack them the way page JS would.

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
    this.sent = [];
    this.listeners = new Map();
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
  }
}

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

function makeWorld({ sessionId, bindingName = sessionId } = {}) {
  const sid = sessionId ?? `hermes_ws_1_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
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
    Object,
    MessageEvent,
    ReadableStream,
    TransformStream,
    window: null,
    self: null,
    WebSocket: FakeWebSocket,
    WebTransport: FakeWebTransport,
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox[bindingName] = (payload) => events.push(JSON.parse(payload));
  const context = vm.createContext(sandbox);
  return { sandbox, context, events, sessionId: sid, bindingName };
}

function install(world, rules = [{ id: 'block-1', action: 'block', protocol: 'websocket', url_contains: 'blocked.test' }]) {
  const source = buildInterceptorSource({
    bindingName: world.bindingName,
    rules,
    sessionId: world.sessionId,
    maxEvents: 100,
  });
  vm.runInContext(source, world.context, { filename: 'ws-interceptor.js' });
}

function restore(world, sessionId = world.sessionId) {
  return vm.runInContext(buildRestorationSource({ sessionId }), world.context, { filename: 'ws-restore.js' });
}

// Discovers registry-like globals the way a hostile page would: own property
// names (includes non-enumerable) whose key looks like a Hermes WS registry.
function discoverRegistryKeys(sandbox) {
  return Object.getOwnPropertyNames(sandbox).filter((k) => k.startsWith('__hermesWs'));
}

test('M7: a pre-install trap on the legacy fixed global __hermesWsInterceptor cannot prevent restoration', () => {
  const world = makeWorld();
  // Hostile page runs BEFORE the interceptor installs and traps the legacy key.
  const fake = { sessionId: 'attacker-controlled', restore: () => true };
  Object.defineProperty(world.sandbox, '__hermesWsInterceptor', {
    value: fake,
    writable: false,
    configurable: false,
    enumerable: false,
  });

  install(world);
  assert.notEqual(world.sandbox.WebSocket, FakeWebSocket, 'precondition: WebSocket is wrapped after install');

  const restored = restore(world);
  assert.equal(restored, true, 'restoration must succeed despite the legacy-key trap');
  assert.equal(world.sandbox.WebSocket, FakeWebSocket, 'WebSocket must be restored by identity');
  assert.equal(world.sandbox.WebTransport, FakeWebTransport, 'WebTransport must be restored by identity');
});

test('M7: post-install discovery + overwrite/redefine/delete of the registry global cannot forge or block restoration', () => {
  const world = makeWorld();
  install(world);
  assert.notEqual(world.sandbox.WebSocket, FakeWebSocket, 'precondition: wrapped');

  const keys = discoverRegistryKeys(world.sandbox);
  assert.ok(keys.length >= 1, 'a registry-like global should be discoverable for the attack to be meaningful');

  // Hostile page forges a restore handle that reports success but does nothing.
  for (const key of keys) {
    const fake = function () {
      return true;
    };
    fake.sessionId = world.sessionId;
    fake.restore = () => true;
    try {
      world.sandbox[key] = fake; // assignment overwrite
    } catch {}
    try {
      Object.defineProperty(world.sandbox, key, { value: fake, configurable: true, writable: true });
    } catch {}
    try {
      delete world.sandbox[key];
    } catch {}
  }

  const restored = restore(world);
  assert.equal(restored, true, 'restoration must report success only when it really happened');
  assert.equal(world.sandbox.WebSocket, FakeWebSocket, 'WebSocket must actually be restored (no false success)');
  assert.equal(world.sandbox.WebTransport, FakeWebTransport, 'WebTransport must actually be restored (no false success)');
});

test('M7: restore fails closed (returns false) when the page traps window.WebSocket as non-writable', () => {
  const world = makeWorld();
  install(world);
  const wrapped = world.sandbox.WebSocket;
  assert.notEqual(wrapped, FakeWebSocket, 'precondition: wrapped');

  // Hostile page freezes the constructor property so reassignment silently fails.
  Object.defineProperty(world.sandbox, 'WebSocket', {
    value: wrapped,
    writable: false,
    configurable: false,
  });

  const restored = restore(world);
  assert.equal(restored, false, 'restore must NOT claim success when the constructor is still wrapped (fail closed)');
  assert.equal(world.sandbox.WebSocket, wrapped, 'documented residual: a page that traps its own constructor descriptor can still keep the wrapper');
});

test('M7: the exposed registry global is an opaque closure with no page-mutable originals/wrapped/active state', () => {
  const world = makeWorld();
  install(world);

  const keys = discoverRegistryKeys(world.sandbox);
  assert.ok(keys.length >= 1, 'registry global should exist');
  for (const key of keys) {
    const value = world.sandbox[key];
    // The restoration handle must not expose mutable interception state that a
    // page could tamper with (e.g. swap originals, flip active, replace restore).
    for (const stateKey of ['originals', 'wrapped', 'active']) {
      const desc = Object.getOwnPropertyDescriptor(value, stateKey);
      if (desc) {
        assert.ok(desc.writable === false && desc.configurable === false, `registry.${stateKey} must not be page-mutable`);
      }
    }
    // If it is a plain object registry (legacy shape), its restore/originals are mutable -> fail.
    if (typeof value === 'object' && value !== null) {
      const originalsDesc = Object.getOwnPropertyDescriptor(value, 'originals');
      assert.ok(!originalsDesc || originalsDesc.writable === false, 'registry originals must not be a mutable plain object');
    }
  }

  // And restoration still works through the opaque handle.
  const restored = restore(world);
  assert.equal(restored, true);
  assert.equal(world.sandbox.WebSocket, FakeWebSocket);
});
