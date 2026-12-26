import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, readlink, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';

import { ARTIFACT_FAMILY, ARTIFACT_VERSION } from '../src/artifact-version.mjs';
import { EXTENSION_ALLOWLIST, SKILL_ALLOWLIST } from '../scripts/release-allowlists.mjs';
import { SBOM_FILENAME } from '../scripts/sbom.mjs';
import { parseZipArchive } from '../scripts/install-release.mjs';
import { toolExecFileSync } from '../scripts/tool-executable.mjs';
import { linkDirectory, writeFakeExecutable } from './fake-bin.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKER_NAMES = ['visual-diff-worker.cjs', 'state-store-worker.cjs'];

const sha256File = async (file) => createHash('sha256').update(await readFile(file)).digest('hex');

async function snapshotRepoDist() {
  const base = path.join(root, 'dist');
  if (!existsSync(base)) return null;
  const entries = [];
  const walk = async (directory, prefix = '') => {
    const dirents = await readdir(directory, { withFileTypes: true });
    for (const entry of dirents.sort((left, right) => left.name.localeCompare(right.name))) {
      const relative = path.join(prefix, entry.name);
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(absolute, relative);
      else if (entry.isSymbolicLink()) entries.push(`${relative}:symlink:${await readlink(absolute)}`);
      else if (entry.isFile()) entries.push(`${relative}:file:${await sha256File(absolute)}`);
      else entries.push(`${relative}:other`);
    }
  };
  await walk(base);
  return entries;
}

// Build an isolated synthetic copy of the repository so release assembly can be
// exercised end-to-end without ever touching the real checkout's dist/ or
// running a real release. node_modules is symlinked; git is initialized locally.
// esbuild resolves that symlink and embeds dependency-path labels relative to
// the real dependency root, so artifacts copied from the checkout are not fresh
// under the fixture's layout. Build and verify them in the copy before assembly;
// the assembler must still pass its own precheck and rebuild them itself.
async function makeSyntheticCopy(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hermes-browser-release-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const entry of ['package.json', 'package-lock.json', 'plugin.json', 'extension', 'skills', 'vendor', 'server', 'src', 'scripts']) {
    await cp(path.join(root, entry), path.join(dir, entry), { recursive: true });
  }
  for (const entry of ['CHANGELOG.md', 'release-metadata.json']) {
    if (existsSync(path.join(root, entry))) await cp(path.join(root, entry), path.join(dir, entry));
  }
  await linkDirectory(path.join(root, 'node_modules'), path.join(dir, 'node_modules'));
  toolExecFileSync('npm', ['run', 'build'], { cwd: dir, stdio: 'pipe' });
  execFileSync(process.execPath, ['scripts/check-standalone-bundle.mjs'], { cwd: dir, stdio: 'pipe' });
  toolExecFileSync('git', ['init', '-q'], { cwd: dir });
  toolExecFileSync('git', ['add', '-A'], { cwd: dir });
  toolExecFileSync('git', [
    '-c', 'user.email=release-test@example.invalid', '-c', 'user.name=release-test',
    'commit', '-q', '-m', 'synthetic release fixture',
  ], { cwd: dir });
  return dir;
}

