import { execFile as nodeExecFile, spawnSync as nodeSpawnSync } from 'node:child_process';
import { lstatSync as fsLstatSync } from 'node:fs';
import { lstat as fsLstat } from 'node:fs/promises';
import os from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(nodeExecFile);

export const ICACLS_EXECUTABLE = 'icacls.exe';
export const SYSTEM_IDENTITY = '*S-1-5-18';
const SYSTEM_CANONICAL = 'sid:s-1-5-18';
// Evidence objects are module-private capabilities, not caller-supplied
// booleans. They bind a successful apply to one target, owner, and kind.
const INHERITANCE_COMMAND_EVIDENCE = new WeakSet();

// PRIV-04 remains open. These are requirements for the parent change to add a
// real Windows CI job; simulated execFile/lstat tests are not Windows evidence.
export const WINDOWS_CI_REQUIREMENTS = Object.freeze([
  'Run on a real Windows runner with NTFS and icacls.exe available; do not substitute POSIX mode-bit checks.',
  'Exercise directory create, file create, overwrite, append, and error recovery without execFile or lstat mocks.',
  'Independently read back each ACL with icacls and prove inheritance is disabled and only the approved owner, SYSTEM, and any verified equal-owner identity remain.',
  'Validate the /inheritancelevel:r then /inheritancelevel:d sequence, localized icacls output, and the parser against the actual Windows Server/client versions in the support matrix.',
  'Run missing-icacls, unexpected-identity, inherited-ACE, command-failure, symlink, and partial-failure cleanup controls on Windows.',
  'Test pre-existing-object ACL restoration after partial icacls failure, overwrite I/O failure, rotation, and parent-directory replacement; path-based icacls changes are not assumed transactional.',
  'Retain the CI logs and reviewer evidence before changing PRIV-04 from open/blocked to closed.',
]);

export const PRIV04_STATUS = Object.freeze({
  id: 'PRIV-04',
  state: 'open',
  reason: 'Real Windows icacls and CI validation has not run on this Linux host.',
});

export class WindowsAclError extends Error {
  constructor(code, message, { cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'WindowsAclError';
    this.code = code;
  }
}

function fail(code, message, cause) {
  throw new WindowsAclError(code, message, { cause });
}

function asText(value) {
  if (value === undefined || value === null) return '';
  return Buffer.isBuffer(value) ? value.toString('utf8') : String(value);
}

function statFlag(info, name) {
  const value = info?.[name];
  if (typeof value === 'function') return value.call(info) === true;
  return value === true;
}

function normalizeResult(result, stderr = '') {
  if (result && typeof result === 'object' && !Buffer.isBuffer(result)) {
    return {
      ...result,
      stdout: asText(result.stdout ?? (typeof result === 'string' ? result : '')),
      stderr: asText(result.stderr ?? stderr),
    };
  }
  return { stdout: asText(result), stderr: asText(stderr) };
}

function checkedIcaclsResult(result) {
  const normalized = normalizeResult(result);
  if ((typeof normalized.code === 'number' && normalized.code !== 0)
    || (typeof normalized.status === 'number' && normalized.status !== 0)) {
    fail('WINDOWS_ACL_COMMAND_FAILED', 'icacls.exe returned a failure status; Windows ACL verification failed closed.');
  }
  const combined = `${normalized.stdout}\n${normalized.stderr}`;
  if (/Failed processing\s+[1-9]\d*/i.test(combined)) {
    fail('WINDOWS_ACL_COMMAND_FAILED', 'icacls.exe reported failed processing; Windows ACL verification failed closed.');
  }
  return normalized;
}

function icaclsInvocationFailure(error) {
  if (error instanceof WindowsAclError) throw error;
  const missing = error?.code === 'ENOENT'
    || /not recognized|not found|cannot find|enoent/i.test(error?.message ?? '');
  if (missing) {
    fail('WINDOWS_ACL_ICACLS_MISSING', 'icacls.exe is unavailable; Windows ACL enforcement failed closed.', error);
  }
  fail('WINDOWS_ACL_COMMAND_FAILED', 'icacls.exe failed; Windows ACL enforcement failed closed.', error);
}

/**
 * Accept promise-, sync-, and callback-style fixtures while using the
 * promisified Node execFile by default. In particular, no fixture needs a
 * shell and no command string is ever constructed.
 */
function invokeExecFile(execFileImpl, file, args, options) {
  if (execFileImpl === execFileAsync) return execFileImpl(file, args, options);
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, result, stderr = '') => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(normalizeResult(result, stderr));
    };

    let returned;
    try {
      returned = execFileImpl(file, args, options, (error, stdout, stderr) => {
        finish(error, { stdout, stderr });
      });
    } catch (error) {
      finish(error);
      return;
    }

    if (returned && typeof returned.then === 'function') {
      returned.then((result) => finish(null, result), (error) => finish(error));
    } else if (returned && typeof returned.once === 'function') {
      // A callback-style ChildProcess: its callback settles the promise.
    } else if (returned !== undefined) {
      finish(null, returned);
    } else if (execFileImpl.length < 4) {
      // A synchronous/async fixture which intentionally returned no output.
      finish(null, { stdout: '', stderr: '' });
    }
  });
}

