import { createServer as createNetServer } from 'node:net';
import { execFile } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DEFAULT_LAUNCH_EXIT_TIMEOUT_MS } from '../src/launcher.mjs';
import { redactCredentialFragments } from './chrome-launch.mjs';

// --- REL-13 resource bounds for the live E2E harness -------------------------
//
// Diagnostic logs have a 1 MiB tail bound. Event buffers always have both a
// finite count and a finite serialized-byte bound. Ports are reserved by a
// live listener (or by the actual HTTP server), never by a probe which is
// closed before its consumer binds. The watchdog and child registry are
// deliberately usable during top-level setup, including an in-progress launch.

export const LOG_LIMIT_BYTES = 1024 * 1024; // 1 MiB per retained log/stream
export const CDP_EVENT_LIMIT = 10000; // retained CDP events per session
export const CDP_EVENT_BYTE_LIMIT = 8 * 1024 * 1024; // serialized CDP event tail
export const STDOUT_BUFFER_LIMIT_BYTES = 9 * 1024 * 1024; // includes an 8 MiB JSON-RPC frame + framing slack
export const ECHO_BODY_LIMIT_BYTES = 64 * 1024;
export const TEMP_DIR_PREFIX = 'hermes-live-e2e-';
export const WATCHDOG_EXIT_CODE = 3; // distinct from the generic failure code 1
export const DEFAULT_WATCHDOG_MS = 30 * 60 * 1000; // 30 minutes
const LOG_CHUNK_BYTES = 64 * 1024;

const RETRYABLE_RM_ERRORS = new Set(['ENOTEMPTY', 'EBUSY', 'EPERM', 'EAGAIN']);

function positiveInteger(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer (got ${value})`);
  }
  return value;
}

function finitePositiveInteger(value, label) {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${label} must be a finite positive integer (got ${value})`);
  }
  return value;
}

function isContinuationByte(value) {
  return (value & 0xc0) === 0x80;
}

function utf8ExpectedLength(lead) {
  if (lead <= 0x7f) return 1;
  if (lead >= 0xc2 && lead <= 0xdf) return 2;
  if (lead >= 0xe0 && lead <= 0xef) return 3;
  if (lead >= 0xf0 && lead <= 0xf4) return 4;
  return 0; // continuation, overlong lead, or outside Unicode
}

function isValidUtf8Continuation(lead, index, byte) {
  if (!isContinuationByte(byte)) return false;
  // Reject overlong encodings, surrogate code points, and values above
  // U+10FFFF instead of allowing Buffer.toString() to manufacture U+FFFD.
  if (index === 1 && lead === 0xe0) return byte >= 0xa0;
  if (index === 1 && lead === 0xed) return byte <= 0x9f;
  if (index === 1 && lead === 0xf0) return byte >= 0x90;
  if (index === 1 && lead === 0xf4) return byte <= 0x8f;
  return true;
}

