import { constants as fsConstants } from 'node:fs';
import { open } from 'node:fs/promises';
import { WebSocket } from 'ws';
import {
  cdpAuthHeaders,
  isLoopbackHostname,
} from './cdp-broker.mjs';
import {
  CDP_BROKER_PROOF_PATH,
  CDP_BROKER_PROTOCOL,
  isCdpBrokerProofBody,
  isCdpBrokerProofHeaders,
} from './cdp-broker-protocol.mjs';

// There is deliberately no fixed native CDP port fallback. The launcher
// supplies an ephemeral authenticating broker endpoint and credential.
export const DEFAULT_ENDPOINT = null;

// Credential files are bounded BEFORE they are read: the stat size is checked
// first and the read itself never takes more than CREDENTIAL_FILE_MAX_BYTES+1
// bytes, so a growing or special file cannot force an unbounded read.
export const CREDENTIAL_FILE_MAX_BYTES = 4096;

function hostnameOf(parsed) {
  return parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
    ? parsed.hostname.slice(1, -1)
    : parsed.hostname;
}

export function normalizeEndpoint(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) {
    throw new Error('A browser CDP endpoint is required; pass the ephemeral broker endpoint.');
  }
  let parsed;
  try { parsed = new URL(value); } catch { throw new Error('Invalid browser CDP endpoint.'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Browser CDP endpoint must use HTTP or HTTPS.');
  }
  if (!isLoopbackHostname(hostnameOf(parsed))) {
    throw new Error('Browser CDP endpoint must be loopback-only.');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
    throw new Error('Browser CDP endpoint must be a bare loopback origin.');
  }
  return `${parsed.protocol}//${parsed.host}`;
}

function normalizeCredential(value) {
  if (typeof value !== 'string') return null;
  const credential = value.trim();
  if (!credential || credential.length > 512 || /\s/.test(credential)) return null;
  // Validate before using the value in an HTTP header.
  cdpAuthHeaders(credential);
  return credential;
}

export async function readCdpCredentialFile(filePath, { platform = process.platform } = {}) {
  return readPrivateCredentialFile(filePath, { platform });
}

