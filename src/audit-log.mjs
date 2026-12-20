import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendFile } from 'node:fs/promises';
import { redactUrl } from './bridge-core.mjs';

const SECRET_NAME = /(?:pass(?:word)?|token|secret|api[-_]?key|authorization|cookie|session|auth|credential|otp|code|password|text|value|data|content|html|body|email|phone)/i;
const SECRET_TEXT = /(?:bearer\s+[A-Za-z0-9._~+/-]{8,}|ghp_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9]{20,}|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
const ROTATED = /^audit-(\d+)\.jsonl$/;
const DEFAULT_MAX_BYTES = 1024 * 1024;
const DEFAULT_MAX_FILES = 10;

function redactText(value) {
  return String(value).replace(SECRET_TEXT, '[REDACTED]').slice(0, 500);
}

export function redactValue(value, depth = 0) {
  if (depth > 4) return '[TRUNCATED]';
  if (typeof value === 'string') {
    if (/^https?:\/\//i.test(value)) return redactUrl(value);
    return redactText(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) return value.slice(0, 20).map((entry) => redactValue(entry, depth + 1));
  if (typeof value === 'object') {
    const output = {};
    for (const [key, child] of Object.entries(value).slice(0, 50)) {
      output[key] = SECRET_NAME.test(key) ? '[REDACTED]' : redactValue(child, depth + 1);
    }
    return output;
  }
  return redactText(value);
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function hashRecord(record) {
  const { hash, ...body } = record;
  return sha256(JSON.stringify(body));
}

function parseLine(line) {
  try {
    const record = JSON.parse(line);
    if (!record || typeof record !== 'object' || !Number.isInteger(record.seq) || typeof record.hash !== 'string') {
      return null;
    }
    return record;
  } catch {
    return null;
  }
}

function readFileRecords(filePath) {
  if (!existsSync(filePath)) return { records: [], errors: [] };
  const content = readFileSync(filePath, 'utf8');
  const records = [];
  const errors = [];
  for (const line of content.split('\n')) {
    if (!line) continue;
    const record = parseLine(line);
    if (record) records.push(record);
    else errors.push({ file: path.basename(filePath), error: 'invalid json line' });
  }
  return { records, errors };
}

function readArchives(dir) {
  return readdirSync(dir)
    .filter((name) => ROTATED.test(name))
    .map((name) => ({ name, generation: Number(name.match(ROTATED)[1]) }))
    .sort((a, b) => a.generation - b.generation);
}

export function resolveAuditDir({ env = process.env, homeDirectory = os.homedir(), auditDir } = {}) {
  return path.resolve(auditDir ?? env.HERMES_BROWSER_AUDIT_DIR ?? path.join(homeDirectory, '.hermes', 'hermes-browser', 'audit'));
}

export function createAuditLog({
  dir = resolveAuditDir(),
  env = process.env,
  maxBytes = DEFAULT_MAX_BYTES,
  maxFiles = DEFAULT_MAX_FILES,
  sessionId = env.HERMES_BROWSER_SESSION_ID ?? 'hermes-browser',
  enabled = true,
} = {}) {
  if (!Number.isInteger(maxBytes) || maxBytes < 1024) throw new RangeError('maxBytes must be at least 1024.');
  if (!Number.isInteger(maxFiles) || maxFiles < 1) throw new RangeError('maxFiles must be a positive integer.');

  const auditDir = path.resolve(dir);
  const currentPath = path.join(auditDir, 'audit.jsonl');
  let generation = 0;
  let seq = 0;
  let lastHash = null;
  let currentBytes = 0;
  let rotations = 0;
  let enabledLog = enabled;
  let initError = null;

  try {
    mkdirSync(auditDir, { recursive: true, mode: 0o700 });
    chmodSync(auditDir, 0o700);
    const archives = readArchives(auditDir);
    generation = archives.length ? archives.at(-1).generation : 0;
    const files = [...archives.map((entry) => path.join(auditDir, entry.name))];
    if (existsSync(currentPath)) files.push(currentPath);
    for (const filePath of files) {
      const { records: fileRecords, errors } = readFileRecords(filePath);
      if (errors.length > 0) initError = initError ?? `${path.basename(filePath)}: ${errors.length} invalid line(s)`;
      if (fileRecords.length > 0) {
        const last = fileRecords.at(-1);
        seq = last.seq;
        lastHash = last.hash;
      }
    }
    if (existsSync(currentPath)) currentBytes = statSync(currentPath).size;
  } catch (error) {
    enabledLog = false;
    initError = error.message;
  }

  const queue = Promise.resolve();

  const rotateLocked = () => {
    if (!existsSync(currentPath) || currentBytes === 0) return;
    generation += 1;
    const archive = path.join(auditDir, `audit-${generation}.jsonl`);
    renameSync(currentPath, archive);
    chmodSync(archive, 0o600);
    writeFileSync(currentPath, '', { mode: 0o600 });
    chmodSync(currentPath, 0o600);
    currentBytes = 0;
    rotations += 1;
    const archives = readArchives(auditDir).sort((a, b) => a.generation - b.generation);
    for (const entry of archives.slice(0, Math.max(0, archives.length - maxFiles))) {
      try {
        unlinkSync(path.join(auditDir, entry.name));
      } catch {
        // Keep the newest archives; a failed prune must not block logging.
      }
    }
  };

  const record = async (entry = {}) => {
    if (!enabledLog) return { ok: false, error: initError ?? 'Audit log disabled.' };
    return queue.then(async () => {
      try {
        if (currentBytes >= maxBytes) rotateLocked();
        const now = new Date();
        seq += 1;
        const body = {
          seq,
          ts: now.toISOString(),
          session_id: sessionId,
          tool: String(entry.tool ?? 'unknown').slice(0, 80),
          tab_id: Number.isInteger(entry.tabId) && entry.tabId > 0 ? entry.tabId : null,
          params: redactValue(entry.args ?? {}),
          result: redactValue(entry.result),
          duration_ms: Math.max(0, Math.min(Number(entry.durationMs) || 0, 86400000)),
          prev_hash: lastHash,
        };
        const hash = hashRecord(body);
        const line = `${JSON.stringify({ ...body, hash })}\n`;
        if (!existsSync(currentPath)) {
          writeFileSync(currentPath, '', { mode: 0o600 });
          chmodSync(currentPath, 0o600);
        }
        await appendFile(currentPath, line, { mode: 0o600 });
        chmodSync(currentPath, 0o600);
        currentBytes += Buffer.byteLength(line);
        lastHash = hash;
        return { ok: true, record: { ...body, hash } };
      } catch (error) {
        return { ok: false, error: error.message };
      }
    });
  };

  const readAll = () => {
    const archives = readArchives(auditDir).sort((a, b) => a.generation - b.generation);
    const files = archives.map((entry) => path.join(auditDir, entry.name));
    if (existsSync(currentPath)) files.push(currentPath);
    const records = [];
    const errors = [];
    for (const filePath of files) {
      const result = readFileRecords(filePath);
      records.push(...result.records);
      errors.push(...result.errors);
    }
    records.sort((a, b) => a.seq - b.seq);
    return { records, errors, files };
  };

  const verify = () => {
    const { records, errors } = readAll();
    const problems = [...errors];
    let previous = null;
    for (const record of records) {
      if (hashRecord(record) !== record.hash) problems.push({ seq: record.seq, error: 'hash mismatch' });
      if (previous && record.prev_hash !== previous) problems.push({ seq: record.seq, error: 'broken chain' });
      previous = record.hash;
    }
    return {
      ok: problems.length === 0,
      integrity_ok: problems.length === 0,
      records: records.length,
      first_seq: records[0]?.seq ?? null,
      last_seq: records.at(-1)?.seq ?? null,
      errors: problems.slice(0, 20),
    };
  };

  const status = () => {
    const { records, errors, files } = readAll();
    const bytes = files.reduce((total, filePath) => total + (existsSync(filePath) ? statSync(filePath).size : 0), 0);
    return {
      enabled: enabledLog,
      dir: auditDir,
      current_path: currentPath,
      bytes,
      records: records.length,
      rotations,
      generation,
      first_seq: records[0]?.seq ?? null,
      last_seq: records.at(-1)?.seq ?? null,
      integrity_ok: errors.length === 0 && records.every((record) => hashRecord(record) === record.hash)
        && records.every((record, index) => index === 0 || record.prev_hash === records[index - 1].hash),
      init_error: initError,
      errors: errors.slice(0, 20),
      files: files.map((filePath) => path.basename(filePath)),
    };
  };

  const list = ({ limit = 100, offset = 0 } = {}) => {
    const safeLimit = Math.min(1000, Math.max(1, Math.trunc(Number(limit) || 100)));
    const safeOffset = Math.max(0, Math.trunc(Number(offset) || 0));
    const { records, errors } = readAll();
    const ordered = [...records].reverse();
    const entries = ordered.slice(safeOffset, safeOffset + safeLimit);
    return {
      entries,
      count: records.length,
      limit: safeLimit,
      offset: safeOffset,
      has_more: safeOffset + entries.length < records.length,
      errors: errors.slice(0, 20),
      integrity_ok: errors.length === 0 && records.every((record, index) => index === 0 || record.prev_hash === records[index - 1].hash)
        && records.every((record) => hashRecord(record) === record.hash),
    };
  };

  const jsonl = (entries) => entries.map((entry) => JSON.stringify(entry)).join('\n');

  const export_ = ({ limit = 1000 } = {}) => {
    const safeLimit = Math.min(10000, Math.max(1, Math.trunc(Number(limit) || 1000)));
    const result = list({ limit: safeLimit, offset: 0 });
    return {
      jsonl: jsonl(result.entries),
      count: result.count,
      returned: result.entries.length,
      limit: safeLimit,
      integrity_ok: result.integrity_ok,
      errors: result.errors,
    };
  };

  const stream = ({ limit = 1000, offset = 0 } = {}) => {
    const safeLimit = Math.min(10000, Math.max(1, Math.trunc(Number(limit) || 1000)));
    const safeOffset = Math.max(0, Math.trunc(Number(offset) || 0));
    const result = list({ limit: safeLimit, offset: safeOffset });
    return {
      jsonl: jsonl(result.entries),
      count: result.count,
      returned: result.entries.length,
      offset: safeOffset,
      limit: safeLimit,
      has_more: result.has_more,
      integrity_ok: result.integrity_ok,
      errors: result.errors,
    };
  };

  const rotate = async () => {
    if (!enabledLog) return { ok: false, error: initError ?? 'Audit log disabled.' };
    return queue.then(() => {
      try {
        rotateLocked();
        return { ok: true, status: status() };
      } catch (error) {
        return { ok: false, error: error.message };
      }
    });
  };

  return {
    dir: auditDir,
    currentPath,
    record,
    status,
    list,
    export: export_,
    stream,
    rotate,
    verify,
    get enabled() {
      return enabledLog;
    },
  };
}