import { createHash, randomBytes } from 'node:crypto';
import { lstat, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { redactBodyText, redactUrl } from '../extension/helpers.mjs';
import { configuredOutputRoots, ensurePrivateDirectory, writeOutputFile } from './path-policy.mjs';

const DEFAULT_MAX_BODY = 20000;
const DEFAULT_MAX_SOURCE_MAP = 200000;
// Ratified REL-02 capture budgets. Hard budgets (total bytes, script count,
// screenshot bytes) abort the capture and remove temporary data; soft per-item
// limits (max_dom_chars/max_body_chars/max_source_map_chars/...) keep their
// existing truncate-with-warning semantics but are now enforced DURING capture.
const MAX_TOTAL_BYTES = 100 * 1024 * 1024;
const MAX_SCRIPTS = 500;
const MAX_SOURCE_MAPS = 100;
// Ratified derivation: the approved bridge response bound is 8,000,000 base64
// characters. The largest decoded screenshot whose canonical base64 fits is
// 6,000,000 bytes because 4 * ceil(6,000,000 / 3) = 8,000,000 (and 6,000,001
// bytes would need 8,000,004 characters). These are fixed constants, not options.
const MAX_SCREENSHOT_BASE64_CHARS = 8000000;
const MAX_SCREENSHOT_BYTES = 6000000;
// Ratified existing bridge command timeout (src/bridge-broker.mjs defaultTimeoutMs
// = 15_000). Made explicit for opt-in re-fetch so a stalled page-side fetch fails
// with a warning instead of hanging the capture; this introduces no new limit.
const BRIDGE_COMMAND_TIMEOUT_MS = 15_000;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function captureAbortError(signal, stillRunning = false) {
  const reason = signal?.reason;
  const error = reason instanceof Error
    ? reason
    : new DOMException('The operation was aborted.', 'AbortError');
  if (stillRunning) {
    try { error.stillRunning = true; } catch { /* frozen caller reason */ }
  }
  return error;
}

function throwIfCaptureAborted(signal) {
  if (signal?.aborted) throw captureAbortError(signal);
}

function isCaptureCancellation(error, signal) {
  return error?.name === 'AbortError'
    || error?.code === 'ABORT_ERR'
    || error?.code === 'BRIDGE_ABORTED'
    || (signal?.aborted === true && error?.stillRunning === true);
}

// Forward the signal without changing the capture helpers' broker-shaped
// interface. If a transport ignores abort, settle the local capture honestly
// with stillRunning:true while retaining handlers on the underlying request so
// a late result cannot become an unhandled rejection.
function captureRequest(broker, signal, method, params, timeoutMs, options = {}) {
  const effectiveSignal = Object.prototype.hasOwnProperty.call(options, 'signal')
    ? options.signal
    : signal;
  throwIfCaptureAborted(effectiveSignal);
  const requestOptions = effectiveSignal
    ? { ...options, signal: effectiveSignal }
    : options;
  let raw;
  try {
    raw = broker.request(method, params, timeoutMs, requestOptions);
  } catch (error) {
    return Promise.reject(error);
  }
  if (!effectiveSignal || typeof effectiveSignal.addEventListener !== 'function') {
    return Promise.resolve(raw);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let rawSettled = false;
    let abortTimer = null;
    const cleanup = () => {
      if (abortTimer !== null) clearTimeout(abortTimer);
      abortTimer = null;
      effectiveSignal.removeEventListener('abort', onAbort);
    };
    const onRawResolve = (value) => {
      rawSettled = true;
      if (settled) return;
      settled = true;
      cleanup();
      if (effectiveSignal.aborted) reject(captureAbortError(effectiveSignal));
      else resolve(value);
    };
    const onRawReject = (error) => {
      rawSettled = true;
      if (settled) return;
      settled = true;
      cleanup();
      if (effectiveSignal.aborted && !isCaptureCancellation(error, effectiveSignal)) {
        reject(captureAbortError(effectiveSignal));
      } else {
        reject(error);
      }
    };
    const onAbort = () => {
      // Give an abort-aware transport one turn to reject/settle itself. Only
      // a request still pending after that turn is marked stillRunning.
      abortTimer = setTimeout(() => {
        abortTimer = null;
        if (settled || rawSettled) return;
        settled = true;
        cleanup();
        reject(captureAbortError(effectiveSignal, true));
      }, 0);
    };
    effectiveSignal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(raw).then(onRawResolve, onRawReject);
    if (effectiveSignal.aborted) onAbort();
  });
}

function brokerWithCaptureSignal(broker, signal) {
  if (!signal) return broker;
  // Do not Object.create(broker) + assign request here. createBrowserTools
  // supplies a Proxy whose set trap forwards writes to the underlying broker;
  // that mutation makes captureRequest call the signal facade recursively.
  // Capture helpers consume only request(), so use an independent plain facade
  // and leave both the proxy and its target untouched.
  return {
    request(method, params, timeoutMs, options = {}) {
      return captureRequest(broker, signal, method, params, timeoutMs, options);
    },
  };
}

export class CaptureBudgetError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CaptureBudgetError';
    this.code = 'CAPTURE_BUDGET_EXCEEDED';
  }
}

// USER-RATIFIED prudent artifact registry: a capture refused at the
// registration/capacity PREFLIGHT (before any temp/file side effect) because
// the registry is in a deterministic latch state. The message is deliberately
// path-free; the structured code is safe SCREAMING_SNAKE_CASE.
export class CaptureRegistryError extends Error {
  constructor(message, code = 'CAPTURE_REGISTRY_UNAVAILABLE') {
    super(message);
    this.name = 'CaptureRegistryError';
    this.code = code;
  }
}

