import path from 'node:path';
import os from 'node:os';
import { constants as fsConstants, mkdirSync } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  realpath,
  rmdir,
  stat as fsStat,
  unlink,
} from 'node:fs/promises';
// PRIV-04 stays open until the parent Windows CI requirements exported by
// windows-acl.mjs have real, reviewed Windows evidence.
import { applyWindowsAcl, verifyWindowsAcl, windowsAclOptions } from './windows-acl.mjs';

export class OutputPathError extends Error {
  constructor(message) {
    super(message);
    this.name = 'OutputPathError';
    this.code = 'OUTPUT_PATH_DENIED';
  }
}

export class InputPathError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InputPathError';
    this.code = 'INPUT_PATH_DENIED';
  }
}

export const DEFAULT_INPUT_FILE_BYTES = 50 * 1024 * 1024;

export function configuredInputRoots({ env = process.env, cwd = process.cwd() } = {}) {
  const configured = env.HERMES_BROWSER_INPUT_ROOT;
  if (!configured) return [];
  const roots = [];
  for (const entry of configured.split(path.delimiter)) {
    const trimmed = entry.trim();
    if (trimmed) roots.push(path.resolve(cwd, trimmed));
  }
  return [...new Set(roots)];
}

export function configuredOutputRoots({ env = process.env, cwd = process.cwd() } = {}) {
  const roots = [cwd, os.tmpdir()];
  const configured = env.HERMES_BROWSER_OUTPUT_ROOT;
  if (configured) {
    for (const entry of configured.split(path.delimiter)) {
      const trimmed = entry.trim();
      if (trimmed) roots.push(path.resolve(trimmed));
    }
  }
  return [...new Set(roots.map((root) => path.resolve(root)))];
}

async function realpathDeep(target, label, lstatImpl = lstat, realpathImpl = realpath) {
  let current = path.resolve(target);
  const suffix = [];
  for (;;) {
    try {
      return path.join(await realpathImpl(current), ...suffix.reverse());
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;

      let currentStat = null;
      try {
        currentStat = await lstatImpl(current);
      } catch (lstatError) {
        if (lstatError.code !== 'ENOENT') throw lstatError;
      }
      if (statFlag(currentStat, 'isSymbolicLink')) {
        throw new OutputPathError(`${label} contains a dangling symlink: ${current}.`);
      }
      if (currentStat) throw error;

      suffix.push(path.basename(current));
      const parent = path.dirname(current);
      if (parent === current) throw error;
      current = parent;
    }
  }
}

function statFlag(info, name) {
  const value = info?.[name];
  if (typeof value === 'function') return value.call(info) === true;
  return value === true;
}

async function assertFinalNotSymlink(target, label, lstatImpl) {
  let info;
  try {
    info = await lstatImpl(target);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new OutputPathError(`${label} could not be inspected without following symlinks.`);
  }
  if (statFlag(info, 'isSymbolicLink')) {
    throw new OutputPathError(`${label} must not be a symbolic link: ${target}.`);
  }
  return info;
}

// macOS exposes /var and /tmp as symlinks into /private/... . They are OS
// aliases, not user-created path components; allow them while still rejecting
// symlinks anywhere below the OS prefix.
const OS_SYMLINK_ALIASES = process.platform === 'darwin' ? new Set(['/var', '/tmp']) : new Set();

async function assertNoSymlinkComponents(target, label, lstatImpl) {
  const chain = [];
  let current = path.resolve(target);
  for (;;) {
    chain.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const component of chain.reverse()) {
    let info;
    try {
      info = await lstatImpl(component);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw new OutputPathError(`${label} could not inspect every path component without following symlinks.`);
    }
    if (!info || (statFlag(info, 'isSymbolicLink') && !OS_SYMLINK_ALIASES.has(component))) {
      throw new OutputPathError(`${label} contains a symbolic-link or uninspectable component: ${component}.`);
    }
  }
}