function validateTarget(target, platform = process.platform) {
  if (typeof target !== 'string' || target.trim() === '' || target.includes('\0')) {
    fail('WINDOWS_ACL_INVALID_TARGET', 'A non-empty Windows ACL target without null bytes is required.');
  }
  // The target is always a separate argv element. Reject relative/option-like
  // values as well, so icacls cannot reinterpret the target as a switch.
  const optionLike = /^\/(?:inheritancelevel|grant|deny|remove|reset|setowner|verify|save|restore|find-sid|setintegritylevel)(?::|$)/i.test(target);
  const posixFixture = platform === 'win32' && process.platform !== 'win32' && target.startsWith('/') && !optionLike;
  const absolute = /^[A-Za-z]:[\\/]/.test(target)
    || /^\\\\/.test(target)
    || target.startsWith('\\')
    || posixFixture;
  if (!absolute || optionLike || (platform === 'win32' && process.platform === 'win32' && target.startsWith('/'))) {
    fail('WINDOWS_ACL_INVALID_TARGET', 'The Windows ACL target must be an absolute, non-option-like path.');
  }
  return target;
}

function normalizeKind(options) {
  const kind = options.kind
    ?? options.type
    ?? ((options.isDirectory || options.directory) ? 'directory' : 'file');
  if (kind !== 'file' && kind !== 'directory') {
    fail('WINDOWS_ACL_INVALID_KIND', 'Windows ACL kind must be file or directory.');
  }
  return kind;
}

function validateIdentity(identity, label = 'identity') {
  if (typeof identity !== 'string' || identity.trim() === '') {
    fail('WINDOWS_ACL_INVALID_IDENTITY', `A non-empty ${label} is required.`);
  }
  const value = identity.trim();
  if (value !== identity || /[\0\r\n:]/.test(value) || /^[/-]/.test(value)) {
    fail('WINDOWS_ACL_INVALID_IDENTITY', `The ${label} contains ambiguous or option-like characters.`);
  }
  return value;
}

function commandIdentity(identity) {
  const value = validateIdentity(identity, 'owner identity');
  return /^S-1-\d+(?:-\d+)*$/.test(value) ? `*${value}` : value;
}

/** Resolve the explicitly approved owner, or the current Windows user. */
export function windowsAclOptions(options = {}, platform = options.platform ?? process.platform, lstatImpl = options.lstat) {
  return {
    platform,
    execFile: options.execFile ?? options.execFileImpl,
    execFileOptions: options.execFileOptions,
    spawnSync: options.spawnSync ?? options.spawnSyncImpl,
    icaclsPath: options.icaclsPath,
    timeoutMs: options.timeoutMs,
    maxBuffer: options.maxBuffer,
    lstat: lstatImpl,
    lstatSync: options.lstatSync,
    owner: options.owner ?? options.ownerIdentity ?? options.approvedOwner,
    equalOwnerIdentities: options.equalOwnerIdentities ?? options.ownerAliases,
    env: options.env,
    userInfo: options.userInfo,
  };
}

