import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { isExtensionOrigin } from './bridge-core.mjs';

export const BRIDGE_WEBSOCKET_PROTOCOL = 'hermes-browser-v1';
const PAIRING_TOKEN_PATTERN = /^[0-9a-f]{64}$/;
const NONCE_PATTERN = /^[0-9a-f]{64}$/;
const PROOF_PATTERN = /^[0-9a-f]{64}$/;

// SEC-13: unauthorized handshakes get the same 15 s bound as broker commands
// (BridgeBroker defaultTimeoutMs), so a peer that never answers the challenge
// cannot hold a socket open indefinitely.
export const BRIDGE_HANDSHAKE_TIMEOUT_MS = 15_000;
// SEC-13 NEW LIMIT — PENDING PARENT RATIFICATION: bounds the number of
// concurrent UNAUTHORIZED handshakes so unauthenticated peers cannot hold
// unbounded sockets/timers while waiting for a proof. The value mirrors the
// broker's already-ratified maxPendingRequests=1000, but applying it to
// handshakes is a new limit: it is reported explicitly and SEC-13 stays open
// until the parent ratifies it. See the delivery report.
export const MAX_PENDING_HANDSHAKES = 1000;

export function isValidPairingToken(token) {
  return typeof token === 'string' && PAIRING_TOKEN_PATTERN.test(token);
}

export function resolvePairingTokenPath({ env = process.env, homeDirectory = homedir() } = {}) {
  if (Object.hasOwn(env, 'HERMES_BROWSER_TOKEN')) return null;
  const defaultTokenFile = path.join(homeDirectory, '.hermes', 'hermes-browser', 'bridge-token');
  return path.resolve(env.HERMES_BROWSER_TOKEN_FILE || defaultTokenFile);
}

export function isPairingTokenConfigured({ env = process.env, homeDirectory = homedir(), platform = process.platform } = {}) {
  if (Object.hasOwn(env, 'HERMES_BROWSER_TOKEN')) return isValidPairingToken(env.HERMES_BROWSER_TOKEN);
  if (platform === 'win32') return false;
  try {
    return isValidPairingToken(readFileSync(resolvePairingTokenPath({ env, homeDirectory }), 'utf8').trim());
  } catch {
    return false;
  }
}

// SEC-13 upgrade gate: exact extension origin plus EXACTLY the non-secret
// hermes-browser-v1 subprotocol. The pairing token is deliberately NOT part
// of this decision (and must never appear in any handshake header): token
// proof happens post-upgrade through the single-use nonce+HMAC challenge
// (BridgeHandshakeGuard below). Any legacy hb.<token> offer is refused here.
export function isAuthorizedBridgeRequest({ origin, extensionId, protocolHeader }) {
  if (!isExtensionOrigin(origin, extensionId)) return false;
  if (typeof protocolHeader !== 'string') return false;

  const protocols = protocolHeader.split(',').map((protocol) => protocol.trim());
  return protocols.length === 1 && protocols[0] === BRIDGE_WEBSOCKET_PROTOCOL;
}

export function selectBridgeProtocol(protocols) {
  return protocols instanceof Set && protocols.has(BRIDGE_WEBSOCKET_PROTOCOL)
    ? BRIDGE_WEBSOCKET_PROTOCOL
    : false;
}

// SEC-13 challenge primitives. The proof is HMAC-SHA256 keyed with the UTF-8
// bytes of the 64-char hex pairing token over the UTF-8 bytes of the 64-char
// hex nonce; extension/bridge-transport.mjs computeBridgeProof computes the
// identical value with crypto.subtle (pinned by cross-implementation tests).
export function createBridgeNonce() {
  return randomBytes(32).toString('hex');
}

export function computeBridgeProof(pairingToken, nonce) {
  return createHmac('sha256', Buffer.from(String(pairingToken), 'utf8'))
    .update(String(nonce), 'utf8')
    .digest('hex');
}