export async function evaluateCdpWithRetry(cdp, expression, {
  attempts = 20,
  delayMs = 250,
  predicate = () => true,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  redact = (value) => String(value),
} = {}) {
  if (!cdp || typeof cdp.send !== 'function') throw new TypeError('a CDP sender is required');
  if (typeof expression !== 'string' || !expression) throw new TypeError('a non-empty expression is required');
  positiveInteger(attempts, 'evaluateCdpWithRetry attempts');
  if (!Number.isFinite(delayMs) || delayMs < 0) throw new TypeError('evaluateCdpWithRetry delayMs must be non-negative');
  if (typeof predicate !== 'function' || typeof sleepImpl !== 'function' || typeof redact !== 'function') {
    throw new TypeError('predicate, sleepImpl, and redact must be functions');
  }
  let lastError = 'unknown';
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const result = await cdp.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (result?.exceptionDetails) {
        lastError = result.exceptionDetails.text ?? 'CDP evaluation failed';
        continue;
      }
      const value = result?.result?.value;
      if (predicate(value)) return value;
      lastError = `Unexpected value: ${JSON.stringify(value)}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await sleepImpl(delayMs);
  }
  throw new Error(redact(`Could not evaluate in the options page: ${lastError}`));
}

/**
 * A UTF-8 byte-bounded log which retains the newest complete characters.
 * String and Buffer appends are accepted; split Buffer sequences remain
 * pending rather than being decoded as replacement characters. `tail()` counts
 * Unicode code points, not UTF-16 code units, so it cannot split a surrogate.
 */
export class BoundedLog {
  constructor(limitBytes = LOG_LIMIT_BYTES) {
    positiveInteger(limitBytes, 'BoundedLog limit');
    this.limitBytes = limitBytes;
    // Complete code points are kept in bounded chunks so trimming never cuts
    // through one. The newest incomplete code point is separate and explicitly
    // tracked; this is what makes arbitrary Buffer chunk boundaries safe.
    this.completeChunks = [];
    this.completeBytes = 0; // bytes in flushed completeChunks
    this.currentChunk = []; // complete bytes awaiting a bounded flush
    this.currentStart = 0; // prefix already trimmed without array splicing
    this.pending = null; // { lead, expected, bytes: number[] }
    this.discardRemaining = 0;
    this.bytesTotal = 0;
  }

  append(chunk) {
    const bytes = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(String(chunk), 'utf8');
    if (bytes.length === 0) return this;
    this.bytesTotal += bytes.length;
    for (const byte of bytes) this.#appendByte(byte);
    return this;
  }

  #appendByte(byte) {
    if (this.discardRemaining > 0) {
      if (isContinuationByte(byte)) {
        // The lead of this code point was trimmed earlier. Drop its remaining
        // continuations too, rather than letting them become a false U+FFFD.
        this.discardRemaining -= 1;
        return;
      }
      // Invalid input can resynchronize at a new lead/ASCII byte.
      this.discardRemaining = 0;
    }

    if (this.pending) {
      const pending = this.pending;
      const index = pending.bytes.length;
      if (!isValidUtf8Continuation(pending.lead, index, byte)) {
        // Drop the incomplete sequence and reprocess this byte as a possible
        // new lead. bytesDropped is derived from total minus retained bytes.
        this.pending = null;
        this.#appendByte(byte);
        return;
      }
      pending.bytes.push(byte);
      if (pending.bytes.length === pending.expected) {
        const complete = Buffer.from(pending.bytes);
        this.pending = null;
        this.#complete(complete);
      } else {
        this.#trimToLimit();
      }
      return;
    }

    const expected = utf8ExpectedLength(byte);
    if (expected === 1) {
      this.#completeByte(byte);
      return;
    }
    if (expected === 0) return; // invalid/orphan byte: account by not retaining it
    this.pending = { lead: byte, expected, bytes: [byte] };
    this.#trimToLimit();
  }

  #completeByte(byte) {
    if (this.currentChunk.length >= LOG_CHUNK_BYTES) this.#flushComplete();
    this.currentChunk.push(byte);
    if (this.currentChunk.length >= LOG_CHUNK_BYTES) this.#flushComplete();
    this.#trimToLimit();
  }

  #complete(bytes) {
    // Never flush in the middle of a multibyte code point: every chunk starts
    // at a UTF-8 lead byte, which makes prefix trimming inexpensive.
    if (this.currentChunk.length > 0 && this.currentChunk.length + bytes.length > LOG_CHUNK_BYTES) {
      this.#flushComplete();
    }
    for (const byte of bytes) this.currentChunk.push(byte);
    if (this.currentChunk.length >= LOG_CHUNK_BYTES) this.#flushComplete();
    this.#trimToLimit();
  }

  #flushComplete() {
    const retained = this.currentChunk.slice(this.currentStart);
    if (retained.length > 0) {
      const chunk = Buffer.from(retained);
      this.completeChunks.push(chunk);
      this.completeBytes += chunk.length;
    }
    this.currentChunk = [];
    this.currentStart = 0;
  }

  #dropCurrentPrefix(count) {
    if (count <= 0) return;
    const length = this.currentLength;
    if (count >= length) {
      this.currentChunk = [];
      this.currentStart = 0;
      return;
    }
    let offset = count;
    while (this.currentStart + offset < this.currentChunk.length
      && isContinuationByte(this.currentChunk[this.currentStart + offset])) offset += 1;
    this.currentStart += offset;
    if (this.currentStart >= this.currentChunk.length) {
      this.currentChunk = [];
      this.currentStart = 0;
    }
  }

  #dropCompletePrefix(count) {
    if (count <= 0) return;
    if (count >= this.completeBytes) {
      this.completeChunks = [];
      this.completeBytes = 0;
      return;
    }
    let remaining = count;
    while (remaining > 0 && this.completeChunks.length > 0) {
      const first = this.completeChunks[0];
      if (remaining >= first.length) {
        this.completeChunks.shift();
        this.completeBytes -= first.length;
        remaining -= first.length;
        continue;
      }
      let offset = remaining;
      // If the byte cut lands in a code point, drop that whole code point by
      // advancing to the next lead byte, matching the original tail policy.
      while (offset < first.length && isContinuationByte(first[offset])) offset += 1;
      const retained = first.subarray(offset);
      this.completeBytes -= offset;
      if (retained.length === 0) this.completeChunks.shift();
      else this.completeChunks[0] = retained;
      remaining = 0;
    }
  }

  #trimToLimit() {
    while (this.byteLength > this.limitBytes) {
      const excess = this.byteLength - this.limitBytes;
      // Oldest flushed chunks are dropped first, then the unflushed current
      // chunk. Neither path flushes merely because a trim occurred.
      if (this.completeBytes > 0) {
        this.#dropCompletePrefix(Math.min(excess, this.completeBytes));
        continue;
      }
      if (this.currentLength > 0) {
        this.#dropCurrentPrefix(Math.min(excess, this.currentLength));
        continue;
      }
      if (this.pending) {
        const pending = this.pending;
        // The lead was trimmed; discard the rest when it arrives in a later
        // chunk instead of retaining an orphaned continuation byte.
        this.discardRemaining = pending.expected - pending.bytes.length;
        this.pending = null;
        continue;
      }
      break;
    }
  }

  /** Last `maxChars` Unicode code points of the retained buffer. */
  tail(maxChars) {
    if (maxChars === Number.POSITIVE_INFINITY) return this.toString();
    const numeric = Number(maxChars);
    if (!Number.isFinite(numeric) || numeric <= 0) return '';
    const count = Math.floor(numeric);
    if (count <= 0) return '';
    return Array.from(this.toString()).slice(-count).join('');
  }

  toString() {
    const current = Buffer.from(this.currentChunk.slice(this.currentStart));
    return Buffer.concat([...this.completeChunks, current], this.completeBytes + current.length).toString('utf8');
  }

  // Read-only compatibility views retained for the original diagnostic API.
  get byteBuffer() {
    const current = Buffer.from(this.currentChunk.slice(this.currentStart));
    const pending = this.pending ? Buffer.from(this.pending.bytes) : Buffer.alloc(0);
    return Buffer.concat([...this.completeChunks, current, pending], this.byteLength);
  }

  get buffer() {
    return this.toString();
  }

  get currentLength() {
    return this.currentChunk.length - this.currentStart;
  }

  get byteLength() {
    return this.completeBytes + this.currentLength + (this.pending?.bytes.length ?? 0);
  }

  get bytesDropped() {
    return this.bytesTotal - this.byteLength;
  }

  get truncated() {
    return this.bytesDropped > 0;
  }
}

function serializationError(event, cause) {
  const detail = event === undefined ? 'undefined is not JSON serializable' : 'value is not JSON serializable';
  return new TypeError(`BoundedEvents ${detail}`, { cause });
}

/**
 * A finite, fail-closed event tail. Events are stored as JSON snapshots so the
 * accounted bytes cannot be changed by a later mutation of the caller's object.
 *
 * Serialization failures are rejected by default and counted in
 * `serializationErrors`/`rejectedCount`; `serializationPolicy: 'drop'` is
 * available for diagnostic streams which must stay alive under hostile input.
 * An event larger than `byteLimit` never evicts older valid events. The default
 * `oversizePolicy: 'reject'` throws a RangeError; `'drop'` drops just that
 * incoming event. Both policies update `oversizedCount`, `droppedCount`, and
 * byte metadata, so no input can bypass accounting or cause an empty-shift
 * crash.
 */
export class BoundedEvents {
  constructor({
    limit = CDP_EVENT_LIMIT,
    byteLimit = LOG_LIMIT_BYTES,
    oversizePolicy = 'reject',
    oversizedEventPolicy,
    onOversize,
    serializationPolicy = 'reject',
  } = {}) {
    this.limit = finitePositiveInteger(limit, 'BoundedEvents limit');
    this.byteLimit = finitePositiveInteger(byteLimit, 'BoundedEvents byteLimit');
    this.oversizePolicy = oversizedEventPolicy ?? onOversize ?? oversizePolicy;
    if (!['reject', 'drop'].includes(this.oversizePolicy)) {
      throw new Error(`BoundedEvents oversizePolicy must be 'reject' or 'drop' (got ${this.oversizePolicy})`);
    }
    if (!['reject', 'drop'].includes(serializationPolicy)) {
      throw new Error(`BoundedEvents serializationPolicy must be 'reject' or 'drop' (got ${serializationPolicy})`);
    }
    this.serializationPolicy = serializationPolicy;
    this.entries = []; // { event, size } JSON snapshots
    this.bytes = 0;
    this.bytesTotal = 0;
    this.droppedCount = 0;
    this.bytesDropped = 0;
    this.evictedCount = 0;
    this.oversizedCount = 0;
    this.rejectedCount = 0;
    this.serializationErrors = 0;
    this.lastRejection = null;
  }

  static #serialize(event) {
    if (event === undefined) throw serializationError(event);
    let json;
    try {
      json = JSON.stringify(event);
    } catch (error) {
      throw serializationError(event, error);
    }
    // JSON.stringify(undefined), functions, and symbols returns undefined.
    if (typeof json !== 'string') throw serializationError(event);
    let snapshot;
    try {
      snapshot = JSON.parse(json);
    } catch (error) {
      throw serializationError(event, error);
    }
    return { event: snapshot, size: Buffer.byteLength(json, 'utf8') };
  }

  #reject(kind, size = 0, cause = null) {
    this.rejectedCount += 1;
    this.droppedCount += 1;
    this.bytesDropped += size;
    if (kind === 'serialization') this.serializationErrors += 1;
    if (kind === 'oversized') this.oversizedCount += 1;
    this.lastRejection = { kind, size, cause };
  }

  push(event) {
    let serialized;
    try {
      serialized = BoundedEvents.#serialize(event);
    } catch (error) {
      this.#reject('serialization', 0, error);
      if (this.serializationPolicy === 'drop') return this;
      throw error;
    }
    const { event: snapshot, size } = serialized;
    this.bytesTotal += size;
    if (size > this.byteLimit) {
      this.#reject('oversized', size);
      if (this.oversizePolicy === 'drop') return this;
      throw new RangeError(`BoundedEvents event is oversized (${size} bytes > byteLimit ${this.byteLimit})`);
    }
    this.entries.push({ event: snapshot, size });
    this.bytes += size;
    while (this.entries.length > this.limit || this.bytes > this.byteLimit) {
      const dropped = this.entries.shift();
      // The incoming event was checked above, so this loop always has an entry
      // and terminates with both finite caps satisfied.
      this.bytes -= dropped.size;
      this.droppedCount += 1;
      this.evictedCount += 1;
      this.bytesDropped += dropped.size;
    }
    return this;
  }

  get length() {
    return this.entries.length;
  }

  get size() {
    return this.entries.length;
  }

  get byteLength() {
    return this.bytes;
  }

  get truncated() {
    return this.droppedCount > 0;
  }

  at(index) {
    const entry = this.entries.at(index);
    return entry ? entry.event : undefined;
  }

  toArray() {
    return this.entries.map((entry) => entry.event);
  }

  filter(predicate, thisArg) {
    return this.toArray().filter(predicate, thisArg);
  }

  some(predicate, thisArg) {
    return this.toArray().some(predicate, thisArg);
  }

  every(predicate, thisArg) {
    return this.toArray().every(predicate, thisArg);
  }

  find(predicate, thisArg) {
    return this.toArray().find(predicate, thisArg);
  }

  findIndex(predicate, thisArg) {
    return this.toArray().findIndex(predicate, thisArg);
  }

  map(mapper, thisArg) {
    return this.toArray().map(mapper, thisArg);
  }

  forEach(callback, thisArg) {
    this.toArray().forEach(callback, thisArg);
  }

  includes(value, fromIndex) {
    return this.toArray().includes(value, fromIndex);
  }

  indexOf(value, fromIndex) {
    return this.toArray().indexOf(value, fromIndex);
  }

  lastIndexOf(value, fromIndex) {
    return this.toArray().lastIndexOf(value, fromIndex);
  }

  slice(start, end) {
    return this.toArray().slice(start, end);
  }

  join(separator) {
    return this.toArray().join(separator);
  }

  reduce(...args) {
    return this.toArray().reduce(...args);
  }

  reduceRight(...args) {
    return this.toArray().reduceRight(...args);
  }

  clear() {
    this.entries = [];
    this.bytes = 0;
  }

  toJSON() {
    return this.toArray();
  }

  [Symbol.iterator]() {
    return this.toArray()[Symbol.iterator]();
  }
}

/**
 * Global watchdog. The timer is ref'd so it can interrupt a hung event loop.
 * Async onTimeout callbacks are observed and exposed as `completion`; callers
 * can await child termination before exiting with WATCHDOG_EXIT_CODE.
 */
export function createWatchdog({ timeoutMs, onTimeout, onError } = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`watchdog timeoutMs must be a positive number (got ${timeoutMs})`);
  }
  let fired = false;
  let timer = setTimeout(() => {
    fired = true;
    timer = null;
    try {
      const result = onTimeout?.();
      if (result && typeof result.then === 'function') {
        completion = Promise.resolve(result).catch((error) => {
          onError?.(error);
        });
      } else {
        completion = Promise.resolve();
      }
    } catch (error) {
      completion = Promise.reject(error).catch((caught) => onError?.(caught));
    }
  }, timeoutMs);
  let completion = Promise.resolve();
  return {
    get fired() {
      return fired;
    },
    get completion() {
      return completion;
    },
    cancel() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

/** Parse an explicit port override (HERMES_LIVE_E2E_PORT). Invalid/unset -> null (dynamic). */
export function resolvePreferredPort(value) {
  if (value === undefined || value === null || value === '') return null;
  const port = Number(value);
  if (!Number.isInteger(port) || port <= 0 || port >= 65536) return null;
  return port;
}

/** Parse a watchdog timeout override. Invalid/non-positive -> fallback. */
export function resolveWatchdogMs(value, fallback = DEFAULT_WATCHDOG_MS) {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms < 1) return fallback;
  return Math.floor(ms);
}

function validateListenPort(port) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`port must be an integer between 0 and 65535 (got ${port})`);
  }
}

async function bindServer(server, port, host) {
  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    try {
      server.listen(port, host);
    } catch (error) {
      server.off('error', onError);
      server.off('listening', onListening);
      reject(error);
    }
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('listener did not acquire a TCP port');
  return address.port;
}

function reservationFor(server, port, { preferredPort = null, fellBack = false, host = '127.0.0.1' } = {}) {
  let closePromise = null;
  const close = () => {
    if (closePromise) return closePromise;
    closePromise = new Promise((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      try {
        server.close(() => resolve());
        // HTTP keep-alive sockets must not make cleanup wait forever.
        server.closeAllConnections?.();
      } catch {
        resolve();
      }
    });
    return closePromise;
  };
  return {
    server,
    port,
    host,
    preferredPort,
    fellBack,
    close,
    release: close,
    address: () => server.address(),
    valueOf: () => port,
    toString: () => String(port),
  };
}

/**
 * Bind and retain a loopback listener. Pass an HTTP server as `options.server`
 * to bind the actual consumer directly to port 0. If an explicit preferred
 * port is occupied, warn and retain a new ephemeral listener instead.
 */
export async function reservePort(preferred = null, {
  server = createNetServer(),
  host = '127.0.0.1',
  warn = (...args) => console.warn(...args),
} = {}) {
  if (host !== '127.0.0.1' && host !== '::1') throw new Error('test listeners must be loopback-only');
  // Zero is the direct ephemeral-bind form, including for compatibility
  // callers of listenOnPort(0); only a non-zero value is an explicit override.
  const explicit = preferred !== null && preferred !== undefined && preferred !== 0;
  const requested = explicit ? preferred : 0;
  validateListenPort(requested);
  try {
    const port = await bindServer(server, requested, host);
    return reservationFor(server, port, { preferredPort: explicit ? requested : null, host });
  } catch (error) {
    if (!explicit || error?.code !== 'EADDRINUSE') {
      if (server.listening) await new Promise((resolve) => server.close(() => resolve()));
      throw error;
    }
    warn(`[live-e2e] preferred port ${requested} is occupied (EADDRINUSE); falling back to an ephemeral port.`);
    const port = await bindServer(server, 0, host);
    return reservationFor(server, port, { preferredPort: requested, fellBack: true, host });
  }
}

export async function closeWebSocketServer(webSocketServer, reservation) {
  if (!webSocketServer || typeof webSocketServer.close !== 'function') {
    throw new TypeError('a WebSocketServer is required');
  }
  if (!reservation || typeof reservation.close !== 'function') {
    throw new TypeError('a closable listener reservation is required');
  }
  // The installed ws version has no closeAllClients(). Terminate every client
  // explicitly before awaiting close(), otherwise open fixtures can block
  // cleanup forever and prevent the managed browser from being stopped.
  for (const client of webSocketServer.clients ?? []) {
    try {
      if (typeof client.terminate === 'function') client.terminate();
      else client.close?.();
    } catch {
      try { client.close?.(); } catch {}
    }
  }
  let failure = null;
  try {
    await new Promise((resolve, reject) => {
      try {
        webSocketServer.close((error) => error ? reject(error) : resolve());
      } catch (error) {
        reject(error);
      }
    });
  } catch (error) {
    failure = error;
  }
  try {
    await reservation.close();
  } catch (error) {
    failure ??= error;
  }
  if (failure) throw failure;
}

/** Compatibility name for callers which used listenOnPort; it now retains. */
export async function listenOnPort(port = 0, options = {}) {
  return reservePort(port, options);
}

/** Compatibility name for the old selector; the returned reservation is live. */
export async function selectPort(preferred = null, options = {}) {
  return reservePort(preferred, options);
}

/** Allocate several reservations while keeping every earlier listener alive. */
export async function reservePorts(preferredPorts = [], options = {}) {
  const reservations = [];
  try {
    for (const preferred of preferredPorts) {
      reservations.push(await reservePort(preferred, {
        ...options,
        server: options.serverFactory ? options.serverFactory() : undefined,
      }));
    }
    return reservations;
  } catch (error) {
    await Promise.all(reservations.map((reservation) => reservation.close()));
    throw error;
  }
}

/**
 * Byte-bounded newline framing for MCP stdout. Complete lines are consumed
 * before checking the retained suffix, so a legitimate 8 MiB frame is not
 * truncated. Overflow fails closed: the partial frame is discarded and
 * onOverflow receives an Error rather than parsing a corrupt prefix.
 */
export class BoundedLineBuffer {
  constructor({ maxBytes = STDOUT_BUFFER_LIMIT_BYTES, onLine = () => {}, onOverflow = () => {} } = {}) {
    this.maxBytes = finitePositiveInteger(maxBytes, 'BoundedLineBuffer maxBytes');
    this.onLine = onLine;
    this.onOverflow = onOverflow;
    this.buffer = Buffer.alloc(0);
    this.overflowed = false;
    this.discardingFrame = false;
  }

  get byteLength() {
    return this.buffer.length;
  }

  #overflow(message) {
    this.buffer = Buffer.alloc(0);
    this.overflowed = true;
    this.discardingFrame = true;
    this.onOverflow(new Error(message));
  }

  push(chunk) {
    let incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    while (incoming.length > 0) {
      if (this.discardingFrame) {
        const newline = incoming.indexOf(0x0a);
        if (newline === -1) return this;
        // The newline terminates the corrupt frame, not a new valid frame.
        incoming = incoming.subarray(newline + 1);
        this.discardingFrame = false;
        continue;
      }
      const newline = incoming.indexOf(0x0a);
      if (newline === -1) {
        // No frame completes in this chunk. Refuse before concatenating an
        // oversized suffix, so retained memory never exceeds maxBytes.
        if (this.buffer.length + incoming.length > this.maxBytes) {
          this.#overflow(`stdout buffer exceeds the ${this.maxBytes}-byte bound`);
          return this;
        }
        this.buffer = this.buffer.length === 0 ? Buffer.from(incoming) : Buffer.concat([this.buffer, incoming]);
        return this;
      }
      const lineLength = this.buffer.length + newline;
      if (lineLength > this.maxBytes) {
        this.#overflow(`stdout frame exceeds the ${this.maxBytes}-byte bound`);
        // Consume the terminating newline so a following frame in the same
        // chunk can be parsed without treating the overflow suffix as data.
        incoming = incoming.subarray(newline + 1);
        this.discardingFrame = false;
        continue;
      }
      const line = this.buffer.length === 0
        ? incoming.subarray(0, newline)
        : Buffer.concat([this.buffer, incoming.subarray(0, newline)], lineLength);
      this.buffer = Buffer.alloc(0);
      incoming = incoming.subarray(newline + 1);
      // Emit only complete, in-bound frames. An 8 MiB legitimate frame thus
      // reaches onLine intact rather than being truncated to fit the tail cap.
      this.onLine(line.toString('utf8'));
    }
    return this;
  }
}

/** A small pending-request map which owns and clears every timeout. */
export function createRequestTracker({ timeoutMs = 15000, label = 'MCP', firstId = 1, onCancel = null } = {}) {
  positiveInteger(timeoutMs, 'request timeoutMs');
  positiveInteger(firstId, 'request firstId');
  if (onCancel !== null && typeof onCancel !== 'function') {
    throw new TypeError('request tracker onCancel must be a function or null');
  }
  const pending = new Map();
  let nextId = firstId;

  function removeAbortListener(entry) {
    if (entry?.signal && entry?.onAbort) {
      entry.signal.removeEventListener('abort', entry.onAbort);
    }
  }

  function cancellationReason(signal, method) {
    if (signal?.reason instanceof Error) return signal.reason;
    const error = new Error(`${label} ${method} was cancelled.`);
    error.name = 'AbortError';
    return error;
  }

  function add(method, requestTimeoutMs = timeoutMs, signal = null) {
    positiveInteger(requestTimeoutMs, 'request timeoutMs');
    if (signal !== null && (typeof signal?.addEventListener !== 'function'
      || typeof signal?.removeEventListener !== 'function')) {
      throw new TypeError('request signal must be an AbortSignal-compatible object or null');
    }
    const id = nextId++;
    let entry;
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        removeAbortListener(entry);
        reject(new Error(`Timed out waiting for ${label} ${method}`));
      }, requestTimeoutMs);
      entry = { resolve, reject, timer, method, signal, onAbort: null };
      pending.set(id, entry);
      if (signal) {
        const onAbort = () => {
          if (!pending.has(id)) return;
          const reason = cancellationReason(signal, method);
          settle(id, reason);
          try { onCancel?.(id, reason); } catch {}
        };
        entry.onAbort = onAbort;
        if (signal.aborted) {
          // No request was written for this ID, so reject locally without
          // emitting a cancellation for an unknown server-side request.
          settle(id, cancellationReason(signal, method));
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }
    });
    return { id, promise };
  }

  function settle(id, error, value) {
    const entry = pending.get(id);
    if (!entry) return false;
    clearTimeout(entry.timer);
    pending.delete(id);
    removeAbortListener(entry);
    if (error) entry.reject(error instanceof Error ? error : new Error(String(error)));
    else entry.resolve(value);
    return true;
  }

  function rejectAll(error) {
    const reason = error instanceof Error ? error : new Error(String(error));
    for (const [id, entry] of [...pending.entries()]) {
      clearTimeout(entry.timer);
      pending.delete(id);
      removeAbortListener(entry);
      entry.reject(reason);
    }
  }

  return {
    pending,
    add,
    resolve: (id, value) => settle(id, null, value),
    reject: (id, error) => settle(id, error),
    rejectAll,
    clear: () => rejectAll(new Error(`${label} request tracker cleared`)),
    get size() { return pending.size; },
  };
}

/**
 * Fail-closed live-harness gate for the shared SEC-13 policy. The caller
 * supplies the policy from extension/sec13-policy.mjs; this helper deliberately
 * has no extension import so staged helpers remain usable before extension
 * staging. Dry-run planning stays unconfirmed and reports the real gate.
 */
export function assertLiveSec13Confirmation(policy, args = {}) {
  if (!policy || typeof policy.confirmationRequired !== 'boolean') {
    throw new TypeError('a SEC-13 policy with a boolean confirmationRequired field is required');
  }
  if (args.dry_run !== undefined && typeof args.dry_run !== 'boolean') {
    const error = new Error('dry_run must be a boolean.');
    error.code = 'VALIDATION';
    throw error;
  }
  const confirmationRequired = policy.confirmationRequired;
  if (args.dry_run !== true && confirmationRequired && args.confirm !== true) {
    const action = policy.action ? ` action ${String(policy.action)}` : '';
    const error = new Error(`${policy.tool ?? 'browser tool'}${action} requires confirm: true before real execution.`);
    error.code = 'CONFIRM_REQUIRED';
    error.confirmRequired = true;
    throw error;
  }
  return {
    confirm_required: confirmationRequired,
    confirmed: args.confirm === true,
    dry_run: args.dry_run === true,
  };
}

function childExited(child) {
  return !child || child.exitCode !== null || child.signalCode !== null;
}

function waitForChildExit(child, timeoutMs) {
  if (childExited(child)) return Promise.resolve(true);
  return new Promise((resolve) => {
    let timer;
    const done = (exited) => {
      clearTimeout(timer);
      child.off('exit', onExit);
      child.off('close', onExit);
      resolve(exited);
    };
    const onExit = () => done(true);
    timer = setTimeout(() => done(false), timeoutMs);
    child.once('exit', onExit);
    child.once('close', onExit);
  });
}

function processGroupExists(pgid, killImpl) {
  try {
    killImpl(-pgid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

async function waitForProcessGroupExit(pgid, timeoutMs, killImpl) {
  const deadline = Date.now() + timeoutMs;
  while (processGroupExists(pgid, killImpl)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await new Promise((resolve) => setTimeout(resolve, Math.min(10, remaining)));
  }
  return true;
}

/**
 * Terminate one child, escalating after a bounded grace period and awaiting
 * exit. With awaitGroup, the detached process group must also be empty; an
 * exited group leader must never hide a surviving server-owned Chrome.
 */
export async function terminateChild(child, {
  detached = false,
  awaitGroup = false,
  graceMs = 250,
  killImpl = (...args) => process.kill(...args),
} = {}) {
  positiveInteger(graceMs, 'child graceMs');
  if (awaitGroup && (!detached || !Number.isInteger(child?.pid) || child.pid <= 0)) {
    throw new Error('awaitGroup requires a detached child with a positive pid');
  }
  const pgid = awaitGroup ? child.pid : null;
  if (childExited(child) && (!pgid || !processGroupExists(pgid, killImpl))) {
    return { exited: true, signal: null };
  }
  const signal = (name) => {
    try {
      if (detached && child.pid) killImpl(-child.pid, name);
      else if (typeof child.kill === 'function') child.kill(name);
    } catch {
      try { child.kill?.(name); } catch {}
    }
  };
  const waitForExit = async () => {
    const childDone = childExited(child) ? true : await waitForChildExit(child, graceMs);
    const groupDone = pgid ? await waitForProcessGroupExit(pgid, graceMs, killImpl) : true;
    return { childDone, groupDone };
  };

  signal('SIGTERM');
  let { childDone, groupDone } = await waitForExit();
  let escalated = false;
  if ((!childDone && !childExited(child)) || (!groupDone && pgid && processGroupExists(pgid, killImpl))) {
    escalated = true;
    signal('SIGKILL');
    ({ childDone, groupDone } = await waitForExit());
  }
  const exited = (childDone || childExited(child)) && groupDone;
  return { exited, signal: exited ? (escalated ? 'SIGKILL' : 'SIGTERM') : null };
}

/**
 * Registry for all long-lived work. trackChild() is safe before a launch
 * promise resolves; close() drains children which appear while cleanup is in
 * progress and awaits each termination instead of firing-and-forgetting.
 */
export function createChildRegistry({ graceMs = 250 } = {}) {
  positiveInteger(graceMs, 'child graceMs');
  const children = new Map();
  const cleanups = new Set();
  const pending = new Set();
  const errors = [];
  let closing = false;
  let closePromise = null;

  function observe(promise) {
    const wrapped = Promise.resolve(promise).catch((error) => {
      errors.push(error);
    });
    pending.add(wrapped);
    wrapped.then(() => pending.delete(wrapped), () => pending.delete(wrapped));
    return wrapped;
  }

  function trackChild(child, { detached = false, awaitGroup = false } = {}) {
    if (!child) return child;
    if (awaitGroup && (!detached || !Number.isInteger(child.pid) || child.pid <= 0)) {
      throw new Error('awaitGroup requires a detached child with a positive pid');
    }
    children.set(child, { detached, awaitGroup });
    // A group leader can exit while its Chrome remains alive. Retain group-
    // owned children until close() has proved the entire group is gone.
    child.once?.('exit', () => { if (!awaitGroup) children.delete(child); });
    if (closing) observe(terminateChild(child, { detached, awaitGroup, graceMs }));
    return child;
  }

  function trackCleanup(callback) {
    if (typeof callback !== 'function') throw new TypeError('cleanup callback must be a function');
    cleanups.add(callback);
    if (closing) {
      cleanups.delete(callback);
      observe(Promise.resolve().then(callback));
    }
    return () => cleanups.delete(callback);
  }

  function close() {
    if (closePromise) return closePromise;
    closing = true;
    closePromise = (async () => {
      // Drain to a fixed point: a launch/broker can register more work while
      // an earlier child or cleanup is being awaited.
      while (cleanups.size > 0 || children.size > 0 || pending.size > 0) {
        while (cleanups.size > 0) {
          const callbacks = [...cleanups];
          cleanups.clear();
          for (const callback of callbacks) await observe(Promise.resolve().then(callback));
        }
        const batch = [...children.entries()];
        if (batch.length > 0) {
          await Promise.all(batch.map(([child, options]) => observe((async () => {
            try {
              const result = await terminateChild(child, { ...options, graceMs });
              if (!result.exited) errors.push(new Error(`child ${child.pid ?? '<unknown>'} did not exit after SIGKILL`));
            } finally {
              children.delete(child);
            }
          })())));
        }
        if (pending.size > 0) await Promise.all([...pending]);
      }
      return { errors };
    })();
    return closePromise;
  }

  return {
    children,
    cleanups,
    trackChild,
    trackCleanup,
    close,
    killAll: close,
    get closing() { return closing; },
  };
}

/**
 * Execute a file while making its ChildProcess visible to the registry before
 * the returned promise can be awaited. execFile owns its own timeout/maxBuffer
 * timers; registry.close() can therefore terminate and reap this work during a
 * watchdog or top-level setup failure just like a directly spawned child.
 */
export function runRegisteredFile(registry, file, args = [], options = {}) {
  if (!registry || typeof registry.trackChild !== 'function') {
    throw new TypeError('runRegisteredFile requires a child registry');
  }
  if (typeof file !== 'string' || !file) throw new TypeError('runRegisteredFile requires a file');
  if (options.maxBuffer !== undefined) positiveInteger(options.maxBuffer, 'runRegisteredFile maxBuffer');
  if (options.timeout !== undefined && (!Number.isFinite(options.timeout) || options.timeout <= 0)) {
    throw new Error('runRegisteredFile timeout must be a positive finite number');
  }
  return new Promise((resolve, reject) => {
    let child = null;
    try {
      child = execFile(file, args, options, (error, stdout, stderr) => {
        if (error) {
          // Keep diagnostics available to the caller without changing the
          // process error's code/signal semantics.
          error.stdout = stdout;
          error.stderr = stderr;
          reject(error);
        } else {
          resolve({ stdout, stderr });
        }
      });
      // execFile returns the ChildProcess synchronously, before its callback
      // can settle, so launch-in-progress cleanup cannot miss this child.
      registry.trackChild(child, { detached: options.detached === true });
    } catch (error) {
      try { child?.kill?.('SIGKILL'); } catch {}
      reject(error);
    }
  });
}

const BRIDGE_LISTENING_PREFIX = 'hermes-browser: bridge listening on ';
const STAGED_TEXT_EXTENSIONS = new Set(['.json', '.js', '.mjs', '.cjs', '.html', '.css', '.txt', '.md']);

function invalidBridgeEndpoint() {
  // Never include the candidate line: a malformed endpoint can contain a
  // credential canary and must not be copied into logs or error messages.
  return new Error('Invalid secret-free loopback bridge endpoint line');
}

/** Parse the server's existing secret-free listening line, never a probe. */
export function parseBridgeListeningLine(line) {
  if (typeof line !== 'string') throw new TypeError('bridge endpoint line must be a string');
  if (!line.startsWith(BRIDGE_LISTENING_PREFIX)) return null;
  const raw = line.slice(BRIDGE_LISTENING_PREFIX.length).trim();
  if (!raw || raw.length > 2048 || /\s/.test(raw)) throw invalidBridgeEndpoint();
  let parsed;
  try {
    parsed = new URL(/^https?:\/\//.test(raw) ? raw : `http://${raw}`);
  } catch {
    throw invalidBridgeEndpoint();
  }
  const hostname = parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
    ? parsed.hostname.slice(1, -1)
    : parsed.hostname;
  const port = Number(parsed.port);
  if (parsed.protocol !== 'http:' || !['127.0.0.1', '::1'].includes(hostname)
    || !parsed.port || !Number.isInteger(port) || port <= 0 || port > 65535
    || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
    throw invalidBridgeEndpoint();
  }
  return { endpoint: `http://${parsed.host}`, port };
}