function runBuildRelease(dir) {
  try {
    const stdout = execFileSync(process.execPath, ['scripts/build-release.mjs'], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (error) {
    return {
      status: error.status ?? 1,
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? String(error),
    };
  }
}

// spawnSync (not execFileSync) so stderr is captured on success too — the P7
// legacy-manifest warning is printed to stderr while the dry run exits 0.
function runInstallRelease(dir, releaseDir) {
  const result = spawnSync(process.execPath, ['scripts/install-release.mjs', '--release-dir', releaseDir], {
    cwd: dir,
    encoding: 'utf8',
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? (result.error ? String(result.error) : ''),
  };
}

// Rewrite release.json in a assembled dist and re-seal checksums.sha256 so the
// installer reaches the P7 artifactVersion validation (instead of failing
// earlier on a checksum mismatch).
async function resealReleaseJson(dist, mutate) {
  const releaseJsonPath = path.join(dist, 'release.json');
  const releaseJson = JSON.parse(await readFile(releaseJsonPath, 'utf8'));
  mutate(releaseJson);
  await writeFile(releaseJsonPath, `${JSON.stringify(releaseJson, null, 2)}\n`);
  const digest = await sha256File(releaseJsonPath);
  const checksumsPath = path.join(dist, 'checksums.sha256');
  const lines = (await readFile(checksumsPath, 'utf8')).split('\n').filter(Boolean);
  const sealed = lines.map((line) => (line.endsWith('  release.json') ? `${digest}  release.json` : line));
  await writeFile(checksumsPath, `${sealed.join('\n')}\n`);
}

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  return port;
}

function waitForText(stream, find, child, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => finish(new Error(`Timed out waiting for: ${find}\n${buffer}`)), timeoutMs);
    const onData = (chunk) => {
      buffer += chunk.toString();
      if (buffer.includes(find)) finish();
    };
    const onExit = (code) => finish(new Error(`Server exited before ready (${code}): ${buffer}`));
    function finish(error) {
      clearTimeout(timer);
      stream.off('data', onData);
      child.off('exit', onExit);
      if (error) reject(error); else resolve(buffer);
    }
    stream.on('data', onData);
    child.on('exit', onExit);
  });
}

function createLineReader(stream, timeoutMs = 20000) {
  const queue = [];
  const waiters = [];
  let buffer = '';
  stream.on('data', (chunk) => {
    buffer += chunk.toString();
    while (buffer.includes('\n')) {
      const index = buffer.indexOf('\n');
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      const value = JSON.parse(line);
      const waiter = waiters.shift();
      if (waiter) waiter(value);
      else queue.push(value);
    }
  });
  return () => (queue.length
    ? Promise.resolve(queue.shift())
    : new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for MCP response.')), timeoutMs);
      waiters.push((message) => {
        clearTimeout(timer);
        resolve(message);
      });
    }));
}

