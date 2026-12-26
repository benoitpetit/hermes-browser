import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { verifyChecksums } from '../scripts/install-release.mjs';
import { linkDirectory, writeFakeExecutable } from './fake-bin.mjs';
import { registerIsolation } from './test-isolation.mjs';
import {
  SEC13_VERSION,
  baseReleaseManifest,
  makeFakeBin,
  makeZip,
  resealReleaseJson,
  sha256,
  validExtensionEntries,
  writeReleaseFixture,
} from './sec13-synthetic.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const installer = path.join(root, 'scripts/install-release.mjs');

async function fixture(t, prefix) {
  const iso = registerIsolation(t, { prefix });
  const bin = path.join(iso.root, 'bin');
  await makeFakeBin(bin);
  const releaseDir = path.join(iso.root, 'release');
  const extensionDir = path.join(iso.root, 'extensions');
  const log = path.join(iso.root, 'hermes.log');
  const run = (args, options = {}) => {
    const result = spawnSync(process.execPath, [installer, ...args], {
      cwd: root,
      env: iso.spawnEnv({
        PATH: bin,
        TMPDIR: iso.root,
        FAKE_HERMES_LOG: log,
        ...options.env,
      }),
      encoding: 'utf8',
      timeout: 20000,
    });
    return {
      status: result.status ?? 1,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? (result.error ? String(result.error) : ''),
    };
  };
  const output = (result) => `${result.stdout}\n${result.stderr}`;
  return { iso, bin, releaseDir, extensionDir, log, run, output };
}

const dryArgs = (f) => ['--release-dir', f.releaseDir, '--extension-dir', f.extensionDir];
const applyArgs = (f) => [...dryArgs(f), '--apply', '--skip-plugin', '--skip-skills', '--skip-dependencies'];

test('SEC-13 release dry-run removes force and preserves strict-new/legacy/checksum controls', async (t) => {
  const f = await fixture(t, 'sec13-release-controls-');
  await writeReleaseFixture(f.releaseDir);
  const clean = f.run(dryArgs(f));
  assert.equal(clean.status, 0, f.output(clean));
  assert.match(clean.stdout, /Dry run/);
  assert.doesNotMatch(f.output(clean), /--force/, 'installer must not emit an ungated scanner bypass');
  assert.doesNotMatch(f.output(clean), /legacy release manifest/i);

  await resealReleaseJson(f.releaseDir, (manifest) => {
    manifest.artifactFamily = 'another-family';
  });
  const strict = f.run(dryArgs(f));
  assert.equal(strict.status, 1, 'new manifest family mismatch must remain strict');
  assert.match(f.output(strict), /artifactFamily/);

  await resealReleaseJson(f.releaseDir, (manifest) => {
    manifest.artifactFamily = 'hermes-browser';
    delete manifest.artifactFamily;
    delete manifest.artifactVersion;
    for (const asset of manifest.assets) delete asset.artifactVersion;
  });
  const legacy = f.run(dryArgs(f));
  assert.equal(legacy.status, 0, f.output(legacy));
  assert.match(f.output(legacy), /legacy release manifest/i);
  assert.match(legacy.stdout, /Dry run/);

  const standalone = path.join(f.releaseDir, `hermes-browser-standalone-${SEC13_VERSION}.cjs`);
  await writeFile(standalone, '// tampered synthetic asset\n');
  const tampered = f.run(dryArgs(f));
  assert.equal(tampered.status, 1, 'legacy path must still enforce checksums');
  assert.match(f.output(tampered), /checksum mismatch/);
});