/** Wait for the actual bound endpoint while owning every wait timer/listener. */
export function waitForBridgeEndpoint(child, { timeoutMs = 20000, maxLineBytes = 4096 } = {}) {
  positiveInteger(timeoutMs, 'bridge endpoint timeoutMs');
  finitePositiveInteger(maxLineBytes, 'bridge endpoint maxLineBytes');
  if (!child?.stderr || typeof child.stderr.on !== 'function' || typeof child.once !== 'function') {
    throw new TypeError('waitForBridgeEndpoint requires a spawned server with stderr');
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    let parser = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      child.stderr.off('data', onData);
      child.stderr.off('error', onError);
      child.off('error', onError);
      child.off('exit', onExit);
    };
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk) => { if (!settled) parser.push(chunk); };
    const onError = (error) => finish(error);
    const onExit = (code, signal) => finish(new Error(`Bridge server exited before reporting its actual endpoint (${code}/${signal})`));
    parser = new BoundedLineBuffer({
      maxBytes: maxLineBytes,
      onLine: (line) => {
        if (settled) return;
        let actual;
        try { actual = parseBridgeListeningLine(line); } catch (error) { finish(error); return; }
        if (actual) finish(null, actual);
      },
      onOverflow: (error) => finish(error),
    });
    timer = setTimeout(() => finish(new Error('Timed out waiting for the actual bridge endpoint')), timeoutMs);
    child.stderr.on('data', onData);
    child.stderr.once('error', onError);
    child.once('error', onError);
    child.once('exit', onExit);
  });
}

