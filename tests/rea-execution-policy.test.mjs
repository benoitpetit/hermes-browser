import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { resolveReaExecution } from '../src/rea-execution-policy.mjs';
import { writeFakeExecutable } from './fake-bin.mjs';
import { registerIsolation } from './test-isolation.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function exists(file) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

test('SEC-10 package and lockfile pin the verified REA release and integrity exactly', async () => {
  const policy = await import('../src/rea-execution-policy.mjs');
  const packageJson = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const lock = JSON.parse(await readFile(path.join(root, 'package-lock.json'), 'utf8'));
  const integrity = 'sha512-cI5q3PhNHIhvpKtY3tqkIDcdfo79S2gcM3xtzzkkz1YYqEyfk7uvu20niLCqvMqyS4Eel03cEfxzg3xj8Ku4pg==';
  const engines = '^22.23.4 || ^24.22.1 || >=26.12.1';
  assert.match(packageJson.version, /^\d+\.\d+\.\d+$/);
  assert.equal(packageJson.engines.node, '>=20');
  assert.equal(packageJson.dependencies['rea-agents'], '7.2.0');
  assert.equal(policy.REA_PACKAGE_VERSION, '7.2.0');
  assert.equal(policy.REA_PACKAGE_INTEGRITY, integrity);
  assert.equal(policy.REA_NODE_ENGINES, engines);
  assert.equal(lock.packages[''].dependencies['rea-agents'], '7.2.0');
  assert.equal(lock.packages['node_modules/rea-agents'].version, '7.2.0');
  assert.equal(lock.packages['node_modules/rea-agents'].integrity, integrity);
  assert.equal(lock.packages['node_modules/rea-agents'].engines.node, engines);
});

test('SEC-10 explicit module options are the only fake-CLI injection path', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rea-execution-option-' });
  const fake = path.join(iso.root, 'fake-rea.mjs');
  await writeFile(fake, 'process.stdout.write("{}\n");\n');
  const execution = await resolveReaExecution({
    root,
    reaCli: { command: process.execPath, args: [fake] },
  });
  assert.deepEqual(execution.argv, [process.execPath, fake]);
  await assert.rejects(
    resolveReaExecution({ root, reaCli: { command: 'npx', args: ['-y', 'rea-agents@latest'] } }),
    /absolute|npx|executable/i,
  );
});

test('SEC-10 Node gate enforces every 7.2.0 engine boundary with a structured error', async () => {
  const policy = await import('../src/rea-execution-policy.mjs');
  assert.equal(typeof policy.assertReaNodeSupported, 'function');
  const execution = { version: '7.2.0', requiredNode: policy.REA_NODE_ENGINES };
  for (const nodeVersion of ['v22.23.4', 'v22.99.0', 'v24.22.1', 'v24.99.0', 'v26.12.1', 'v26.14.0', 'v27.0.0']) {
    assert.doesNotThrow(() => policy.assertReaNodeSupported(execution, { nodeVersion }), nodeVersion);
  }
  for (const nodeVersion of ['v20.19.0', 'v22.23.3', 'v23.0.0', 'v24.22.0', 'v25.0.0', 'v26.12.0']) {
    assert.throws(() => policy.assertReaNodeSupported(execution, { nodeVersion }), (error) => {
      assert.equal(error.code, 'REA_NODE_UNSUPPORTED');
      assert.equal(error.nodeVersion, nodeVersion);
      assert.equal(error.requiredNode, policy.REA_NODE_ENGINES);
      assert.equal(error.reaVersion, '7.2.0');
      assert.equal(error.toJSON().error.code, 'REA_NODE_UNSUPPORTED');
      assert.equal(error.toJSON().error.nodeVersion, nodeVersion);
      return true;
    });
  }
});

test('SEC-10 resolver identifies unsupported Node without blocking native plan resolution', async () => {
  const policy = await import('../src/rea-execution-policy.mjs');
  const unsupported = await resolveReaExecution({ root, nodeVersion: 'v20.19.0' });
  assert.equal(unsupported.nodeSupported, false);
  assert.equal(unsupported.nodeVersion, 'v20.19.0');
  assert.equal(unsupported.requiredNode, policy.REA_NODE_ENGINES);
  assert.throws(() => policy.assertReaNodeSupported(unsupported), { code: 'REA_NODE_UNSUPPORTED' });
  const supported = await resolveReaExecution({ root, nodeVersion: process.version });
  assert.equal(supported.nodeSupported, true);
  assert.doesNotThrow(() => policy.assertReaNodeSupported(supported));
});

