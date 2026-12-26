import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { configuredOutputRoots } from './path-policy.mjs';

export class ReaPathError extends Error {
  constructor(message, { reason = 'denied', cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'ReaPathError';
    this.code = 'REA_PATH_DENIED';
    this.reason = reason;
  }
}

function fail(message, reason = 'denied', cause) {
  throw new ReaPathError(message, { reason, cause });
}

function isWithin(child, parent) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function hasParentTraversal(value) {
  return value.split(/[\\/]+/).some((segment) => segment === '..');
}

function requirePathString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    fail(`${label} is required.`, 'invalid');
  }
  if (value.includes('\0')) fail(`${label} contains a null byte.`, 'invalid');
  if (hasParentTraversal(value)) {
    fail(`${label} must not contain .. traversal segments: ${value}`, 'traversal');
  }
  return value;
}

export function configuredReaInputRoots({ env = process.env, cwd = process.cwd() } = {}) {
  const configured = env.HERMES_BROWSER_INPUT_ROOT;
  if (!configured) return [];
  const roots = [];
  for (const entry of configured.split(path.delimiter)) {
    const trimmed = entry.trim();
    if (trimmed) roots.push(path.resolve(cwd, trimmed));
  }
  return [...new Set(roots)];
}

export function configuredReaOutputRoots({ env = process.env, cwd = process.cwd() } = {}) {
  return configuredOutputRoots({ env, cwd });
}

async function canonicalRoots(roots, {
  cwd,
  env,
  input,
  lstatImpl = lstat,
  realpathImpl = realpath,
}) {
  const configured = roots === undefined
    ? (input ? configuredReaInputRoots({ env, cwd }) : configuredReaOutputRoots({ env, cwd }))
    : roots;
  const variable = input ? 'HERMES_BROWSER_INPUT_ROOT' : 'HERMES_BROWSER_OUTPUT_ROOT';
  const kind = input ? 'input' : 'output';
  if (!Array.isArray(configured) || configured.length === 0) {
    fail(`No allowed REA ${kind} roots are configured; set ${variable} explicitly.`, 'root_required');
  }

  const result = [];
  for (const entry of configured) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      fail(`Allowed REA ${kind} roots must be non-empty paths.`, 'invalid_root');
    }
    const resolved = path.resolve(cwd, entry);
    let rootStat;
    try {
      rootStat = await lstatImpl(resolved);
    } catch (error) {
      fail(`Allowed REA ${kind} root does not exist: ${resolved}`, 'root_missing', error);
    }
    let realRoot;
    try {
      realRoot = await realpathImpl(resolved);
    } catch (error) {
      const reason = rootStat.isSymbolicLink() && error?.code === 'ENOENT' ? 'dangling_symlink' : 'root_missing';
      fail(`Allowed REA ${kind} root ${rootStat.isSymbolicLink() ? 'is a dangling symbolic link' : 'cannot be resolved'}: ${resolved}`, reason, error);
    }
    try {
      if (!(await stat(realRoot)).isDirectory()) throw new Error('not a directory');
    } catch (error) {
      fail(`Allowed REA ${kind} root is not a directory: ${resolved}`, 'invalid_root', error);
    }
    result.push({ path: resolved, realPath: realRoot });
  }
  return result;
}

function matchingRoot(resolved, roots, input) {
  const kind = input ? 'input' : 'output';
  const variable = input ? 'HERMES_BROWSER_INPUT_ROOT' : 'HERMES_BROWSER_OUTPUT_ROOT';
  const match = [...roots]
    .sort((a, b) => b.path.length - a.path.length)
    .find((root) => isWithin(resolved, root.path));
  if (!match) {
    fail(
      `REA path is outside the allowed ${kind} roots: ${resolved}. Update ${variable} to grant access explicitly.`,
      'outside_root',
    );
  }
  return match;
}

async function symlinkFailure(current, label, { realpathImpl = realpath } = {}) {
  try {
    await realpathImpl(current);
    fail(`${label} must not contain symbolic links: ${current}`, 'symlink');
  } catch (error) {
    if (error instanceof ReaPathError) throw error;
    if (error?.code === 'ENOENT') {
      fail(`${label} contains a dangling symbolic link: ${current}`, 'dangling_symlink', error);
    }
    fail(`${label} must not contain symbolic links: ${current}`, 'symlink', error);
  }
}