export function resolveApprovedOwner(options = {}) {
  const env = options.env ?? process.env;
  const explicit = options.owner
    ?? options.ownerIdentity
    ?? options.approvedOwner
    ?? env.HERMES_BROWSER_WINDOWS_OWNER;
  if (explicit !== undefined && explicit !== null) {
    return validateIdentity(explicit, 'approved owner identity');
  }

  let info = null;
  try {
    info = typeof options.userInfo === 'function' ? options.userInfo() : os.userInfo();
  } catch (error) {
    fail('WINDOWS_ACL_OWNER_UNKNOWN', 'The approved Windows owner could not be determined.', error);
  }
  const infoUsername = info?.username;
  const username = typeof infoUsername === 'string' && infoUsername.includes('\\')
    ? infoUsername
    : (env.USERNAME || infoUsername);
  if (!username) {
    fail('WINDOWS_ACL_OWNER_UNKNOWN', 'An approved Windows owner identity is required.');
  }
  const value = validateIdentity(username, 'approved owner identity');
  if (value.includes('\\')) return value;
  const domain = env.USERDOMAIN || info?.domain;
  return domain ? validateIdentity(`${domain}\\${value}`, 'approved owner identity') : value;
}

/**
 * Canonicalize only identities whose equality is known by Windows itself.
 * Domain user names and SIDs are deliberately not guessed to be equivalent.
 * Thus BUILTIN\\Administrators is not an extra allowed identity for a normal
 * domain user; it is accepted only when it is the approved owner identity (or
 * a well-known alias of that same identity).
 */
export function canonicalIdentity(identity) {
  const value = validateIdentity(identity).replace(/\s+/g, ' ').toLowerCase();
  const unstarred = value.startsWith('*') ? value.slice(1) : value;
  if (unstarred === 'system' || unstarred === 'nt authority\\system' || unstarred === 's-1-5-18') {
    return SYSTEM_CANONICAL;
  }
  if (unstarred === 'administrators'
    || unstarred === 'builtin\\administrators'
    || unstarred === 's-1-5-32-544') {
    return 'sid:s-1-5-32-544';
  }
  return `name:${unstarred}`;
}

export function identitiesEqual(left, right) {
  return canonicalIdentity(left) === canonicalIdentity(right);
}

function approvedIdentitySet(owner, options = {}) {
  const allowed = new Map([[canonicalIdentity(owner), owner]]);
  const aliases = options.equalOwnerIdentities ?? options.ownerAliases ?? [];
  if (!Array.isArray(aliases)) {
    fail('WINDOWS_ACL_INVALID_IDENTITY', 'equalOwnerIdentities must be an array.');
  }
  for (const alias of aliases) {
    const value = validateIdentity(alias, 'equal owner identity');
    // An alias is not a blanket administrative exception: it must canonicalize
    // to the approved owner. No arbitrary extra group can be allow-listed here.
    if (canonicalIdentity(value) !== canonicalIdentity(owner)) {
      fail('WINDOWS_ACL_OWNER_AMBIGUOUS', 'An equal-owner alias does not identify the approved owner.');
    }
    allowed.set(canonicalIdentity(value), value);
  }
  allowed.set(SYSTEM_CANONICAL, SYSTEM_IDENTITY);
  return allowed;
}

function isPathHeader(line) {
  return /^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(line);
}

function stripTargetPrefix(line, target) {
  if (!target) return line;
  const lowerLine = line.toLowerCase();
  const lowerTarget = target.toLowerCase();
  if (!lowerLine.startsWith(lowerTarget)) return line;
  const rest = line.slice(target.length);
  if (rest === '') return '';
  if (/^\s/.test(rest)) return rest.trimStart();
  return line;
}