test('SEC-10 default analysis executes the local pinned package offline without npx or REA_CLI', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rea-offline-' });
  const scripts = path.join(iso.root, 'capture/scripts');
  const trapBin = path.join(iso.root, 'trap-bin');
  const marker = path.join(iso.root, 'forbidden-execution-marker');
  await mkdir(scripts, { recursive: true });
  await mkdir(trapBin);
  await writeFile(path.join(scripts, 'app.js'), 'window.example = { value: 1 };\n');
  const fake = path.join(iso.root, 'ambient-rea.mjs');
  await writeFakeExecutable(trapBin, 'npx', `
require('node:fs').appendFileSync(process.env.REA_FORBIDDEN_MARKER, 'forbidden\\n');
process.exit(97);
`);
  await writeFile(fake, `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'ambient REA_CLI executed');\n`);

  const execution = await resolveReaExecution();
  assert.equal(execution.command, process.execPath);
  assert.equal(execution.args[0], path.join(root, 'node_modules/rea-agents/scripts/rea.mjs'));
  assert.equal(execution.version, '7.2.0');
  assert.equal(execution.nodeSupported, true);

  const stdout = execFileSync(execution.command, [
    ...execution.args,
    'analyze-javascript-application',
    scripts,
    '--artifact-format',
    'directory',
    '--format',
    'json',
  ], {
    encoding: 'utf8',
    timeout: 60000,
    env: iso.spawnEnv({
      PATH: trapBin,
      REA_FORBIDDEN_MARKER: marker,
      REA_CLI: `${process.execPath} ${fake}`,
      npm_config_offline: 'true',
      NPM_CONFIG_OFFLINE: 'true',
      HTTP_PROXY: 'http://127.0.0.1:9',
      HTTPS_PROXY: 'http://127.0.0.1:9',
      ALL_PROXY: 'http://127.0.0.1:9',
      NO_PROXY: '',
    }),
  });
  assert.ok(stdout.trim().length > 0);
  assert.equal(await exists(marker), false, 'npx or ambient REA_CLI selected forbidden code');
});

test('P7/build-release/REL-04/REL-10 CJS bundle resolves pinned REA resources from its artifact, not foreign cwd', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rea-cjs-bundle-' });
  const plugin = path.join(iso.root, 'plugin');
  const server = path.join(plugin, 'server');
  const foreign = path.join(iso.root, 'foreign');
  const installed = path.join(plugin, 'node_modules/rea-agents');
  await mkdir(server, { recursive: true });
  await mkdir(foreign, { recursive: true });
  await mkdir(path.join(installed, 'scripts'), { recursive: true });
  await Promise.all([
    copyFile(path.join(root, 'package.json'), path.join(plugin, 'package.json')),
    copyFile(path.join(root, 'package-lock.json'), path.join(plugin, 'package-lock.json')),
    copyFile(path.join(root, 'node_modules/rea-agents/package.json'), path.join(installed, 'package.json')),
  ]);
  await writeFile(path.join(installed, 'scripts/rea.mjs'), '// Synthetic resolution fixture; never executed.\n');
  await writeFile(path.join(foreign, 'package.json'), '{"dependencies":{"rea-agents":"0.0.0"}}\n');
  await writeFile(path.join(foreign, 'package-lock.json'), '{"packages":{}}\n');

  const entry = path.join(iso.root, 'resolve-rea-entry.mjs');
  const bundle = path.join(server, 'rea-execution-policy.cjs');
  await writeFile(entry, `import { resolveReaExecution } from ${JSON.stringify(path.join(root, 'src/rea-execution-policy.mjs'))};
async function main() {
  const execution = await resolveReaExecution();
  process.stdout.write(JSON.stringify({
    packageDir: execution.packageDir,
    scriptPath: execution.scriptPath,
    version: execution.version,
    integrity: execution.integrity,
    requiredNode: execution.requiredNode,
    nodeSupported: execution.nodeSupported,
  }));
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
`);
  await build({
    entryPoints: [entry],
    outfile: bundle,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    logLevel: 'silent',
  });

  const result = spawnSync(process.execPath, [bundle], {
    cwd: foreign,
    env: iso.spawnEnv(),
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const resolved = JSON.parse(result.stdout);
  assert.equal(resolved.packageDir, installed);
  assert.equal(resolved.scriptPath, path.join(installed, 'scripts/rea.mjs'));
  assert.equal(resolved.version, '7.2.0');
  assert.equal(resolved.integrity, 'sha512-cI5q3PhNHIhvpKtY3tqkIDcdfo79S2gcM3xtzzkkz1YYqEyfk7uvu20niLCqvMqyS4Eel03cEfxzg3xj8Ku4pg==');
  assert.equal(resolved.requiredNode, '^22.23.4 || ^24.22.1 || >=26.12.1');
  assert.equal(resolved.nodeSupported, true);
  t.diagnostic(`CJS bundle proof ${JSON.stringify({ bundle, cwd: foreign, packageDir: resolved.packageDir, scriptPath: resolved.scriptPath, version: resolved.version, nodeSupported: resolved.nodeSupported })}`);
});
