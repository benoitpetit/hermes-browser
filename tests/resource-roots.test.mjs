import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

import { resolveResourceRoots } from '../src/resource-roots.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('REL-14 source resource roots come from import.meta.url, not caller cwd', () => {
  const resolved = resolveResourceRoots({
    moduleUrl: pathToFileURL(path.join(root, 'src', 'resource-roots.mjs')).href,
    argv1: '/synthetic/foreign/cwd/server.mjs',
  });
  assert.equal(resolved.root, root);
  assert.equal(resolved.extensionDir, path.join(root, 'extension'));
  assert.equal(resolved.axeCorePath, path.join(root, 'vendor', 'axe-core.min.js'));
  assert.equal(resolved.scriptsDir, path.join(root, 'scripts'));
});

test('REL-14 CJS artifact fallback locates the plugin root beside the server directory', () => {
  const resolved = resolveResourceRoots({
    moduleUrl: '',
    argv1: '/synthetic/plugin/server/standalone.cjs',
  });
  assert.equal(resolved.root, path.resolve('/synthetic/plugin'));
  assert.equal(resolved.extensionDir, path.resolve('/synthetic/plugin/extension'));
  assert.equal(resolved.axeCorePath, path.resolve('/synthetic/plugin/vendor/axe-core.min.js'));
  assert.equal(resolved.scriptsDir, path.resolve('/synthetic/plugin/scripts'));
});

test('REL-14 resource fallback fails closed when no artifact path exists', () => {
  assert.throws(
    () => resolveResourceRoots({ moduleUrl: '', argv1: '' }),
    /artifact path/i,
  );
});

test('REL-14 output-root policy remains independent and retains cwd plus tmpdir', async () => {
  const { configuredOutputRoots } = await import('../src/path-policy.mjs');
  const previous = process.cwd();
  const foreign = mkdtempSync(path.join(tmpdir(), 'hermes-resource-roots-cwd-'));
  try {
    process.chdir(foreign);
    const roots = configuredOutputRoots({ env: {} });
    assert.deepEqual(roots.slice(0, 2), [foreign, tmpdir()]);
  } finally {
    process.chdir(previous);
    rmSync(foreign, { recursive: true, force: true });
  }
});
