import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const CMD_FALLBACKS = new Set(['npm', 'npx', 'hermes']);
const EXE_FALLBACKS = new Set(['git', 'gh', 'node']);
// Batch files are parsed by cmd.exe and then commonly reparsed through %*.
// There is no reliable general escaping rule for that second parser. Only a
// conservative character set is accepted; everything else fails closed.
const SAFE_WINDOWS_BATCH_VALUE = /^[A-Za-z0-9_.,:;/\\@+=? ~-]+$/;

function commandError(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  return error;
}

function isAbsoluteExecutable(file) {
  return path.isAbsolute(file) || path.win32.isAbsolute(file);
}

function assertArgv(args) {
  if (!Array.isArray(args) || args.some((argument) => typeof argument !== 'string')) {
    throw new TypeError('Tool arguments must be an array of strings.');
  }
}

/** Resolve executable names without a shell or platform-specific PATH glob. */
export function toolExecutable(name, platform = process.platform, {
  env = process.env,
  exists = existsSync,
  delimiter = path.delimiter,
} = {}) {
  if (typeof name !== 'string' || name.length === 0) throw new TypeError('An executable name is required.');
  if (platform !== 'win32' || isAbsoluteExecutable(name) || name.includes('/') || name.includes('\\')) return name;
  const lower = name.toLowerCase();
  const hasExtension = /\.(?:cmd|exe)$/i.test(lower);
  const candidates = hasExtension
    ? [name]
    : CMD_FALLBACKS.has(lower)
      ? [`${name}.cmd`, `${name}.exe`]
      : [`${name}.exe`, `${name}.cmd`, name];
  for (const directory of String(env.PATH ?? '').split(delimiter).filter(Boolean)) {
    for (const candidate of candidates) {
      const entry = path.join(directory, candidate);
      try {
        if (exists(entry)) return entry;
      } catch {
        // Continue to the next PATH candidate.
      }
    }
  }
  if (hasExtension) return name;
  if (CMD_FALLBACKS.has(lower)) return `${name}.cmd`;
  if (EXE_FALLBACKS.has(lower)) return `${name}.exe`;
  return name;
}

/**
 * Build the actual file/argv/options tuple used at the process boundary.
 * Real executables stay direct. Batch files require an absolute resolved path,
 * an explicit command processor, and conservative allowlisted values.
 */
export function toolInvocation(name, args, {
  platform = process.platform,
  env = process.env,
  exists = existsSync,
  delimiter = path.delimiter,
  cmdExecutable = null,
} = {}) {
  if (typeof name !== 'string' || name.length === 0) throw new TypeError('An executable name is required.');
  assertArgv(args);
  const file = toolExecutable(name, platform, { env, exists, delimiter });
  if (platform === 'win32' && !isAbsoluteExecutable(file)) {
    throw commandError('TOOL_EXECUTABLE_NOT_FOUND', `${name} did not resolve to an absolute executable path`);
  }
  if (platform !== 'win32' || !/\.cmd$/i.test(file)) {
    return { file, args: [...args], options: { shell: false } };
  }

  const processor = cmdExecutable ?? (env.SystemRoot
    ? path.win32.join(env.SystemRoot, 'System32', 'cmd.exe')
    : 'cmd.exe');
  for (const value of [processor, file, ...args]) {
    if (!SAFE_WINDOWS_BATCH_VALUE.test(value)) {
      throw commandError('UNSAFE_WINDOWS_COMMAND_ARGUMENT', 'Windows batch paths and arguments allow only letters, digits, spaces, and _ . , : ; / \\ @ + = ? - ~');
    }
  }
  const quoted = [file, ...args].map((value) => `"${value}"`).join(' ');
  return {
    file: processor,
    args: ['/d', '/v:off', '/s', '/c', `"${quoted}"`],
    options: { shell: false, windowsVerbatimArguments: true },
  };
}

export function toolExecFileSync(name, args, {
  platform = process.platform,
  env = process.env,
  exists = existsSync,
  delimiter = path.delimiter,
  cmdExecutable = null,
  execFileImpl = execFileSync,
  ...options
} = {}) {
  const invocation = toolInvocation(name, args, { platform, env, exists, delimiter, cmdExecutable });
  return execFileImpl(invocation.file, invocation.args, { ...options, env, ...invocation.options });
}

export function toolSpawnSync(name, args, {
  platform = process.platform,
  env = process.env,
  exists = existsSync,
  delimiter = path.delimiter,
  cmdExecutable = null,
  spawnImpl = spawnSync,
  ...options
} = {}) {
  const invocation = toolInvocation(name, args, { platform, env, exists, delimiter, cmdExecutable });
  return spawnImpl(invocation.file, invocation.args, { ...options, env, ...invocation.options });
}

export function toolSpawn(name, args, {
  platform = process.platform,
  env = process.env,
  exists = existsSync,
  delimiter = path.delimiter,
  cmdExecutable = null,
  spawnImpl = spawn,
  ...options
} = {}) {
  const invocation = toolInvocation(name, args, { platform, env, exists, delimiter, cmdExecutable });
  return spawnImpl(invocation.file, invocation.args, { ...options, env, ...invocation.options });
}