function flagTokens(flagText) {
  const tokens = [];
  for (const match of flagText.matchAll(/\(([^()]*)\)/g)) {
    for (const token of match[1].split(',')) {
      const normalized = token.trim().toUpperCase();
      if (normalized) tokens.push(normalized);
    }
  }
  return tokens;
}

/**
 * Parse the human-readable icacls query format conservatively. Unknown
 * non-empty records are errors rather than being ignored, because ignoring a
 * record could hide an unexpected ACE or a failed verification.
 */
export function parseIcaclsOutput(output, { target = null } = {}) {
  const text = asText(output).replace(/\r/g, '');
  if (!text.trim()) fail('WINDOWS_ACL_PARSE_FAILED', 'icacls returned no ACL output to verify.');
  const entries = [];
  let owner = null;
  let inheritanceState = 'unknown';
  let failedProcessing = 0;
  let sawRecord = false;

  for (const rawLine of text.split('\n')) {
    let line = rawLine.trim();
    if (!line) continue;

    const failed = line.match(/Failed processing\s+(\d+)/i);
    if (failed) failedProcessing = Math.max(failedProcessing, Number(failed[1]));
    if (/^(?:Successfully processed|Failed processing)\b/i.test(line)) {
      sawRecord = true;
      continue;
    }
    if (/^Processed file\s*:/i.test(line)) {
      sawRecord = true;
      continue;
    }

    const inheritance = line.match(/^Inheritance(?:\s+level)?\s*:\s*(enabled|disabled)\s*$/i);
    if (inheritance) {
      inheritanceState = inheritance[1].toLowerCase();
      sawRecord = true;
      continue;
    }
    const ownerLine = line.match(/^Owner\s*:\s*(.+)$/i);
    if (ownerLine) {
      owner = ownerLine[1].trim();
      sawRecord = true;
      continue;
    }

    line = stripTargetPrefix(line, target).trim();
    if (!line) {
      sawRecord = true;
      continue;
    }

    const match = line.match(/^(.+?):((?:\([^()]*\))+)$/);
    if (match) {
      const identity = match[1].trim();
      if (!identity) fail('WINDOWS_ACL_PARSE_FAILED', 'icacls returned an ACE with no identity.');
      const flags = flagTokens(match[2]);
      if (flags.length === 0) fail('WINDOWS_ACL_PARSE_FAILED', 'icacls returned an ACE with no permissions.');
      entries.push({
        identity,
        flags,
        inherited: flags.includes('I'),
        deny: flags.some((flag) => flag === 'DENY' || flag.startsWith('DENY:')),
        raw: line,
      });
      sawRecord = true;
      continue;
    }

    // A path-only header is valid only before any ACE records. All other
    // unrecognized output fails closed, including localized/error text that we
    // do not understand.
    if (!sawRecord && isPathHeader(line)) {
      sawRecord = true;
      continue;
    }
    fail('WINDOWS_ACL_PARSE_FAILED', 'icacls output contained an unrecognized record; ACL verification failed closed.');
  }

  if (entries.length === 0) fail('WINDOWS_ACL_PARSE_FAILED', 'icacls output contained no access-control entries.');
  return {
    entries,
    owner,
    failedProcessing,
    inheritanceState,
    inheritanceEnabled: inheritanceState === 'enabled' || entries.some((entry) => entry.inherited),
  };
}

function hasFullControl(entry) {
  return entry.flags.includes('F');
}

function strictFileIdentity(info) {
  if (!info || info.dev === undefined || info.ino === undefined) return null;
  if (Number(info.dev) === 0 && Number(info.ino) === 0) return null;
  return `${String(info.dev)}:${String(info.ino)}`;
}

function hasCommandEvidence(options, owner, kind) {
  const evidence = options.inheritanceEvidence;
  if (!evidence || !INHERITANCE_COMMAND_EVIDENCE.has(evidence)
    || evidence.owner !== owner || evidence.kind !== kind) return false;
  if (evidence.target === options.target) return true;
  // Atomic link/rename publication keeps the inode but changes its path. Bind
  // the capability to that exact identity; unknown or replaced identities never
  // inherit the earlier command proof.
  const evidenceIdentity = strictFileIdentity(evidence);
  const targetIdentity = strictFileIdentity(options.targetIdentity);
  return Boolean(evidenceIdentity && targetIdentity && evidenceIdentity === targetIdentity);
}

