import { readFile } from 'node:fs/promises';
import path from 'node:path';

export const CHROME_SANDBOX_PROOF_ERROR = 'CHROME_SANDBOX_PROOF_FAILED';
export const DEFAULT_SANDBOX_PROCESS_LIMIT = 256;

function failureReport(method, failures) {
  return { ok: false, method, failures: [...new Set(failures.filter(Boolean))] };
}

function parseStatus(text) {
  const values = {};
  const errors = [];
  if (typeof text !== 'string') return { values, errors: ['malformed status'] };
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const separator = line.indexOf(':');
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    if (key !== 'Seccomp' && key !== 'NoNewPrivs') continue;
    if (Object.prototype.hasOwnProperty.call(values, key)) {
      errors.push(`duplicate ${key}`);
      continue;
    }
    values[key] = line.slice(separator + 1).trim();
  }
  for (const key of ['Seccomp', 'NoNewPrivs']) {
    if (!/^[0-9]+$/.test(values[key] ?? '')) errors.push(`missing or malformed ${key}`);
  }
  return { values, errors };
}

function processType(args) {
  if (!Array.isArray(args)) return null;
  // Chromium's process-type switch is the first switch after argv[0]. Do not
  // classify from later tokens, which may be values containing attacker text.
  if (args[1] === '--type=renderer') return 'renderer';
  if (args[1] === '--type=zygote') return 'zygote';
  return null;
}

/**
 * Evaluate Linux process evidence, not argv absence. Chrome's zygote normally
 * has NoNewPrivs=1 with Seccomp=0; renderers must additionally have Seccomp=2.
 * Every discovered renderer/zygote is checked so one unsandboxed renderer cannot
 * hide behind a healthy sibling.
 */
export function evaluateLinuxSandboxProcesses(processes) {
  const report = { ok: false, method: 'linux-proc', renderers: [], zygotes: [], failures: [] };
  if (!Array.isArray(processes)) {
    return { ...report, failures: ['malformed process list'] };
  }
  for (const entry of processes) {
    const type = processType(entry?.args);
    if (!type) continue;
    const pid = entry?.pid;
    const label = `${type} ${String(pid)}`;
    if (!Number.isInteger(pid) || pid <= 0) {
      report.failures.push(`${label}: invalid pid`);
      continue;
    }
    const { values, errors } = parseStatus(entry?.status);
    const evidence = {
      pid,
      seccomp: values.Seccomp ?? null,
      noNewPrivs: values.NoNewPrivs ?? null,
    };
    (type === 'renderer' ? report.renderers : report.zygotes).push(evidence);
    for (const error of errors) report.failures.push(`${label}: ${error}`);
    if (type === 'renderer') {
      if (values.Seccomp !== '2' || values.NoNewPrivs !== '1') {
        report.failures.push(`${label}: renderer requires Seccomp=2 and NoNewPrivs=1`);
      }
    } else {
      if (values.NoNewPrivs !== '1') report.failures.push(`${label}: zygote requires NoNewPrivs=1`);
      if (values.Seccomp !== '0' && values.Seccomp !== '2') {
        report.failures.push(`${label}: zygote has unexpected Seccomp=${values.Seccomp ?? 'missing'}`);
      }
    }
  }
  if (report.renderers.length === 0) report.failures.push('no renderer process found');
  if (report.zygotes.length === 0) report.failures.push('no zygote process found');
  report.failures = [...new Set(report.failures)];
  report.ok = report.failures.length === 0;
  return report;
}

/** Chrome's own WebUI attestation is used only where procfs is unavailable. */
export function evaluateChromeSandboxPage(text) {
  const failures = [];
  if (typeof text !== 'string' || text.length === 0 || text.length > 64 * 1024) {
    failures.push('missing or oversized chrome://sandbox attestation');
    return failureReport('chrome-sandbox-page', failures);
  }
  const normalized = text.replace(/\r\n?/g, '\n');
  const adequate = normalized.split('\n').some((line) => line.trim() === 'You are adequately sandboxed.');
  if (!adequate) failures.push('chrome://sandbox did not state "You are adequately sandboxed."');
  if (/not adequately sandboxed|not sandboxed|sandbox(?:\s+[a-z-]+){0,5}\s+(?:disabled|inactive)\b/i.test(normalized)
    || /^seccomp-bpf sandbox\s+no\s*$/im.test(normalized)) {
    failures.push('chrome://sandbox contains a contradictory inactive-sandbox statement');
  }
  return failures.length === 0
    ? { ok: true, method: 'chrome-sandbox-page', failures: [] }
    : failureReport('chrome-sandbox-page', failures);
}

function parseChildren(text) {
  const value = String(text).trim();
  if (!value) return [];
  return value.split(/\s+/).map((entry) => {
    if (!/^[1-9][0-9]*$/.test(entry)) throw new Error('Chrome sandbox proof found a malformed child pid.');
    return Number(entry);
  });
}