export function verifyBridgeProof(pairingToken, nonce, presentedProof) {
  if (!isValidPairingToken(pairingToken)) return false;
  if (typeof nonce !== 'string' || !NONCE_PATTERN.test(nonce)) return false;
  if (typeof presentedProof !== 'string' || !PROOF_PATTERN.test(presentedProof)) return false;
  const expected = Buffer.from(computeBridgeProof(pairingToken, nonce), 'hex');
  const presented = Buffer.from(presentedProof, 'hex');
  // Length is guaranteed equal by the pattern gate; timingSafeEqual then
  // compares the full 32 bytes in constant time.
  return expected.length === presented.length && timingSafeEqual(expected, presented);
}

// SEC-13 server-side handshake guard. A freshly upgraded socket stays
// UNAUTHORIZED — the broker never sees it, so no broker event or command can
// flow — until the client answers this connection's random 256-bit nonce
// with the exact HMAC-SHA256 proof. The nonce is single-use (consumed before
// verification), so a captured proof replayed to a fresh nonce fails.
// Wrong/missing/malformed proofs, malformed frames, disconnects, and the
// 15 s timeout all fail closed with full listener/timer cleanup. Concurrent
// unauthorized handshakes are bounded by maxPending (NEW LIMIT, pending
// parent ratification — see MAX_PENDING_HANDSHAKES).
//
// The guard talks to a minimal socket interface (send/on/removeListener/
// close), so it is unit-tested with synthetic sockets and wired to the real
// ws socket in server/server.mjs.
export class BridgeHandshakeGuard {
  #pending = new Map();
  #pairingToken;
  #timeoutMs;
  #maxPending;
  #nonceFactory;

  constructor({ pairingToken, timeoutMs = BRIDGE_HANDSHAKE_TIMEOUT_MS, maxPending = MAX_PENDING_HANDSHAKES, nonceFactory = createBridgeNonce } = {}) {
    if (!isValidPairingToken(pairingToken)) throw new TypeError('BridgeHandshakeGuard requires a valid pairing token.');
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new TypeError('BridgeHandshakeGuard timeoutMs must be a positive integer.');
    if (!Number.isInteger(maxPending) || maxPending < 1) throw new TypeError('BridgeHandshakeGuard maxPending must be a positive integer.');
    this.#pairingToken = pairingToken;
    this.#timeoutMs = timeoutMs;
    this.#maxPending = maxPending;
    this.#nonceFactory = nonceFactory;
  }

  get pendingCount() {
    return this.#pending.size;
  }