function validateStageRoots(sourceRoot, destinationRoot) {
  if (typeof sourceRoot !== 'string' || typeof destinationRoot !== 'string'
    || !sourceRoot || !destinationRoot) throw new Error('staging source and destination roots are required');
  const source = path.resolve(sourceRoot);
  const destination = path.resolve(destinationRoot);
  if (source === destination || source.startsWith(`${destination}${path.sep}`)
    || destination.startsWith(`${source}${path.sep}`)) {
    throw new Error('staging roots must be distinct, non-nested directories');
  }
  return { source, destination };
}

function assertStageEntry(source, destination) {
  if (!existsSync(source)) throw new Error(`staging source is missing: ${source}`);
  if (existsSync(destination)) throw new Error(`staging destination already exists: ${destination}`);
}

/**
 * Copy the shipped server/resources byte-for-byte into an owned synthetic
 * root. The extension is deliberately absent until stageExtensionDirectory()
 * receives the actual bound port. node_modules is only the pinned executable
 * dependency link, never an input/output capture root.
 */
export function stageServerResources({
  sourceRoot,
  destinationRoot,
  platform = process.platform,
  symlinkImpl = symlinkSync,
}) {
  const { source, destination } = validateStageRoots(sourceRoot, destinationRoot);
  const directories = ['server', 'scripts', 'src', 'vendor'];
  const files = ['package.json', 'package-lock.json'];
  for (const entry of [...directories, ...files]) {
    assertStageEntry(path.join(source, entry), path.join(destination, entry));
  }
  assertStageEntry(path.join(source, 'node_modules'), path.join(destination, 'node_modules'));
  if (existsSync(path.join(destination, 'extension'))) {
    throw new Error('extension must be staged only after actual endpoint discovery');
  }
  mkdirSync(destination, { recursive: true });
  for (const entry of [...directories, ...files]) {
    cpSync(path.join(source, entry), path.join(destination, entry), {
      recursive: true,
      force: false,
      errorOnExist: true,
    });
  }
  symlinkImpl(
    path.join(source, 'node_modules'),
    path.join(destination, 'node_modules'),
    platform === 'win32' ? 'junction' : 'dir',
  );
  return {
    resourceRoot: destination,
    serverPath: path.join(destination, 'server', 'standalone.cjs'),
    extensionDir: path.join(destination, 'extension'),
  };
}

