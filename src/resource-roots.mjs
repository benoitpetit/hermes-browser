import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Resolve shipped resources from the running module/artifact, never from the
 * caller's cwd. Source ESM uses import.meta.url; the CJS standalone bundle has
 * an empty import.meta and falls back to its own artifact path. The fallback
 * accepts both <plugin>/server/standalone.cjs and a standalone copied beside
 * its resource directories.
 */
export function resolveResourceRoots({
  moduleUrl = import.meta.url,
  argv1 = process.argv[1],
} = {}) {
  let root;
  if (typeof moduleUrl === 'string' && moduleUrl.length > 0) {
    if (!moduleUrl.startsWith('file:')) {
      throw new Error('Unsupported resource module URL; expected a file: module URL.');
    }
    root = fileURLToPath(new URL('../', moduleUrl));
  } else {
    if (typeof argv1 !== 'string' || argv1.trim() === '') {
      throw new Error('Cannot resolve plugin resources without an artifact path.');
    }
    const artifactDirectory = path.dirname(path.resolve(argv1));
    root = path.basename(artifactDirectory) === 'server'
      ? path.dirname(artifactDirectory)
      : artifactDirectory;
  }

  root = path.resolve(root);

  return {
    root,
    pluginRoot: root,
    extensionDir: path.join(root, 'extension'),
    axeCorePath: path.join(root, 'vendor', 'axe-core.min.js'),
    scriptsDir: path.join(root, 'scripts'),
  };
}