async function resolvePath(input, options, inputKind) {
  const {
    roots,
    cwd = process.cwd(),
    env = process.env,
    kind = 'file',
    label = inputKind ? 'REA input' : 'REA output',
    lstatImpl = lstat,
    realpathImpl = realpath,
  } = options;
  if (!['file', 'directory', 'any'].includes(kind)) {
    throw new TypeError(`Unsupported REA path kind: ${kind}`);
  }
  requirePathString(input, label);
  const resolved = path.resolve(cwd, input);
  const canonical = await canonicalRoots(roots, {
    cwd, env, input: inputKind, lstatImpl, realpathImpl,
  });
  const root = matchingRoot(resolved, canonical, inputKind);
  const relative = path.relative(root.path, resolved);
  const components = relative === '' ? [] : relative.split(path.sep);
  let current = root.path;
  let exists = true;
  let isDirectory = false;
  let missing = false;

  for (let index = 0; index < components.length; index += 1) {
    current = path.join(current, components[index]);
    let info;
    try {
      info = await lstatImpl(current);
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        fail(`${label} cannot be inspected: ${current}`, 'inaccessible', error);
      }
      if (inputKind) fail(`${label} does not exist: ${resolved}`, 'missing', error);
      exists = false;
      missing = true;
      break;
    }
    if (info.isSymbolicLink()) await symlinkFailure(current, label, { realpathImpl });
    const final = index === components.length - 1;
    if (!final && !info.isDirectory()) {
      fail(`${label} contains a non-directory component: ${current}`, 'not_directory');
    }
    if (final) {
      exists = true;
      isDirectory = info.isDirectory();
    }
  }

  if (components.length === 0) {
    try {
      isDirectory = (await stat(resolved)).isDirectory();
    } catch (error) {
      if (inputKind) fail(`${label} does not exist: ${resolved}`, 'missing', error);
      exists = false;
      missing = true;
    }
  }

  let realPath;
  if (missing) {
    realPath = path.join(root.realPath, relative);
  } else {
    try {
      realPath = await realpathImpl(resolved);
    } catch (error) {
      fail(`${label} cannot be resolved: ${resolved}`, inputKind ? 'missing' : 'inaccessible', error);
    }
  }
  if (!isWithin(realPath, root.realPath)) {
    fail(`${label} escapes the allowed root through a symbolic link: ${resolved}`, 'outside_root');
  }

  if (inputKind && !exists) fail(`${label} does not exist: ${resolved}`, 'missing');
  if (exists && kind === 'directory' && !isDirectory) {
    fail(`${label} must be a directory: ${resolved}`, 'not_directory');
  }
  if (exists && kind === 'file' && !isDirectory) {
    try {
      if (!(await stat(realPath)).isFile()) fail(`${label} must be a regular file: ${resolved}`, 'not_file');
    } catch (error) {
      if (error instanceof ReaPathError) throw error;
      fail(`${label} must be a regular file: ${resolved}`, 'not_file', error);
    }
  }
  if (exists && kind === 'file' && isDirectory) {
    fail(`${label} must be a regular file: ${resolved}`, 'not_file');
  }

  return {
    path: resolved,
    realPath,
    root: root.realPath,
    exists,
    isDirectory: exists && isDirectory,
  };
}

export function resolveReaInputPath(input, options = {}) {
  return resolvePath(input, options, true);
}

export function resolveReaOutputPath(input, options = {}) {
  return resolvePath(input, options, false);
}

export function resolveReaInputFile(input, options = {}) {
  return resolveReaInputPath(input, { ...options, kind: 'file' });
}

export function resolveReaInputDirectory(input, options = {}) {
  return resolveReaInputPath(input, { ...options, kind: 'directory' });
}

export async function resolveReaCapturePath(captureDir, relative, options = {}) {
  const { kind = 'file', label = 'capture input', cwd = process.cwd() } = options;
  requirePathString(captureDir, 'capture directory');
  requirePathString(relative, label);
  if (path.isAbsolute(relative) || path.win32.isAbsolute(relative)) {
    fail(`${label} must be a relative path inside the capture: ${relative}`, 'absolute_path');
  }
  const base = path.resolve(cwd, captureDir);
  const resolved = path.resolve(base, relative);
  if (!isWithin(resolved, base)) fail(`${label} is outside the capture directory.`, 'outside_root');
  return resolveReaInputPath(resolved, { ...options, roots: [base], cwd, kind, label });
}