test('SEC-13 manifest version, asset, skill, and path identities fail before dry-run output', async (t) => {
  const f = await fixture(t, 'sec13-manifest-paths-');
  const cases = [
    ['extension traversal', (manifest) => { manifest.extension.asset = '../outside.zip'; }, /extension|asset|path/i],
    ['unlisted extension asset', (manifest) => { manifest.extension.asset = 'unlisted.zip'; }, /extension|asset/i],
    ['traversal version', (manifest) => {
      manifest.version = '../../escape';
      manifest.artifactVersion = '../../escape';
      for (const asset of manifest.assets) asset.artifactVersion = '../../escape';
    }, /version/i],
    ['option-like skill name', (manifest) => {
      manifest.skills = [{ name: '--yes', path: 'skills/--yes/SKILL.md' }];
    }, /skill|name/i],
    ['asset traversal', (manifest) => { manifest.assets[0].name = '../outside.zip'; }, /asset|path/i],
    ['absolute asset', (manifest) => { manifest.assets[0].name = '/tmp/outside.zip'; }, /asset|path/i],
    ['asset backslash', (manifest) => { manifest.assets[0].name = '..\\outside.zip'; }, /asset|path/i],
    ['checksums traversal', (manifest) => { manifest.checksums = '../outside.sha256'; }, /checksum|path/i],
    ['manifest path traversal', (manifest) => { manifest.manifest = '../release.json'; }, /manifest|path/i],
  ];
  for (const [name, mutate, error] of cases) {
    const dir = path.join(f.iso.root, name.replaceAll(' ', '-'));
    await writeReleaseFixture(dir);
    await resealReleaseJson(dir, mutate);
    const result = f.run(['--release-dir', dir, '--extension-dir', f.extensionDir]);
    assert.equal(result.status, 1, `${name} must be rejected:\n${f.output(result)}`);
    assert.match(f.output(result), error, name);
    assert.doesNotMatch(result.stdout, /Dry run/, `${name} reached the install plan`);
  }
});

for (const [name, entries, expected] of [
  ['traversal', () => [...validExtensionEntries(), { name: '../escape.txt', data: 'synthetic traversal' }], /traversal|\.\.|archive/i],
  ['absolute path', (iso) => [...validExtensionEntries(), { name: path.join(iso.root, 'absolute-canary.txt'), data: 'synthetic absolute' }], /absolute|archive|path/i],
  ['symlink', () => [...validExtensionEntries(), { name: 'linked', data: '../../outside', mode: 0o120777 }], /symlink|link|archive/i],
  ['Windows absolute', () => [...validExtensionEntries(), { name: 'C:/escape.txt', data: 'synthetic Windows absolute' }], /absolute|archive|path/i],
  ['backslash traversal', () => [...validExtensionEntries(), { name: '..\\escape.txt', data: 'synthetic backslash traversal' }], /traversal|archive|path/i],
]) {
  test(`SEC-13 ${name} archive is rejected before recursive deletion or extraction`, async (t) => {
    const f = await fixture(t, `sec13-archive-${name.replaceAll(' ', '-')}-`);
    const archiveEntries = typeof entries === 'function' ? entries(f.iso) : entries;
    await writeReleaseFixture(f.releaseDir, baseReleaseManifest(), archiveEntries);
    const target = path.join(f.extensionDir, `hermes-browser-${SEC13_VERSION}`);
    await mkdir(target, { recursive: true });
    const sentinel = path.join(target, 'keep.txt');
    await writeFile(sentinel, 'preserve me');
    const result = f.run(applyArgs(f));
    assert.equal(result.status, 1, f.output(result));
    assert.match(f.output(result), expected);
    assert.equal(await readFile(sentinel, 'utf8'), 'preserve me', 'validation happened after deletion');
    assert.equal(existsSync(path.join(target, 'linked')), false, 'symlink entry was extracted');
    assert.equal(existsSync(path.join(f.extensionDir, 'escape.txt')), false, 'traversal entry escaped');
  });
}

test('SEC-13 deletion-root symlink mismatch is refused before touching its target', async (t) => {
  const f = await fixture(t, 'sec13-deletion-root-');
  await writeReleaseFixture(f.releaseDir);
  const actualRoot = path.join(f.iso.root, 'actual-extensions');
  const target = path.join(actualRoot, `hermes-browser-${SEC13_VERSION}`);
  await mkdir(target, { recursive: true });
  const sentinel = path.join(target, 'keep.txt');
  await writeFile(sentinel, 'preserve me');
  const linkedRoot = path.join(f.iso.root, 'linked-extensions');
  await linkDirectory(actualRoot, linkedRoot);
  const result = f.run(['--release-dir', f.releaseDir, '--extension-dir', linkedRoot, '--apply', '--skip-plugin', '--skip-skills']);
  assert.equal(result.status, 1, f.output(result));
  assert.match(f.output(result), /deletion|extension root|symlink/i);
  assert.equal(await readFile(sentinel, 'utf8'), 'preserve me');
});