/** Verify parsed output against the approved owner and SYSTEM only. */
export function assertPrivateWindowsAcl(output, options = {}) {
  const kind = normalizeKind(options);
  const owner = resolveApprovedOwner(options);
  const parsed = typeof output === 'string' || Buffer.isBuffer(output)
    ? parseIcaclsOutput(output, { target: options.target })
    : output;
  if (!parsed || !Array.isArray(parsed.entries)) {
    fail('WINDOWS_ACL_PARSE_FAILED', 'ACL verification did not receive parsed icacls entries.');
  }
  if (parsed.failedProcessing > 0) {
    fail('WINDOWS_ACL_VERIFICATION_FAILED', 'icacls reported failed processing during ACL verification.');
  }

  const allowed = approvedIdentitySet(owner, options);
  if (parsed.owner && !allowed.has(canonicalIdentity(parsed.owner))) {
    fail('WINDOWS_ACL_UNEXPECTED_IDENTITY', `Unexpected Windows ACL owner identity: ${parsed.owner}`);
  }

  // Classify every identity before reporting inheritance or permission
  // failures. An unexpected foreign ACE must never be hidden by another error.
  const canonicalEntries = [];
  for (const entry of parsed.entries) {
    if (!entry || !Array.isArray(entry.flags)) {
      fail('WINDOWS_ACL_PARSE_FAILED', 'icacls returned a malformed access-control entry.');
    }
    let canonical;
    try {
      canonical = canonicalIdentity(entry.identity);
    } catch (error) {
      fail('WINDOWS_ACL_PARSE_FAILED', 'icacls returned an invalid identity record.', error);
    }
    if (!allowed.has(canonical)) {
      fail('WINDOWS_ACL_UNEXPECTED_IDENTITY', `Unexpected Windows ACL identity: ${entry.identity}`);
    }
    canonicalEntries.push({ entry, canonical });
  }

  if (parsed.inheritanceEnabled || parsed.inheritanceState === 'enabled') {
    fail('WINDOWS_ACL_INHERITANCE_ENABLED', 'Windows ACL inheritance is still enabled or inherited ACEs remain.');
  }
  const inheritanceCommandSucceeded = hasCommandEvidence(options, owner, kind);
  if (parsed.inheritanceState !== 'disabled' && !inheritanceCommandSucceeded) {
    fail(
      'WINDOWS_ACL_INHERITANCE_UNKNOWN',
      'icacls output did not prove inheritance was disabled; ACL verification failed closed.',
    );
  }
  const seen = new Set();
  for (const { entry, canonical } of canonicalEntries) {
    if (entry.inherited) {
      fail('WINDOWS_ACL_INHERITANCE_ENABLED', 'An inherited Windows ACE remains after ACL hardening.');
    }
    if (entry.deny) fail('WINDOWS_ACL_VERIFICATION_FAILED', 'A deny ACE remains on the private Windows target.');
    if (entry.flags?.includes('IO')) {
      fail('WINDOWS_ACL_VERIFICATION_FAILED', 'An inherit-only ACE does not grant access to the private target itself.');
    }
    if (!hasFullControl(entry)) {
      fail('WINDOWS_ACL_VERIFICATION_FAILED', `Approved Windows identity lacks full control: ${entry.identity}`);
    }
    seen.add(canonical);
  }

  for (const required of [canonicalIdentity(owner), SYSTEM_CANONICAL]) {
    if (!seen.has(required)) {
      const name = required === SYSTEM_CANONICAL ? 'SYSTEM' : owner;
      fail('WINDOWS_ACL_VERIFICATION_FAILED', `Required Windows ACL identity is missing: ${name}`);
    }
  }

  return {
    verified: true,
    platform: 'win32',
    kind,
    owner,
    systemIdentity: SYSTEM_IDENTITY,
    identities: [...seen],
    entries: parsed.entries,
    // This is based on an explicit disabled record or a successful disable
    // command plus readback, never on POSIX mode bits or merely missing (I)
    // flags. Native Windows CI must corroborate the command semantics.
    inheritanceDisabled: true,
    inheritanceState: parsed.inheritanceState === 'disabled'
      ? 'disabled'
      : (inheritanceCommandSucceeded ? 'disabled-by-successful-icacls-command' : 'unknown'),
    inheritedAcesAbsent: !parsed.entries.some((entry) => entry.inherited),
    evidence: inheritanceCommandSucceeded
      ? 'icacls-disable-command-and-parsed-output'
      : 'parsed-icacls-output',
  };
}