  // Starts the challenge for one socket. onAuthorized(socket) runs exactly
  // once, only after the exact proof, and only after the guard has removed
  // its own listeners — wiring it to broker.connect delays the broker until
  // auth completes. Returns false (and closes the socket) when the
  // concurrent-handshake bound is reached.
  begin(socket, onAuthorized) {
    if (this.#pending.size >= this.#maxPending) {
      try { socket.close(1013, 'Bridge handshake capacity reached; retry shortly.'); } catch {}
      return false;
    }
    const entry = {
      nonce: this.#nonceFactory(),
      timer: null,
      onAuthorized,
      onMessage: null,
      onClose: null,
      onError: null,
    };
    entry.onMessage = (raw) => this.#onMessage(socket, raw);
    entry.onClose = () => { this.#settle(socket); };
    entry.onError = () => { this.#settle(socket); };
    this.#pending.set(socket, entry);
    socket.on('message', entry.onMessage);
    socket.on('close', entry.onClose);
    socket.on('error', entry.onError);
    entry.timer = setTimeout(() => {
      this.#settle(socket);
      try { socket.close(1008, 'Pairing handshake timed out.'); } catch {}
    }, this.#timeoutMs);
    entry.timer.unref?.();
    try {
      // The challenge is the ONLY frame sent before authorization.
      socket.send(JSON.stringify({ type: 'auth_challenge', nonce: entry.nonce }));
    } catch {
      this.#settle(socket);
      try { socket.close(1011, 'Pairing handshake failed.'); } catch {}
      return false;
    }
    return true;
  }

  #onMessage(socket, raw) {
    const entry = this.#pending.get(socket);
    if (!entry) return;
    let message;
    try {
      message = JSON.parse(typeof raw === 'string' ? raw : raw.toString());
    } catch {
      this.#reject(socket, 'Pairing handshake failed.');
      return;
    }
    if (!message || typeof message !== 'object' || Array.isArray(message) || message.type !== 'auth_response') {
      this.#reject(socket, 'Pairing handshake failed.');
      return;
    }
    // Single-use: consume the nonce BEFORE verifying so the same proof can
    // never be processed twice, on this socket or any other.
    const { nonce, onAuthorized } = entry;
    this.#settle(socket);
    if (!verifyBridgeProof(this.#pairingToken, nonce, message.proof)) {
      try { socket.close(1008, 'Pairing rejected.'); } catch {}
      return;
    }
    try {
      // Authorize first: when the client sees auth_ok, the broker is already
      // attached and every subsequent frame is broker business.
      onAuthorized?.(socket);
      socket.send(JSON.stringify({ type: 'auth_ok' }));
    } catch {
      try { socket.close(1011, 'Pairing handshake failed.'); } catch {}
    }
  }

  #reject(socket, reason) {
    this.#settle(socket);
    try { socket.close(1008, reason); } catch {}
  }

  // Single cleanup funnel for every settlement path (proof, rejection,
  // timeout, disconnect, shutdown): drop the pending entry, clear the timer,
  // and remove every guard listener from the socket.
  #settle(socket) {
    const entry = this.#pending.get(socket);
    if (!entry) return null;
    this.#pending.delete(socket);
    if (entry.timer) clearTimeout(entry.timer);
    socket.removeListener('message', entry.onMessage);
    socket.removeListener('close', entry.onClose);
    socket.removeListener('error', entry.onError);
    return entry;
  }

  // Server shutdown: release every pending handshake without authorizing.
  close() {
    for (const socket of [...this.#pending.keys()]) {
      this.#settle(socket);
      try { socket.close(1001, 'Bridge shutting down.'); } catch {}
    }
  }
}

export function loadOrCreatePairingToken({ env = process.env, homeDirectory = homedir(), platform = process.platform } = {}) {
  if (Object.hasOwn(env, 'HERMES_BROWSER_TOKEN')) {
    if (!isValidPairingToken(env.HERMES_BROWSER_TOKEN)) {
      throw new Error('HERMES_BROWSER_TOKEN must be exactly 64 lowercase hexadecimal characters.');
    }
    return env.HERMES_BROWSER_TOKEN;
  }
  if (platform === 'win32') {
    throw new Error('Pairing token files are not supported on win32 until owner/system ACL evidence exists; pass HERMES_BROWSER_TOKEN directly.');
  }

  const tokenFile = resolvePairingTokenPath({ env, homeDirectory });
  if (!tokenFile) return env.HERMES_BROWSER_TOKEN;
  const usingDefaultPath = !Object.hasOwn(env, 'HERMES_BROWSER_TOKEN_FILE');
  const directory = path.dirname(tokenFile);
  let directoryStat;
  try {
    directoryStat = lstatSync(directory);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (directoryStat && (!directoryStat.isDirectory() || directoryStat.isSymbolicLink())) {
    throw new Error('The bridge token directory must be a real directory.');
  }
  const tokenFileStat = inspectExistingTokenFile(tokenFile);
  if (tokenFileStat && directoryStat && usingDefaultPath && (directoryStat.mode & 0o077) !== 0) {
    throw new Error('The existing bridge token store is not private. Rotate the token and re-pair the extension.');
  }

  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!directoryStat || usingDefaultPath) {
    chmodSync(directory, 0o700);
  } else if ((directoryStat.mode & 0o777) !== 0o700) {
    throw new Error('The bridge token directory must have mode 0700.');
  }

  createTokenFile(tokenFile);
  return readExistingToken(tokenFile);
}

function prepareTokenDirectory(directory) {
  let directoryStat;
  try {
    directoryStat = lstatSync(directory);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    return { directoryCreated: true, permissionsNormalized: false };
  }
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
    throw new Error('The bridge token directory must be a real directory.');
  }
  let permissionsNormalized = false;
  if ((directoryStat.mode & 0o077) !== 0) {
    try {
      chmodSync(directory, 0o700);
      permissionsNormalized = true;
    } catch {
      throw new Error('The bridge token directory is not private and could not be set to 0700. Fix its permissions, then rotate the token again.');
    }
  }
  return { directoryCreated: false, permissionsNormalized };
}

function assertRegularTokenFile(tokenFile) {
  let fileStat;
  try {
    fileStat = lstatSync(tokenFile);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
    throw new Error('The bridge token file must be a regular file, not a symlink or directory. Replace it before rotating.');
  }
}

export function rotatePairingToken({ env = process.env, homeDirectory = homedir(), platform = process.platform } = {}) {
  if (Object.hasOwn(env, 'HERMES_BROWSER_TOKEN')) {
    throw new Error('Cannot rotate while HERMES_BROWSER_TOKEN is set; unset it or use a token file.');
  }
  if (platform === 'win32') {
    throw new Error('Pairing token files are not supported on win32 until owner/system ACL evidence exists; pass HERMES_BROWSER_TOKEN directly.');
  }
  const tokenFile = resolvePairingTokenPath({ env, homeDirectory });
  if (!tokenFile) throw new Error('No token file is available for rotation.');
  const { directoryCreated, permissionsNormalized } = prepareTokenDirectory(path.dirname(tokenFile));
  assertRegularTokenFile(tokenFile);

  const temporaryFile = `${tokenFile}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  const token = randomBytes(32).toString('hex');
  const descriptor = openSync(temporaryFile, 'wx', 0o600);
  try {
    writeFileSync(descriptor, `${token}\n`, 'utf8');
    fsyncSync(descriptor);
  } catch (error) {
    closeSync(descriptor);
    unlinkSync(temporaryFile);
    throw error;
  }
  closeSync(descriptor);

  try {
    renameSync(temporaryFile, tokenFile);
    chmodSync(tokenFile, 0o600);
  } catch (error) {
    try {
      unlinkSync(temporaryFile);
    } catch {
    }
    throw error;
  }

  return {
    token,
    tokenPath: tokenFile,
    directoryCreated,
    directoryPermissionsNormalized: permissionsNormalized,
  };
}

function createTokenFile(tokenFile) {
  const temporaryFile = `${tokenFile}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  const token = randomBytes(32).toString('hex');
  const descriptor = openSync(temporaryFile, 'wx', 0o600);
  try {
    writeFileSync(descriptor, `${token}\n`, 'utf8');
    fsyncSync(descriptor);
  } catch (error) {
    closeSync(descriptor);
    unlinkSync(temporaryFile);
    throw error;
  }
  closeSync(descriptor);

  try {
    linkSync(temporaryFile, tokenFile);
    chmodSync(tokenFile, 0o600);
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return false;
  } finally {
    unlinkSync(temporaryFile);
  }
}

function inspectExistingTokenFile(tokenFile) {
  let fileStat;
  try {
    fileStat = lstatSync(tokenFile);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
    throw new Error('The bridge token file must be a regular file.');
  }
  if ((fileStat.mode & 0o077) !== 0) {
    throw new Error('The existing bridge token store is not private. Rotate the token and re-pair the extension.');
  }
  return fileStat;
}

function readExistingToken(tokenFile) {
  inspectExistingTokenFile(tokenFile);
  chmodSync(tokenFile, 0o600);
  const token = readFileSync(tokenFile, 'utf8').trim();
  if (!isValidPairingToken(token)) {
    throw new Error('The bridge token file must contain exactly 64 lowercase hexadecimal characters.');
  }
  return token;
}