function sameFileIdentity(left, right) {
  if (!left || !right || statFlag(left, 'isSymbolicLink') || statFlag(right, 'isSymbolicLink')) return false;
  // Identity evidence is strict on every platform. Missing or 0:0 IDs are not
  // proof that two paths name the same inode; native Windows CI must supply
  // real IDs rather than relying on a fail-open compatibility fallback.
  if (left.dev === undefined || left.ino === undefined
    || right.dev === undefined || right.ino === undefined) return false;
  if ((Number(left.dev) === 0 && Number(left.ino) === 0)
    || (Number(right.dev) === 0 && Number(right.ino) === 0)) return false;
  return String(left.dev) === String(right.dev) && String(left.ino) === String(right.ino);
}

function privateFailure(error, label, cleanupErrors = []) {
  if (error instanceof OutputPathError && cleanupErrors.length === 0) return error;
  const detail = error instanceof Error ? error.message : String(error);
  const wrapped = new OutputPathError(`${label} could not enforce private permissions: ${detail}`);
  wrapped.cause = error;
  if (error?.code) wrapped.aclCode = error.code;
  if (cleanupErrors.length > 0) wrapped.cleanupErrors = cleanupErrors;
  return wrapped;
}

function windowsOptions(options, platform, lstatImpl) {
  return windowsAclOptions(options, platform, lstatImpl);
}