/** Stage the extension only after the actual port is known; source is read-only. */
export function stageExtensionDirectory({ sourceRoot, destinationRoot, port }) {
  const { source, destination } = validateStageRoots(sourceRoot, destinationRoot);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('a real bound bridge port is required');
  const sourceExtension = path.join(source, 'extension');
  const destinationExtension = path.join(destination, 'extension');
  assertStageEntry(sourceExtension, destinationExtension);
  cpSync(sourceExtension, destinationExtension, { recursive: true, force: false, errorOnExist: true });
  const replacePort = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error('extension staging rejects symbolic links');
      if (entry.isDirectory()) replacePort(file);
      else if (STAGED_TEXT_EXTENSIONS.has(path.extname(file))) {
        const text = readFileSync(file, 'utf8');
        if (text.includes('8766')) writeFileSync(file, text.split('8766').join(String(port)));
      }
    }
  };
  replacePort(destinationExtension);
  return destinationExtension;
}

/** Find exactly one regular, same-UID, no-follow 0600 launch credential file. */
export async function findLaunchCredentialFile(profileDir, {
  platform = process.platform,
  lstat: lstatImpl = lstat,
  realpath: realpathImpl = realpath,
  readdir: readdirImpl = readdir,
} = {}) {
  if (typeof profileDir !== 'string' || !profileDir) throw new Error('a synthetic launch profile is required');
  const profile = path.resolve(profileDir);
  if (platform === 'win32') {
    throw new Error('Launch credential files are not supported on win32 until owner/system ACL evidence exists.');
  }
  const entries = await readdirImpl(profile, { withFileTypes: true });
  const matches = [];
  for (const entry of entries) {
    if (!/^\.hermes-cdp-[a-f0-9]{32}\.token$/.test(entry.name)) continue;
    const file = path.join(profile, entry.name);
    const info = await lstatImpl(file);
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    if (info.isSymbolicLink() || !info.isFile() || (info.mode & 0o777) !== 0o600
      || (uid !== null && info.uid !== uid) || info.size <= 0 || info.size > 4096) {
      throw new Error('launch credential file must be a same-UID regular 0600 file of bounded size');
    }
    const [profileReal, fileReal] = await Promise.all([realpathImpl(profile), realpathImpl(file)]);
    if (path.dirname(fileReal) !== profileReal) throw new Error('launch credential file escapes its synthetic profile');
    matches.push(file);
  }
  if (matches.length !== 1) throw new Error('expected exactly one generated 0600 credential file in the synthetic launch profile');
  return matches[0];
}

