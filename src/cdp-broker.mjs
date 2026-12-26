import { randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { isIP } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import { pipeTransportFromChild } from './cdp-broker-pipe.mjs';
import {
  CDP_BROKER_HEADER,
  CDP_BROKER_PROOF_PATH,
  CDP_BROKER_PROTOCOL,
  CDP_BROKER_VERSION,
  cdpBrokerProofBody,
  isCdpBrokerProofBody,
  isCdpBrokerProofHeaders,
} from './cdp-broker-protocol.mjs';

export const CDP_CREDENTIAL_HEADER = 'x-hermes-cdp-credential';
export const DEFAULT_CDP_REQUEST_TIMEOUT_MS = 10000;
export const DEFAULT_CDP_MAX_PAYLOAD_BYTES = 64 * 1024 * 1024;

const CREDENTIAL_HEADERS = [
  CDP_CREDENTIAL_HEADER,
  'x-cdp-credential',
  'x-cdp-token',
  'x-hermes-cdp-token',
  'x-hermes-token',
  'x-auth-token',
  'x-api-key',
];
const CREDENTIAL_QUERY_KEYS = ['credential', 'token', 'access_token'];

// Keep this list in the owned broker so launch and client integration share a
// single definition of credential-like environment variables. The predicate
// also covers future aliases with the same explicit secret naming scheme.
export const CDP_CREDENTIAL_ENV_ALIASES = Object.freeze([
  'HERMES_BROWSER_CDP_CREDENTIAL',
  'HERMES_BROWSER_CDP_TOKEN',
  'HERMES_BROWSER_CDP_TOKEN_FILE',
  'HERMES_BROWSER_CDP_CREDENTIAL_FILE',
  'HERMES_BROWSER_CDP_AUTH_TOKEN',
  'HERMES_BROWSER_CDP_AUTH_TOKEN_FILE',
  'HERMES_BROWSER_CDP_TOKEN_PATH',
  'HERMES_BROWSER_CDP_CREDENTIAL_PATH',
  'HERMES_BROWSER_REMOTE_DEBUG_CREDENTIAL',
  'HERMES_BROWSER_REMOTE_DEBUG_TOKEN',
  'HERMES_BROWSER_REMOTE_DEBUG_TOKEN_FILE',
  'HERMES_BROWSER_REMOTE_DEBUG_CREDENTIAL_FILE',
  'HERMES_BROWSER_REMOTE_DEBUG_AUTH_TOKEN',
  'HERMES_BROWSER_REMOTE_DEBUG_AUTH_TOKEN_FILE',
  'HERMES_BROWSER_REMOTE_DEBUG_TOKEN_PATH',
  'HERMES_BROWSER_REMOTE_DEBUG_CREDENTIAL_PATH',
  'HERMES_BROWSER_TOKEN',
  'HERMES_BROWSER_TOKEN_FILE',
  'HERMES_BROWSER_PAIRING_TOKEN',
  'HERMES_BROWSER_PAIRING_TOKEN_FILE',
  'HERMES_BROWSER_STATE_KEY',
]);

export function isCdpCredentialEnvAlias(name) {
  return CDP_CREDENTIAL_ENV_ALIASES.includes(name)
    || (typeof name === 'string' && /^HERMES_BROWSER_.*(?:CREDENTIAL|TOKEN|AUTH|SECRET|API_KEY|STATE_KEY)/.test(name));
}

/** Generate a new 256-bit credential. This value must never be logged. */
export function generateCdpCredential() {
  return randomBytes(32).toString('hex');
}

export function validateCdpCredential(credential) {
  if (typeof credential !== 'string' || credential.length === 0 || credential.length > 512
    || !/^[\x21-\x7e]+$/.test(credential)) {
    throw new Error('A bounded, single-line CDP credential is required.');
  }
  return credential;
}

export function cdpAuthHeaders(credential) {
  validateCdpCredential(credential);
  return {
    authorization: `Bearer ${credential}`,
    [CDP_CREDENTIAL_HEADER]: credential,
  };
}

/**
 * Fetch and validate the public broker identity without sending a credential.
 * Returns the exact proof body; throws before authenticated discovery on any
 * native-like, wrong-version, malformed, or oversized response.
 */
export async function fetchCdpBrokerProof(endpoint, options = {}) {
  if (endpoint && typeof endpoint === 'object') {
    options = endpoint;
    endpoint = options.endpoint;
  }
  const fetchImpl = options.fetchImpl ?? options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 3000;
  if (typeof fetchImpl !== 'function') throw new Error('CDP broker proof fetch is unavailable.');
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new Error('CDP broker proof timeout must be positive.');
  let parsed;
  try { parsed = new URL(String(endpoint).replace(/\/+$/, '')); } catch { throw new Error('Invalid CDP broker proof endpoint.'); }
  const hostname = parsed.hostname.startsWith('[') ? parsed.hostname.slice(1, -1) : parsed.hostname;
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || !isLoopbackHostname(hostname) || parsed.username || parsed.password
    || parsed.search || parsed.hash || parsed.pathname !== '/') {
    throw new Error('CDP broker proof endpoint must be a bare loopback origin.');
  }
  const origin = `${parsed.protocol}//${parsed.host}`;
  let response;
  try {
    response = await fetchImpl(`${origin}${CDP_BROKER_PROOF_PATH}`, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Error(`CDP broker proof fetch failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) throw new Error(`CDP broker proof returned HTTP ${response.status}.`);
  if (!isCdpBrokerProofHeaders(response.headers)) throw new Error('CDP broker proof header mismatch.');
  let body;
  try {
    if (typeof response.text === 'function') {
      const raw = await response.text();
      if (raw.length > 4096) throw new Error('CDP broker proof body is too large.');
      body = JSON.parse(raw);
    } else {
      // Synthetic fetch implementations may expose only json(). Real fetch
      // responses take the bounded text path above.
      body = await response.json();
    }
  } catch (error) {
    throw new Error(`CDP broker proof body is invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isCdpBrokerProofBody(body)) throw new Error('CDP broker proof body mismatch.');
  return body;
}

/** Only literal loopback addresses and the standard localhost name are accepted. */
export function isLoopbackHostname(hostname) {
  if (typeof hostname !== 'string' || hostname.length === 0 || hostname.length > 253) return false;
  let normalized = hostname.toLowerCase();
  if (normalized.startsWith('[') && normalized.endsWith(']')) normalized = normalized.slice(1, -1);
  if (normalized === 'localhost') return true;
  const family = isIP(normalized);
  if (family === 4) {
    const parts = normalized.split('.');
    return parts.length === 4 && parts[0] === '127'
      && parts.every((part) => /^(0|[1-9][0-9]{0,2})$/.test(part) && Number(part) <= 255);
  }
  return family === 6 && normalized === '::1';
}

function safeEqual(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string') return false;
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function header(req, name) {
  const value = req.headers[name];
  return typeof value === 'string' ? value : null;
}

function parseHost(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512
    || /[\s\/\\@]/.test(value)) return null;
  let hostname;
  let port = '';
  if (value.startsWith('[')) {
    const closing = value.indexOf(']');
    if (closing < 0) return null;
    hostname = value.slice(1, closing);
    const remainder = value.slice(closing + 1);
    if (remainder) {
      if (!remainder.startsWith(':')) return null;
      port = remainder.slice(1);
    }
  } else {
    const firstColon = value.indexOf(':');
    const lastColon = value.lastIndexOf(':');
    if (firstColon !== lastColon) return null;
    if (lastColon !== -1) {
      hostname = value.slice(0, lastColon);
      port = value.slice(lastColon + 1);
    } else {
      hostname = value;
    }
  }
  if (!isLoopbackHostname(hostname)) return null;
  if (port && (!/^[0-9]+$/.test(port) || Number(port) < 1 || Number(port) > 65535)) return null;
  return { hostname, port };
}

function validHost(value, expectedPort) {
  const parsed = parseHost(value);
  if (!parsed) return false;
  // A missing port is accepted for simple local clients. An explicit port must
  // identify this broker, not another local service or a rebinding target.
  return !parsed.port || !expectedPort || Number(parsed.port) === expectedPort;
}

function rawOriginPort(value, protocol) {
  const schemeEnd = value.indexOf('//');
  if (schemeEnd < 0) return null;
  const authority = value.slice(schemeEnd + 2).split(/[/?#]/, 1)[0];
  let rawPort = null;
  if (authority.startsWith('[')) {
    const closing = authority.indexOf(']');
    if (closing < 0) return null;
    const remainder = authority.slice(closing + 1);
    if (remainder) {
      if (!remainder.startsWith(':')) return null;
      rawPort = remainder.slice(1);
    }
  } else {
    const colon = authority.lastIndexOf(':');
    if (colon >= 0) rawPort = authority.slice(colon + 1);
  }
  if (rawPort === null) return protocol === 'https:' ? 443 : 80;
  if (!/^[0-9]+$/.test(rawPort)) return null;
  const port = Number(rawPort);
  return port >= 1 && port <= 65535 ? port : null;
}

function validOrigin(value, expectedPort, expectedProtocol = 'http:') {
  if (value === null || value === undefined || value === '') return true;
  if (typeof value !== 'string' || value.length > 2048 || value.includes(',') || value.trim() !== value) return false;
  let parsed;
  try { parsed = new URL(value); } catch { return false; }
  if (parsed.protocol !== expectedProtocol) return false;
  if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) return false;
  if (!isLoopbackHostname(parsed.hostname)) return false;
  // URL.port elides explicit default ports (:80/:443). Compare the raw
  // authority's effective port so an explicit mismatch can never disappear.
  const originPort = rawOriginPort(value, parsed.protocol);
  return Number.isInteger(expectedPort) && originPort === expectedPort;
}

function requestUrl(req) {
  try { return new URL(req.url ?? '/', 'http://127.0.0.1'); } catch { return null; }
}

function credentialFromRequest(req) {
  const candidates = [];
  const authorization = header(req, 'authorization');
  if (authorization !== null) {
    const match = /^Bearer ([^\s]+)$/i.exec(authorization);
    if (!match) return { valid: false, credential: null };
    candidates.push(match[1]);
  }
  for (const name of CREDENTIAL_HEADERS) {
    const value = header(req, name);
    if (value !== null) candidates.push(value);
  }
  const parsed = requestUrl(req);
  if (!parsed || CREDENTIAL_QUERY_KEYS.some((key) => parsed.searchParams.has(key))) {
    // Query strings are not an authentication channel: they leak into logs and
    // cannot be used as a query-only credential, even with a valid header.
    return { valid: false, credential: null };
  }
  if (candidates.length === 0) return { valid: false, credential: null };
  // Ambiguous credentials are rejected rather than selecting one by precedence.
  if (candidates.some((candidate) => !safeEqual(candidate, candidates[0]))) {
    return { valid: false, credential: null };
  }
  return { valid: true, credential: candidates[0] };
}

function hasCredentialQuery(req) {
  const parsed = requestUrl(req);
  return !parsed || CREDENTIAL_QUERY_KEYS.some((key) => parsed.searchParams.has(key));
}

function offersBrokerProtocol(req) {
  const value = header(req, 'sec-websocket-protocol');
  if (value === null) return false;
  const protocols = value.split(',').map((protocol) => protocol.trim());
  return protocols.length > 0 && protocols.every(Boolean)
    && new Set(protocols).size === protocols.length
    && protocols.includes(CDP_BROKER_PROTOCOL);
}

function httpError(response, status, message) {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'close',
    ...(status === 401 ? { 'www-authenticate': 'Bearer realm="hermes-cdp"' } : {}),
  });
  response.end(message);
}

function upgradeError(socket, status, message) {
  const reason = status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : 'Not Found';
  try {
    socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(message)}\r\nContent-Type: text/plain\r\n\r\n${message}`);
  } finally {
    socket.destroy();
  }
}

function jsonResponse(response, status, value, extraHeaders = {}) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
    connection: 'close',
    ...extraHeaders,
  });
  response.end(body);
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A loopback-only authenticating CDP HTTP/WebSocket broker.
 *
 * The transport is normally a PipeCdpTransport connected to Chrome fds 3/4.
 * It is injectable so tests can prove auth ordering without a real browser or
 * profile. No native TCP listener is created here or by the pipe transport.
 */
export class CdpBroker {
  constructor({
    transport,
    upstream,
    cdpTransport,
    child,
    credential,
    token,
    host = '127.0.0.1',
    port = 0,
    requestTimeoutMs = DEFAULT_CDP_REQUEST_TIMEOUT_MS,
    maxPayloadBytes = DEFAULT_CDP_MAX_PAYLOAD_BYTES,
  } = {}) {
    credential = credential ?? token;
    if (host !== '127.0.0.1' && host !== '::1') {
      throw new Error('CDP broker must listen on a literal loopback address.');
    }
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error('CDP broker port must be between 0 and 65535.');
    }
    validateCdpCredential(credential);
    if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs <= 0) {
      throw new Error('requestTimeoutMs must be a positive integer.');
    }
    if (!Number.isInteger(maxPayloadBytes) || maxPayloadBytes <= 0) {
      throw new Error('maxPayloadBytes must be a positive integer.');
    }
    Object.defineProperty(this, 'credential', { value: credential, enumerable: false });
    this.host = host;
    this.requestedPort = port;
    this.port = null;
    this.endpoint = null;
    this.webSocketEndpoint = null;
    this.url = null;
    this.wsEndpoint = null;
    this.wsUrl = null;
    this.requestTimeoutMs = requestTimeoutMs;
    this.transport = transport ?? upstream ?? cdpTransport ?? (child ? pipeTransportFromChild(child) : null);
    if (!this.transport || typeof this.transport.send !== 'function' || typeof this.transport.on !== 'function') {
      throw new Error('CDP broker requires an injectable message transport or a pipe-enabled child.');
    }
    this.pending = new Map();
    this.attachRequests = new Map();
    this.detachRequests = new Map();
    this.revokedSessions = new Set();
    this.maxPendingAttaches = 1024;
    this.clients = new Set();
    this.sessionOwners = new Map();
    this.nextId = 1;
    this.closed = false;
    this.listening = false;
    this.server = http.createServer((req, res) => {
      this.#handleHttp(req, res).catch(() => {
        if (!res.headersSent) httpError(res, 502, 'CDP upstream unavailable');
        else res.destroy();
      });
    });
    this.server.on('clientError', (_error, socket) => socket.destroy());
    this.server.on('upgrade', (req, socket, head) => this.#handleUpgrade(req, socket, head));
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: maxPayloadBytes,
      handleProtocols: (protocols) => protocols.has(CDP_BROKER_PROTOCOL) ? CDP_BROKER_PROTOCOL : false,
    });
    this.wss.on('error', () => {});
    this.onTransportMessage = (message) => this.#handleTransportMessage(message);
    this.onTransportError = () => this.#failClients();
    this.onTransportClose = () => this.#failClients();
    this.transport.on('message', this.onTransportMessage);
    this.transport.on('error', this.onTransportError);
    this.transport.on('close', this.onTransportClose);
  }

  async start() {
    return this.listen();
  }

  async listen() {
    if (this.listening) return this;
    if (this.closed || this.failed) throw new Error('CDP broker is closed.');
    await new Promise((resolve, reject) => {
      const onError = (error) => { this.server.off('listening', onListening); reject(error); };
      const onListening = () => { this.server.off('error', onError); resolve(); };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(this.requestedPort, this.host);
    });
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('CDP broker did not acquire a TCP port.');
    this.port = address.port;
    this.listening = true;
    const authority = this.host === '::1' ? '[::1]' : this.host;
    this.endpoint = `http://${authority}:${this.port}`;
    this.webSocketEndpoint = `ws://${authority}:${this.port}`;
    this.url = this.endpoint;
    this.wsEndpoint = this.webSocketEndpoint;
    this.wsUrl = this.webSocketEndpoint;
    return this;
  }

  #loopbackError(req) {
    if (!validHost(header(req, 'host'), this.port)) return { status: 403, message: 'Forbidden loopback Host' };
    const originProtocol = this.endpoint?.startsWith('https:') ? 'https:' : 'http:';
    if (!validOrigin(header(req, 'origin'), this.port, originProtocol)) return { status: 403, message: 'Forbidden loopback Origin' };
    return null;
  }

  #authenticationError(req) {
    const loopbackError = this.#loopbackError(req);
    if (loopbackError) return loopbackError;
    const presented = credentialFromRequest(req);
    if (!presented.valid || !safeEqual(presented.credential, this.credential)) {
      return { status: 401, message: 'Unauthorized CDP credential' };
    }
    return null;
  }

  async #handleHttp(req, res) {
    const parsed = requestUrl(req);
    if (!parsed) {
      httpError(res, 400, 'Bad request');
      return;
    }
    const pathname = parsed.pathname;
    const method = req.method ?? 'GET';
    const loopbackError = this.#loopbackError(req);
    if (loopbackError) {
      httpError(res, loopbackError.status, loopbackError.message);
      return;
    }
    if (hasCredentialQuery(req)) {
      httpError(res, 401, 'Query credentials are forbidden');
      return;
    }
    if (pathname === CDP_BROKER_PROOF_PATH && method === 'GET') {
      jsonResponse(res, 200, cdpBrokerProofBody(), { [CDP_BROKER_HEADER]: CDP_BROKER_VERSION });
      return;
    }
    const authError = this.#authenticationError(req);
    if (authError) {
      httpError(res, authError.status, authError.message);
      return;
    }
    if (pathname === '/json/version' && method === 'GET') {
      const result = await this.#request('Browser.getVersion', {});
      jsonResponse(res, 200, {
        ...result,
        webSocketDebuggerUrl: `${this.webSocketEndpoint}/devtools/browser`,
      });
      return;
    }
    if ((pathname === '/json/list' || pathname === '/json') && method === 'GET') {
      jsonResponse(res, 200, await this.#listTargets());
      return;
    }
    if (pathname === '/json/new' && (method === 'PUT' || method === 'GET')) {
      const rawUrl = parsed.searchParams.get('url') ?? parsed.search.slice(1);
      let targetUrl;
      try { targetUrl = decodeURIComponent(rawUrl); } catch { targetUrl = rawUrl; }
      if (!targetUrl) {
        httpError(res, 400, 'Target URL is required');
        return;
      }
      const created = await this.#request('Target.createTarget', { url: targetUrl });
      if (typeof created?.targetId !== 'string' || !created.targetId) {
        throw new Error('CDP createTarget returned no stable target ID.');
      }
      const targets = await this.#listTargets();
      const target = targets.find((entry) => entry.targetId === created.targetId)
        ?? this.#targetDescriptor({ targetId: created.targetId, type: 'page', url: targetUrl, title: '' });
      jsonResponse(res, 200, target);
      return;
    }
    const closeMatch = /^\/json\/close\/([^/]+)$/.exec(pathname);
    if (closeMatch && (method === 'GET' || method === 'PUT')) {
      const targetId = decodeURIComponent(closeMatch[1]);
      await this.#request('Target.closeTarget', { targetId });
      jsonResponse(res, 200, { ok: true, targetId });
      return;
    }
    const activateMatch = /^\/json\/activate\/([^/]+)$/.exec(pathname);
    if (activateMatch && (method === 'GET' || method === 'PUT')) {
      const targetId = decodeURIComponent(activateMatch[1]);
      await this.#request('Target.activateTarget', { targetId });
      jsonResponse(res, 200, { ok: true, targetId });
      return;
    }
    httpError(res, 404, 'Not found');
  }

  #targetDescriptor(info) {
    const targetId = info?.targetId ?? info?.id;
    if (typeof targetId !== 'string' || targetId.length === 0 || targetId.length > 512) {
      throw new Error('CDP target has no stable target ID.');
    }
    const type = typeof info.type === 'string' ? info.type : 'page';
    const kind = type === 'browser' ? 'browser' : 'page';
    return {
      id: targetId,
      targetId,
      type,
      title: typeof info.title === 'string' ? info.title : '',
      url: typeof info.url === 'string' ? info.url : '',
      attached: info.attached === true,
      webSocketDebuggerUrl: `${this.webSocketEndpoint}/devtools/${kind}/${encodeURIComponent(targetId)}`,
    };
  }

  async #listTargets() {
    const result = await this.#request('Target.getTargets', {});
    if (!Array.isArray(result?.targetInfos)) throw new Error('CDP target list is unavailable.');
    return result.targetInfos.map((info) => this.#targetDescriptor(info));
  }

  #handleUpgrade(req, socket, head) {
    const authError = this.#authenticationError(req);
    if (authError) {
      upgradeError(socket, authError.status, authError.message);
      return;
    }
    if (!offersBrokerProtocol(req)) {
      upgradeError(socket, 400, `Required WebSocket subprotocol: ${CDP_BROKER_PROTOCOL}`);
      return;
    }
    const parsed = requestUrl(req);
    if (!parsed) {
      upgradeError(socket, 400, 'Bad request');
      return;
    }
    let kind = null;
    let targetId = null;
    if (parsed.pathname === '/devtools/browser' || parsed.pathname.startsWith('/devtools/browser/')) {
      kind = 'browser';
    } else if (parsed.pathname.startsWith('/devtools/page/')) {
      kind = 'page';
      try { targetId = decodeURIComponent(parsed.pathname.slice('/devtools/page/'.length)); } catch {
        upgradeError(socket, 400, 'Bad target ID');
        return;
      }
      if (!targetId || targetId.includes('/') || targetId.length > 512) {
        upgradeError(socket, 404, 'Not found');
        return;
      }
    }
    if (!kind) {
      upgradeError(socket, 404, 'Not found');
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      if (this.closed || ws.protocol !== CDP_BROKER_PROTOCOL) {
        ws.terminate();
        return;
      }
      const client = {
        ws,
        kind,
        targetId,
        sessionId: null,
        sessions: new Set(),
        ready: kind === 'browser',
        closed: false,
        queue: [],
        queueBytes: 0,
      };
      this.clients.add(client);
      ws.on('message', (raw) => this.#handleClientMessage(client, raw));
      ws.on('close', () => this.#removeClient(client));
      ws.on('error', () => {});
      if (kind === 'page') {
        this.#attachClient(client).catch(() => {
          if (!client.closed) ws.close(1011, 'CDP target attach failed');
        });
      }
    });
  }

  async #attachClient(client) {
    const result = await this.#request('Target.attachToTarget', {
      targetId: client.targetId,
      flatten: true,
    }, { client, internal: true });
    if (typeof result?.sessionId !== 'string' || !result.sessionId) {
      throw new Error('CDP attach returned no session ID.');
    }
    if (client.closed || this.closed) {
      await this.#detachSession(result.sessionId);
      return;
    }
    if (!this.#claimSession(client, result.sessionId)) {
      await this.#detachSession(result.sessionId);
      throw new Error('CDP attach returned an ambiguous session ID.');
    }
    client.sessionId = result.sessionId;
    client.ready = true;
    const queued = client.queue;
    client.queue = [];
    client.queueBytes = 0;
    for (const message of queued) this.#forwardClientMessage(client, message);
  }

  #handleClientMessage(client, raw) {
    if (client.closed || this.closed) return;
    let message;
    try { message = JSON.parse(raw.toString()); } catch {
      client.ws.close(1007, 'Invalid CDP JSON');
      return;
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)
      || !Number.isInteger(message.id) || message.id < 1 || typeof message.method !== 'string') {
      client.ws.close(1007, 'Invalid CDP request');
      return;
    }
    if (!client.ready) {
      const size = Buffer.byteLength(raw.toString());
      if (client.queue.length >= 1000 || client.queueBytes + size > this.maxClientQueueBytes()) {
        client.ws.close(1013, 'CDP client queue full');
        return;
      }
      client.queue.push(message);
      client.queueBytes += size;
      return;
    }
    this.#forwardClientMessage(client, message);
  }

  maxClientQueueBytes() {
    return 16 * 1024 * 1024;
  }

  #clientProtocolError(client, id, message) {
    if (id !== undefined) {
      this.#sendClient(client, { id, error: { code: -32000, message } });
    }
    client.ws.close(1011, message);
  }

  #forwardClientMessage(client, original) {
    if (client.closed || this.closed) return;
    const message = { ...original };
    if (message.params !== undefined && (!message.params || typeof message.params !== 'object' || Array.isArray(message.params))) {
      this.#clientProtocolError(client, message.id, 'Invalid CDP params');
      return;
    }
    const params = { ...(message.params ?? {}) };
    const topSession = message.sessionId === undefined ? null : message.sessionId;
    const paramSession = params.sessionId === undefined ? null : params.sessionId;
    if ((topSession !== null && typeof topSession !== 'string')
      || (paramSession !== null && typeof paramSession !== 'string')
      || (topSession && paramSession && topSession !== paramSession)) {
      this.#clientProtocolError(client, message.id, 'Mismatched CDP request session');
      return;
    }
    let expectedSessionId = null;
    let revokeSessionId = null;
    if (client.kind === 'page') {
      const ownSession = client.sessionId;
      if ((topSession && topSession !== ownSession) || (paramSession && paramSession !== ownSession)) {
        this.#clientProtocolError(client, message.id, 'CDP page session mismatch');
        return;
      }
      if (message.method === 'Target.detachFromTarget') {
        const sessionId = paramSession ?? topSession ?? ownSession;
        if (!ownSession || sessionId !== ownSession || !client.sessions.has(ownSession)) {
          this.#clientProtocolError(client, message.id, 'CDP detach session is not owned by this connection');
          return;
        }
        // Target.detachFromTarget is browser-level: sessionId belongs in
        // params, not as a flattened top-level session on this command.
        message.params = { ...params, sessionId: ownSession };
        delete message.sessionId;
        revokeSessionId = ownSession;
      } else {
        message.params = params;
        message.sessionId = ownSession;
        expectedSessionId = ownSession;
      }
    } else if (message.method === 'Target.detachFromTarget') {
      const sessionId = paramSession ?? topSession;
      if (!sessionId || !client.sessions.has(sessionId)) {
        this.#clientProtocolError(client, message.id, 'CDP detach session is not owned by this connection');
        return;
      }
      message.params = { ...params, sessionId };
      delete message.sessionId;
      revokeSessionId = sessionId;
    } else {
      if ((topSession && !client.sessions.has(topSession))
        || (paramSession && !client.sessions.has(paramSession))) {
        this.#clientProtocolError(client, message.id, 'CDP session is not owned by this connection');
        return;
      }
      message.params = params;
      if (topSession) message.sessionId = topSession;
      else delete message.sessionId;
      expectedSessionId = topSession;
    }

    const attach = message.method === 'Target.attachToTarget';
    if (attach && this.attachRequests.size >= this.maxPendingAttaches) {
      this.#clientProtocolError(client, message.id, 'Too many pending CDP attaches');
      return;
    }
    const id = this.#takeId();
    const clientId = message.id;
    message.id = id;
    const entry = {
      kind: 'client',
      client,
      clientId,
      method: message.method,
      params: message.params,
      sessionId: expectedSessionId,
      revokeSessionId,
      attach,
      internal: false,
      timedOut: false,
      abandoned: false,
      settled: false,
      promiseSettled: false,
      timer: null,
    };
    entry.timer = setTimeout(() => {
      if (entry.settled) return;
      entry.timedOut = true;
      this.pending.delete(id);
      if (!attach) entry.settled = true;
      this.#sendClient(client, {
        id: clientId,
        error: { code: -32000, message: 'CDP response timeout' },
      });
      client.ws.close(1011, 'CDP response timeout');
    }, this.requestTimeoutMs);
    this.pending.set(id, entry);
    if (attach) this.attachRequests.set(id, entry);
    Promise.resolve(this.transport.send(message)).catch(() => {
      if (entry.settled) return;
      entry.settled = true;
      clearTimeout(entry.timer);
      this.pending.delete(id);
      if (attach) this.attachRequests.delete(id);
      this.#sendClient(client, {
        id: clientId,
        error: { code: -32000, message: 'CDP upstream unavailable' },
      });
      client.ws.close(1011, 'CDP upstream unavailable');
    });
  }

  #takeId() {
    let id = this.nextId++;
    while (this.pending.has(id) || this.attachRequests.has(id)) id = this.nextId++;
    if (this.nextId > Number.MAX_SAFE_INTEGER - 1) this.nextId = 1;
    return id;
  }

  #rejectRequest(entry, error) {
    if (entry.promiseSettled) return;
    entry.promiseSettled = true;
    entry.reject?.(error);
  }

  #resolveRequest(entry, result) {
    if (entry.promiseSettled) return;
    entry.promiseSettled = true;
    entry.resolve?.(result);
  }

  async #request(method, params = {}, {
    sessionId,
    timeoutMs = this.requestTimeoutMs,
    client = null,
    internal = false,
  } = {}) {
    if (this.closed || this.failed) throw new Error('CDP broker is closed.');
    const attach = method === 'Target.attachToTarget';
    if (attach && this.attachRequests.size >= this.maxPendingAttaches) {
      throw new Error('Too many pending CDP attaches.');
    }
    const id = this.#takeId();
    const message = { id, method, params, ...(sessionId ? { sessionId } : {}) };
    return new Promise((resolve, reject) => {
      const entry = {
        kind: 'request',
        resolve,
        reject,
        client,
        internal,
        method,
        params,
        sessionId: sessionId ?? null,
        revokeSessionId: method === 'Target.detachFromTarget' ? params?.sessionId ?? null : null,
        attach,
        timedOut: false,
        abandoned: false,
        settled: false,
        promiseSettled: false,
        timer: null,
      };
      entry.timer = setTimeout(() => {
        if (entry.settled) return;
        entry.timedOut = true;
        this.pending.delete(id);
        if (!attach) entry.settled = true;
        this.#rejectRequest(entry, new Error(`CDP ${method} timed out.`));
        if (client && !client.closed) client.ws.close(1011, 'CDP response timeout');
      }, timeoutMs);
      this.pending.set(id, entry);
      // Attach entries remain indexed after timeout so a late session ID can
      // be revoked instead of leaked. #takeId never reuses these IDs.
      if (attach) this.attachRequests.set(id, entry);
      Promise.resolve(this.transport.send(message)).catch((error) => {
        if (entry.settled) return;
        entry.settled = true;
        clearTimeout(entry.timer);
        this.pending.delete(id);
        if (attach) this.attachRequests.delete(id);
        this.#rejectRequest(entry, error);
        if (client && !client.closed) client.ws.close(1011, 'CDP upstream unavailable');
      });
    });
  }

  #responseSessionMatches(entry, message) {
    const actual = message.sessionId ?? null;
    if (entry.method === 'Target.detachFromTarget') {
      const expected = entry.revokeSessionId ?? entry.sessionId ?? null;
      return actual === null || actual === expected;
    }
    return actual === (entry.sessionId ?? null);
  }

  #mismatchedResponse(entry) {
    entry.settled = true;
    if (entry.client && !entry.client.closed) {
      entry.client.ws.close(1011, 'Mismatched CDP session response');
    } else {
      this.#failClients();
      try { this.transport.close(); } catch {}
    }
  }

  #revokeSession(client, sessionId) {
    if (!sessionId) return;
    if (client) client.sessions.delete(sessionId);
    if (!client || this.sessionOwners.get(sessionId) === client) this.sessionOwners.delete(sessionId);
    if (this.revokedSessions.size < 4096) this.revokedSessions.add(sessionId);
  }

  async #detachSession(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId || this.closed || this.failed || this.revokedSessions.has(sessionId)) return;
    if (this.detachRequests.has(sessionId)) return this.detachRequests.get(sessionId);
    if (this.revokedSessions.size >= 4096 || this.detachRequests.size >= 4096) {
      this.#failClients();
      try { this.transport.close(); } catch {}
      return;
    }
    const request = this.#request('Target.detachFromTarget', { sessionId })
      .catch(() => {})
      .finally(() => {
        this.detachRequests.delete(sessionId);
        if (this.revokedSessions.size < 4096) this.revokedSessions.add(sessionId);
      });
    this.detachRequests.set(sessionId, request);
    return request;
  }

  #handleAttachResponse(entry, message) {
    const id = message.id;
    this.attachRequests.delete(id);
    if (this.pending.get(id) === entry) this.pending.delete(id);
    clearTimeout(entry.timer);
    const late = entry.timedOut || entry.abandoned || entry.client?.closed === true;
    const responseSession = message.sessionId ?? null;
    const newSession = message.result?.sessionId;
    if (responseSession !== null) {
      entry.settled = true;
      if (typeof newSession === 'string') void this.#detachSession(newSession);
      this.#rejectRequest(entry, new Error('Mismatched CDP attach response session.'));
      if (entry.client && !entry.client.closed) entry.client.ws.close(1011, 'Mismatched CDP attach response');
      else if (entry.kind === 'request') this.#mismatchedResponse(entry);
      return;
    }
    if (late) {
      entry.settled = true;
      if (typeof newSession === 'string') void this.#detachSession(newSession);
      return;
    }
    if (message.error) {
      entry.settled = true;
      if (entry.kind === 'request') this.#rejectRequest(entry, new Error(errorMessage(message.error)));
      else this.#sendClient(entry.client, { ...message, id: entry.clientId });
      return;
    }
    if (typeof newSession !== 'string' || !newSession) {
      entry.settled = true;
      const error = new Error('CDP attach returned no session ID.');
      if (entry.kind === 'request') this.#rejectRequest(entry, error);
      else this.#clientProtocolError(entry.client, entry.clientId, error.message);
      return;
    }
    if (entry.kind === 'request') {
      entry.settled = true;
      this.#resolveRequest(entry, message.result ?? {});
      return;
    }
    if (!this.#claimSession(entry.client, newSession)) {
      entry.settled = true;
      void this.#detachSession(newSession);
      this.#clientProtocolError(entry.client, entry.clientId, 'Ambiguous CDP session ID');
      return;
    }
    entry.settled = true;
    this.#sendClient(entry.client, { ...message, id: entry.clientId });
  }

  #handleTransportMessage(raw) {
    let message;
    try { message = typeof raw === 'string' || Buffer.isBuffer(raw) ? JSON.parse(raw.toString()) : raw; } catch { return; }
    if (!message || typeof message !== 'object') return;
    if (message.id !== undefined) {
      const attachEntry = this.attachRequests.get(message.id);
      if (attachEntry) {
        this.#handleAttachResponse(attachEntry, message);
        return;
      }
      const entry = this.pending.get(message.id);
      if (!entry) {
        const owner = message.sessionId ? this.sessionOwners.get(message.sessionId) : null;
        if (owner && !owner.closed) owner.ws.close(1011, 'Unknown CDP response');
        return;
      }
      if (entry.settled) return;
      clearTimeout(entry.timer);
      this.pending.delete(message.id);
      if (!this.#responseSessionMatches(entry, message)) {
        this.#mismatchedResponse(entry);
        return;
      }
      entry.settled = true;
      if (entry.kind === 'request') {
        if (message.error) this.#rejectRequest(entry, new Error(errorMessage(message.error)));
        else this.#resolveRequest(entry, message.result ?? {});
        return;
      }
      if (entry.revokeSessionId) this.#revokeSession(entry.client, entry.revokeSessionId);
      const outgoing = { ...message, id: entry.clientId };
      if (entry.client.kind === 'page') delete outgoing.sessionId;
      this.#sendClient(entry.client, outgoing);
      return;
    }

    const topSession = message.sessionId ?? null;
    const paramSession = message.params?.sessionId ?? null;
    if (topSession && paramSession && topSession !== paramSession) {
      const owner = this.sessionOwners.get(topSession);
      if (owner && !owner.closed) owner.ws.close(1011, 'Mismatched CDP event session');
      return;
    }
    // Events are routed by flattened session ownership, including the native
    // Target.detachedFromTarget shape which carries params.sessionId only.
    const eventSession = topSession ?? paramSession;
    if (eventSession) {
      const owner = this.sessionOwners.get(eventSession);
      if (owner && !owner.closed) {
        const outgoing = { ...message };
        if (owner.kind === 'page') delete outgoing.sessionId;
        this.#sendClient(owner, outgoing);
      }
      if (message.method === 'Target.detachedFromTarget') {
        this.#revokeSession(owner, eventSession);
        if (owner?.kind === 'page' && !owner.closed) owner.ws.close(1011, 'CDP session detached');
      }
      return;
    }
    for (const client of this.clients) {
      if (client.kind === 'browser' && !client.closed) this.#sendClient(client, message);
    }
  }

  #claimSession(client, sessionId) {
    if (typeof sessionId !== 'string' || !sessionId || this.revokedSessions.has(sessionId)) return false;
    const owner = this.sessionOwners.get(sessionId);
    if (owner && owner !== client) return false;
    if (client.closed) return false;
    client.sessions.add(sessionId);
    this.sessionOwners.set(sessionId, client);
    return true;
  }

  #sendClient(client, message) {
    if (client.closed || client.ws.readyState !== WebSocket.OPEN) return;
    try { client.ws.send(JSON.stringify(message)); } catch { client.ws.terminate(); }
  }

  #removeClient(client) {
    if (client.closed) return;
    client.closed = true;
    client.queue = [];
    client.queueBytes = 0;
    this.clients.delete(client);
    const entries = new Map([
      ...[...this.pending.entries()].filter(([, entry]) => entry.client === client),
      ...[...this.attachRequests.entries()].filter(([, entry]) => entry.client === client),
    ]);
    for (const [id, entry] of entries) {
      clearTimeout(entry.timer);
      entry.abandoned = true;
      this.pending.delete(id);
      // Keep attach tombstones: a response can arrive after the socket close
      // and its newly allocated session must still be detached.
      if (!entry.attach) {
        entry.settled = true;
        this.attachRequests.delete(id);
      }
      if (entry.kind === 'request') this.#rejectRequest(entry, new Error('CDP client closed.'));
    }
    for (const sessionId of client.sessions) {
      if (this.sessionOwners.get(sessionId) === client) this.sessionOwners.delete(sessionId);
      void this.#detachSession(sessionId);
    }
    client.sessions.clear();
  }

  #failClients() {
    this.failed = true;
    const entries = new Set([...this.pending.values(), ...this.attachRequests.values()]);
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.settled = true;
      entry.abandoned = true;
      if (entry.kind === 'request') this.#rejectRequest(entry, new Error('CDP upstream closed.'));
    }
    this.pending.clear();
    this.attachRequests.clear();
    this.detachRequests.clear();
    const clients = [...this.clients];
    this.clients.clear();
    this.sessionOwners.clear();
    for (const client of clients) {
      client.closed = true;
      client.sessions.clear();
      client.queue = [];
      client.queueBytes = 0;
      try { client.ws.close(1011, 'CDP upstream closed'); } catch {}
    }
  }

  /** Trusted in-process CDP call used by launch readiness and integration code. */
  async call(method, params = {}, options = {}) {
    return this.#request(method, params, options);
  }

  async stop() {
    return this.close();
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.failed = true;
    const entries = new Set([...this.pending.values(), ...this.attachRequests.values()]);
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.settled = true;
      entry.abandoned = true;
      if (entry.kind === 'request') this.#rejectRequest(entry, new Error('CDP broker closed.'));
    }
    this.pending.clear();
    this.attachRequests.clear();
    this.detachRequests.clear();
    for (const client of this.clients) {
      client.closed = true;
      client.sessions.clear();
      client.queue = [];
      client.queueBytes = 0;
      try { client.ws.terminate(); } catch {}
    }
    this.clients.clear();
    this.sessionOwners.clear();
    for (const [event, listener] of [
      ['message', this.onTransportMessage],
      ['error', this.onTransportError],
      ['close', this.onTransportClose],
    ]) {
      if (typeof this.transport.off === 'function') this.transport.off(event, listener);
      else this.transport.removeListener?.(event, listener);
    }
    try { this.transport.close(); } catch {}
    try { this.wss.close(); } catch {}
    const serverClose = new Promise((resolve) => {
      if (!this.listening) { resolve(); return; }
      this.server.close(() => resolve());
      try { this.server.closeAllConnections(); } catch {}
    });
    await serverClose;
    this.listening = false;
  }
}

export async function createCdpBroker(options = {}) {
  const broker = new CdpBroker(options);
  try {
    await broker.listen();
    return broker;
  } catch (error) {
    await broker.close().catch(() => {});
    throw error;
  }
}

// Descriptive alias for parent integration and external users.
export const createAuthenticatingCdpBroker = createCdpBroker;
export default CdpBroker;
