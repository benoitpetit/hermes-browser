import { redactRequestRecord, sanitizeRequestRecord } from './helpers.mjs';

// SEC-13 defense in depth for the request-log surface. The primary fix is
// that the pairing token no longer appears in any handshake header, URL, or
// frame (it only keys a single-use HMAC proof). This scrub guarantees the log
// stays clean even if token-shaped material arrives via an unexpectedly named
// header or field: the pairing token, the handshake nonce, and the proof are
// all 64-lowercase-hex, and the legacy hb.<token> subprotocol fragment is
// redacted as a whole. Redaction-first is deliberate here: a legitimate
// 64-hex page URL segment is redacted rather than risking a secret leak.
// Bridge auth frame fields (nonce/proof/hmac/auth_challenge/auth_response)
// are redacted by key as well.
const HEX_64_MATERIAL = /hb\.[0-9a-f]{64}|(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/g;
const AUTH_FRAME_KEY = /^(?:nonce|proof|hmac|auth_?challenge|auth_?response)$/i;
const REDACTED = '[REDACTED]';

function scrubAuthMaterial(value) {
  if (typeof value === 'string') return value.replace(HEX_64_MATERIAL, REDACTED);
  if (Array.isArray(value)) return value.map(scrubAuthMaterial);
  if (value && typeof value === 'object') {
    const scrubbed = {};
    for (const [key, child] of Object.entries(value)) {
      scrubbed[key] = AUTH_FRAME_KEY.test(key) ? REDACTED : scrubAuthMaterial(child);
    }
    return scrubbed;
  }
  return value;
}

// Replaces the record's own contents with scrubbed copies (preserving record
// identity for log.rows/byId) without mutating caller-owned patch objects.
function scrubRecordAuthMaterial(record) {
  const scrubbed = scrubAuthMaterial(record);
  for (const key of Object.keys(record)) delete record[key];
  Object.assign(record, scrubbed);
  return record;
}

export function createRequestLog(capacity = 500) {
  if (!Number.isInteger(capacity) || capacity < 1) throw new TypeError('Request log capacity must be a positive integer.');
  return { capacity, rows: [], byId: new Map() };
}

export function recordRequest(log, requestId, patch = {}) {
  if (!log || !Array.isArray(log.rows) || !(log.byId instanceof Map)) throw new TypeError('Invalid network request log.');
  const id = String(requestId ?? '').slice(0, 120);
  let record = log.byId.get(id);
  if (!record) {
    record = {
      requestId: id,
      startedAt: Date.now(),
      method: 'GET',
      type: 'other',
      status: null,
      mimeType: '',
      failure: '',
      requestHeaders: {},
      responseHeaders: {},
    };
    log.byId.set(id, record);
    log.rows.unshift(record);
  }
  Object.assign(record, patch, { requestId: id });
  sanitizeRequestRecord(record);
  scrubRecordAuthMaterial(record);
  while (log.rows.length > log.capacity) {
    const removed = log.rows.pop();
    log.byId.delete(removed.requestId);
  }
  return record;
}

export function recentRequests(log, limit = 50) {
  if (!log || !Array.isArray(log.rows)) throw new TypeError('Invalid network request log.');
  const count = Number.isInteger(limit) ? Math.min(log.capacity, Math.max(0, limit)) : 50;
  return log.rows.slice(0, count).map((record) => redactRequestRecord(record));
}

export function clearRequestLog(log) {
  if (!log || !Array.isArray(log.rows) || !(log.byId instanceof Map)) throw new TypeError('Invalid network request log.');
  log.rows.length = 0;
  log.byId.clear();
}