function checkedTargetInfo(info, kind) {
  if (statFlag(info, 'isSymbolicLink')) {
    fail('WINDOWS_ACL_SYMLINK', 'Windows ACL targets must not be symbolic links.');
  }
  const correctType = statFlag(info, kind === 'directory' ? 'isDirectory' : 'isFile');
  if (!correctType) fail('WINDOWS_ACL_INVALID_TARGET', `The Windows ACL target is not a ${kind}.`);
  return info;
}

async function assertTargetType(target, kind, lstatImpl) {
  let info;
  try {
    info = await lstatImpl(target);
  } catch (error) {
    fail('WINDOWS_ACL_LSTAT_FAILED', 'The Windows ACL target could not be inspected without following symlinks.', error);
  }
  return checkedTargetInfo(info, kind);
}

function assertTargetTypeSync(target, kind, lstatImpl) {
  let info;
  try {
    info = lstatImpl(target);
  } catch (error) {
    fail('WINDOWS_ACL_LSTAT_FAILED', 'The Windows ACL target could not be inspected without following symlinks.', error);
  }
  return checkedTargetInfo(info, kind);
}

function sameIdentity(left, right) {
  if (!left || !right) return false;
  if (statFlag(left, 'isSymbolicLink') || statFlag(right, 'isSymbolicLink')) return false;
  if (left.dev === undefined || left.ino === undefined
    || right.dev === undefined || right.ino === undefined) return false;
  if ((Number(left.dev) === 0 && Number(left.ino) === 0)
    || (Number(right.dev) === 0 && Number(right.ino) === 0)) return false;
  // Missing or zero identities are not proof of sameness. Replacement-
  // sensitive verification and cleanup fail closed rather than guessing.
  return String(left.dev) === String(right.dev) && String(left.ino) === String(right.ino);
}

function assertWindowsPlatform(platform) {
  if (platform !== 'win32') {
    fail('WINDOWS_ACL_UNSUPPORTED', 'Windows ACL primitives require platform win32; POSIX mode bits are not ACL evidence.');
  }
}

function icaclsRequestedOptions(options) {
  return {
    encoding: 'utf8',
    ...(options.execFileOptions ?? {}),
    // These are forced after fixture options so a caller cannot enable a
    // shell, disable the bounded execution, or take over argv quoting.
    timeout: options.timeoutMs ?? 10000,
    maxBuffer: options.maxBuffer ?? 1024 * 1024,
    shell: false,
    windowsHide: true,
    windowsVerbatimArguments: false,
  };
}

async function runIcacls(target, args, options) {
  const execFileImpl = options.execFile ?? options.execFileImpl ?? execFileAsync;
  if (typeof execFileImpl !== 'function') {
    fail('WINDOWS_ACL_ICACLS_MISSING', 'An icacls execFile implementation is required.');
  }
  let result;
  try {
    result = await invokeExecFile(
      execFileImpl,
      options.icaclsPath ?? ICACLS_EXECUTABLE,
      [target, ...args],
      icaclsRequestedOptions(options),
    );
  } catch (error) {
    icaclsInvocationFailure(error);
  }
  return checkedIcaclsResult(result);
}