function isWithin(child, parent) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export async function resolveOutputPath(input, options = {}) {
  const {
    cwd = process.cwd(),
    env = process.env,
    roots = configuredOutputRoots(),
    overwrite = false,
    allowDirectory = true,
    label = 'output path',
    lstat: lstatImpl = lstat,
    realpath: realpathImpl = realpath,
    stat: statImpl = fsStat,
    noFollow = false,
    noFollowComponents = false,
  } = options;

  if (typeof input !== 'string' || input.trim() === '') {
    throw new OutputPathError(`${label} is required.`);
  }

  const resolved = path.resolve(cwd, input);
  if (noFollowComponents) await assertNoSymlinkComponents(resolved, label, lstatImpl);
  const realPath = await realpathDeep(resolved, label, lstatImpl, realpathImpl);
  if (noFollowComponents) await assertNoSymlinkComponents(realPath, label, lstatImpl);
  const realRoots = [];
  for (const root of roots) {
    try {
      realRoots.push(await realpathImpl(root));
    } catch {
      throw new OutputPathError(`Allowed output root does not exist: ${root}`);
    }
  }

  if (!realRoots.some((root) => isWithin(realPath, root))) {
    throw new OutputPathError(
      `${label} is outside the allowed output roots: ${realPath}. ` +
      'Choose a path under the current directory or the system temp directory, or set HERMES_BROWSER_OUTPUT_ROOT.',
    );
  }

  // Check the original final component only after canonical root validation,
  // preserving POSIX outside-root diagnostics while rejecting in-root links.
  if (noFollow) {
    await assertFinalNotSymlink(resolved, label, lstatImpl);
    await assertFinalNotSymlink(realPath, label, lstatImpl);
  }

  let exists = false;
  let isDirectory = false;
  try {
    const targetStat = await statImpl(realPath);
    exists = true;
    isDirectory = statFlag(targetStat, 'isDirectory');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  if (exists) {
    if (isDirectory && !allowDirectory) {
      throw new OutputPathError(`${label} already exists: ${realPath}. Choose a new directory name.`);
    }
    if (!isDirectory && !overwrite) {
      throw new OutputPathError(`${label} already exists as a file: ${realPath}. Choose a new name or set overwrite: true.`);
    }
  }

  return { path: resolved, realPath, exists, isDirectory };
}

const SENSITIVE_INPUT_SEGMENTS = new Set([
  '.ssh', '.gnupg', '.aws', '.azure', '.kube', 'user data',
]);
const SENSITIVE_INPUT_FILES = new Set([
  'passwd', 'shadow', '.env', '.netrc', '.npmrc', '.pypirc',
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519',
  'cookies', 'login data', 'web data', 'credentials', 'credentials.db',
]);

function isSensitiveInputPath(target) {
  const normalized = path.resolve(target).toLowerCase();
  const segments = normalized.split(/[\\/]+/).filter(Boolean);
  if (segments.some((segment) => SENSITIVE_INPUT_SEGMENTS.has(segment))) return true;
  const basename = segments.at(-1) ?? '';
  if (SENSITIVE_INPUT_FILES.has(basename)) return true;
  return /\.(?:key|p12|pfx|jks|keystore)$/.test(basename);
}

export async function resolveInputPath(input, options = {}) {
  const {
    roots = configuredInputRoots(),
    cwd = process.cwd(),
    confirm = false,
    maxBytes = DEFAULT_INPUT_FILE_BYTES,
    label = 'input file',
    lstat: lstatImpl = lstat,
    realpath: realpathImpl = realpath,
    stat: statImpl = fsStat,
  } = options;

  if (typeof input !== 'string' || input.trim() === '') {
    throw new InputPathError(`${label} is required.`);
  }
  if (confirm !== true) {
    throw new InputPathError(`${label} requires explicit confirmation with confirm: true.`);
  }
  if (!Array.isArray(roots) || roots.length === 0) {
    throw new InputPathError(`${label} is not allowed until HERMES_BROWSER_INPUT_ROOT explicitly grants an input root.`);
  }
  if (!Number.isInteger(maxBytes) || maxBytes < 1) {
    throw new RangeError('maxBytes must be a positive integer.');
  }

  const resolved = path.resolve(cwd, input);
  let inputStat;
  try {
    inputStat = await lstatImpl(resolved);
  } catch (error) {
    if (error.code === 'ENOENT') throw new InputPathError(`${label} does not exist.`);
    throw error;
  }
  if (inputStat.isSymbolicLink()) {
    throw new InputPathError(`${label} must not be a symbolic link.`);
  }

  const realPath = await realpathImpl(resolved);
  const targetStat = await statImpl(realPath);
  if (!targetStat.isFile()) throw new InputPathError(`${label} must be a regular file.`);
  if (isSensitiveInputPath(resolved) || isSensitiveInputPath(realPath)) {
    throw new InputPathError(`${label} is in a sensitive location and cannot be used as input.`);
  }

  const realRoots = [];
  for (const root of roots) {
    try {
      const realRoot = await realpathImpl(root);
      if (!(await statImpl(realRoot)).isDirectory()) throw new Error('not a directory');
      realRoots.push(realRoot);
    } catch {
      throw new InputPathError('Allowed input root does not exist or is not a directory.');
    }
  }
  const matchingRoot = realRoots.find((root) => isWithin(realPath, root));
  if (!matchingRoot) {
    throw new InputPathError(`${label} is outside the allowed input roots. Update HERMES_BROWSER_INPUT_ROOT to grant access explicitly.`);
  }
  if (targetStat.size > maxBytes) {
    throw new InputPathError(`${label} size ${targetStat.size} bytes exceeds the ${maxBytes}-byte limit.`);
  }

  return { path: resolved, realPath, root: matchingRoot, size: targetStat.size, exists: true, isDirectory: false };
}

// POSIX mkdir applies the process-wide umask. Setting a temporary 077 mask
// and restoring it in the same synchronous block guarantees a new private
// directory is owner-only 0700 without a path-based chmod that a rename race
// could redirect. No await or event-loop turn can observe the temporary mask.
function createPrivateDirectoryPosix(directory) {
  const previous = process.umask(0o077);
  try {
    mkdirSync(directory, { mode: 0o700 });
  } finally {
    process.umask(previous);
  }
}

async function openPrivateDirectory(target, label, options = {}) {
  const platform = options.platform ?? process.platform;
  const lstatImpl = options.lstat ?? lstat;
  const openImpl = options.open ?? open;
  let before;
  try {
    before = await assertFinalNotSymlink(target, label, lstatImpl);
    if (!before || !statFlag(before, 'isDirectory')) {
      throw new OutputPathError(`${label} is not a directory or could not be inspected without following symlinks.`);
    }
  } catch (error) {
    throw privateFailure(error, label);
  }

  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_DIRECTORY ?? 0);
  let handle;
  try {
    handle = await openImpl(target, flags);
  } catch (error) {
    throw privateFailure(new OutputPathError(`${label} could not be opened as a private directory without following symlinks.`), label);
  }

  let failure = null;
  try {
    const opened = await handle.stat();
    if (!statFlag(opened, 'isDirectory')) throw new OutputPathError(`${label} is not a directory.`);
    if (!sameFileIdentity(before, opened)) {
      throw new OutputPathError(`${label} changed while being opened without following symlinks.`);
    }
    if (options.expectedIdentity && !sameFileIdentity(options.expectedIdentity, opened)) {
      throw new OutputPathError(`${label} changed after it was created.`);
    }
    if (platform === 'win32') {
      // Do not call chmod on win32: its mode-bit emulation is not an ACL.
      await applyWindowsAcl(target, {
        ...windowsOptions(options, platform, lstatImpl),
        kind: 'directory',
      });
      const after = await assertFinalNotSymlink(target, label, lstatImpl);
      if (!sameFileIdentity(opened, after)) {
        throw new OutputPathError(`${label} changed while its Windows ACL was being verified.`);
      }
    } else {
      await handle.chmod(0o700);
      const after = await handle.stat();
      if ((after.mode & 0o777) !== 0o700) {
        throw new OutputPathError(`${label} did not retain POSIX mode 0700.`);
      }
    }
  } catch (error) {
    failure = error;
  }
  try {
    await handle.close();
  } catch (error) {
    failure ??= error;
  }
  if (failure) throw privateFailure(failure, label);
  return before;
}