export function resolveReaCaptureFile(captureDir, relative, options = {}) {
  return resolveReaCapturePath(captureDir, relative, { ...options, kind: 'file' });
}

async function assertDirectoryTree(realPath, label) {
  let entries;
  try {
    entries = await readdir(realPath, { withFileTypes: true });
  } catch (error) {
    fail(`${label} cannot be enumerated without following symlinks: ${realPath}`, 'inaccessible', error);
  }
  for (const entry of entries) {
    const current = path.join(realPath, entry.name);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      fail(`${label} changed during tree validation: ${current}`, 'changed', error);
    }
    if (info.isSymbolicLink()) await symlinkFailure(current, label);
    if (info.isDirectory()) await assertDirectoryTree(current, label);
    else if (!info.isFile()) fail(`${label} contains a non-regular file: ${current}`, 'not_file');
  }
}

export async function assertReaInputDirectoryTree(input, options = {}) {
  const label = options.label ?? 'REA input directory';
  const resolve = () => resolveReaInputDirectory(input, options);
  const first = await resolve();
  await assertDirectoryTree(first.realPath, label);
  const latest = await resolve();
  if (first.realPath !== latest.realPath) fail(`${label} changed during canonical validation.`, 'changed');
  return latest;
}

export async function assertReaCaptureDirectoryTree(captureDir, relative, options = {}) {
  const label = options.label ?? 'capture input directory';
  const resolve = () => resolveReaCapturePath(captureDir, relative, { ...options, kind: 'directory', label });
  const first = await resolve();
  await assertDirectoryTree(first.realPath, label);
  const latest = await resolve();
  if (first.realPath !== latest.realPath) fail(`${label} changed during canonical validation.`, 'changed');
  return latest;
}

export async function readReaInputFile(input, options = {}) {
  const resolved = await resolveReaInputFile(input, options);
  const content = await readFile(resolved.realPath);
  return { ...resolved, content };
}

export async function readReaCaptureFile(captureDir, relative, options = {}) {
  const resolved = await resolveReaCaptureFile(captureDir, relative, options);
  const content = await readFile(resolved.realPath);
  return { ...resolved, content };
}

export async function readReaOutputFile(input, options = {}) {
  const resolved = await resolveReaOutputPath(input, { ...options, kind: 'file' });
  const content = await readFile(resolved.realPath);
  return { ...resolved, content };
}

export async function ensureReaOutputDirectory(input, options = {}) {
  const resolve = () => resolveReaOutputPath(input, { ...options, kind: 'directory' });
  const first = await resolve();
  if (!first.exists) await mkdir(first.realPath, { recursive: true, mode: 0o700 });
  const latest = await resolve();
  if (first.realPath !== latest.realPath || !latest.exists || !latest.isDirectory) {
    fail(`${options.label ?? 'REA output directory'} changed during canonical validation.`, 'changed');
  }
  return latest;
}

export async function openReaOutputFile(input, options = {}) {
  const resolve = () => resolveReaOutputPath(input, { ...options, kind: 'file' });
  const first = await resolve();
  await mkdir(path.dirname(first.realPath), { recursive: true, mode: 0o700 });
  const latest = await resolve();
  if (first.realPath !== latest.realPath) {
    fail(`${options.label ?? 'REA output file'} changed during canonical validation.`, 'changed');
  }
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  let handle;
  try {
    handle = await open(latest.realPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | noFollow, 0o600);
    if (!(await handle.stat()).isFile()) {
      fail(`${options.label ?? 'REA output file'} is not a regular file.`, 'not_file');
    }
    await handle.chmod(0o600);
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    if (error instanceof ReaPathError) throw error;
    fail(`${options.label ?? 'REA output file'} could not be opened without following symlinks: ${latest.realPath}`, 'open_denied', error);
  }
  return { ...latest, handle };
}

export async function writeReaOutputFile(input, data, options = {}) {
  const opened = await openReaOutputFile(input, options);
  try {
    await opened.handle.writeFile(data);
  } finally {
    await opened.handle.close();
  }
  return { ...opened, handle: undefined, bytes: Buffer.byteLength(data) };
}