test('SEC-13 a symlinked version target cannot redirect recursive deletion', async (t) => {
  const f = await fixture(t, 'sec13-target-symlink-');
  await writeReleaseFixture(f.releaseDir);
  await mkdir(f.extensionDir, { recursive: true });
  const actualTarget = path.join(f.iso.root, 'actual-target');
  await mkdir(actualTarget);
  const sentinel = path.join(actualTarget, 'keep.txt');
  await writeFile(sentinel, 'preserve me');
  await writeFile(path.join(actualTarget, 'manifest.json'), `${JSON.stringify({ manifest_version: 3, version: SEC13_VERSION })}\n`);
  await linkDirectory(actualTarget, path.join(f.extensionDir, `hermes-browser-${SEC13_VERSION}`));
  const result = f.run(applyArgs(f));
  assert.equal(result.status, 1, f.output(result));
  assert.match(f.output(result), /deletion root|symlink/i);
  assert.equal(await readFile(sentinel, 'utf8'), 'preserve me');
});

test('SEC-13 malicious archive is rejected before any plugin or skill command', async (t) => {
  const f = await fixture(t, 'sec13-before-writes-');
  await writeReleaseFixture(f.releaseDir, baseReleaseManifest(), [
    ...validExtensionEntries(),
    { name: '../escape.txt', data: 'synthetic traversal' },
  ]);
  const result = f.run([
    '--release-dir', f.releaseDir,
    '--extension-dir', f.extensionDir,
    '--apply',
  ]);
  assert.equal(result.status, 1, f.output(result));
  assert.equal(existsSync(f.log), false, `external install commands ran before archive validation:\n${existsSync(f.log) ? await readFile(f.log, 'utf8') : ''}`);
});

test('SEC-13 valid synthetic archive apply control extracts only inside the versioned root', async (t) => {
  const f = await fixture(t, 'sec13-valid-archive-');
  await writeReleaseFixture(f.releaseDir);
  const target = path.join(f.extensionDir, `hermes-browser-${SEC13_VERSION}`);
  await mkdir(target, { recursive: true });
  await writeFile(path.join(target, 'stale.txt'), 'remove me');
  await writeFile(path.join(target, 'manifest.json'), `${JSON.stringify({ manifest_version: 3, version: SEC13_VERSION })}\n`);
  const result = f.run(applyArgs(f));
  assert.equal(result.status, 0, f.output(result));
  assert.equal(existsSync(path.join(target, 'stale.txt')), false);
  assert.match(await readFile(path.join(target, 'manifest.json'), 'utf8'), /synthetic/);
  assert.equal((await lstat(path.join(target, 'options.js'))).isFile(), true);
  assert.equal((await lstat(path.join(target, 'icons/icon16.png'))).isSymbolicLink(), false);
});

test('SEC-13 checksum metadata symlinks are rejected instead of followed', async (t) => {
  const f = await fixture(t, 'sec13-checksum-symlink-');
  await writeReleaseFixture(f.releaseDir);
  const manifest = JSON.parse(await readFile(path.join(f.releaseDir, 'release.json'), 'utf8'));
  const checksums = path.join(f.releaseDir, manifest.checksums);
  const outside = path.join(f.iso.root, 'outside-checksums.sha256');
  await writeFile(outside, 'synthetic outside sentinel\n');
  let metadataInspected = false;
  await assert.rejects(
    verifyChecksums(f.releaseDir, manifest, {
      lstat: async (target) => {
        if (target !== checksums) return lstat(target);
        metadataInspected = true;
        return { isSymbolicLink: () => true, isFile: () => false };
      },
    }),
    /checksum metadata.*regular file.*symlink/i,
  );
  assert.equal(metadataInspected, true);
  assert.equal(await readFile(outside, 'utf8'), 'synthetic outside sentinel\n');
});

test('SEC-13 an existing deletion target must prove the same extension version identity', async (t) => {
  const f = await fixture(t, 'sec13-target-identity-');
  await writeReleaseFixture(f.releaseDir);
  const target = path.join(f.extensionDir, `hermes-browser-${SEC13_VERSION}`);
  await mkdir(target, { recursive: true });
  const sentinel = path.join(target, 'keep.txt');
  await writeFile(sentinel, 'preserve me');
  await writeFile(path.join(target, 'manifest.json'), `${JSON.stringify({ manifest_version: 3, version: '0.2.14' })}\n`);
  const result = f.run(applyArgs(f));
  assert.equal(result.status, 1, f.output(result));
  assert.match(f.output(result), /deletion root|extension.*version|identity/i);
  assert.equal(await readFile(sentinel, 'utf8'), 'preserve me');
});