async function readPrivateCredentialFile(filePath, { platform = process.platform } = {}) {
  if (typeof filePath !== 'string' || !filePath) throw new Error('CDP credential file path is required.');
  // Fail closed on win32 until owner/system ACL evidence exists for credential
  // files there; the POSIX mode check below is not meaningful on win32.
  if (platform === 'win32') {
    throw new Error('CDP credential files are not supported on win32 until owner/system ACL evidence exists; pass the per-launch credential directly.');
  }
  let handle;
  try {
    handle = await open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('CDP credential file must be a regular file.');
    if (platform !== 'win32' && (stat.mode & 0o077) !== 0) {
      throw new Error('CDP credential file permissions must be 0600.');
    }
    // Bound BEFORE reading: reject on the stat size first ...
    if (stat.size > CREDENTIAL_FILE_MAX_BYTES) throw new Error('CDP credential file is too large.');
    // ... then cap the actual read at max+1 bytes so a file that grows between
    // stat and read still cannot force an unbounded read.
    const buffer = Buffer.alloc(CREDENTIAL_FILE_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, CREDENTIAL_FILE_MAX_BYTES + 1, 0);
    if (bytesRead > CREDENTIAL_FILE_MAX_BYTES) throw new Error('CDP credential file is too large.');
    const credential = normalizeCredential(buffer.toString('utf8', 0, bytesRead));
    if (!credential) throw new Error('CDP credential file is empty or invalid.');
    return credential;
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

function envValue(env, names) {
  for (const name of names) {
    if (typeof env?.[name] === 'string' && env[name].length > 0) return env[name];
  }
  return null;
}

/**
 * Resolve configuration without reading any implicit user token file.
 *
 * SEC-08 lazy provider contract: when `options.remoteConfig` is present (the
 * server passes `() => launcher.getRemoteConfig()`), it is resolved on EVERY
 * call — a null result is never cached, so a browser launched after startup is
 * picked up by the next call and a stopped browser fails the next call. A
 * provider that returns null FAILS CLOSED: ambient env or another profile's
 * configuration is not read while a provider is configured. Provider values
 * take precedence over env; explicit per-call options may override a non-null
 * provider (test/injection seam). Env configuration is used only when NO
 * provider is present. The credential is never logged.
 */
export async function resolveBrowserRemoteConfig(options = {}) {
  options ??= {};
  const env = options.env ?? process.env;
  const hasProvider = options.remoteConfig !== undefined && options.remoteConfig !== null;
  let provided = null;
  if (hasProvider) {
    provided = typeof options.remoteConfig === 'function' ? await options.remoteConfig() : options.remoteConfig;
    if (provided === null || provided === undefined || provided === false) {
      throw new Error('Browser remote debugging is not active. Launch a browser with browser_launch and retry; ambient endpoint or credential configuration is not used while a lazy remoteConfig provider is configured.');
    }
    if (typeof provided !== 'object') {
      throw new Error('Invalid browser remote config provider result.');
    }
  }
  const endpoint = normalizeEndpoint(options.endpoint
    ?? options.remoteDebugUrl
    ?? options.cdpEndpoint
    ?? provided?.endpoint
    ?? (hasProvider ? undefined : envValue(env, ['HERMES_BROWSER_REMOTE_DEBUG_URL'])));
  const direct = options.credential
    ?? options.cdpCredential
    ?? options.cdpToken
    ?? options.token
    ?? options.authToken
    ?? provided?.credential
    ?? (hasProvider ? undefined : envValue(env, [
      'HERMES_BROWSER_CDP_CREDENTIAL',
      'HERMES_BROWSER_CDP_TOKEN',
      'HERMES_BROWSER_REMOTE_DEBUG_CREDENTIAL',
      'HERMES_BROWSER_REMOTE_DEBUG_TOKEN',
    ]));
  const file = options.tokenFile
    ?? options.credentialFile
    ?? options.cdpTokenFile
    ?? options.authTokenFile
    ?? provided?.tokenFile
    ?? (hasProvider ? undefined : envValue(env, [
      'HERMES_BROWSER_CDP_TOKEN_FILE',
      'HERMES_BROWSER_CDP_CREDENTIAL_FILE',
      'HERMES_BROWSER_REMOTE_DEBUG_TOKEN_FILE',
    ]));
  let credential = normalizeCredential(direct);
  if (direct !== null && direct !== undefined && !credential) {
    throw new Error('Invalid CDP credential.');
  }
  if (!credential && file) credential = await readPrivateCredentialFile(file, { platform: options.platform ?? process.platform });
  if (!credential) {
    throw new Error('A per-launch CDP credential or private credential file is required.');
  }
  return { endpoint, credential, tokenFile: file ?? null };
}

/**
 * SEC-08 broker proof gate. Fetches the public proof route WITHOUT any
 * credential and requires the exact proof header and body from
 * cdp-broker-protocol.mjs before any authenticated request is made. A
 * native-like CDP endpoint that ignores auth and lacks the proof is rejected
 * here, before the credential can be disclosed and before any WebSocket
 * connection is attempted.
 */
export async function assertCdpBrokerProof(endpoint, { fetchImpl, timeoutMs = 10000, signal } = {}) {
  throwIfRemoteAborted(signal);
  const fetchFn = fetchImpl ?? globalThis.fetch?.bind(globalThis);
  if (typeof fetchFn !== 'function') throw new Error('fetch implementation is required for the broker proof check.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('broker proof timeout')), Math.min(3000, timeoutMs));
  const onAbort = () => controller.abort(signal?.reason ?? remoteAbortError(signal));
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  let response;
  try {
    // Deliberately NO cdpAuthHeaders here: the proof is public and must be
    // verified before any credential is sent to the endpoint.
    response = await fetchFn(`${endpoint}${CDP_BROKER_PROOF_PATH}`, { signal: controller.signal });
  } catch (error) {
    // Preserve abort/timeout reasons so callers can settle honestly.
    if (controller.signal.aborted) throw controller.signal.reason ?? error;
    throw new Error(`browser CDP broker proof failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
  throwIfRemoteAborted(signal);
  if (!response.ok) throw new Error(`browser CDP broker proof returned HTTP ${response.status}; the endpoint is not a Hermes authenticating broker.`);
  const contentLength = Number(response.headers?.get?.('content-length') ?? NaN);
  if (Number.isFinite(contentLength) && contentLength > CREDENTIAL_FILE_MAX_BYTES) {
    throw new Error('browser CDP broker proof response is too large.');
  }
  if (!isCdpBrokerProofHeaders(response.headers)) {
    throw new Error('browser CDP broker proof header is missing or wrong; the endpoint is not a Hermes authenticating broker.');
  }
  let body;
  try { body = await response.json(); } catch { throw new Error('browser CDP broker proof returned invalid JSON.'); }
  throwIfRemoteAborted(signal);
  if (!isCdpBrokerProofBody(body)) {
    throw new Error('browser CDP broker proof body is missing or wrong; the endpoint is not a Hermes authenticating broker.');
  }
  return true;
}

function normalizeSocketUrl(value, endpoint, { expectedPathname } = {}) {
  if (typeof value !== 'string') throw new Error('missing webSocketDebuggerUrl');
  let parsed;
  try { parsed = new URL(value); } catch { throw new Error('invalid webSocketDebuggerUrl'); }
  const expected = new URL(endpoint);
  if ((parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:')
    || !isLoopbackHostname(hostnameOf(parsed)) || parsed.host !== expected.host
    || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('browser CDP WebSocket URL must be the same loopback broker origin');
  }
  if ((expected.protocol === 'https:' && parsed.protocol !== 'wss:')
    || (expected.protocol === 'http:' && parsed.protocol !== 'ws:')) {
    throw new Error('browser CDP WebSocket URL has the wrong transport security');
  }
  // Exact socket pathname: a browser-level call must use the browser socket and
  // a page target must use its OWN page socket, so target A can never be
  // reached through target B's socket and credentials never go cross-origin.
  if (expectedPathname !== undefined && parsed.pathname !== expectedPathname) {
    throw new Error(`browser CDP WebSocket URL has an unexpected socket pathname (expected ${expectedPathname}).`);
  }
  return parsed.toString();
}

/** The exact browser-level socket pathname served by the authenticating broker. */
export const BROWSER_SOCKET_PATHNAME = '/devtools/browser';

/** The exact page socket pathname for one stable CDP target id. */
export function pageSocketPathname(targetId) {
  return `/devtools/page/${encodeURIComponent(String(targetId))}`;
}

/**
 * Validate a page target's WebSocket URL against the broker endpoint and the
 * target's OWN stable id: same loopback origin, matching transport security,
 * and the exact /devtools/page/<targetId> pathname, so target A can never be
 * reached through target B's socket and credentials never go cross-origin.
 */
export function normalizePageSocketUrl(value, endpoint, targetId) {
  if (typeof targetId !== 'string' || targetId.length === 0) {
    throw new Error('A stable target id is required to validate the page socket.');
  }
  return normalizeSocketUrl(value, endpoint, { expectedPathname: pageSocketPathname(targetId) });
}

function redact(value, credential) {
  let text = value instanceof Error ? value.message : String(value);
  if (credential) text = text.split(credential).join('[redacted-cdp-credential]');
  return text.slice(0, 2000);
}

function remoteAbortError(signal, stillRunning = false) {
  const error = signal?.reason instanceof Error
    ? signal.reason
    : new DOMException('The operation was aborted.', 'AbortError');
  if (stillRunning) {
    try { error.stillRunning = true; } catch { /* frozen caller reason */ }
  }
  return error;
}

function throwIfRemoteAborted(signal) {
  if (signal?.aborted) throw remoteAbortError(signal);
}

function isRemoteCancellation(error, signal) {
  return error?.name === 'AbortError'
    || error?.code === 'ABORT_ERR'
    || error?.code === 'BRIDGE_ABORTED'
    || (signal?.aborted === true && error?.stillRunning === true);
}

function remoteError(error, credential) {
  const wrapped = new Error(redact(error, credential));
  if (error?.name) wrapped.name = error.name;
  if (error?.code !== undefined) wrapped.code = error.code;
  if (error?.cancelled !== undefined) wrapped.cancelled = error.cancelled;
  if (error?.stillRunning !== undefined) wrapped.stillRunning = error.stillRunning;
  if (error?.cause !== undefined) wrapped.cause = error.cause;
  return wrapped;
}

async function discoverSocket(endpoint, credential, fetchImpl, timeoutMs, signal = null) {
  throwIfRemoteAborted(signal);
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason ?? remoteAbortError(signal));
  const timer = setTimeout(() => controller.abort(new Error('browser-level CDP discovery timeout')), Math.min(3000, timeoutMs));
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  let response;
  try {
    response = await fetchImpl(`${endpoint}/json/version`, {
      headers: cdpAuthHeaders(credential),
      signal: controller.signal,
    });
  } catch (error) {
    if (signal?.aborted) throw remoteAbortError(signal);
    if (controller.signal.aborted) throw controller.signal.reason ?? error;
    throw new Error(`browser-level CDP discovery failed: ${redact(error, credential)}`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
  throwIfRemoteAborted(signal);
  if (!response.ok) throw new Error(`browser-level CDP discovery returned HTTP ${response.status}`);
  let payload;
  try { payload = await response.json(); } catch { throw new Error('browser-level CDP discovery returned invalid JSON'); }
  throwIfRemoteAborted(signal);
  return normalizeSocketUrl(payload?.webSocketDebuggerUrl, endpoint, { expectedPathname: BROWSER_SOCKET_PATHNAME });
}

async function openSocket(url, credential, WebSocketImpl, webSocketFactory, timeoutMs, signal = null) {
  throwIfRemoteAborted(signal);
  const options = { headers: cdpAuthHeaders(credential), protocols: [CDP_BROKER_PROTOCOL] };
  // Factory injection can observe cancellation too; native ws ignores this
  // additive option and is aborted through its socket listeners below.
  if (signal) options.signal = signal;
  const socket = webSocketFactory
    ? await webSocketFactory(url, options)
    : new WebSocketImpl(url, [CDP_BROKER_PROTOCOL], options);
  socket.on?.('error', () => {});
  try {
    await new Promise((resolve, reject) => {
      let timer;
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        socket.off('open', onOpen);
        socket.off('error', onError);
        signal?.removeEventListener('abort', onAbort);
      };
      const finishReject = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const onOpen = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onError = (error) => finishReject(new Error(`browser-level CDP connect failed: ${redact(error, credential)}`));
      const onAbort = () => {
        try { socket.terminate(); } catch { try { socket.close(); } catch {} }
        finishReject(remoteAbortError(signal));
      };
      timer = setTimeout(() => {
        try { socket.terminate(); } catch { try { socket.close(); } catch {} }
        finishReject(new Error('browser-level CDP connect timeout'));
      }, timeoutMs);
      socket.once('open', onOpen);
      socket.once('error', onError);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
    throwIfRemoteAborted(signal);
    // Verify the NEGOTIATED subprotocol, not just the offered one: a native-like
    // or wrong broker that answers without hermes-cdp-v1 is closed and rejected.
    if (socket.protocol !== CDP_BROKER_PROTOCOL) {
      try { socket.terminate(); } catch { try { socket.close(); } catch {} }
      throw new Error(`browser CDP WebSocket subprotocol mismatch (expected ${CDP_BROKER_PROTOCOL}).`);
    }
    return socket;
  } catch (error) {
    try { socket.close(); } catch {}
    throw error;
  }
}

async function requestOnSocket(socket, method, params, credential, timeoutMs, signal = null) {
  throwIfRemoteAborted(signal);
  const id = 1;
  return new Promise((resolve, reject) => {
    let timer;
    let sent = false;
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('message', onMessage);
      socket.off('error', onError);
      socket.off('close', onClose);
      signal?.removeEventListener('abort', onAbort);
    };
    const finishResolve = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const finishReject = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onMessage = (raw) => {
      let message;
      try { message = JSON.parse(raw.toString()); } catch { return; }
      if (message.id !== id || settled) return;
      if (signal?.aborted) {
        finishReject(remoteAbortError(signal, sent));
        return;
      }
      if (message.error) finishReject(new Error(`${method} failed: ${redact(message.error.message ?? message.error, credential)}`));
      else finishResolve(message.result ?? {});
    };
    const onError = (error) => finishReject(new Error(redact(error, credential)));
    const onClose = () => finishReject(new Error('browser-level CDP socket closed before a response'));
    const onAbort = () => {
      // Closing the socket settles the local wait, but cannot prove that the
      // browser stopped a command already sent over CDP.
      const error = remoteAbortError(signal, sent);
      error.cancelled = true;
      // Settle with the honest abort error before close listeners can replace
      // it with a generic socket-closed error.
      finishReject(error);
      try { socket.terminate(); } catch { try { socket.close(); } catch {} }
    };
    timer = setTimeout(() => finishReject(new Error('browser-level CDP response timeout')), timeoutMs);
    socket.on('message', onMessage);
    socket.once('error', onError);
    socket.once('close', onClose);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    try {
      socket.send(JSON.stringify({ id, method, params }));
      sent = true;
    } catch (error) {
      finishReject(new Error(redact(error, credential)));
    }
  });
}

/**
 * Call browser-level CDP through an authenticating loopback broker.
 * Endpoint, credential, fetch, and WebSocket implementations are all per-call
 * injectable; no module-level fixed port or ambient credential is required.
 * Every call resolves the lazy remoteConfig provider (when present), verifies
 * the public broker proof BEFORE any credential is sent, then performs
 * authenticated discovery and a subprotocol-verified socket upgrade.
 */
export async function callBrowserCdp(method, params = {}, options = {}, credentialOverride) {
  if (typeof options === 'string') options = { endpoint: options, credential: credentialOverride };
  else options ??= {};
  if (typeof method !== 'string' || !method) throw new Error('CDP method is required.');
  let credential = null;
  try {
    throwIfRemoteAborted(options.signal);
    const config = await resolveBrowserRemoteConfig(options);
    credential = config.credential;
    const timeoutMs = options.timeoutMs ?? 10000;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new Error('timeoutMs must be a positive integer.');
    const fetchImpl = options.fetchImpl ?? options.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function') throw new Error('fetch implementation is required.');
    // Proof gate first: no credential leaves the process before the endpoint
    // proves it is the Hermes authenticating broker.
    await assertCdpBrokerProof(config.endpoint, { fetchImpl, timeoutMs, signal: options.signal });
    const url = await discoverSocket(config.endpoint, credential, fetchImpl, timeoutMs, options.signal);
    const WebSocketImpl = options.WebSocketImpl ?? options.webSocketImpl ?? options.WebSocket ?? WebSocket;
    const socket = await openSocket(url, credential, WebSocketImpl, options.webSocketFactory, timeoutMs, options.signal);
    try {
      return await requestOnSocket(socket, method, params, credential, timeoutMs, options.signal);
    } finally {
      try { socket.close(); } catch {}
    }
  } catch (error) {
    if (options.signal?.aborted && !isRemoteCancellation(error, options.signal)) {
      throw remoteError(remoteAbortError(options.signal), credential);
    }
    throw remoteError(error, credential);
  }
}

/** Create a reusable client while still allowing per-call overrides. */
export function createBrowserCdpClient(defaults = {}) {
  return {
    call(method, params = {}, overrides = {}) {
      return callBrowserCdp(method, params, { ...defaults, ...overrides });
    },
    callBrowserCdp(method, params = {}, overrides = {}) {
      return callBrowserCdp(method, params, { ...defaults, ...overrides });
    },
  };
}