// Registration/capacity PREFLIGHT, run BEFORE any capture temp/file side
// effect. When the registry is in a DETERMINISTIC rejection state (a
// non-transient quarantine/store latch or the GLOBAL bounds latch), the capture
// is refused up front with a structured, path-free error and ZERO temp/file
// writes — a bundle that could never be registered is never created. Uncertain
// conditions (transient store I/O, a registry crash, or a registry that exposes
// no preflight) do NOT block the capture: they defer to the post-commit
// registration, which reports retention_registered:false and retains the
// artifact (never rolled back). Reaching the exact cap is NOT a rejection (only
// a cap+1 overflow engages the latch), preserving the ratified post-side-effect
// overflow behavior.
async function preflightArtifactRegistry(artifactRegistry, signal) {
  if (!artifactRegistry || typeof artifactRegistry.preflightRegistration !== 'function') return;
  throwIfCaptureAborted(signal);
  let preflight;
  try {
    preflight = await artifactRegistry.preflightRegistration();
  } catch {
    return; // uncertain: defer to the post-commit registration
  }
  if (!preflight || preflight.ok !== false) return;
  if (preflight.latched === true && preflight.transient !== true) {
    throw new CaptureRegistryError(
      'Capture was not started because the artifact registry is latched and cannot register new captures. Recover the registry (browser_setup) before capturing again.',
      'CAPTURE_REGISTRY_LATCHED',
    );
  }
}

function isBudgetError(error) {
  return error instanceof CaptureBudgetError || error?.code === 'CAPTURE_BUDGET_EXCEEDED';
}

// Exact decoded length for well-formed base64; used to reject oversized
// screenshots BEFORE paying the decode allocation. Garbage input is still
// caught afterwards by decodePngScreenshot's PNG validation.
function base64DecodedBytes(data) {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor(data.length / 4) * 3 - padding);
}

function decodePngScreenshot(data, mimeType) {
  if (typeof data !== 'string') throw new Error('Screenshot response did not include base64 data.');
  if (mimeType && mimeType !== 'image/png') throw new Error(`Screenshot MIME mismatch: ${mimeType}.`);
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length < PNG_SIGNATURE.length || !bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    throw new Error('Screenshot data is not a valid PNG byte stream.');
  }
  return bytes;
}

function boundedInt(value, fallback, minimum, maximum) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(parsed)));
}

function exists(file) {
  return stat(file).then(() => true, () => false);
}

async function sha256(file) {
  const content = await readFile(file);
  return createHash('sha256').update(content).digest('hex');
}

async function inventory(root) {
  const rows = [];
  async function walk(directory, relative = '') {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relativePath = relative ? `${relative}/${entry.name}` : entry.name;
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, relativePath);
      } else if (entry.isFile()) {
        const info = await stat(fullPath);
        rows.push({ path: relativePath, size: info.size, sha256: await sha256(fullPath) });
      }
    }
  }
  await walk(root);
  return rows.sort((a, b) => a.path.localeCompare(b.path));
}

// USER-RATIFIED prudent artifact registry: a NEW post-rename inventory of
// EVERY committed file (including manifest.json) carrying exact identity
// (dev/ino), preferred sha256, and size. Unlike the pre-rename manifest
// inventory above, this uses lstat (never follows a swapped symlink) and
// re-checks isFile() on the lstat result, so only regular files are registered
// and symlinks/other non-regular entries are refused. Temporary paths and the
// pre-rename inventory are never committed.
async function inventoryCommittedFiles(root) {
  const rows = [];
  async function walk(directory, relative = '') {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relativePath = relative ? `${relative}/${entry.name}` : entry.name;
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, relativePath);
      } else if (entry.isFile()) {
        const info = await lstat(fullPath);
        if (!info.isFile() || info.isSymbolicLink()) continue;
        rows.push({
          path: relativePath,
          dev: info.dev,
          ino: info.ino,
          size: info.size,
          sha256: await sha256(fullPath),
        });
      }
    }
  }
  await walk(root);
  return rows.sort((a, b) => a.path.localeCompare(b.path));
}

function buildHar(rows) {
  const entries = rows.map((row) => {
    const started = Number.isFinite(row.startedAt) ? new Date(row.startedAt).toISOString() : new Date().toISOString();
    const headers = (headersObject) => Object.entries(headersObject ?? {}).map(([name, value]) => ({ name, value: String(value) }));
    const body = typeof row.response_body === 'string' ? row.response_body : undefined;
    const timings = { send: 0, wait: 0, receive: 0 };
    return {
      startedDateTime: started,
      time: timings.send + timings.wait + timings.receive,
      request: {
        method: String(row.method ?? 'GET'),
        url: redactUrl(row.url),
        httpVersion: 'HTTP/1.1',
        headers: headers(row.requestHeaders),
        queryString: [],
        cookies: [],
        headersSize: -1,
        bodySize: -1,
      },
      response: {
        status: Number.isFinite(row.status) ? row.status : 0,
        statusText: '',
        httpVersion: 'HTTP/1.1',
        headers: headers(row.responseHeaders),
        cookies: [],
        headersSize: -1,
        bodySize: -1,
        content: body === undefined
          ? { size: 0, mimeType: String(row.mimeType ?? ''), text: '' }
          : { size: Buffer.byteLength(body), mimeType: String(row.mimeType ?? ''), text: body, encoding: 'text' },
        redirectURL: '',
        httpVersionOptional: 'HTTP/1.1',
      },
      cache: {},
      timings,
      _hermes: {
        requestId: row.requestId,
        type: row.type,
        failure: row.failure,
        responseBodyTruncated: row.response_body_truncated === true,
        requestBodyTruncated: row.request_body_truncated === true,
      },
    };
  });
  return {
    log: {
      version: '1.2',
      creator: { name: 'hermes-browser-capture', version: '0.1.0' },
      entries,
    },
  };
}