const LAUNCH_SECRET_KEYS = new Set([
  'credential', 'cdpCredential', 'token', 'cdpToken', 'authToken',
  'tokenFile', 'credentialFile', 'cdpTokenFile', 'cdpCredentialFile',
]);

function assertLaunchStatusSecretFree(status, credential = null) {
  const seen = new WeakSet();
  const visit = (value) => {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    for (const [key, nested] of Object.entries(value)) {
      if (LAUNCH_SECRET_KEYS.has(key)) throw new Error('browser_launch status exposed credential material');
      visit(nested);
    }
  };
  visit(status);
  if (credential && JSON.stringify(status).includes(credential)) {
    throw new Error('browser_launch status exposed credential material');
  }
}

/** Start through the server launcher and read only its synthetic 0600 file. */
export async function startServerOwnedLaunch({
  callTool,
  profileDir,
  headless,
  url,
  timeoutMs = 20000,
  resolveConfig,
  signal = null,
  platform = process.platform,
  lstat: lstatImpl,
  realpath: realpathImpl,
  readdir: readdirImpl,
}) {
  if (typeof callTool !== 'function' || typeof resolveConfig !== 'function') {
    throw new TypeError('server-owned launch requires callTool and resolveConfig');
  }
  if (typeof profileDir !== 'string' || !profileDir || typeof url !== 'string' || !url
    || typeof headless !== 'boolean') throw new Error('invalid server-owned launch arguments');
  positiveInteger(timeoutMs, 'server-owned launch timeoutMs');
  const profile = path.resolve(profileDir);
  // Give the server tool at least a minute: Chrome startup can legitimately
  // take longer on cold runners, and the client must not outlive it.
  const effectiveLaunchTimeoutMs = Math.max(timeoutMs, 60000);
  // No endpoint, credential, token file, or environment fallback is accepted.
  const args = {
    action: 'start',
    confirm: true,
    profile: profile,
    headless,
    url,
    timeout_ms: effectiveLaunchTimeoutMs,
    pair: false,
  };
  const clientTimeoutMs = effectiveLaunchTimeoutMs;
  const status = signal === null
    ? await callTool('browser_launch', args, { timeoutMs: clientTimeoutMs })
    : await callTool('browser_launch', args, { signal, timeoutMs: clientTimeoutMs });
  if (!status || status.running !== true || status.paired !== false
    || status.transport !== 'remote-debugging-pipe'
    || !Number.isInteger(status.pid) || status.pid <= 0
    || typeof status.endpoint !== 'string' || typeof status.profile !== 'string'
    || path.resolve(status.profile) !== profile) {
    throw new Error('browser_launch returned an invalid server-owned launch status');
  }
  assertLaunchStatusSecretFree(status);
  const tokenFile = await findLaunchCredentialFile(profile, {
    platform,
    lstat: lstatImpl,
    realpath: realpathImpl,
    readdir: readdirImpl,
  });
  const remoteConfig = await resolveConfig({ endpoint: status.endpoint, tokenFile, env: {}, platform });
  if (!remoteConfig || remoteConfig.endpoint !== status.endpoint.replace(/\/+$/, '')) {
    throw new Error('server-owned launch endpoint and direct-proof remoteConfig disagree');
  }
  assertLaunchStatusSecretFree(status, remoteConfig.credential);
  return { status, remoteConfig, tokenFile };
}

/** Reject ambiguous launcher results without serializing potentially sensitive status. */
export function assertCleanStopResult(status) {
  if (status?.stopped === false) {
    throw new Error('Browser launch stop returned stopped:false; cleanup is not clean.');
  }
  if (!status || status.running !== false || status.stopped !== true) {
    throw new Error('Browser launch stop did not return a clean, actually stopped result.');
  }
  return status;
}

/**
 * Adapt BrowserLauncher's real onSpawn/stop API to the live child registry.
 * Registration is synchronous and happens before the observer or any readiness
 * await. BrowserLauncher owns signalling/escalation; this adapter only makes
 * the child visible to the outer registry and verifies actual exit afterward.
 */
export function createLaunchSupervision(registry, { onSpawn: observer = null, exitTimeoutMs = DEFAULT_LAUNCH_EXIT_TIMEOUT_MS } = {}) {
  if (!registry || typeof registry.trackChild !== 'function') {
    throw new TypeError('launch supervision requires a child registry');
  }
  if (observer !== null && typeof observer !== 'function') {
    throw new TypeError('launch supervision observer must be a function or null');
  }
  positiveInteger(exitTimeoutMs, 'launch supervision exitTimeoutMs');
  const children = new Set();
  const onSpawn = (child, context = {}) => {
    if (!child || !Number.isInteger(child.pid) || child.pid <= 0) {
      throw new Error('SEC-08 onSpawn requires a child with an immediately available positive PID.');
    }
    if (context.detached !== false) {
      throw new Error('SEC-08 supervised Chrome must use detached:false.');
    }
    // Chrome shares the server group. It is not a second detached group leader;
    // the server itself remains registered separately with awaitGroup:true.
    registry.trackChild(child, { detached: false, awaitGroup: false });
    children.add(child);
    return observer ? observer(child, context) : undefined;
  };
  const stopLauncher = async (launcher, { timeoutMs = exitTimeoutMs } = {}) => {
    if (!launcher || typeof launcher.stop !== 'function') {
      throw new TypeError('launch supervision requires launcher.stop()');
    }
    positiveInteger(timeoutMs, 'launch supervision stop timeoutMs');
    const result = await launcher.stop();
    assertCleanStopResult(result);
    const pending = [...children].filter((child) => !childExited(child));
    if (pending.length > 0) {
      const exits = await Promise.all(pending.map((child) => waitForChildExit(child, timeoutMs)));
      if (exits.some((exited) => !exited)) {
        throw new Error('Browser launcher reported a clean stop before actual Chrome exit.');
      }
    }
    return result;
  };
  return { onSpawn, stopLauncher, children };
}

/** Stop the managed launch and preserve a real idle checkpoint for the suite. */
export async function stopServerOwnedLaunch({ callTool }) {
  if (typeof callTool !== 'function') throw new TypeError('callTool is required');
  const status = await callTool('browser_launch', { action: 'stop', confirm: true });
  return assertCleanStopResult(status);
}

/**
 * Cleanup only a launch which still needs a stop. A confirmed idle checkpoint
 * is idempotent and must not abort a newer controller or issue a second stop.
 * Required cleanups retain stopServerOwnedLaunch's fail-closed result checks.
 */
export async function cleanupServerOwnedLaunch({ required, controller = null, reason = null, callTool } = {}) {
  if (typeof required !== 'boolean') throw new TypeError('required must be a boolean');
  if (typeof callTool !== 'function') throw new TypeError('callTool is required');
  if (!required) return { running: false, stopped: true, alreadyStopped: true };
  controller?.abort(reason ?? new Error('Live E2E cleanup cancelled browser launch.'));
  return stopServerOwnedLaunch({ callTool });
}

/** Create an explicit policy for the single live-E2E-owned temporary directory. */
export function createTempDirPolicy({
  root = tmpdir(),
  keep = false,
  maxRetries = 5,
  retryDelayMs = 100,
  uid = typeof process.getuid === 'function' ? process.getuid() : null,
} = {}) {
  if (typeof root !== 'string' || !root) throw new Error('temp policy root is required');
  if (!Number.isInteger(maxRetries) || maxRetries < 0) throw new Error('temp maxRetries must be a non-negative integer');
  if (!Number.isFinite(retryDelayMs) || retryDelayMs < 0) throw new Error('temp retryDelayMs must be non-negative');
  return Object.freeze({
    root: path.resolve(root),
    prefix: TEMP_DIR_PREFIX,
    keep: keep === true,
    maxRetries,
    retryDelayMs,
    uid,
  });
}

/** Resolve policy from explicit live-E2E environment variables only. */
export function resolveTempDirPolicy(env = process.env) {
  const keepValue = String(env.HERMES_LIVE_E2E_KEEP ?? env.HERMES_LIVE_KEEP ?? '').toLowerCase();
  const retries = env.HERMES_LIVE_E2E_TEMP_RETRIES === undefined ? 5 : Number(env.HERMES_LIVE_E2E_TEMP_RETRIES);
  return createTempDirPolicy({
    root: env.HERMES_LIVE_E2E_TEMP_ROOT || tmpdir(),
    keep: ['1', 'true', 'yes'].includes(keepValue),
    maxRetries: Number.isInteger(retries) && retries >= 0 ? retries : 5,
  });
}