function parseCmdline(value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
  const text = bytes.toString('utf8');
  const arguments_ = text.split('\0').filter((entry) => entry.length > 0);
  if (arguments_.length > 1 || !/\s/.test(arguments_[0] ?? '')) return arguments_;
  // Some procfs-compatible environments expose one space-joined argument with
  // a trailing NUL. Chromium puts its process-type switch first after the
  // executable. Retain only those two tokens: splitting every later value
  // could manufacture a fake --type=renderer from an unrelated argument.
  return arguments_[0].trim().split(/\s+/).filter(Boolean).slice(0, 2);
}

/** Read a bounded process tree from procfs or an explicitly synthetic proc root. */
export async function readLinuxProcessTree({
  rootPid,
  procRoot = '/proc',
  readFileImpl = readFile,
  maxProcesses = DEFAULT_SANDBOX_PROCESS_LIMIT,
} = {}) {
  if (!Number.isInteger(rootPid) || rootPid <= 0) throw new Error('Chrome sandbox proof requires a valid browser root pid.');
  if (!Number.isInteger(maxProcesses) || maxProcesses < 1) throw new Error('Chrome sandbox process bound must be a positive integer.');
  const processes = [];
  const seen = new Set();
  const queue = [rootPid];
  while (queue.length > 0) {
    const pid = queue.shift();
    if (seen.has(pid)) continue;
    if (seen.size >= maxProcesses) throw new Error(`Chrome sandbox process tree exceeds the configured bound of ${maxProcesses}.`);
    seen.add(pid);
    const directory = path.join(procRoot, String(pid));
    let cmdline;
    let statusText;
    let childrenText;
    try {
      [cmdline, statusText, childrenText] = await Promise.all([
        readFileImpl(path.join(directory, 'cmdline')),
        readFileImpl(path.join(directory, 'status'), 'utf8'),
        readFileImpl(path.join(directory, 'task', String(pid), 'children'), 'utf8'),
      ]);
    } catch (error) {
      // Processes can exit during the scan. Their absence is tolerated, but the
      // final evaluator still fails if no complete renderer/zygote proof remains.
      if (error?.code === 'ENOENT' || error?.code === 'ESRCH') continue;
      throw error;
    }
    processes.push({ pid, args: parseCmdline(cmdline), status: statusText });
    queue.push(...parseChildren(childrenText));
  }
  return processes;
}

function proofError(report, cause = null) {
  const detail = report?.failures?.join('; ') || cause?.message || 'unknown evidence failure';
  const error = new Error(`Chrome active sandbox proof failed: ${detail}`);
  error.code = CHROME_SANDBOX_PROOF_ERROR;
  error.report = report ?? null;
  return error;
}

/** Fail closed unless platform-appropriate active sandbox evidence is present. */
export async function proveChromeSandbox({
  platform = process.platform,
  rootPid,
  procRoot = '/proc',
  readFileImpl = readFile,
  maxProcesses = DEFAULT_SANDBOX_PROCESS_LIMIT,
  processTreeImpl = null,
  sandboxPageImpl = null,
} = {}) {
  let report;
  try {
    if (platform === 'linux') {
      const readTree = processTreeImpl ?? ((options) => readLinuxProcessTree(options));
      const processes = await readTree({ rootPid, procRoot, readFileImpl, maxProcesses });
      report = evaluateLinuxSandboxProcesses(processes);
    } else if (platform === 'darwin' || platform === 'win32') {
      if (typeof sandboxPageImpl !== 'function') {
        report = failureReport('chrome-sandbox-page', ['no chrome://sandbox reader is available']);
      } else {
        report = evaluateChromeSandboxPage(await sandboxPageImpl());
      }
    } else {
      report = failureReport('unsupported-platform', [`no active sandbox proof is implemented for platform ${String(platform)}`]);
    }
  } catch (error) {
    throw proofError(null, error);
  }
  if (report?.ok !== true) throw proofError(report);
  return report;
}

/** Retry only evidence collection during Chrome startup; never retry into a pass. */
export async function proveChromeSandboxWithRetry({
  timeoutMs = 20000,
  retryDelayMs = 250,
  now = Date.now,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ...proofOptions
} = {}) {
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new TypeError('Sandbox proof timeoutMs must be a positive integer.');
  if (!Number.isInteger(retryDelayMs) || retryDelayMs <= 0) throw new TypeError('Sandbox proof retryDelayMs must be a positive integer.');
  if (typeof now !== 'function' || typeof sleepImpl !== 'function') throw new TypeError('Sandbox proof retry requires clock and sleep functions.');
  const started = now();
  if (!Number.isFinite(started)) throw new TypeError('Sandbox proof retry requires a finite clock.');
  const deadline = started + timeoutMs;
  const maxAttempts = Math.ceil(timeoutMs / retryDelayMs) + 1;
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (attempt > 1 && now() >= deadline) break;
    try {
      const report = await proveChromeSandbox(proofOptions);
      if (now() > deadline) throw proofError(failureReport(report.method, ['proof completed after the retry deadline']));
      return report;
    } catch (error) {
      lastError = error;
    }
    const remaining = deadline - now();
    if (remaining <= 0 || attempt === maxAttempts) break;
    await sleepImpl(Math.min(retryDelayMs, remaining));
  }
  throw lastError ?? proofError(failureReport('retry', ['proof did not run']));
}