function redactText(value, mimeType, maxChars) {
  return redactBodyText(value, mimeType, maxChars);
}

function resolveSourceMap(value, base) {
  try {
    return redactUrl(new URL(value, base).href);
  } catch {
    return redactUrl(value);
  }
}

const MAX_EVALUATE_CHARS = 60000;

async function evaluateString(broker, tabId, script) {
  const result = await broker.request('browser.evaluate', { tab_id: tabId, script });
  return typeof result?.result === 'string' ? result.result : '';
}

// REL-02: bounded incremental page-side DOM serializer. Unlike outerHTML it never
// materializes the full document string in the renderer: it walks the DOM with an
// explicit stack, reads text via bounded substringData windows, escapes text and
// attribute values, slices strings before appending, and stores at most LIMIT
// characters across CHUNK-sized chunks in window.__hermesCaptureChunks. Every
// frame pushed consumes budget, so visits and stack growth are bounded by LIMIT
// itself — there are no separate numeric depth/visit caps. The walk stops when
// the budget is exhausted (truncated=true, used=LIMIT), and the caller deletes
// the temporary globals after transferring the bounded chunks.
function buildDomSerializerScript(maxChars, chunkChars) {
  const limit = Math.max(1, Math.trunc(maxChars));
  const chunk = Math.max(1, Math.min(Math.trunc(chunkChars), limit));
  return `(() => {
    const LIMIT = ${limit};
    const CHUNK = ${chunk};
    const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
    window.__hermesCaptureChunks = [];
    const chunks = window.__hermesCaptureChunks;
    let used = 0;
    let stored = 0;
    let truncated = false;
    const charge = (cost) => {
      if (truncated) return false;
      if (used + cost > LIMIT) { truncated = true; return false; }
      used += cost;
      return true;
    };
    const emit = (text) => {
      if (!text || truncated) return;
      const room = LIMIT - used;
      if (room <= 0) { truncated = true; return; }
      const part = text.length > room ? text.slice(0, room) : text;
      used += part.length;
      stored += part.length;
      if (part.length < text.length) truncated = true;
      let offset = 0;
      while (offset < part.length) {
        let index = chunks.length - 1;
        if (index < 0 || chunks[index].length >= CHUNK) { chunks.push(''); index += 1; }
        const space = CHUNK - chunks[index].length;
        const piece = part.slice(offset, offset + space);
        chunks[index] += piece;
        offset += piece.length;
      }
    };
    const escapeText = (value) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const escapeAttr = (value) => escapeText(value).replace(/"/g, '&quot;');
    const emitEscaped = (text, escape) => {
      const value = String(text ?? '');
      let offset = 0;
      while (offset < value.length && !truncated) {
        // Escape bounded raw slices; emit charges the ESCAPED length.
        emit(escape(value.slice(offset, offset + CHUNK)));
        offset += CHUNK;
      }
    };
    const emitCharacterData = (node, escape) => {
      const length = Number(node.length) || 0;
      let offset = 0;
      while (offset < length && !truncated) {
        const count = Math.min(CHUNK, length - offset);
        emit(escape(node.substringData(offset, count)));
        offset += count;
      }
    };
    const safeName = (value) => String(value ?? '').replace(/[^A-Za-z0-9._:-]/g, '');
    const tagNameOf = (node) => {
      const raw = safeName(node.tagName);
      return raw.length <= 1024 ? raw.toLowerCase() : raw;
    };
    const stack = [];
    const push = (node, phase) => {
      // Every frame consumes budget, so visits and stack growth are bounded by
      // LIMIT itself; no separate numeric depth or visit caps are needed.
      if (!charge(1)) return;
      stack.push({ node, phase });
    };
    if (document.doctype) emit('<!DOCTYPE html>');
    if (document.documentElement) push(document.documentElement, 0);
    while (stack.length > 0 && !truncated) {
      const frame = stack.pop();
      const node = frame.node;
      const type = node.nodeType;
      if (type === 1) {
        if (frame.phase === 1) {
          emit('</');
          emit(tagNameOf(node));
          emit('>');
          continue;
        }
        const tag = tagNameOf(node);
        emit('<');
        emit(tag);
        const attrs = node.attributes;
        const attrCount = attrs ? Number(attrs.length) || 0 : 0;
        for (let index = 0; index < attrCount && !truncated; index += 1) {
          const attr = attrs.item(index);
          emit(' ');
          emit(safeName(attr.name));
          emit('="');
          emitEscaped(attr.value, escapeAttr);
          emit('"');
        }
        emit('>');
        if (VOID.has(tag)) continue;
        push(node, 1);
        const children = node.childNodes;
        const childCount = children ? Number(children.length) || 0 : 0;
        for (let index = childCount - 1; index >= 0 && !truncated; index -= 1) {
          push(children.item(index), 0);
        }
      } else if (type === 3) {
        emitCharacterData(node, escapeText);
      } else if (type === 8) {
        emit('<!--');
        emitCharacterData(node, escapeText);
        emit('-->');
      } else if (type === 9 || type === 11) {
        const children = node.childNodes;
        const childCount = children ? Number(children.length) || 0 : 0;
        for (let index = childCount - 1; index >= 0 && !truncated; index -= 1) {
          push(children.item(index), 0);
        }
      }
    }
    window.__hermesCaptureState = { chunks: chunks.length, stored, used, truncated };
    return JSON.stringify(window.__hermesCaptureState);
  })()`;
}