test('REL-04/REL-10 local release assembly ships both CJS worker siblings with checksums and metadata', { timeout: 240000 }, async (t) => {
  const repoDistBefore = await snapshotRepoDist();
  const copy = await makeSyntheticCopy(t);
  const pkg = JSON.parse(await readFile(path.join(copy, 'package.json'), 'utf8'));
  const version = pkg.version;

  const result = runBuildRelease(copy);
  assert.equal(result.status, 0, `build-release failed:\n${result.stdout}\n${result.stderr}`);

  // npm run build inside the copy must emit all three artifacts (REL-10 gap).
  for (const name of ['standalone.cjs', ...WORKER_NAMES]) {
    assert.ok(existsSync(path.join(copy, 'server', name)), `npm run build must emit server/${name}`);
  }

  const dist = path.join(copy, 'dist');
  const standaloneName = `hermes-browser-standalone-${version}.cjs`;
  const expectedFiles = [
    `hermes-browser-extension-${version}.zip`,
    `hermes-browser-skills-${version}.zip`,
    standaloneName,
    ...WORKER_NAMES,
    SBOM_FILENAME,
    'release.json',
    'checksums.sha256',
  ];
  const distFiles = (await readdir(dist)).sort();
  for (const name of expectedFiles) {
    assert.ok(distFiles.includes(name), `dist must contain ${name}; found: ${distFiles.join(', ')}`);
  }

  // The assembled workers must be byte-identical to the freshly built artifacts.
  for (const name of WORKER_NAMES) {
    const assembled = await readFile(path.join(dist, name));
    const built = await readFile(path.join(copy, 'server', name));
    assert.ok(assembled.equals(built), `dist/${name} must match the built server/${name}`);
  }
  assert.ok(
    (await readFile(path.join(dist, standaloneName))).equals(await readFile(path.join(copy, 'server/standalone.cjs'))),
    'dist standalone asset must match the built bundle',
  );

  // release.json keeps the public v1 schema and the existing assets, and adds
  // metadata for both worker siblings.
  const releaseJson = JSON.parse(await readFile(path.join(dist, 'release.json'), 'utf8'));
  assert.equal(releaseJson.schema, 'hermes-browser-release/v1');
  assert.equal(releaseJson.version, version);
  // P7 follow-up: new manifests carry top-level artifact identity so
  // install-release can distinguish them from legacy manifests (which get a
  // warning + continue instead of a hard failure).
  assert.equal(releaseJson.artifactFamily, ARTIFACT_FAMILY, 'release.json must carry top-level artifactFamily');
  assert.equal(releaseJson.artifactVersion, ARTIFACT_VERSION, 'release.json must carry top-level artifactVersion');
  assert.equal(releaseJson.artifactVersion, version, 'top-level artifactVersion must match the release version');
  assert.equal(releaseJson.sbom, SBOM_FILENAME);
  const sbomDocument = JSON.parse(await readFile(path.join(dist, SBOM_FILENAME), 'utf8'));
  assert.equal(sbomDocument.bomFormat, 'CycloneDX');
  assert.equal(sbomDocument.specVersion, '1.6');
  assert.equal(sbomDocument.metadata.component.version, version);
  assert.equal(sbomDocument.components.some((component) => component.name === 'axe-core' && component.version === '4.14.1'), true);
  assert.equal(sbomDocument.components.some((component) => component.name === 'rea-agents' && component.version === '7.2.0'), true);
  assert.equal(releaseJson.plugin?.install, `hermes plugins install --ref ${releaseJson.commit} --enable ${releaseJson.plugin.name}`, 'actual release.json must pin and enable the plugin without an ungated scanner bypass');
  assert.equal(releaseJson.plugin.install.includes('--force'), false, 'actual release.json plugin.install must not contain --force');
  assert.equal(
    releaseJson.extension?.unzip,
    'node scripts/install-release.mjs --release-dir dist --extension-dir <dir> --skip-plugin --skip-skills --skip-dependencies --apply',
    'release metadata must use the reviewed in-memory installer instead of an external unzip command',
  );
  assert.equal(releaseJson.dependencies?.packageManager, 'npm');
  assert.deepEqual(releaseJson.dependencies?.installArgs, ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund']);
  assert.equal(releaseJson.dependencies?.shell, false);
  assert.deepEqual(releaseJson.dependencies?.packages?.['rea-agents'], {
    version: '7.2.0',
    integrity: 'sha512-cI5q3PhNHIhvpKtY3tqkIDcdfo79S2gcM3xtzzkkz1YYqEyfk7uvu20niLCqvMqyS4Eel03cEfxzg3xj8Ku4pg==',
  });
  const assets = new Map(releaseJson.assets.map((asset) => [asset.name, asset]));
  for (const [name, kind] of [
    [`hermes-browser-extension-${version}.zip`, 'extension'],
    [`hermes-browser-skills-${version}.zip`, 'skills'],
    [standaloneName, 'standalone'],
    [SBOM_FILENAME, 'sbom'],
  ]) {
    assert.ok(assets.has(name), `release.json must keep the ${kind} asset ${name}`);
    assert.equal(assets.get(name).kind, kind);
  }
  for (const name of WORKER_NAMES) {
    const asset = assets.get(name);
    assert.ok(asset, `release.json must describe the worker sibling ${name}`);
    assert.equal(asset.kind, 'standalone-worker');
    assert.equal(asset.size, (await readFile(path.join(dist, name))).length);
    assert.equal(asset.sha256, await sha256File(path.join(dist, name)));
    assert.ok(asset.url.endsWith(`/${name}`), `worker asset url must point at ${name}: ${asset.url}`);
  }

  // P7: every asset carries the artifact version handshake metadata, and the
  // runtime artifacts (standalone bundle + worker siblings) must match the
  // release version so install-release can refuse version-skewed sets.
  for (const asset of releaseJson.assets) {
    assert.equal(
      asset.artifactVersion,
      version,
      `asset ${asset.name} (${asset.kind}) must carry artifactVersion ${version}`,
    );
  }
  for (const name of [standaloneName, ...WORKER_NAMES]) {
    assert.equal(assets.get(name)?.kind === 'standalone' || assets.get(name)?.kind === 'standalone-worker', true);
    assert.equal(assets.get(name)?.artifactVersion, releaseJson.version);
  }

  // checksums.sha256 must cover every asset plus release.json, and verify cleanly
  // exactly the way the release workflow and installer check it.
  const checksumsText = await readFile(path.join(dist, 'checksums.sha256'), 'utf8');
  const checksumLines = new Map(
    checksumsText.split('\n').filter(Boolean).map((line) => {
      const match = line.match(/^([0-9a-f]{64})\s+(.+)$/);
      assert.ok(match, `malformed checksum line: ${line}`);
      return [match[2].trim(), match[1]];
    }),
  );
  for (const asset of releaseJson.assets) {
    assert.ok(checksumLines.has(asset.name), `checksums.sha256 must cover ${asset.name}`);
    assert.equal(checksumLines.get(asset.name), await sha256File(path.join(dist, asset.name)), `checksum mismatch for ${asset.name}`);
  }
  assert.ok(checksumLines.has('release.json'), 'checksums.sha256 must cover release.json');
  assert.ok(checksumLines.has(SBOM_FILENAME), 'checksums.sha256 must cover the CycloneDX SBOM');
  const verified = spawnSync(process.execPath, [path.join(root, 'scripts/verify-release-checksums.mjs'), dist], { encoding: 'utf8' });
  assert.equal(verified.status, 0, `Node checksum verification failed:\n${verified.stdout}\n${verified.stderr}`);

  // The synthetic copy must be the only thing touched: never the real dist/.
  assert.deepEqual(await snapshotRepoDist(), repoDistBefore, 'the repository dist/ must not be created, deleted, or modified');
});

test('REL-04/REL-10 assembled release directory runs the bundle with its adjacent CJS workers', { timeout: 240000 }, async (t) => {
  const repoDistBefore = await snapshotRepoDist();
  const copy = await makeSyntheticCopy(t);
  const pkg = JSON.parse(await readFile(path.join(copy, 'package.json'), 'utf8'));
  const result = runBuildRelease(copy);
  assert.equal(result.status, 0, `build-release failed:\n${result.stdout}\n${result.stderr}`);

  const dist = path.join(copy, 'dist');
  const standaloneName = `hermes-browser-standalone-${pkg.version}.cjs`;
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'hermes-browser-release-home-'));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const tempDir = path.join(homeDir, 'tmp');
  await mkdir(tempDir, { recursive: true, mode: 0o700 });
  const fixtureDir = await mkdtemp(path.join(tempDir, 'hermes-browser-release-fixtures-'));
  t.after(() => rm(fixtureDir, { recursive: true, force: true }));

  const baseline = new PNG({ width: 2, height: 2 });
  const current = new PNG({ width: 2, height: 2 });
  baseline.data.fill(255);
  current.data.fill(0);
  current.data[3] = 255;
  current.data[7] = 255;
  current.data[11] = 255;
  current.data[15] = 255;
  const baselinePath = path.join(fixtureDir, 'baseline.png');
  const currentPath = path.join(fixtureDir, 'current.png');
  await writeFile(baselinePath, PNG.sync.write(baseline));
  await writeFile(currentPath, PNG.sync.write(current));

  const port = await freePort();
  const stateDir = path.join(homeDir, 'state');
  const childEnv = { ...process.env };
  for (const key of Object.keys(childEnv)) {
    if (key.startsWith('HERMES_BROWSER_') || key.startsWith('NODE_TEST_')) delete childEnv[key];
  }
  delete childEnv.REA_CLI;
  delete childEnv.CHROME_EXTRA_ARGS;
  Object.assign(childEnv, {
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    TMPDIR: tempDir,
    TEMP: tempDir,
    TMP: tempDir,
    HERMES_BROWSER_PORT: String(port),
    HERMES_BROWSER_EXTENSION_ID: 'fljmlgmegdhccacggimenpjgpghifmoh',
    HERMES_BROWSER_TOKEN: 'a'.repeat(64),
    HERMES_BROWSER_STATE_DIR: stateDir,
    HERMES_BROWSER_STATE_KEY: Buffer.alloc(32, 0x42).toString('base64'),
    HERMES_BROWSER_AUDIT_DIR: path.join(homeDir, 'audit'),
  });
  assert.equal(childEnv.USERPROFILE, homeDir);
  assert.equal(childEnv.TMPDIR, tempDir);
  assert.equal(childEnv.REA_CLI, undefined);
  assert.equal(childEnv.CHROME_EXTRA_ARGS, undefined);
  const child = spawn(process.execPath, [path.join(dist, standaloneName)], {
    cwd: copy,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    await Promise.race([once(child, 'exit'), new Promise((resolve) => setTimeout(resolve, 5000))]);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });

  await waitForText(child.stderr, `127.0.0.1:${port}`, child);
  const read = createLineReader(child.stdout);
  let sequence = 0;
  const call = async (method, params) => {
    sequence += 1;
    const id = sequence;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    const message = await read();
    assert.equal(message.id, id, `unexpected MCP message: ${JSON.stringify(message)}`);
    return message;
  };
  const callTool = async (name, args) => {
    const message = await call('tools/call', { name, arguments: args });
    const text = message.result?.content?.[0]?.text;
    assert.equal(typeof text, 'string', `tool ${name} returned no text: ${JSON.stringify(message)}`);
    return JSON.parse(text);
  };

  // initialize only completes after tools.ready, which starts the state-store
  // worker resolved next to the assembled bundle.
  const initialized = await call('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'release-assembly-test', version: '1' },
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  assert.equal(typeof initialized.result?.protocolVersion, 'string',
    `assembled release must initialize (state worker adjacent to the bundle): ${JSON.stringify(initialized)}\n${stderr}`);

  const diff = await callTool('browser_visual_diff', {
    baseline_path: baselinePath, current_path: currentPath, format: 'json',
  });
  assert.equal(diff.changed_pixels, 4, `assembled visual worker must compare PNGs: ${JSON.stringify(diff)}`);

  const created = await callTool('browser_schedule', {
    action: 'create',
    confirm: true,
    tab_id: 1,
    steps: [{ action: 'browser_snapshot', params: {} }],
    delay_ms: 86400000,
    name: 'release-assembly-marker',
  });
  assert.equal(created.job_id, 'sched_1', JSON.stringify(created));
  const rawJobs = await readFile(path.join(stateDir, 'jobs.json'), 'utf8');
  assert.ok(!rawJobs.includes('release-assembly-marker'), 'assembled state worker must encrypt persisted jobs');

  child.kill('SIGTERM');
  await once(child, 'exit');
  assert.deepEqual(await snapshotRepoDist(), repoDistBefore, 'the repository dist/ must not be created, deleted, or modified');
});