async function assertOwnedTempDir(directory, policy, {
  lstatImpl = lstat,
  realpathImpl = realpath,
  statImpl = stat,
} = {}) {
  if (typeof directory !== 'string' || !directory) throw new Error('owned temp directory is required');
  const resolved = path.resolve(directory);
  if (path.dirname(resolved) !== policy.root || !path.basename(resolved).startsWith(policy.prefix)
    || path.basename(resolved) === policy.prefix) {
    throw new Error(`refusing to remove a path outside the owned ${policy.prefix} temp root: ${resolved}`);
  }
  const info = await lstatImpl(resolved);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`owned temp path is not a real directory: ${resolved}`);
  if (policy.uid !== null && info.uid !== policy.uid) throw new Error(`owned temp path has a different UID: ${resolved}`);
  const [rootReal, directoryReal] = await Promise.all([realpathImpl(policy.root), realpathImpl(resolved)]);
  if (path.dirname(directoryReal) !== rootReal) throw new Error(`owned temp realpath escapes its root: ${resolved}`);
  if (!(await statImpl(directoryReal)).isDirectory()) throw new Error(`owned temp path is not a directory: ${resolved}`);
  return resolved;
}

export async function makeOwnedTempDir(policy) {
  if (!policy?.root || !policy?.prefix) throw new Error('a temp policy is required');
  await mkdir(policy.root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(path.join(policy.root, policy.prefix));
  await assertOwnedTempDir(directory, policy);
  return directory;
}

/**
 * Remove only a validated owned directory. Unlike the old nested rmSync catch,
 * transient errors reach this loop and are retried; other errors are surfaced.
 */
export async function cleanupOwnedTempDir(directory, policy, {
  rmImpl = rm,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  lstatImpl = lstat,
  realpathImpl = realpath,
} = {}) {
  // Every filesystem seam passes through the same lexical, UID, no-follow,
  // and realpath checks; test doubles cannot bypass the production policy.
  try {
    await assertOwnedTempDir(directory, policy, { lstatImpl, realpathImpl });
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { removed: false, reason: 'already-absent', path: path.resolve(directory), attempts: 0 };
    }
    throw error;
  }
  const resolved = path.resolve(directory);
  if (policy.keep) return { removed: false, reason: 'keep', path: resolved, attempts: 0 };
  let attempts = 0;
  for (;;) {
    attempts += 1;
    try {
      await rmImpl(resolved, { recursive: true, force: true });
      return { removed: true, reason: 'removed', path: resolved, attempts };
    } catch (error) {
      if (error?.code === 'ENOENT') return { removed: false, reason: 'already-absent', path: resolved, attempts };
      if (!RETRYABLE_RM_ERRORS.has(error?.code) || attempts > policy.maxRetries) throw error;
      await sleepImpl(policy.retryDelayMs);
    }
  }
}

/** Read at most limitBytes from an HTTP request without retaining overflow. */
export async function readBoundedBody(request, { limitBytes = ECHO_BODY_LIMIT_BYTES } = {}) {
  finitePositiveInteger(limitBytes, 'request body limitBytes');
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    let tooLarge = false;
    const cleanup = () => {
      request.off('data', onData);
      request.off('end', onEnd);
      request.off('error', onError);
      request.off('aborted', onAborted);
    };
    const onData = (chunk) => {
      if (settled || tooLarge) return;
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += bytes.length;
      if (total > limitBytes) {
        tooLarge = true;
        chunks.length = 0;
        settled = true;
        const error = new Error(`request body exceeds the ${limitBytes}-byte bound`);
        error.code = 'ERR_BODY_TOO_LARGE';
        error.statusCode = 413;
        cleanup();
        // Drain without retaining data so the server can send its 413 response.
        request.on('data', () => {});
        request.on('error', () => {});
        request.resume();
        reject(error);
        return;
      }
      chunks.push(bytes);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, total));
    };
    const onError = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onAborted = () => onError(new Error('request body was aborted'));
    request.on('data', onData);
    request.once('end', onEnd);
    request.once('error', onError);
    request.once('aborted', onAborted);
  });
}

/** Explicit attachment state: confirmed select() is the only attach path. */
export function createTabAttachmentTracker() {
  const attached = new Set();
  let selectedTabId = null;
  function validate(tabId) {
    if (!Number.isInteger(tabId) || tabId < 1) throw new TypeError('Tab ID must be a positive integer.');
    return tabId;
  }
  return {
    attached,
    select(tabId, { confirm = false } = {}) {
      validate(tabId);
      if (confirm !== true) throw new Error('browser_select_tab requires confirm: true before attaching.');
      attached.add(tabId);
      selectedTabId = tabId;
      return tabId;
    },
    detach(tabId) {
      validate(tabId);
      attached.delete(tabId);
      if (selectedTabId === tabId) selectedTabId = null;
    },
    assertAttached(tabId = selectedTabId) {
      validate(tabId);
      if (!attached.has(tabId)) throw new Error(`Tab ${tabId} is not attached; call browser_select_tab explicitly first.`);
      return tabId;
    },
    get selectedTabId() { return selectedTabId; },
    get attachedTabIds() { return [...attached]; },
  };
}

/** Build a sanitized environment with explicit synthetic REA input/output roots. */
export function createReaEnvironment(env = {}, root) {
  const roots = (Array.isArray(root) ? root : [root]).map((entry) => {
    if (typeof entry !== 'string' || !entry) throw new Error('an explicit REA synthetic root is required');
    return path.resolve(entry);
  });
  if (roots.length === 0) throw new Error('at least one explicit REA synthetic root is required');
  const clean = { ...env };
  delete clean.REA_CLI;
  clean.HERMES_BROWSER_INPUT_ROOT = roots.join(path.delimiter);
  clean.HERMES_BROWSER_OUTPUT_ROOT = roots.join(path.delimiter);
  return clean;
}

/** Construct confirmed REA CLI arguments; no implicit run is possible. */
export function createReaRunArgs({ captureDir, outDir, confirm = false, force = false } = {}) {
  if (typeof captureDir !== 'string' || !captureDir) throw new Error('REA captureDir is required');
  if (confirm !== true) throw new Error('REA run requires explicit confirm: true');
  const args = [captureDir, '--run', '--confirm', '--json'];
  if (outDir !== undefined && outDir !== null) {
    if (typeof outDir !== 'string' || !outDir) throw new Error('REA outDir must be a non-empty path');
    args.push('--out-dir', outDir);
  }
  if (force === true) args.push('--force');
  return args;
}

// --- Live options-page pairing: write-only token input ---------------------
//
// The token is never interpolated into JavaScript. Static Runtime.evaluate
// calls only focus/readiness/submit/state/clear operations; the sole
// token-bearing CDP command is Input.insertText.params.text. The transient DOM value
// and this local CDP input remain the accepted SEC-13-PAIRING-DOM-01 residual.
export const LIVE_PAIRING_MANUAL_INPUT_REQUIRED = 'ERR_HERMES_PAIRING_MANUAL_INPUT_REQUIRED';
const LIVE_PAIRING_REDACTED = '[redacted-pairing-token]';
const LIVE_PAIRING_DEFAULT_TIMEOUT_MS = 30000;
const LIVE_PAIRING_DEFAULT_RETRY_MS = 500;

export function redactLivePairingText(value, token, credential = null) {
  let text;
  try {
    text = value instanceof Error
      ? value.message
      : typeof value === 'string'
        ? value
        : JSON.stringify(value) ?? String(value);
  } catch {
    text = String(value);
  }
  const withoutCredential = credential
    ? redactCredentialFragments(text, credential)
    : text;
  return token
    ? redactCredentialFragments(withoutCredential, token, LIVE_PAIRING_REDACTED)
    : withoutCredential;
}

function livePairingError(value, token, credential = null) {
  const error = new Error(redactLivePairingText(value, token, credential));
  // Do not copy an arbitrary hostile CDP code into a public error surface.
  if (value?.code === LIVE_PAIRING_MANUAL_INPUT_REQUIRED) error.code = value.code;
  return error;
}

function sanitizeLivePairingValue(value, token, credential, seen = new WeakSet()) {
  if (typeof value === 'string') return redactLivePairingText(value, token, credential);
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return '[unserializable-pairing-state]';
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeLivePairingValue(entry, token, credential, seen));
  }
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [
    key,
    sanitizeLivePairingValue(entry, token, credential, seen),
  ]));
}

/**
 * Create the write-only pairing DOM controller with injectable CDP/evaluate
 * channels. `evaluate` returns the value directly, matching live-e2e's retry
 * wrapper; the default channel consumes an actual CDP Runtime.evaluate result.
 */