async function evaluateHtml(broker, tabId, maxChars) {
  const limit = Math.max(1, Math.trunc(maxChars));
  const chunkChars = Math.max(1, Math.min(MAX_EVALUATE_CHARS, limit));
  let html = '';
  let stored = 0;
  let truncated = false;
  const cleanup = async () => {
    try {
      await evaluateString(broker, tabId, 'delete window.__hermesCaptureChunks; delete window.__hermesCaptureState; true');
    } catch {
      // Best-effort cleanup of the page-side temporary globals.
    }
  };
  try {
    const install = await evaluateString(broker, tabId, buildDomSerializerScript(limit, chunkChars));
    let state = { chunks: 0, stored: 0, truncated: false };
    try {
      const parsed = JSON.parse(install || '');
      if (parsed && typeof parsed === 'object') {
        state = {
          chunks: Number.isFinite(parsed.chunks) ? Math.max(0, Math.trunc(parsed.chunks)) : 0,
          stored: Number.isFinite(parsed.stored) ? Math.max(0, Math.trunc(parsed.stored)) : 0,
          truncated: parsed.truncated === true,
        };
      }
    } catch {
      // Unparseable page state: rely on the node-side bounds below.
    }
    stored = state.stored;
    truncated = state.truncated;
    // The page is untrusted: cap both the number of chunks requested and every
    // received chunk so node-side accumulation stays within maxChars.
    const maxChunks = Math.ceil(limit / chunkChars) + 1;
    for (let index = 0; index < Math.min(state.chunks, maxChunks); index += 1) {
      const raw = await evaluateString(broker, tabId, `window.__hermesCaptureChunks[${index}] ?? ''`);
      if (!raw) break;
      html += raw.slice(0, chunkChars);
      if (html.length >= limit) {
        truncated = true;
        break;
      }
    }
  } finally {
    await cleanup();
  }
  html = html.slice(0, limit);
  if (stored > html.length) truncated = true;
  return { html, stored, truncated };
}