function runIcaclsSync(target, args, options) {
  const spawnSyncImpl = options.spawnSync ?? options.spawnSyncImpl ?? nodeSpawnSync;
  if (typeof spawnSyncImpl !== 'function') {
    fail('WINDOWS_ACL_ICACLS_MISSING', 'An icacls spawnSync implementation is required.');
  }
  let result;
  try {
    result = spawnSyncImpl(
      options.icaclsPath ?? ICACLS_EXECUTABLE,
      [target, ...args],
      icaclsRequestedOptions(options),
    );
  } catch (error) {
    icaclsInvocationFailure(error);
  }
  if (result?.error) icaclsInvocationFailure(result.error);
  return checkedIcaclsResult(result);
}

/**
 * Read back and verify a target ACL without modifying it. If the query has no
 * explicit disabled-inheritance record, pass the non-enumerable
 * inheritanceEvidence returned by applyWindowsAcl for the same target/owner/
 * kind; otherwise unknown inheritance evidence fails closed.
 */
export async function verifyWindowsAcl(target, options = {}) {
  validateTarget(target, options.platform ?? process.platform);
  const platform = options.platform ?? process.platform;
  assertWindowsPlatform(platform);
  const kind = normalizeKind(options);
  const owner = resolveApprovedOwner(options);
  const lstatImpl = options.lstat ?? fsLstat;
  if (typeof lstatImpl !== 'function') fail('WINDOWS_ACL_LSTAT_FAILED', 'An lstat implementation is required.');
  const before = await assertTargetType(target, kind, lstatImpl);
  const result = await runIcacls(target, [], { ...options, platform });
  const output = result.stdout.trim() ? result.stdout : result.stderr;
  const after = await assertTargetType(target, kind, lstatImpl);
  const verified = assertPrivateWindowsAcl(output, {
    ...options, target, kind, owner, platform, targetIdentity: after,
  });
  if (!sameIdentity(before, after)) {
    fail('WINDOWS_ACL_TARGET_CHANGED', 'The Windows ACL target changed during verification.');
  }
  return verified;
}

function aclModificationCommands(owner, kind) {
  const flags = kind === 'directory' ? '(OI)(CI)F' : 'F';
  const commands = [
    ['/inheritancelevel:r'],
    ['/inheritancelevel:d'],
    ['/grant:r', `${commandIdentity(owner)}:${flags}`],
  ];
  if (canonicalIdentity(owner) !== SYSTEM_CANONICAL) {
    commands.push(['/grant:r', `${SYSTEM_IDENTITY}:${flags}`]);
  }
  return commands;
}

/**
 * Remove inherited ACEs, explicitly disable inheritance, replace the approved
 * owner's and SYSTEM's explicit grants, then parse a fresh icacls query.
 * Existing foreign explicit ACEs are intentionally not ignored: verification
 * fails closed and the caller cleans up any newly created object instead of
 * writing sensitive data.
 */
export async function applyWindowsAcl(target, options = {}) {
  validateTarget(target, options.platform ?? process.platform);
  const platform = options.platform ?? process.platform;
  assertWindowsPlatform(platform);
  const kind = normalizeKind(options);
  const owner = resolveApprovedOwner(options);
  const lstatImpl = options.lstat ?? fsLstat;
  if (typeof lstatImpl !== 'function') fail('WINDOWS_ACL_LSTAT_FAILED', 'An lstat implementation is required.');
  const before = await assertTargetType(target, kind, lstatImpl);
  const common = { ...options, platform, kind, owner, lstat: lstatImpl };

  // Remove inherited ACEs first, then explicitly disable inheritance. If a
  // platform re-copies any remaining inherited entries during the second
  // operation, readback still rejects foreign identities instead of accepting
  // them as approved explicit access.
  for (const args of aclModificationCommands(owner, kind)) {
    await runIcacls(target, args, common);
  }

  const inheritanceEvidence = {
    target, owner, kind, dev: before.dev, ino: before.ino,
  };
  INHERITANCE_COMMAND_EVIDENCE.add(inheritanceEvidence);
  const verified = await verifyWindowsAcl(target, {
    ...common,
    inheritanceEvidence,
  });
  // Keep the capability non-enumerable so ordinary result serialization does
  // not turn verification evidence into a portable ACL claim. The path-policy
  // writer uses it only for a read-only post-write verification of this target.
  Object.defineProperty(verified, 'inheritanceEvidence', {
    value: inheritanceEvidence,
    enumerable: false,
  });
  const after = await assertTargetType(target, kind, lstatImpl);
  if (!sameIdentity(before, after)) {
    fail('WINDOWS_ACL_TARGET_CHANGED', 'The Windows ACL target changed while permissions were being applied.');
  }
  return verified;
}