export function createLivePairingDomController({
  cdp,
  token,
  bridgePort,
  extensionId,
  credential = null,
  evaluate: evaluateImpl = null,
  send: sendImpl = null,
} = {}) {
  if (!cdp || typeof cdp.send !== 'function') throw new TypeError('live pairing requires a CDP send channel');
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) {
    throw new Error('live pairing requires a 64-character lowercase hexadecimal token');
  }
  if (!Number.isInteger(bridgePort) || bridgePort < 1 || bridgePort > 65535) {
    throw new Error('live pairing requires a valid loopback bridge port');
  }
  if (typeof extensionId !== 'string' || !extensionId) throw new Error('live pairing requires an extension id');
  if (evaluateImpl !== null && typeof evaluateImpl !== 'function') throw new TypeError('live pairing evaluate must be a function');
  if (sendImpl !== null && typeof sendImpl !== 'function') throw new TypeError('live pairing send must be a function');

  const send = sendImpl ?? cdp.send.bind(cdp);
  const sendChecked = async (method, params = {}) => {
    const response = await send(method, params);
    if (response?.error) {
      throw new Error(response.error.message ?? redactLivePairingText(response.error, token, credential));
    }
    return response;
  };
  const evaluate = evaluateImpl ?? (async (expression) => {
    const response = await sendChecked('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (response?.exceptionDetails) {
      throw new Error(response.exceptionDetails.exception?.description
        ?? response.exceptionDetails.text
        ?? 'CDP evaluation failed');
    }
    return response?.result?.value;
  });
  const evaluateStatic = async (expression, attempts = 1) => {
    try {
      return await evaluate(expression, attempts);
    } catch (error) {
      throw livePairingError(error, token, credential);
    }
  };
  const redact = (value) => redactLivePairingText(value, token, credential);
  const manualPairingRequired = (reason) => {
    const guidance = `Safe automated pairing input is unavailable: ${reason}. Pair manually at chrome-extension://${extensionId}/options.html by entering the 64-character token in the password field and selecting Save pairing. No Runtime.evaluate token fallback was attempted.`;
    const error = new Error(redact(guidance));
    error.code = LIVE_PAIRING_MANUAL_INPUT_REQUIRED;
    return error;
  };

  const readOptionsState = async () => {
    const state = await evaluateStatic(`(() => ({
      status: document.getElementById('status')?.textContent ?? '',
      bridge: document.getElementById('bridge-status')?.textContent ?? '',
      reconnectDisabled: document.getElementById('reconnect')?.disabled ?? null,
      hidden: document.visibilityState === 'hidden',
    }))()`, 20);
    const sanitized = sanitizeLivePairingValue(state, token, credential);
    if (sanitized?.hidden) await clearOptionsInput().catch(() => {});
    return sanitized;
  };

  const clearOptionsInput = async (attempts = 1) => evaluateStatic(`(() => {
    const input = document.getElementById('token');
    if (!input) return false;
    input.value = '';
    input.defaultValue = '';
    input.setAttribute('value', '');
    return true;
  })()`, attempts);

  const clickReconnect = async () => evaluateStatic(
    `document.getElementById('reconnect')?.click()`,
    5,
  );

  const submitPairing = async () => {
    try {
      let focusState;
      try {
        focusState = await evaluateStatic(`(() => {
          const input = document.getElementById('token');
          const port = document.getElementById('bridge-port');
          const form = document.getElementById('pairing-form');
          if (!input || !form) return 'not-ready';
          input.value = '';
          input.defaultValue = '';
          input.setAttribute('value', '');
          if (document.visibilityState === 'hidden') return 'hidden';
          if (port) port.value = ${JSON.stringify(String(bridgePort))};
          input.focus();
          return document.activeElement === input ? 'ready' : 'focus-failed';
        })()`, 5);
      } catch (error) {
        throw manualPairingRequired(`Safe input focus failed: ${redact(error)}`);
      }
      if (focusState === 'not-ready' || focusState === 'hidden') return focusState;
      if (focusState !== 'ready') {
        throw manualPairingRequired('The options token field could not be focused for safe CDP input.');
      }
      try {
        // This is the only token-bearing command. Never put the token in a
        // Runtime.evaluate source, a response, a log, or a clipboard write.
        await sendChecked('Input.insertText', { text: token });
      } catch (error) {
        throw manualPairingRequired(`Input.insertText failed: ${redact(error)}`);
      }
      // Deliberately do not read input.value here or return it in a CDP result.
      return await evaluateStatic(`(() => {
        const input = document.getElementById('token');
        const form = document.getElementById('pairing-form');
        if (!input || !form) return 'not-ready';
        if (document.visibilityState === 'hidden') return 'hidden';
        form.requestSubmit();
        return true;
      })()`, 5);
    } finally {
      // Best-effort static-source clear after submit and every input/error path.
      await clearOptionsInput().catch(() => {});
    }
  };

  return {
    readOptionsState,
    clearOptionsInput,
    clickReconnect,
    submitPairing,
    manualPairingRequired,
    redact,
  };
}

/** Run the live pairing retry loop with injectable time for synthetic proofs. */
export async function runLivePairing({
  controller,
  timeoutMs = LIVE_PAIRING_DEFAULT_TIMEOUT_MS,
  retryDelayMs = LIVE_PAIRING_DEFAULT_RETRY_MS,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (!controller || typeof controller.readOptionsState !== 'function'
    || typeof controller.submitPairing !== 'function'
    || typeof controller.clearOptionsInput !== 'function') {
    throw new TypeError('runLivePairing requires a live pairing controller');
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('live pairing timeoutMs must be positive');
  if (!Number.isFinite(retryDelayMs) || retryDelayMs < 0) throw new Error('live pairing retryDelayMs must be non-negative');
  if (typeof now !== 'function' || typeof sleep !== 'function') throw new TypeError('live pairing clock and sleep must be functions');
  const deadline = now() + timeoutMs;
  let lastState = null;
  const connected = (state) => typeof state?.bridge === 'string' && /connected/i.test(state.bridge);
  try {
    while (now() < deadline) {
      lastState = await controller.readOptionsState().catch(() => lastState);
      if (lastState?.hidden) {
        await controller.clearOptionsInput().catch(() => {});
        await sleep(retryDelayMs);
        continue;
      }
      if (connected(lastState)) return lastState;
      try {
        await controller.submitPairing();
      } catch (error) {
        if (error?.code === LIVE_PAIRING_MANUAL_INPUT_REQUIRED) throw error;
        // Preserve retry behavior for transient page/CDP failures. Unsafe focus
        // and Input.insertText failures have already become manual-only errors.
      }
      await sleep(retryDelayMs);
      lastState = await controller.readOptionsState().catch(() => lastState);
      if (lastState?.hidden) await controller.clearOptionsInput().catch(() => {});
      if (connected(lastState)) return lastState;
      if (!lastState?.hidden && lastState?.reconnectDisabled === false
        && typeof controller.clickReconnect === 'function') {
        await controller.clickReconnect().catch(() => {});
        await sleep(retryDelayMs);
      }
    }
    return null;
  } finally {
    await controller.clearOptionsInput().catch(() => {});
  }
}

// Only reads which are safe to repeat after an ambiguous MCP timeout belong
// here. Stateful actions must use an explicit postcondition recovery instead.
export const TIMEOUT_RETRY_SAFE_TOOLS = Object.freeze([
  'browser_status',
  'browser_tabs',
  'browser_snapshot',
  'browser_frames',
  'browser_find',
  'browser_accessibility_snapshot',
  'browser_wait',
  'browser_requests',
  'browser_network_list',
  'browser_network_get',
  'browser_console',
  'browser_downloads',
  'browser_downloads_wait',
  'browser_watch_events',
  'browser_watch_status',
  'browser_cookies_list',
  'browser_windows_list',
  'browser_bookmarks_list',
  'browser_history_list',
  'browser_performance',
  'browser_accessibility_audit',
]);

export function isTimeoutRetrySafeTool(name) {
  return TIMEOUT_RETRY_SAFE_TOOLS.includes(name);
}

export function parseMcpToolResult(result) {
  const text = result?.content?.[0]?.text;
  return text ? JSON.parse(text) : result;
}

export function bridgeHasControl(statusResult, tabsResult) {
  const status = parseMcpToolResult(statusResult);
  const result = parseMcpToolResult(tabsResult);
  const tabs = Array.isArray(result) ? result : Array.isArray(result?.tabs) ? result.tabs : Array.isArray(result?.edges) ? result.edges : [];
  return status?.connected === true && tabs.some((tab) => tab.attached === true || tab.controllable === true);
}

export async function runScrollToWithTimeoutRecovery({ scrollTo, verifyPostcondition }) {
  try {
    return await scrollTo();
  } catch (error) {
    if (!/Timed out waiting for MCP/.test(String(error?.message))) throw error;
    if (!(await verifyPostcondition())) throw error;
    return { recoveredAfterTimeout: true };
  }
}