test('P7 follow-up: install-release validates new-manifest identity strictly and warns+continues on legacy manifests', { timeout: 240000 }, async (t) => {
  const repoDistBefore = await snapshotRepoDist();
  const copy = await makeSyntheticCopy(t);
  const pkg = JSON.parse(await readFile(path.join(copy, 'package.json'), 'utf8'));
  const version = pkg.version;
  const built = runBuildRelease(copy);
  assert.equal(built.status, 0, `build-release failed:\n${built.stdout}\n${built.stderr}`);
  const dist = path.join(copy, 'dist');
  const standaloneName = `hermes-browser-standalone-${version}.cjs`;
  const output = (result) => `${result.stdout}\n${result.stderr}`;

  // New manifest, clean: strict validation passes and reaches the dry-run
  // with no legacy warning (nothing is installed without --apply).
  const clean = runInstallRelease(copy, dist);
  assert.equal(clean.status, 0, `clean new manifest must pass:\n${output(clean)}`);
  assert.match(clean.stdout, /Dry run/);
  assert.doesNotMatch(output(clean), /legacy release manifest/i);

  // New manifest, per-asset version mismatch: fail closed (checksums
  // re-sealed so the P7 validation itself is what fires).
  await resealReleaseJson(dist, (releaseJson) => {
    releaseJson.assets.find((entry) => entry.name === standaloneName).artifactVersion = '0.2.14';
  });
  const assetMismatch = runInstallRelease(copy, dist);
  assert.equal(assetMismatch.status, 1, 'a version-skewed standalone asset must be refused');
  assert.match(output(assetMismatch), /artifactVersion 0\.2\.14 does not match release/);

  // New manifest, required worker metadata missing: fail closed.
  await resealReleaseJson(dist, (releaseJson) => {
    releaseJson.assets.find((entry) => entry.name === standaloneName).artifactVersion = version;
    delete releaseJson.assets.find((entry) => entry.name === 'state-store-worker.cjs').artifactVersion;
  });
  const missingAsset = runInstallRelease(copy, dist);
  assert.equal(missingAsset.status, 1, 'a worker asset without artifactVersion must be refused');
  assert.match(output(missingAsset), /state-store-worker\.cjs \(standalone-worker\) carries no artifactVersion/);

  // New manifest, top-level artifactVersion mismatch vs manifest.version:
  // fail closed.
  await resealReleaseJson(dist, (releaseJson) => {
    releaseJson.assets.find((entry) => entry.name === 'state-store-worker.cjs').artifactVersion = version;
    releaseJson.artifactVersion = '0.2.14';
  });
  const topMismatch = runInstallRelease(copy, dist);
  assert.equal(topMismatch.status, 1, 'a top-level artifactVersion mismatch must be refused');
  assert.match(output(topMismatch), /artifactVersion 0\.2\.14 does not match manifest version/);

  // New manifest, top-level artifactFamily mismatch: fail closed.
  await resealReleaseJson(dist, (releaseJson) => {
    releaseJson.artifactVersion = version;
    releaseJson.artifactFamily = 'hermes-browser-fork';
  });
  const familyMismatch = runInstallRelease(copy, dist);
  assert.equal(familyMismatch.status, 1, 'a top-level artifactFamily mismatch must be refused');
  assert.match(output(familyMismatch), /artifactFamily/);

  // Legacy manifest control (neither top-level identity field and no
  // per-asset metadata): a clear warning and continue through the existing
  // checksum/dry-run flow rather than failing solely for missing metadata.
  await resealReleaseJson(dist, (releaseJson) => {
    delete releaseJson.artifactFamily;
    delete releaseJson.artifactVersion;
    for (const asset of releaseJson.assets) delete asset.artifactVersion;
  });
  const legacy = runInstallRelease(copy, dist);
  assert.equal(legacy.status, 0, `a legacy manifest must warn and continue, not fail:\n${output(legacy)}`);
  assert.match(output(legacy), /legacy release manifest/i);
  assert.match(legacy.stdout, /Dry run/);

  // Checksum validation is not weakened on the legacy path: corrupt an asset
  // without re-sealing checksums and the install must still fail.
  const workerFile = path.join(dist, 'state-store-worker.cjs');
  await writeFile(workerFile, Buffer.concat([await readFile(workerFile), Buffer.from('\n/* tamper */\n')]));
  const legacyTampered = runInstallRelease(copy, dist);
  assert.equal(legacyTampered.status, 1, 'checksum mismatch must still fail on the legacy path');
  assert.match(output(legacyTampered), /checksum mismatch/);

  // The synthetic copy is the only thing touched: never the real dist/, and
  // nothing was installed (dry-run only, no --apply).
  assert.deepEqual(await snapshotRepoDist(), repoDistBefore, 'the repository dist/ must not be created, deleted, or modified');
});

