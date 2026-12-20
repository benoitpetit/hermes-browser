const MAX_TEXT = 10000;
const MAX_URL = 2000;

const buildInterceptorSource = ({ bindingName, rules, sessionId, maxEvents = 500 }) => `(() => {
  if (window.__hermesWsInterceptorSession === ${JSON.stringify(sessionId)}) return;
  window.__hermesWsInterceptorSession = ${JSON.stringify(sessionId)};

  const bindingName = ${JSON.stringify(bindingName)};
  const configuredRules = Array.isArray(${JSON.stringify(rules)}) ? ${JSON.stringify(rules)} : [];
  const limit = Math.max(1, Math.min(2000, Number(${JSON.stringify(maxEvents)}) || 500));
  const seen = new Map();
  let seq = 0;

  const truncate = (value) => String(value ?? '').slice(0, ${MAX_TEXT});
  const safeUrl = (value) => String(value ?? '').slice(0, ${MAX_URL});

  const report = (event) => {
    try {
      const payload = JSON.stringify(event);
      if (payload.length > 20000) return;
      window[bindingName](payload);
    } catch {
      // The page may be navigating while the binding is being removed.
    }
  };

  const record = (event) => {
    if (seen.size >= limit) {
      const oldest = seen.keys().next().value;
      seen.delete(oldest);
    }
    seq += 1;
    const stored = { seq, at: new Date().toISOString(), ...event };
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

  const wrapSocket = (socket, url, rule) => {
    const originalSend = socket.send.bind(socket);
    const originalClose = socket.close.bind(socket);
    const originalAdd = socket.addEventListener.bind(socket);

    socket.send = function (data) {
      const transformed = transform('out', data, rule);
      if (transformed === null) {
        record({ kind: 'send_dropped', direction: 'out', url: safeUrl(url), rule_id: rule?.id ?? null, data: truncate(data) });
        return;
      }
      reportFrame('out', url, transformed, rule);
      return originalSend(transformed);
    };

    socket.close = function (code, reason) {
      record({ kind: 'close_call', url: safeUrl(url), rule_id: rule?.id ?? null, code, reason: truncate(reason) });
      return originalClose(code, reason);
    };

    for (const type of ['open', 'close', 'error']) {
      originalAdd(type, (event) => {
        record({ kind: type, url: safeUrl(url), rule_id: rule?.id ?? null, code: event?.code ?? null, reason: truncate(event?.reason ?? '') });
      });
    }

    const originalMessageAdd = socket.addEventListener.bind(socket);
    socket.addEventListener = function (type, listener, options) {
      if (type === 'message' && typeof listener === 'function') {
        return originalMessageAdd(type, (event) => handleIncoming(socket, url, rule, listener, event), options);
      }
      return originalMessageAdd(type, listener, options);
    };

    const descriptor = Object.getOwnPropertyDescriptor(OriginalWebSocket.prototype, 'onmessage');
    if (descriptor?.set) {
      let handler = socket.onmessage;
      Object.defineProperty(socket, 'onmessage', {
        configurable: true,
        get: () => handler,
        set: (value) => {
          handler = value;
          descriptor.set.call(socket, value ? (event) => handleIncoming(socket, url, rule, value, event) : null);
        },
      });
      if (handler) descriptor.set.call(socket, (event) => handleIncoming(socket, url, rule, handler, event));
    }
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
    setTimeout(() => {
      if (mock.readyState !== 0) return;
      mock.readyState = 1;
      record({ kind: 'open', url: safeUrl(url), rule_id: rule.id, mocked: true });
      mock.dispatch('open', { type: 'open' });
      for (const message of rule.messages ?? []) {
        setTimeout(() => {
          if (mock.readyState === 3) return;
          const data = message?.data != null ? String(message.data) : '';
          reportFrame('in', url, data, rule, { mocked: true });
          mock.dispatch('message', messageEvent(data, originOf(url)));
        }, Math.max(0, Number(message?.delay_ms) || 0));
      }
      if (Number(rule.close_after_ms) > 0) {
        setTimeout(() => mock.close(1000, 'mock'), Math.max(0, Number(rule.close_after_ms)));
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
    setTimeout(() => record({ kind: 'open', url: safeUrl(url), rule_id: rule.id, mocked: true }), 0);
    return transport;
  };

  const wrapTransport = (transport, url, rule) => {
    const originalClose = transport.close.bind(transport);
    transport.close = function (...args) {
      record({ kind: 'close_call', url: safeUrl(url), rule_id: rule?.id ?? null });
      return originalClose(...args);
    };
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
    if (transport.datagramReadStream) transport.datagramReadStream = wrapReadable(transport.datagramReadStream, 'in');
    if (transport.incomingStreams && transport.incomingStreams.pipeThrough) {
      transport.incomingStreams = transport.incomingStreams.pipeThrough(new TransformStream({
        transform(chunk, controller) {
          controller.enqueue(chunk?.readable ? wrapReadable(chunk.readable, 'in') : chunk);
        },
      }));
    }
    if (transport.datagramWriteStream?.write) {
      const write = transport.datagramWriteStream.write.bind(transport.datagramWriteStream);
      transport.datagramWriteStream.write = (chunk) => {
        const transformed = transform('out', chunk, rule);
        if (transformed === null) {
          record({ kind: 'send_dropped', direction: 'out', url: safeUrl(url), rule_id: rule?.id ?? null });
          return;
        }
        reportFrame('out', url, transformed, rule, { transport: true });
        return write(transformed);
      };
    }
    record({ kind: 'open', url: safeUrl(url), rule_id: rule?.id ?? null, transport: true });
  };

  const OriginalWebSocket = window.WebSocket;
  if (OriginalWebSocket) {
    window.WebSocket = class extends OriginalWebSocket {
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
  }

  const OriginalWebTransport = window.WebTransport;
  if (OriginalWebTransport) {
    window.WebTransport = class extends OriginalWebTransport {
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
  }
})();`;

export { buildInterceptorSource };