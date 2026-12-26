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

  constructor({ defaultTimeoutMs = 15_000, heartbeatTimeoutMs = 45_000, maxPendingRequests = 1000 } = {}) {
    super();
    if (!Number.isInteger(maxPendingRequests) || maxPendingRequests < 1) {
      throw new TypeError('maxPendingRequests must be a positive integer.');
    }
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.heartbeatTimeoutMs = heartbeatTimeoutMs;
    this.maxPendingRequests = maxPendingRequests;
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
    this.#heartbeatTimer = null;
    if (!this.heartbeatTimeoutMs || this.heartbeatTimeoutMs <= 0) return;
    this.#heartbeatTimer = setTimeout(() => {
      this.#heartbeatTimer = null;
      if (this.#socket !== socket) return;
      void this.#probeHeartbeat(socket);
    }, this.heartbeatTimeoutMs);
    this.#heartbeatTimer.unref?.();
  }

  async #probeHeartbeat(socket) {
    try {
      // REL-05: a real extension command must settle before the next heartbeat
      // window. Unsolicited events may update diagnostics but cannot keep an
      // unresponsive extension alive indefinitely.
      await this.#request('browser.tabs', {}, this.heartbeatTimeoutMs, 1);
      if (this.#socket === socket) this.#armHeartbeat(socket);
    } catch (error) {
      if (this.#socket !== socket) return;
      if (error?.code === 'BRIDGE_BACKPRESSURE') {
        // F1: the pending map is full of unrelated commands. Skip this probe
        // and requeue the next one instead of dropping the socket: those
        // commands settle by their own timeouts, and once the map drains the
        // probe goes through and liveness detection resumes.
        this.#armHeartbeat(socket);
        return;
      }
      try { socket.close(1013, 'Browser extension heartbeat timed out.'); } catch { /* already closed */ }
      this.#dropSocket(socket, 'The browser extension stopped responding to heartbeat commands.');
    }
  }

  status() {
    return {
      connected: Boolean(this.#socket && this.#socket.readyState !== 3),
      attachedTabs: this.#attachedTabs.map((tab) => ({ ...tab })),
      extension: this.#extension ? { ...this.#extension } : null,
      lastSeenAt: this.#lastSeenAt,
      disconnectReason: this.#disconnectReason,
      disconnectedAt: this.#disconnectedAt,
      pendingRequests: this.#pending.size,
      maxPendingRequests: this.maxPendingRequests,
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

  // REL-12: an optional AbortSignal settles the local pending entry early.
  // The extension protocol has no cancel frame, so the command may still run
  // browser-side; callers that cannot abort must report that honestly (see
  // src/workflow.mjs stillRunning) rather than claiming cancellation.
  request(method, params = {}, timeoutMs = this.defaultTimeoutMs, options = {}) {
    return this.#request(method, params, timeoutMs, 100, options?.signal ?? null);
  }

  #request(method, params, timeoutMs, minimumTimeoutMs, signal = null) {
    // Only a real EventTarget can carry an abort listener; anything else is
    // treated as "no signal" rather than throwing at registration time.
    if (signal && typeof signal.addEventListener !== 'function') signal = null;
    if (signal?.aborted) {
      return Promise.reject(new BridgeError(`Browser command aborted: ${method}`, 'BRIDGE_ABORTED'));
    }
    if (!this.#socket || this.#socket.readyState === 3) {
      return Promise.reject(new BridgeError('Chrome extension is not connected. Open Chrome and enable the extension.', 'BRIDGE_UNAVAILABLE'));
    }
    if (this.#pending.size >= this.maxPendingRequests) {
      return Promise.reject(new BridgeError(
        `Browser command backlog reached ${this.maxPendingRequests}; retry after pending commands settle.`,
        'BRIDGE_BACKPRESSURE',
      ));
    }
    const id = randomUUID();
    this.#counters.commands += 1;
    const timeout = Number.isFinite(timeoutMs) ? Math.max(minimumTimeoutMs, timeoutMs) : this.defaultTimeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#settlePending(id);
        reject(new BridgeError(`Browser command timed out: ${method}`, 'BRIDGE_TIMEOUT'));
      }, timeout);
      const onAbort = () => {
        this.#settlePending(id);
        reject(new BridgeError(`Browser command aborted: ${method}`, 'BRIDGE_ABORTED'));
      };
      this.#pending.set(id, { resolve, reject, timer, method, signal, onAbort });
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) {
          // Aborted between the entry check and listener registration.
          onAbort();
          return;
        }
      }
      try {
        this.#socket.send(JSON.stringify({ type: 'request', id, method, params }));
      } catch {
        this.#settlePending(id);
        reject(new BridgeError('Could not send command to the Chrome extension.', 'BRIDGE_DISCONNECTED'));
      }
    });
  }

  // Single cleanup funnel for every settlement path (response, timeout,
  // abort, disconnect, send failure): clear the timer, remove the abort
  // listener, and drop the pending entry. Late responses for a settled id
  // find no entry and are ignored safely.
  #settlePending(id) {
    const pending = this.#pending.get(id);
    if (!pending) return null;
    clearTimeout(pending.timer);
    if (pending.signal && pending.onAbort) {
      pending.signal.removeEventListener('abort', pending.onAbort);
    }
    this.#pending.delete(id);
    return pending;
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
    const pending = this.#settlePending(message.id);
    if (!pending) return;
    if (message.ok === true) pending.resolve(message.result);
    else {
      const code = typeof message.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(message.code)
        ? message.code
        : 'BROWSER_COMMAND_FAILED';
      pending.reject(new BridgeError(String(message.error ?? `Browser command failed: ${pending.method}`), code));
    }
  }

  #dropSocket(socket, reason) {
    if (this.#socket !== socket) return;
    if (this.#heartbeatTimer) clearTimeout(this.#heartbeatTimer);
    this.#heartbeatTimer = null;
    this.#socket = null;
    this.#attachedTabs = [];
    this.#disconnectReason = reason;
    this.#disconnectedAt = Date.now();
    for (const id of [...this.#pending.keys()]) {
      const pending = this.#settlePending(id);
      pending?.reject(new BridgeError(reason, 'BRIDGE_DISCONNECTED'));
    }
    this.emit('status', this.status());
  }
}
