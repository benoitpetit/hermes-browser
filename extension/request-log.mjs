import { redactRequestRecord, sanitizeRequestRecord } from './helpers.mjs';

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
