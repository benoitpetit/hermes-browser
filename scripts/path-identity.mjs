import { lstat } from 'node:fs/promises';
import path from 'node:path';

function platformPath(platform, pathImpl) {
  if (pathImpl) return pathImpl;
  return platform === 'win32' ? path.win32 : path.posix;
}

function comparisonPath(value, platform, pathImpl) {
  if (typeof value !== 'string' || !value) throw new TypeError('A non-empty path is required.');
  const resolved = pathImpl.resolve(value);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** Compare lexical/canonical paths using the target platform's case rules. */
export function pathsEqual(left, right, { platform = process.platform, pathImpl = null } = {}) {
  const api = platformPath(platform, pathImpl);
  return comparisonPath(left, platform, api) === comparisonPath(right, platform, api);
}

/** Return true only for the path itself or a descendant, never a prefix sibling. */
export function isPathWithin(parent, candidate, { platform = process.platform, pathImpl = null } = {}) {
  const api = platformPath(platform, pathImpl);
  const relative = api.relative(
    comparisonPath(parent, platform, api),
    comparisonPath(candidate, platform, api),
  );
  return relative === '' || (
    relative !== '..'
    && !relative.startsWith(`..${api.sep}`)
    && !api.isAbsolute(relative)
  );
}

/**
 * Reject a symlink/junction in every existing component without comparing a
 * canonical realpath to its literal spelling. The latter falsely rejects
 * Windows case variants and 8.3 names; component lstat preserves the original
 * no-parent-symlink deletion boundary on every platform.
 */
export async function assertNoSymbolicLinkComponents(value, {
  platform = process.platform,
  pathImpl = null,
  lstatImpl = lstat,
} = {}) {
  if (typeof lstatImpl !== 'function') throw new TypeError('an lstat implementation is required');
  const api = platformPath(platform, pathImpl);
  // macOS exposes /var and /tmp as aliases for /private/var and /private/tmp.
  // These are OS-provided spellings, not user-controlled symlink components.
  // Allow only the alias itself; any symlink below it remains rejected.
  const osAliases = platform === 'darwin' ? new Set(['/var', '/tmp']) : new Set();
  const resolved = api.resolve(value);
  const root = api.parse(resolved).root;
  const relative = api.relative(root, resolved);
  if (relative === '..' || relative.startsWith(`..${api.sep}`) || api.isAbsolute(relative)) {
    throw new Error('path escapes its filesystem root');
  }
  const segments = relative ? relative.split(api.sep) : [];
  let current = root;
  for (const segment of [null, ...segments]) {
    if (segment !== null) current = api.join(current, segment);
    const info = await lstatImpl(current);
    if (info.isSymbolicLink() && !osAliases.has(current)) {
      throw new Error(`path component is a symbolic link or junction: ${current}`);
    }
  }
  return resolved;
}