// Synchronous counterparts for callers whose public initialization and
// rotation APIs are intentionally synchronous (notably the audit log). They
// share command construction, parsing, identity checks, and evidence with the
// async primitives above; real Windows CI evidence remains separately required.
export function verifyWindowsAclSync(target, options = {}) {
  validateTarget(target, options.platform ?? process.platform);
  const platform = options.platform ?? process.platform;
  assertWindowsPlatform(platform);
  const kind = normalizeKind(options);
  const owner = resolveApprovedOwner(options);
  const lstatImpl = options.lstatSync ?? options.lstat ?? fsLstatSync;
  if (typeof lstatImpl !== 'function') fail('WINDOWS_ACL_LSTAT_FAILED', 'An lstat implementation is required.');
  const before = assertTargetTypeSync(target, kind, lstatImpl);
  const result = runIcaclsSync(target, [], { ...options, platform });
  const output = result.stdout.trim() ? result.stdout : result.stderr;
  const after = assertTargetTypeSync(target, kind, lstatImpl);
  const verified = assertPrivateWindowsAcl(output, {
    ...options, target, kind, owner, platform, targetIdentity: after,
  });
  if (!sameIdentity(before, after)) {
    fail('WINDOWS_ACL_TARGET_CHANGED', 'The Windows ACL target changed during verification.');
  }
  return verified;
}

export function applyWindowsAclSync(target, options = {}) {
  validateTarget(target, options.platform ?? process.platform);
  const platform = options.platform ?? process.platform;
  assertWindowsPlatform(platform);
  const kind = normalizeKind(options);
  const owner = resolveApprovedOwner(options);
  const lstatImpl = options.lstatSync ?? options.lstat ?? fsLstatSync;
  if (typeof lstatImpl !== 'function') fail('WINDOWS_ACL_LSTAT_FAILED', 'An lstat implementation is required.');
  const before = assertTargetTypeSync(target, kind, lstatImpl);
  const common = { ...options, platform, kind, owner, lstat: lstatImpl };
  for (const args of aclModificationCommands(owner, kind)) {
    runIcaclsSync(target, args, common);
  }

  const inheritanceEvidence = {
    target, owner, kind, dev: before.dev, ino: before.ino,
  };
  INHERITANCE_COMMAND_EVIDENCE.add(inheritanceEvidence);
  const verified = verifyWindowsAclSync(target, { ...common, inheritanceEvidence });
  Object.defineProperty(verified, 'inheritanceEvidence', {
    value: inheritanceEvidence,
    enumerable: false,
  });
  const after = assertTargetTypeSync(target, kind, lstatImpl);
  if (!sameIdentity(before, after)) {
    fail('WINDOWS_ACL_TARGET_CHANGED', 'The Windows ACL target changed while permissions were being applied.');
  }
  return verified;
}

// Capitalization aliases make the primitive convenient for callers that use
// the initialism ACL; the canonical exported names above remain the API used
// by path-policy.
export const applyWindowsACL = applyWindowsAcl;
export const verifyWindowsACL = verifyWindowsAcl;
export const applyWindowsACLSync = applyWindowsAclSync;
export const verifyWindowsACLSync = verifyWindowsAclSync;
export const parseIcacls = parseIcaclsOutput;
export const assertPrivateWindowsACL = assertPrivateWindowsAcl;