test('DOC-02 build-release refuses an intentionally skipped tag before dist deletion or external tools', async (t) => {
  const copy = await makeSyntheticCopy(t);
  await writeFile(path.join(copy, 'release-metadata.json'), `${JSON.stringify({
    schema: 'hermes-browser-release-metadata/v1',
    intentionallySkippedVersions: {
      '0.2.13': 'Intentionally skipped and unpublished; no tag, release, or identified commit exists.',
    },
  }, null, 2)}\n`);
  await writeFile(path.join(copy, 'CHANGELOG.md'), [
    '# Changelog', '', '## [Unreleased]', '', '## [0.2.15]', '', '- Current.',
    '', '## [0.2.13] — intentionally skipped', '', '- Factual status only.', '',
  ].join('\n'));
  const dist = path.join(copy, 'dist');
  const sentinel = path.join(dist, 'sentinel.txt');
  await mkdir(dist, { recursive: true });
  await writeFile(sentinel, 'must survive skipped build refusal\n');
  const bin = path.join(copy, 'bin');
  const marker = path.join(copy, 'external-tool-called');
  await mkdir(bin, { recursive: true });
  for (const name of ['git', 'npm', 'zip']) {
    await writeFakeExecutable(bin, name, `
require('node:fs').appendFileSync(process.env.CI03_EXTERNAL_TOOL_MARKER, '${name}\\n');
process.exit(99);
`);
  }

  const result = spawnSync(process.execPath, ['scripts/build-release.mjs', 'v0.2.13'], {
    cwd: copy,
    env: { ...process.env, PATH: bin, CI03_EXTERNAL_TOOL_MARKER: marker },
    encoding: 'utf8',
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  assert.notEqual(result.status, 0, output);
  assert.match(output, /VERSION_INTENTIONALLY_SKIPPED/);
  assert.match(output, /intentionally skipped/i);
  assert.equal(await readFile(sentinel, 'utf8'), 'must survive skipped build refusal\n');
  assert.equal(existsSync(marker), false, `no git/npm/zip may run before skipped refusal: ${output}`);
});

test('CI-02 build-release rejects stale artifacts before dist deletion or external tools', async (t) => {
  const copy = await makeSyntheticCopy(t);
  const standalone = path.join(copy, 'server/standalone.cjs');
  await writeFile(standalone, Buffer.concat([await readFile(standalone), Buffer.from('\n// intentional stale fixture\n')]));
  const dist = path.join(copy, 'dist');
  const sentinel = path.join(dist, 'sentinel.txt');
  await mkdir(dist, { recursive: true });
  await writeFile(sentinel, 'must survive stale refusal\n');
  const bin = path.join(copy, 'bin');
  const marker = path.join(copy, 'external-tool-called');
  await mkdir(bin, { recursive: true });
  for (const name of ['git', 'npm', 'zip']) {
    await writeFakeExecutable(bin, name, `
require('node:fs').appendFileSync(process.env.CI03_EXTERNAL_TOOL_MARKER, '${name}\\n');
process.exit(99);
`);
  }

  const result = spawnSync(process.execPath, ['scripts/build-release.mjs'], {
    cwd: copy,
    env: { ...process.env, PATH: bin, CI03_EXTERNAL_TOOL_MARKER: marker },
    encoding: 'utf8',
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  assert.notEqual(result.status, 0, output);
  assert.match(output, /standalone\.cjs is stale/i);
  assert.equal(await readFile(sentinel, 'utf8'), 'must survive stale refusal\n');
  assert.equal(existsSync(marker), false, `no git/npm/zip may run before stale refusal: ${output}`);
});

test('CI-02 build-release preflights skill inputs before dist deletion or external tools', async (t) => {
  const copy = await makeSyntheticCopy(t);
  await rm(path.join(copy, 'skills/hermes-browser-setup/SKILL.md'));
  const dist = path.join(copy, 'dist');
  const sentinel = path.join(dist, 'sentinel.txt');
  await mkdir(dist, { recursive: true });
  await writeFile(sentinel, 'must survive skill preflight refusal\n');
  const bin = path.join(copy, 'bin');
  const marker = path.join(copy, 'external-tool-called');
  await mkdir(bin, { recursive: true });
  for (const name of ['git', 'npm', 'zip']) {
    await writeFakeExecutable(bin, name, `
require('node:fs').appendFileSync(process.env.CI03_EXTERNAL_TOOL_MARKER, '${name}\\n');
process.exit(99);
`);
  }

  const result = spawnSync(process.execPath, ['scripts/build-release.mjs'], {
    cwd: copy,
    env: { ...process.env, PATH: bin, CI03_EXTERNAL_TOOL_MARKER: marker },
    encoding: 'utf8',
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  assert.notEqual(result.status, 0, output);
  assert.match(output, /SKILL\.md|ENOENT/);
  assert.equal(await readFile(sentinel, 'utf8'), 'must survive skill preflight refusal\n');
  assert.equal(existsSync(marker), false, `no git/npm/zip may run before skill preflight refusal: ${output}`);
});

test('CI-04 release assembly packages only allowlisted files and preflights them before dist deletion', { timeout: 240000 }, async (t) => {
  const copy = await makeSyntheticCopy(t);
  await writeFile(path.join(copy, 'extension/unlisted-secret.txt'), 'EXTENSION-MUST-NOT-BE-PACKAGED\n');
  await writeFile(path.join(copy, 'skills/hermes-browser/unlisted-secret.txt'), 'SKILL-MUST-NOT-BE-PACKAGED\n');
  const result = runBuildRelease(copy);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const version = JSON.parse(await readFile(path.join(copy, 'package.json'), 'utf8')).version;
  const dist = path.join(copy, 'dist');
  const extensionEntries = parseZipArchive(await readFile(path.join(dist, `hermes-browser-extension-${version}.zip`)));
  const skillEntries = parseZipArchive(await readFile(path.join(dist, `hermes-browser-skills-${version}.zip`)), { requireManifest: false });
  assert.deepEqual(extensionEntries.filter((entry) => !entry.directory).map((entry) => entry.name).sort(), [...EXTENSION_ALLOWLIST].sort());
  assert.deepEqual(skillEntries.filter((entry) => !entry.directory).map((entry) => entry.name).sort(), [...SKILL_ALLOWLIST].sort());
  assert.equal(extensionEntries.some((entry) => entry.name.includes('unlisted-secret')), false);
  assert.equal(skillEntries.some((entry) => entry.name.includes('unlisted-secret')), false);

  const sentinel = path.join(dist, 'preflight-sentinel.txt');
  await writeFile(sentinel, 'must survive allowlist preflight\n');
  await rm(path.join(copy, 'extension/manifest.json'));
  const refused = runBuildRelease(copy);
  assert.notEqual(refused.status, 0, `${refused.stdout}\n${refused.stderr}`);
  assert.match(`${refused.stdout}\n${refused.stderr}`, /manifest\.json|allowlist|ENOENT/i);
  assert.equal(await readFile(sentinel, 'utf8'), 'must survive allowlist preflight\n');
});

test('CI-04 build-release refuses vendored hash drift before dist deletion', async (t) => {
  const copy = await makeSyntheticCopy(t);
  const dist = path.join(copy, 'dist');
  const sentinel = path.join(dist, 'sbom-preflight-sentinel.txt');
  await mkdir(dist, { recursive: true });
  await writeFile(sentinel, 'must survive vendored inventory refusal\n');
  await writeFile(path.join(copy, 'vendor/axe-core.min.js'), 'synthetic tampering\n');

  const result = runBuildRelease(copy);
  assert.notEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(`${result.stdout}\n${result.stderr}`, /axe-core\.min\.js|SHA-256|hash|mismatch/i);
  assert.equal(await readFile(sentinel, 'utf8'), 'must survive vendored inventory refusal\n');
});