async function evaluateScriptMetadata(broker, tabId, index) {
  const result = await broker.request('browser.evaluate', {
    tab_id: tabId,
    script: `(() => {
      const script = document.scripts[${index}];
      if (!script) return null;
      return JSON.stringify({
        index: ${index},
        src: script.src ?? '',
        textLength: script.text?.length ?? 0,
        type: script.type || '',
        async: script.async === true,
        defer: script.defer === true,
        crossOrigin: script.crossOrigin === true,
        integrity: script.integrity ?? '',
        baseUrl: document.baseURI,
      });
    })()`,
  });
  const text = typeof result?.result === 'string' ? result.result : '';
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function evaluateScriptText(broker, tabId, index, length) {
  let text = '';
  for (let offset = 0; offset < length; offset += MAX_EVALUATE_CHARS) {
    const chunk = await evaluateString(
      broker,
      tabId,
      `document.scripts[${index}]?.text?.slice(${offset}, ${Math.min(offset + MAX_EVALUATE_CHARS, length)}) ?? ''`,
    );
    if (!chunk) break;
    text += chunk;
  }
  return text;
}

// REL-02: page-side re-fetch is opt-in (allow_refetch) and always bounded. The
// page script streams the response through a reader and stops at maxChars so a
// malicious endpoint cannot force an unbounded transfer into the capture.
function boundedFetchScript(url, maxChars) {
  const limit = Math.max(1, Math.trunc(maxChars));
  return `fetch(${JSON.stringify(url)}, { cache: 'no-store' }).then(async (response) => {
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const limit = ${limit};
    const CHUNK = ${MAX_EVALUATE_CHARS};
    let reader = null;
    try {
      reader = response.body && typeof response.body.getReader === 'function'
        ? response.body.getReader({ mode: 'byob' })
        : null;
    } catch {
      reader = null;
    }
    if (!reader) {
      // Fail closed: never fall back to an unbounded full-body read or a
      // default (transport-sized) reader.
      if (response.body && typeof response.body.cancel === 'function') await response.body.cancel();
      throw new Error('Bounded BYOB streaming unavailable; refusing the re-fetch.');
    }
    const decoder = new TextDecoder();
    // Fixed-size reusable buffer: every read is at most CHUNK bytes, so each
    // decoded chunk is bounded by the 60,000-character constant, not by the
    // transport. The returned buffer is reused when it stays within the bound.
    let buffer = new ArrayBuffer(CHUNK);
    let text = '';
    let truncated = false;
    for (;;) {
      const { done, value } = await reader.read(new Uint8Array(buffer));
      if (done) break;
      buffer = value.buffer && value.buffer.byteLength <= CHUNK ? value.buffer : new ArrayBuffer(CHUNK);
      const decoded = decoder.decode(value, { stream: true });
      const room = limit - text.length;
      if (decoded.length > room) {
        // Truncate before append so the page-side accumulator never exceeds the budget.
        text += decoded.slice(0, room);
        truncated = true;
        await reader.cancel();
        break;
      }
      text += decoded;
    }
    if (!truncated) {
      const tail = decoder.decode();
      const room = limit - text.length;
      if (tail.length > room) {
        text += tail.slice(0, room);
        truncated = true;
      } else {
        text += tail;
      }
    }
    return JSON.stringify({ __hermesBoundedFetch: 1, text, truncated });
  })`;
}

async function fetchTextBounded(broker, tabId, url, maxChars) {
  const result = await broker.request(
    'browser.evaluate',
    { tab_id: tabId, script: boundedFetchScript(url, maxChars) },
    BRIDGE_COMMAND_TIMEOUT_MS,
  );
  const raw = typeof result?.result === 'string' ? result.result : '';
  if (!raw) return { text: '', truncated: false };
  try {
    const parsed = JSON.parse(raw);
    if (parsed && parsed.__hermesBoundedFetch === 1 && typeof parsed.text === 'string') {
      return { text: parsed.text.slice(0, maxChars), truncated: parsed.truncated === true || parsed.text.length > maxChars };
    }
  } catch {
    // Not a bounded-fetch envelope; fall through and treat the result as plain text.
  }
  // Plain-text fallback (older bridges or simple fakes): bound node-side.
  return { text: raw.slice(0, maxChars), truncated: raw.length > maxChars };
}

export async function captureCase({ broker: inputBroker, tabId, outputDir, options = {}, roots = configuredOutputRoots(), cwd = process.cwd(), signal: signalArg = null, artifactRegistry = null }) {
  if (!inputBroker || typeof inputBroker.request !== 'function') throw new TypeError('A broker with request() is required.');
  const signal = signalArg ?? options.signal ?? null;
  const broker = brokerWithCaptureSignal(inputBroker, signal);
  throwIfCaptureAborted(signal);
  const includes = {
    network: true,
    console: true,
    dom: true,
    frames: true,
    scripts: true,
    screenshots: true,
    ...(options.includes ?? {}),
  };
  const includeBodies = options.includeBodies === true;
  const includeRequestBody = options.includeRequestBody === true;
  const includeResponseBody = options.includeResponseBody === true;
  const includeSourceMaps = options.includeSourceMaps === true;
  // REL-02: page-side re-fetch of script bodies/source maps is disabled by
  // default; only an explicit opt-in enables it (with a warning below).
  const allowRefetch = options.allow_refetch === true || options.allowRefetch === true;
  const maxSourceMaps = boundedInt(options.maxSourceMaps, 20, 0, MAX_SOURCE_MAPS);
  const maxSourceMapChars = boundedInt(options.maxSourceMapChars, DEFAULT_MAX_SOURCE_MAP, 1000, 1000000);
  const maxBodyChars = boundedInt(options.maxBodyChars, DEFAULT_MAX_BODY, 100, 20000);
  const maxBodies = boundedInt(options.maxBodies, 20, 0, 100);
  const networkLimit = boundedInt(options.networkLimit, 200, 1, 500);
  const consoleLimit = boundedInt(options.consoleLimit, 200, 1, 500);
  const maxDomChars = boundedInt(options.maxDomChars, 30000, 1000, 100000);
  const caseId = options.caseId ?? new Date().toISOString().replace(/[:.]/g, '-');
  const finalDir = path.resolve(outputDir ?? path.resolve(process.cwd(), 'captures', caseId));
  if (await exists(finalDir)) throw new Error(`Output directory already exists: ${finalDir}`);
  const tempDir = `${finalDir}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  // USER-RATIFIED prudent artifact registry: registration/capacity PREFLIGHT
  // BEFORE any capture temp/file side effect (the ensurePrivateDirectory calls
  // below are the first). A deterministically latched registry refuses the
  // capture here with zero writes; uncertain conditions defer to post-commit.
  await preflightArtifactRegistry(artifactRegistry, signal);
  try {
    await ensurePrivateDirectory(path.dirname(finalDir), { roots, cwd, label: 'Capture output parent directory' });
    await ensurePrivateDirectory(tempDir, { roots, cwd, label: 'Capture temporary directory' });
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  const warnings = [];
  if (allowRefetch) {
    warnings.push('Page-side re-fetch is enabled (allow_refetch): script bodies and source maps may be fetched from the page context, which can leak credentials or cookies and trigger network side effects. Use only on trusted pages.');
  }
  const errors = [];
  const sections = {};
  let scriptCount = 0;
  let totalWrittenBytes = 0;
  // REL-02: enforce the total byte budget incrementally BEFORE each write so an
  // over-budget capture aborts instead of writing the full bundle first.
  const write = async (relative, content) => {
    throwIfCaptureAborted(signal);
    const bytes = Buffer.byteLength(content);
    if (totalWrittenBytes + bytes > MAX_TOTAL_BYTES) {
      throw new CaptureBudgetError(`Capture exceeds the ${MAX_TOTAL_BYTES}-byte total budget while writing ${relative}.`);
    }
    const result = await writeOutputFile(path.join(tempDir, relative), content, {
      roots,
      cwd,
      overwrite: true,
      label: 'Capture output file',
      beforeOpen: async ({ realPath }) => {
        await ensurePrivateDirectory(path.dirname(realPath), { roots, cwd, label: 'Capture output directory' });
      },
    });
    totalWrittenBytes += bytes;
    return result;
  };
  const writeJsonFile = (relative, value) => write(relative, `${JSON.stringify(value, null, 2)}\n`);
  // Section failures degrade the capture to "partial", but budget violations are
  // fatal: they must abort the capture and clean the temporary directory.
  const recordSectionError = (name, error) => {
    if (isBudgetError(error) || isCaptureCancellation(error, signal)) throw error;
    errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
  };

  try {
    throwIfCaptureAborted(signal);
    let targetTabId = Number.isInteger(tabId) ? tabId : null;
    if (targetTabId === null) {
      const tabs = await broker.request('browser.tabs') ?? [];
      const selected = tabs.find((tab) => tab.selected === true)
        ?? tabs.find((tab) => tab.active === true)
        ?? tabs.find((tab) => tab.controllable !== false);
      if (!selected || !Number.isInteger(selected.id)) throw new Error('No controllable tab is available for capture.');
      targetTabId = selected.id;
    }

    if (includes.frames) {
      try {
        const frames = await broker.request('browser.frames', { tab_id: targetTabId }) ?? [];
        sections.frames = frames;
        await writeJsonFile('frames.json', frames);
        const frameSnapshots = [];
        for (const frame of frames) {
          if (frame.parent_id === null) continue;
          try {
            const snapshot = await broker.request('browser.snapshot', {
              tab_id: targetTabId,
              frame_id: frame.id,
              full: true,
              max_chars: maxDomChars,
            });
            frameSnapshots.push({ frame_id: frame.id, snapshot });
          } catch (error) {
            frameSnapshots.push({ frame_id: frame.id, error: error instanceof Error ? error.message : String(error) });
            warnings.push(`Frame ${frame.id} could not be snapshotted: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        await writeJsonFile('frames/controls.json', frameSnapshots);
      } catch (error) {
        recordSectionError('frames', error);
      }
    }

    let networkRows = [];
    if (includes.network) {
      try {
        networkRows = await broker.request('browser.network.list', { tab_id: targetTabId, limit: networkLimit }) ?? [];
        if (includeBodies && maxBodies > 0) {
          let bodies = 0;
          for (const index of networkRows.keys()) {
            if (bodies >= maxBodies) {
              warnings.push(`Body capture stopped at ${maxBodies} requests.`);
              break;
            }
            try {
              const enriched = await broker.request('browser.network.get', {
                tab_id: targetTabId,
                request_id: networkRows[index].requestId,
                include_body: includeResponseBody,
                include_request_body: includeRequestBody,
                max_body_chars: maxBodyChars,
              });
              const merged = { ...networkRows[index], ...enriched };
              if (typeof merged.response_body === 'string') {
                merged.response_body = redactBodyText(merged.response_body, networkRows[index].mimeType ?? '', maxBodyChars);
              }
              if (typeof merged.request_body === 'string') {
                merged.request_body = redactBodyText(merged.request_body, networkRows[index].requestMimeType ?? networkRows[index].mimeType ?? '', maxBodyChars);
              }
              networkRows[index] = merged;
              bodies += 1;
            } catch (error) {
              warnings.push(`Body capture skipped ${networkRows[index].requestId}: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
        }
        await writeJsonFile('network.json', { tab_id: targetTabId, count: networkRows.length, rows: networkRows });
        await writeJsonFile('network.har', buildHar(networkRows));
      } catch (error) {
        recordSectionError('network', error);
      }
    }

    if (includes.console) {
      try {
        const rows = (await broker.request('browser.console', { tab_id: targetTabId, level: 'debug', limit: consoleLimit }) ?? [])
          .map((row) => ({ ...row, text: redactBodyText(row.text ?? '', 'text/plain', 4000) }));
        sections.console = rows;
        await writeJsonFile('console.json', { tab_id: targetTabId, count: rows.length, rows });
      } catch (error) {
        recordSectionError('console', error);
      }
    }

    if (includes.dom) {
      try {
        const snapshot = await broker.request('browser.snapshot', {
          tab_id: targetTabId,
          full: true,
          max_chars: maxDomChars,
        });
        sections.dom = snapshot;
        await writeJsonFile('dom/controls.json', snapshot);
        const { html, truncated } = await evaluateHtml(broker, targetTabId, maxDomChars);
        await write('dom/document.html', redactText(html, 'text/html', maxDomChars));
        await write('dom/text.txt', redactText(snapshot?.text ?? '', 'text/plain', maxDomChars));
        if (truncated) {
          warnings.push(`DOM HTML truncated at ${html.length} characters (max_dom_chars ${maxDomChars}); the bounded page-side serializer stopped at the capture bound.`);
        }
      } catch (error) {
        recordSectionError('dom', error);
      }
    }

    if (includes.scripts) {
      try {
        const countResult = await broker.request('browser.evaluate', {
          tab_id: targetTabId,
          script: 'document.scripts.length',
        });
        const scriptCountValue = Number(typeof countResult?.result === 'string' ? countResult.result : countResult?.result ?? 0);
        const totalScripts = Number.isFinite(scriptCountValue) ? Math.max(0, Math.trunc(scriptCountValue)) : 0;
        if (totalScripts > MAX_SCRIPTS) {
          throw new CaptureBudgetError(`Page reports ${totalScripts} scripts, exceeding the ${MAX_SCRIPTS}-script capture budget.`);
        }
        const manifest = { tab_id: targetTabId, count: totalScripts, scripts: [] };
        for (let index = 0; index < totalScripts; index += 1) {
          const script = await evaluateScriptMetadata(broker, targetTabId, index);
          if (!script) continue;
          const network = script.src
            ? networkRows.find((row) => row.url === script.src || redactUrl(row.url) === redactUrl(script.src))
            : null;
          let body = script.src && includeBodies ? network?.response_body : null;
          if (typeof body !== 'string') body = null;
          let refetchTruncated = false;
          if (script.src && includeBodies && body === null && allowRefetch) {
            try {
              const fetched = await fetchTextBounded(broker, targetTabId, script.src, maxDomChars);
              if (fetched.text) {
                body = fetched.text;
                refetchTruncated = fetched.truncated;
              } else {
                warnings.push(`Script ${redactUrl(script.src)} re-fetch returned an empty body.`);
              }
            } catch (error) {
              warnings.push(`Script ${redactUrl(script.src)} re-fetch failed: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
          const textLength = Number.isFinite(script.textLength) && script.textLength > 0 ? Math.trunc(script.textLength) : 0;
          // REL-02: pull at most maxDomChars per script so a huge inline script is
          // bounded during capture; the truncation flag records the shortfall.
          const text = script.src ? '' : await evaluateScriptText(broker, targetTabId, index, Math.min(textLength, maxDomChars));
          const sourceText = typeof body === 'string' ? body : text;
          const entry = {
            index: script.index,
            src: redactUrl(script.src),
            type: script.type,
            async: script.async,
            defer: script.defer,
            crossOrigin: script.crossOrigin,
            integrity: script.integrity,
            sourceMap: null,
            file: null,
            truncated: false,
          };
          if (script.src) {
            if (typeof body === 'string') {
              const digest = createHash('sha256').update(body).digest('hex').slice(0, 16);
              const relative = `scripts/external-${digest}.js`;
              await write(relative, redactText(body, script.type || 'text/javascript', maxDomChars));
              entry.file = relative;
              entry.truncated = Boolean(network?.response_body_truncated) || refetchTruncated || body.length > maxDomChars;
            } else if (!includeBodies) {
              entry.note = 'Set include_bodies to retain external script bodies.';
            } else if (allowRefetch) {
              entry.note = 'External body was not retained; the page-side re-fetch failed or returned an empty body.';
            } else {
              entry.note = 'External body was not retained in the network capture; page-side re-fetch is disabled by default (set allow_refetch to enable it).';
            }
          } else {
            const relative = `scripts/inline-${String(index).padStart(3, '0')}.js`;
            const redactedText = redactText(text, 'text/javascript', maxDomChars);
            await write(relative, redactedText);
            entry.file = relative;
            entry.truncated = textLength > text.length;
          }
          const sourceMap = /sourceMappingURL=([^\s'"]+)/.exec(sourceText.slice(-4000));
          if (sourceMap) entry.sourceMap = resolveSourceMap(sourceMap[1], script.src || script.baseUrl || 'about:blank');
          manifest.scripts.push(entry);
          scriptCount += 1;
        }
        manifest.count = manifest.scripts.length;
        if (includeSourceMaps) {
          const pending = manifest.scripts.filter((entry) => entry.sourceMap && !entry.sourceMapFile);
          let fetched = 0;
          for (const entry of pending) {
            if (fetched >= maxSourceMaps) {
              warnings.push(`Source map fetch stopped at ${maxSourceMaps} maps.`);
              break;
            }
            if (!/^https?:/i.test(entry.sourceMap)) {
              entry.sourceMapError = 'Only HTTP(S) source maps are supported.';
              warnings.push(`Source map ${entry.sourceMap} is not HTTP(S) and was not fetched.`);
              continue;
            }
            // REL-02: prefer a body already retained in the network capture; only
            // fall back to a bounded page-side re-fetch when explicitly opted in.
            const retained = networkRows.find((row) => typeof row.response_body === 'string'
              && (row.url === entry.sourceMap || redactUrl(row.url) === redactUrl(entry.sourceMap)));
            let content = retained ? retained.response_body : null;
            if (content === null && allowRefetch) {
              try {
                const fetchedMap = await fetchTextBounded(broker, targetTabId, entry.sourceMap, maxSourceMapChars);
                if (fetchedMap.truncated) throw new Error(`Source map exceeds ${maxSourceMapChars} characters.`);
                content = fetchedMap.text;
              } catch (error) {
                if (isBudgetError(error) || isCaptureCancellation(error, signal)) throw error;
                entry.sourceMapError = error instanceof Error ? error.message : String(error);
                warnings.push(`Source map ${entry.sourceMap} was not fetched: ${entry.sourceMapError}`);
                continue;
              }
            }
            if (content === null) {
              entry.sourceMapError = 'Source map body was not retained in the network capture; page-side re-fetch is disabled by default (set allow_refetch to enable it).';
              warnings.push(`Source map ${entry.sourceMap} was not retained and page-side re-fetch is disabled (set allow_refetch to enable it).`);
              continue;
            }
            try {
              if (!content) throw new Error('Source map response was empty.');
              if (content.length > maxSourceMapChars) throw new Error(`Source map exceeds ${maxSourceMapChars} characters.`);
              JSON.parse(content);
              const digest = createHash('sha256').update(content).digest('hex').slice(0, 16);
              const relative = `scripts/sourcemaps/${digest}.map`;
              await write(relative, content);
              entry.sourceMapFile = relative;
              entry.sourceMapBytes = Buffer.byteLength(content);
              fetched += 1;
            } catch (error) {
              if (isBudgetError(error) || isCaptureCancellation(error, signal)) throw error;
              entry.sourceMapError = error instanceof Error ? error.message : String(error);
              warnings.push(`Source map ${entry.sourceMap} was not fetched: ${entry.sourceMapError}`);
            }
          }
        }
        sections.scripts = manifest;
        await writeJsonFile('scripts/manifest.json', manifest);
      } catch (error) {
        recordSectionError('scripts', error);
      }
    }

    if (includes.screenshots) {
      try {
        for (const [relative, fullPage] of [['viewport.png', false], ['full-page.png', true]]) {
          const shot = await broker.request('browser.screenshot', {
            tab_id: targetTabId,
            full_page: fullPage,
            format: 'png',
          });
          // REL-02: reject oversized screenshots BEFORE the decode allocation when
          // feasible, then verify the exact decoded size before writing. The budget
          // is derived from the ratified 8,000,000-character bridge response bound.
          if (typeof shot?.data === 'string') {
            if (shot.data.length > MAX_SCREENSHOT_BASE64_CHARS) {
              throw new CaptureBudgetError(`Screenshot ${relative} base64 length ${shot.data.length} exceeds the ${MAX_SCREENSHOT_BASE64_CHARS}-character bridge response bound.`);
            }
            const estimated = base64DecodedBytes(shot.data);
            if (estimated > MAX_SCREENSHOT_BYTES) {
              throw new CaptureBudgetError(`Screenshot ${relative} exceeds the ${MAX_SCREENSHOT_BYTES}-byte capture budget (estimated ${estimated} bytes before decode).`);
            }
          }
          const png = decodePngScreenshot(shot?.data, shot?.mimeType);
          if (png.length > MAX_SCREENSHOT_BYTES) {
            throw new CaptureBudgetError(`Screenshot ${relative} is ${png.length} bytes, exceeding the ${MAX_SCREENSHOT_BYTES}-byte capture budget.`);
          }
          await write(`screenshots/${relative}`, png);
        }
      } catch (error) {
        recordSectionError('screenshots', error);
      }
    }

    throwIfCaptureAborted(signal);
    const files = await inventory(tempDir);
    throwIfCaptureAborted(signal);
    const totalBytes = files.reduce((total, file) => total + file.size, 0);
    if (totalBytes > MAX_TOTAL_BYTES) throw new CaptureBudgetError(`Capture exceeds the ${MAX_TOTAL_BYTES}-byte total budget.`);
    const status = errors.length === 0 ? 'complete' : 'partial';
    const manifest = {
      schema: 'hermes-browser-capture/1',
      caseId,
      createdAt: new Date().toISOString(),
      status,
      tabId: targetTabId,
      options: {
        includes,
        includeBodies,
        includeRequestBody,
        includeResponseBody,
        includeSourceMaps,
        allowRefetch,
        maxSourceMaps,
        maxSourceMapChars,
        maxBodyChars,
        maxBodies,
        networkLimit,
        consoleLimit,
        maxDomChars,
        maxScreenshotBytes: MAX_SCREENSHOT_BYTES,
        maxTotalBytes: MAX_TOTAL_BYTES,
        maxScripts: MAX_SCRIPTS,
      },
      sections: Object.fromEntries(Object.entries(sections).map(([name, value]) => [
        name,
        Array.isArray(value) ? { count: value.length } : { count: 1 },
      ])),
      files,
      warnings,
      errors,
      limitations: [
        'Point-in-time capture of retained browser data; network and console logs are bounded and may be incomplete.',
        'Screenshots are not redacted and may contain visible sensitive data; treat the bundle as sensitive.',
        'External script bodies are included only when body capture is enabled and the response is retained, or when allow_refetch explicitly enables page-side re-fetch.',
        allowRefetch
          ? 'Page-side re-fetch is enabled (allow_refetch): script bodies and source maps are fetched from the page context, are not redacted, and can leak credentials or trigger network side effects.'
          : 'Page-side re-fetch of script bodies and source maps is disabled by default; only bodies retained in the network capture are used unless allow_refetch is set.',
        'Source maps are opt-in, may contain original source, and page-side fetched maps are not redacted; fetch failures remain warnings.',
        `Opt-in page-side re-fetch (allow_refetch) uses the ratified ${BRIDGE_COMMAND_TIMEOUT_MS.toLocaleString('en-US')} ms bridge command timeout; a stalled fetch fails with a warning instead of hanging the capture.`,
        `Hard capture budgets: ${MAX_TOTAL_BYTES} total bytes, ${MAX_SCRIPTS} scripts, ${MAX_SOURCE_MAPS} source maps, and ${MAX_SCREENSHOT_BYTES} bytes per screenshot (base64 at most ${MAX_SCREENSHOT_BASE64_CHARS} bridge characters); exceeding a hard budget aborts the capture and removes temporary data.`,
      ],
      redaction: {
        policy: 'standard',
        note: 'URLs, headers, network metadata, console text, DOM text, and script text are redacted where supported; source maps and screenshots are not redacted.',
      },
    };
    await writeJsonFile('manifest.json', manifest);
    throwIfCaptureAborted(signal);
    await rename(tempDir, finalDir);

    // USER-RATIFIED prudent artifact registration (additive, post-commit).
    // Only AFTER the successful finalDir rename do we take a NEW post-rename
    // inventory of EVERY file (including manifest.json) and register exact
    // relative files + root identity through the registry's serialized
    // read-modify-write queue. The existing capture manifest is not altered,
    // temporary paths and pre-rename inventories are never committed, and
    // existing captures are not backfilled. A crash/registration failure after
    // commit NEVER rolls back the artifact by deleting it: the bundle is
    // retained, reported with additive retention_registered:false, and is
    // simply not a retention candidate (no strict 30-day crash coverage is
    // claimed).
    let retentionRegistered = false;
    if (artifactRegistry && typeof artifactRegistry.registerCapture === 'function') {
      try {
        const committedFiles = await inventoryCommittedFiles(finalDir);
        const rootInfo = await lstat(finalDir);
        if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
          throw new Error('Committed capture root is not a regular directory.');
        }
        const registration = await artifactRegistry.registerCapture({
          id: caseId,
          root: { path: finalDir, dev: rootInfo.dev, ino: rootInfo.ino },
          files: committedFiles,
          committedAt: new Date().toISOString(),
        });
        retentionRegistered = registration?.ok === true;
        if (!retentionRegistered) {
          // Structured, safe code only — never raw error text or paths.
          warnings.push(`Capture committed but artifact retention registration was declined (${registration?.code ?? 'ARTIFACT_REGISTRY_UNKNOWN'}); the bundle is retained and is not a retention candidate.`);
        }
      } catch {
        retentionRegistered = false;
        warnings.push('Capture committed but artifact retention registration failed; the bundle is retained and is not a retention candidate.');
      }
    }
    return {
      caseId,
      caseDir: finalDir,
      status,
      tabId: targetTabId,
      counts: {
        network: networkRows.length,
        console: sections.console?.length ?? 0,
        frames: sections.frames?.length ?? 0,
        scripts: scriptCount,
        sourceMaps: (sections.scripts?.scripts ?? []).filter((entry) => entry.sourceMapFile).length,
        files: files.length,
      },
      warnings,
      errors,
      manifest,
      retention_registered: retentionRegistered,
    };
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
