import path from 'node:path';
import os from 'node:os';
import { realpath, stat as fsStat } from 'node:fs/promises';

export class OutputPathError extends Error {
  constructor(message) {
    super(message);
    this.name = 'OutputPathError';
    this.code = 'OUTPUT_PATH_DENIED';
  }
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

async function realpathDeep(target) {
  let current = path.resolve(target);
  const suffix = [];
  for (;;) {
    try {
      return path.join(await realpath(current), ...suffix.reverse());
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      suffix.unshift(path.basename(current));
      const parent = path.dirname(current);
      if (parent === current) throw error;
      current = parent;
    }
  }
}

function isWithin(child, parent) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export async function resolveOutputPath(input, options = {}) {
  const {
    roots = configuredOutputRoots(),
    cwd = process.cwd(),
    overwrite = false,
    allowDirectory = true,
    label = 'output path',
  } = options;

  if (typeof input !== 'string' || input.trim() === '') {
    throw new OutputPathError(`${label} is required.`);
  }

  const resolved = path.resolve(cwd, input);
  const realPath = await realpathDeep(resolved);
  const realRoots = [];
  for (const root of roots) {
    try {
      realRoots.push(await realpath(root));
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

  let exists = false;
  let isDirectory = false;
  try {
    const targetStat = await fsStat(realPath);
    exists = true;
    isDirectory = targetStat.isDirectory();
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