async function cleanupCreatedDirectories(created, lstatImpl, rmdirImpl) {
  const errors = [];
  for (const entry of [...created].reverse()) {
    try {
      const info = await lstatImpl(entry.path);
      if (statFlag(info, 'isSymbolicLink') || !statFlag(info, 'isDirectory')) continue;
      // Never recursively remove a directory which may have been replaced or
      // populated by another actor. Only empty directories created above are
      // eligible for cleanup, and identity is checked whenever Node exposes it.
      if (entry.info && !sameFileIdentity(entry.info, info)) continue;
      await rmdirImpl(entry.path);
    } catch (error) {
      if (error.code !== 'ENOENT') errors.push(error);
    }
  }
  return errors;
}

export async function ensurePrivateDirectory(input, options = {}) {
  const {
    cwd = process.cwd(),
    env = process.env,
    roots = configuredOutputRoots(),
    label = 'output directory',
    platform = process.platform,
    lstat: lstatImpl = lstat,
    mkdir: mkdirImpl = mkdir,
    rmdir: rmdirImpl = rmdir,
  } = options;
  const createdDirectories = [];
  const resolve = () => resolveOutputPath(input, {
    ...options,
    roots,
    cwd,
    env,
    overwrite: true,
    allowDirectory: true,
    label,
    lstat: lstatImpl,
    // Canonical root validation retains its established POSIX error ordering;
    // the final-component check runs immediately afterward. Windows additionally
    // rejects every symlink component before any ACL command is issued.
    noFollow: true,
    noFollowComponents: platform === 'win32',
  });

  try {
    const first = await resolve();
    if (first.exists && !first.isDirectory) throw new OutputPathError(`${label} is not a directory.`);

    // Create and secure one level at a time so even umask 0777 cannot leave a
    // newly created parent without owner access. Existing ancestors are untouched.
    const missing = [];
    let current = first.realPath;
    for (;;) {
      try {
        const info = await lstatImpl(current);
        if (statFlag(info, 'isSymbolicLink') || !statFlag(info, 'isDirectory')) {
          throw new OutputPathError(`${label} contains a non-directory or symbolic-link component.`);
        }
        break;
      } catch (error) {
        if (error instanceof OutputPathError) throw error;
        if (error.code !== 'ENOENT') throw error;
        missing.push(current);
        const parent = path.dirname(current);
        if (parent === current) throw error;
        current = parent;
      }
    }
    for (const directory of missing.reverse()) {
      let createdIdentity = null;
      try {
        if (platform === 'win32') await mkdirImpl(directory, { mode: 0o700 });
        else createPrivateDirectoryPosix(directory);
        const entry = { path: directory, info: null };
        createdDirectories.push(entry);
        entry.info = await lstatImpl(directory);
        createdIdentity = entry.info;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      await openPrivateDirectory(directory, label, {
        ...options,
        platform,
        lstat: lstatImpl,
        ...(createdIdentity ? { expectedIdentity: createdIdentity } : {}),
      });
    }

    const latest = await resolve();
    if (first.realPath !== latest.realPath) {
      throw new OutputPathError(`${label} changed during canonical validation.`);
    }
    await openPrivateDirectory(latest.realPath, label, { ...options, platform, lstat: lstatImpl });
    return latest;
  } catch (error) {
    const cleanupErrors = await cleanupCreatedDirectories(createdDirectories, lstatImpl, rmdirImpl);
    throw privateFailure(error, label, cleanupErrors);
  }
}

async function cleanupCreatedFile(target, openedStat, lstatImpl, unlinkImpl) {
  const info = await lstatImpl(target);
  if (statFlag(info, 'isSymbolicLink') || !statFlag(info, 'isFile')) return;
  // If the opened identity is unavailable, cleanup is limited to the path
  // created with O_EXCL; never follow a replacement symlink.
  if (openedStat && !sameFileIdentity(openedStat, info)) return;
  await unlinkImpl(target);
}

async function rollbackAppend(target, originalSize, lstatImpl, openImpl) {
  const info = await assertFinalNotSymlink(target, 'output path', lstatImpl);
  if (!statFlag(info, 'isFile')) throw new OutputPathError('output path is not a regular file during append rollback.');
  const handle = await openImpl(target, fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    await handle.truncate(originalSize);
  } finally {
    await handle.close();
  }
}

async function writeOutputFileWithMode(input, data, options, append) {
  const {
    cwd = process.cwd(),
    env = process.env,
    roots = configuredOutputRoots(),
    overwrite = true,
    label = 'output path',
    beforeOpen = null,
    platform = process.platform,
    lstat: lstatImpl = lstat,
    open: openImpl = open,
    unlink: unlinkImpl = unlink,
  } = options;
  const resolve = () => resolveOutputPath(input, {
    ...options,
    roots,
    cwd,
    env,
    overwrite,
    allowDirectory: false,
    label,
    lstat: lstatImpl,
    noFollow: true,
    noFollowComponents: platform === 'win32',
  });

  let latest = null;
  let handle = null;
  let openedStat = null;
  let created = false;
  let writeStarted = false;
  let originalSize = 0;
  let failure = null;
  let windowsVerification = null;
  try {
    const first = await resolve();
    if (beforeOpen) await beforeOpen(first);
    latest = await resolve();
    if (first.realPath !== latest.realPath || first.exists !== latest.exists) {
      throw new OutputPathError(`${label} changed during canonical validation.`);
    }

    const expectedStat = await assertFinalNotSymlink(latest.realPath, label, lstatImpl);
    if (latest.exists && !expectedStat) throw new OutputPathError(`${label} disappeared before it could be opened.`);
    if (!latest.exists && expectedStat) throw new OutputPathError(`${label} appeared during canonical validation.`);

    const noFollow = fsConstants.O_NOFOLLOW ?? 0;
    const creation = latest.exists ? 0 : (fsConstants.O_CREAT | fsConstants.O_EXCL);
    const writeMode = append ? fsConstants.O_APPEND : 0;
    handle = await openImpl(latest.realPath, fsConstants.O_WRONLY | creation | writeMode | noFollow, 0o600);
    created = !latest.exists;
    openedStat = await handle.stat();
    if (!statFlag(openedStat, 'isFile')) throw new OutputPathError(`${label} is not a regular file.`);
    if (expectedStat && !sameFileIdentity(expectedStat, openedStat)) {
      throw new OutputPathError(`${label} changed while being opened without following symlinks.`);
    }
    originalSize = openedStat.size ?? 0;
    const beforePrivacy = await assertFinalNotSymlink(latest.realPath, label, lstatImpl);
    if (!sameFileIdentity(openedStat, beforePrivacy)) {
      throw new OutputPathError(`${label} changed before private permissions could be applied.`);
    }

    if (platform === 'win32') {
      // Set and read back the ACL before any new sensitive bytes are written.
      windowsVerification = await applyWindowsAcl(latest.realPath, {
        ...windowsOptions(options, platform, lstatImpl),
        kind: 'file',
      });
    } else {
      await handle.chmod(0o600);
      const privateStat = await handle.stat();
      if ((privateStat.mode & 0o777) !== 0o600) {
        throw new OutputPathError(`${label} did not retain POSIX mode 0600.`);
      }
    }

    // Do not truncate an existing file until ACL/mode setup has succeeded.
    if (!append) await handle.truncate(0);
    writeStarted = true;
    await handle.writeFile(data);

    if (platform === 'win32') {
      // Read back only: never reapply or broaden an ACL after sensitive bytes
      // have been written. The capability is bound to this target/owner/kind.
      await verifyWindowsAcl(latest.realPath, {
        ...windowsOptions(options, platform, lstatImpl),
        kind: 'file',
        inheritanceEvidence: windowsVerification?.inheritanceEvidence,
      });
    } else {
      await handle.chmod(0o600);
      const privateStat = await handle.stat();
      if ((privateStat.mode & 0o777) !== 0o600) {
        throw new OutputPathError(`${label} did not retain POSIX mode 0600 after writing.`);
      }
    }
    const after = await assertFinalNotSymlink(latest.realPath, label, lstatImpl);
    if (!sameFileIdentity(openedStat, after)) {
      throw new OutputPathError(`${label} changed while private permissions were being verified.`);
    }
  } catch (error) {
    failure = error;
  }

  if (handle) {
    try {
      await handle.close();
    } catch (error) {
      failure ??= error;
    }
  }

  if (failure) {
    // New files are unlinked and appends are rolled back best-effort. An
    // existing overwrite is not a transaction after truncation, and icacls
    // changes to pre-existing objects are not assumed restorable; never hide
    // those residuals behind a successful return.
    const cleanupErrors = [];
    if (created && latest) {
      try {
        await cleanupCreatedFile(latest.realPath, openedStat, lstatImpl, unlinkImpl);
      } catch (error) {
        if (error.code !== 'ENOENT') cleanupErrors.push(error);
      }
    } else if (!created && writeStarted && append && latest) {
      try {
        await rollbackAppend(latest.realPath, originalSize, lstatImpl, openImpl);
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    throw privateFailure(failure, label, cleanupErrors);
  }
  return { ...latest, bytes: Buffer.byteLength(data) };
}

export function writeOutputFile(input, data, options = {}) {
  return writeOutputFileWithMode(input, data, options, false);
}

export function appendOutputFile(input, data, options = {}) {
  return writeOutputFileWithMode(input, data, options, true);
}