test('SEC-13 deflated synthetic ZIP entries extract after full validation', async (t) => {
  const f = await fixture(t, 'sec13-deflated-archive-');
  const entries = validExtensionEntries().map((entry) => ({ ...entry, compress: !entry.name.endsWith('/') }));
  await writeReleaseFixture(f.releaseDir, baseReleaseManifest(), entries);
  const result = f.run(applyArgs(f));
  assert.equal(result.status, 0, f.output(result));
  const target = path.join(f.extensionDir, `hermes-browser-${SEC13_VERSION}`);
  assert.match(await readFile(path.join(target, 'manifest.json'), 'utf8'), /synthetic/);
});

test('SEC-13 Info-ZIP synthetic archives remain compatible with the validating extractor', async (t) => {
  const f = await fixture(t, 'sec13-infozip-archive-');
  const encoded = await readFile(path.join(root, 'tests/fixtures/infozip-extension.zip.base64'), 'utf8');
  const archiveBytes = Buffer.from(encoded.trim(), 'base64');
  assert.equal(archiveBytes.length, 507);
  assert.equal(sha256(archiveBytes), '1002432003759e2416427371afd0948c1b93ce8fe7855078969618d95f1d34f2');
  const manifest = baseReleaseManifest();
  await writeReleaseFixture(f.releaseDir, manifest, validExtensionEntries(), new Map([
    [manifest.assets[0].name, archiveBytes],
  ]));
  const result = f.run(applyArgs(f));
  assert.equal(result.status, 0, f.output(result));
  const target = path.join(f.extensionDir, `hermes-browser-${SEC13_VERSION}`);
  assert.match(await readFile(path.join(target, 'options.js'), 'utf8'), /synthetic extension fixture/);
  assert.deepEqual(await readFile(path.join(target, 'icons/icon16.png')), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
});

test('SEC-13 release installer rejects a caller scanner-bypass flag before planning', async (t) => {
  const f = await fixture(t, 'sec13-release-force-');
  await writeReleaseFixture(f.releaseDir);
  const result = f.run([...dryArgs(f), '--force']);
  assert.equal(result.status, 1, f.output(result));
  assert.match(f.output(result), /force|bypass/i);
  assert.doesNotMatch(result.stdout, /Dry run/);
  assert.equal(existsSync(f.log), false);
});

test('SEC-13 gh latest downloads exact validated names, never a wildcard', async (t) => {
  const f = await fixture(t, 'sec13-gh-latest-');
  const manifest = baseReleaseManifest();
  await writeReleaseFixture(f.releaseDir, manifest);
  const ghLog = path.join(f.iso.root, 'gh.log');
  await writeFakeExecutable(f.bin, 'gh', `
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('gh version synthetic\\n');
  process.exit(0);
}
fs.appendFileSync(process.env.FAKE_GH_LOG, args.join(' ') + '\\n');
let pattern = '';
let destination = '';
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === '--pattern') pattern = args[++index] ?? '';
  else if (args[index] === '--dir') destination = args[++index] ?? '';
}
if (!pattern || !destination || pattern === '*') process.exit(9);
fs.copyFileSync(path.join(process.env.FAKE_GH_SOURCE, pattern), path.join(destination, pattern));
`);
  const result = f.run(['--extension-dir', f.extensionDir], {
    env: { FAKE_GH_SOURCE: f.releaseDir, FAKE_GH_LOG: ghLog },
  });
  assert.equal(result.status, 0, f.output(result));
  const calls = (await readFile(ghLog, 'utf8')).trim().split('\n').filter(Boolean);
  const patterns = calls.map((call) => call.match(/--pattern ([^ ]+)/)?.[1]);
  assert.deepEqual(patterns, ['release.json', ...manifest.assets.map((asset) => asset.name), manifest.checksums]);
  assert.equal(calls.some((call) => call.includes('--pattern *')), false);
  assert.match(calls[0], /^release download --pattern release\.json --repo benoitpetit\/hermes-browser --dir /);
  const leftovers = (await readdir(f.iso.root)).filter((name) => name.startsWith('hermes-browser-release-'));
  assert.deepEqual(leftovers, [], 'temporary release root was not cleaned');

  await writeFile(ghLog, '');
  await resealReleaseJson(f.releaseDir, (candidate) => { candidate.artifactFamily = 'unreviewed-family'; });
  const rejected = f.run(['--extension-dir', f.extensionDir], {
    env: { FAKE_GH_SOURCE: f.releaseDir, FAKE_GH_LOG: ghLog },
  });
  assert.equal(rejected.status, 1, f.output(rejected));
  const rejectedCalls = (await readFile(ghLog, 'utf8')).trim().split('\n').filter(Boolean);
  assert.deepEqual(rejectedCalls.map((call) => call.match(/--pattern ([^ ]+)/)?.[1]), ['release.json']);
  assert.deepEqual((await readdir(f.iso.root)).filter((name) => name.startsWith('hermes-browser-release-')), []);
});

async function runMockedLatest(f, releaseDir) {
  const wrapper = path.join(f.iso.root, 'mock-fetch-wrapper.mjs');
  const fetchLog = path.join(f.iso.root, 'fetch.log');
  await writeFile(wrapper, `
    import { readFileSync, writeFileSync } from 'node:fs';
    import path from 'node:path';
    import { pathToFileURL } from 'node:url';
    const releaseDir = process.env.SEC13_RELEASE_DIR;
    const manifestText = readFileSync(path.join(releaseDir, 'release.json'), 'utf8');
    const manifest = JSON.parse(manifestText);
    const assets = new Map(manifest.assets.map((asset) => [asset.name, readFileSync(path.join(releaseDir, asset.name))]));
    const checksums = readFileSync(path.join(releaseDir, manifest.checksums));
    const urls = [];
    globalThis.fetch = async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith('/release.json')) return new Response(manifestText, { status: 200 });
      const name = decodeURIComponent(url.split('/').pop());
      if (assets.has(name)) return new Response(assets.get(name), { status: 200 });
      if (name === manifest.checksums) return new Response(checksums, { status: 200 });
      return new Response('not found', { status: 404 });
    };
    process.on('exit', () => writeFileSync(process.env.SEC13_FETCH_LOG, urls.join('\\n')));
    const args = process.argv.slice(2);
    process.argv = [process.execPath, process.env.SEC13_WRAPPER, ...args];
    const module = await import(pathToFileURL(process.env.SEC13_INSTALLER).href);
    if (typeof module.main === 'function') await module.main();
  `);
  const result = spawnSync(process.execPath, [wrapper, '--extension-dir', f.extensionDir], {
    cwd: root,
    env: f.iso.spawnEnv({
      PATH: f.bin,
      TMPDIR: f.iso.root,
      SEC13_INSTALLER: installer,
      SEC13_WRAPPER: wrapper,
      SEC13_RELEASE_DIR: releaseDir,
      SEC13_FETCH_LOG: fetchLog,
    }),
    encoding: 'utf8',
    timeout: 20000,
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? (result.error ? String(result.error) : ''),
    urls: existsSync(fetchLog) ? (await readFile(fetchLog, 'utf8')).split('\n').filter(Boolean) : [],
  };
}

test('SEC-13 latest release uses latest/download URLs, never download/latest', async (t) => {
  const f = await fixture(t, 'sec13-latest-url-');
  const manifest = baseReleaseManifest();
  for (const asset of manifest.assets) {
    asset.url = `https://github.com/benoitpetit/hermes-browser/releases/latest/download/${asset.name}`;
  }
  await writeReleaseFixture(f.releaseDir, manifest);
  const result = await runMockedLatest(f, f.releaseDir);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.ok(result.urls.includes('https://github.com/benoitpetit/hermes-browser/releases/latest/download/release.json'));
  assert.ok(result.urls.includes('https://github.com/benoitpetit/hermes-browser/releases/latest/download/checksums.sha256'));
  assert.equal(result.urls.some((url) => url.includes('/releases/download/latest/')), false, result.urls.join('\n'));
});

test('SEC-13 remote manifest cannot direct downloads to an unreviewed origin', async (t) => {
  const f = await fixture(t, 'sec13-remote-origin-');
  await writeReleaseFixture(f.releaseDir);
  await resealReleaseJson(f.releaseDir, (manifest) => {
    manifest.assets[0].url = 'https://evil.invalid/payload.zip';
  });
  const result = await runMockedLatest(f, f.releaseDir);
  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
  assert.equal(result.urls.some((url) => url.includes('evil.invalid')), false, result.urls.join('\n'));
});
