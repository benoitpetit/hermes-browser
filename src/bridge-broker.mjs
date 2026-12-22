import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { redactUrl } from './bridge-core.mjs';

export class BridgeError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
  }
}

export class BridgeBroker extends EventEmitter {
  #socket = null;
  #pending = new Map();
  #attachedTabs = [];
  #heartbeatTimer = null;
  #lastSeenAt = null;
  #extension = null;
  #disconnectReason = null;
  #disconnectedAt = null;
  #counters = { connections: 0, messages: 0, commands: 0, events: 0 };

  constructor({ defaultTimeoutMs = 15_000, heartbeatTimeoutMs = 45_000 } = {}) {
    super();
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.heartbeatTimeoutMs = heartbeatTimeoutMs;
    this.agentTabIds = new Set();
  }

  connect(socket) {
    if (this.#socket && this.#socket !== socket) {
      const previous = this.#socket;
      if (previous.readyState !== 3) {
        this.#dropSocket(previous, 'Superseded by a newer extension connection.');
        try {
          previous.close(1000, 'Superseded by a newer extension connection.');
        } catch {
          // The socket may already be closed; the broker state is what matters.
        }
      }
    }
    this.#socket = socket;
    this.#lastSeenAt = Date.now();
    this.#disconnectReason = null;
    this.#disconnectedAt = null;
    this.#counters.connections += 1;
    socket.on('message', (raw) => {
      if (this.#socket !== socket) return;
      this.#lastSeenAt = Date.now();
      this.#armHeartbeat(socket);
      this.#onMessage(raw);
    });
    socket.on('close', () => this.#dropSocket(socket, 'The browser extension disconnected.'));
    socket.on('error', () => this.#dropSocket(socket, 'The browser extension connection failed.'));
    this.#armHeartbeat(socket);
    this.emit('status', this.status());
    return true;
  }

  #armHeartbeat(socket) {
    if (this.#heartbeatTimer) clearTimeout(this.#heartbeatTimer);
    if (!this.heartbeatTimeoutMs || this.heartbeatTimeoutMs <= 0) return;
    this.#heartbeatTimer = setTimeout(() => {
      if (this.#socket !== socket) return;
      try { socket.close(1013, 'Browser extension heartbeat timed out.'); } catch { /* already closed */ }
      this.#dropSocket(socket, 'The browser extension stopped responding.');
    }, this.heartbeatTimeoutMs);
    this.#heartbeatTimer.unref?.();
  }

  status() {
    return {
      connected: Boolean(this.#socket && this.#socket.readyState !== 3),
      attachedTabs: this.#attachedTabs.map((tab) => ({ ...tab })),
      extension: this.#extension ? { ...this.#extension } : null,
      lastSeenAt: this.#lastSeenAt,
      disconnectReason: this.#disconnectReason,
      disconnectedAt: this.#disconnectedAt,
      counters: { ...this.#counters },
    };
  }

  get lastSeenAt() {
    return this.#lastSeenAt;
  }

  get extensionInfo() {
    return this.#extension ? { ...this.#extension } : null;
  }

  get disconnectReason() {
    return this.#disconnectReason;
  }

  get counters() {
    return { ...this.#counters };
  }

  request(method, params = {}, timeoutMs = this.defaultTimeoutMs) {
    if (!this.#socket || this.#socket.readyState === 3) {
      return Promise.reject(new BridgeError('Chrome extension is not connected. Open Chrome and enable the extension.', 'BRIDGE_UNAVAILABLE'));
    }
    const id = randomUUID();
    this.#counters.commands += 1;
    const timeout = Number.isFinite(timeoutMs) ? Math.max(100, timeoutMs) : this.defaultTimeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new BridgeError(`Browser command timed out: ${method}`, 'BRIDGE_TIMEOUT'));
      }, timeout);
      this.#pending.set(id, { resolve, reject, timer, method });
      try {
        this.#socket.send(JSON.stringify({ type: 'request', id, method, params }));
      } catch {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(new BridgeError('Could not send command to the Chrome extension.', 'BRIDGE_DISCONNECTED'));
      }
    });
  }

  #onMessage(raw) {
    let message;
    try {
      message = JSON.parse(typeof raw === 'string' ? raw : raw.toString());
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;
    this.#counters.messages += 1;
    if (message.type === 'hello' && message.extension && typeof message.extension === 'object') {
      this.#extension = {
        id: String(message.extension.id ?? '').slice(0, 80),
        name: String(message.extension.name ?? '').slice(0, 120),
        version: String(message.extension.version ?? '').slice(0, 40),
        manifestVersion: Number(message.extension.manifestVersion ?? 0),
      };
      this.emit('status', this.status());
      return;
    }
    if (message.type === 'browser_event') {
      this.#counters.events += 1;
      this.emit('browser_event', message);
      return;
    }
    if (message.type === 'attached_tabs' && Array.isArray(message.tabs)) {
      this.#attachedTabs = message.tabs
        .filter((tab) => Number.isInteger(tab?.id) && tab.id > 0)
        .slice(0, 100)
        .map((tab) => ({
          id: tab.id,
          title: String(tab.title ?? '').slice(0, 300),
          url: redactUrl(String(tab.url ?? '')).slice(0, 2000),
          selected: tab.selected === true,
        }));
      this.emit('status', this.status());
      return;
    }
    if (message.type !== 'response' || typeof message.id !== 'string') return;
    const pending = this.#pending.get(message.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.#pending.delete(message.id);
    if (message.ok === true) pending.resolve(message.result);
    else pending.reject(new BridgeError(String(message.error ?? `Browser command failed: ${pending.method}`), 'BROWSER_COMMAND_FAILED'));
  }

  #dropSocket(socket, reason) {
    if (this.#socket !== socket) return;
    if (this.#heartbeatTimer) clearTimeout(this.#heartbeatTimer);
    this.#heartbeatTimer = null;
    this.#socket = null;
    this.#attachedTabs = [];
    this.#disconnectReason = reason;
    this.#disconnectedAt = Date.now();
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.reject(new BridgeError(reason, 'BRIDGE_DISCONNECTED'));
      this.#pending.delete(id);
    }
    this.emit('status', this.status());
  }
}
