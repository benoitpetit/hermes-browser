// Behavioral tests for the user-facing release guidance emitted by
// scripts/release-notes.mjs. Synthetic fixtures only: the notes script is run
// in a temporary directory against a synthetic CHANGELOG.md/release.json.
// The actual release.json plugin.install artifact is verified separately by
// tests/build-release-workers.test.mjs after a real synthetic release build;
// it is not inferred from source substrings here.
// No real ~/.hermes, network, install, tag, or release is touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { REA_INSTALL_ARGS } from '../src/rea-execution-policy.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOCKED_DEPENDENCY_COMMAND = `npm ${REA_INSTALL_ARGS.join(' ')}`;

// Build an isolated synthetic root so release-notes.mjs resolves its
// repository root to a temp directory (it derives root from its own path).
function makeSyntheticNotesRoot(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'hermes-release-notes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  mkdirSync(path.join(dir, 'dist'), { recursive: true });
  for (const script of ['release-notes.mjs', 'changelog.mjs', 'release-metadata.mjs']) {
    copyFileSync(path.join(root, 'scripts', script), path.join(dir, 'scripts', script));
  }
  writeFileSync(path.join(dir, 'release-metadata.json'), `${JSON.stringify({
    schema: 'hermes-browser-release-metadata/v1',
    intentionallySkippedVersions: {},
  }, null, 2)}\n`);
  writeFileSync(path.join(dir, 'CHANGELOG.md'), [
    '# Changelog',
    '',
    '## [1.2.3]',
    '',
    '- Synthetic release notes body.',
    '',
    '## [1.2.2]',
    '',
    '- Older entry.',
    '',
  ].join('\n'));
  const commit = 'b'.repeat(40);
  const repo = 'example/hermes-browser';
  writeFileSync(path.join(dir, 'dist/release.json'), `${JSON.stringify({
    plugin: {
      name: repo,
      ref: commit,
      install: `hermes plugins install --ref ${commit} --enable ${repo}`,
    },
    commit,
    tag: 'v1.2.3',
    skills: ['hermes-browser', 'hermes-browser-setup'].map((name) => ({
      name,
      path: `skills/${name}/SKILL.md`,
      tap: `${repo}@${commit}`,
      identifier: `${repo}/${name}`,
    })),
    extension: {
      asset: 'hermes-browser-extension-1.2.3.zip',
      unzip: 'node scripts/install-release.mjs --release-dir dist --extension-dir <dir> --skip-plugin --skip-skills --skip-dependencies --apply',
      load: 'chrome://extensions > Developer mode > Load unpacked',
    },
    dependencies: {
      packageManager: 'npm',
      installArgs: [...REA_INSTALL_ARGS],
      shell: false,
    },
  }, null, 2)}\n`);
  return { dir, commit, repo };
}

function runReleaseNotes(dir, version) {
  const result = spawnSync(process.execPath, [path.join(dir, 'scripts/release-notes.mjs'), version], {
    encoding: 'utf8',
  });
  return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

test('generated release notes never emit an ungated plugins-install --force', (t) => {
  const { dir } = makeSyntheticNotesRoot(t);
  const { status, stdout, stderr } = runReleaseNotes(dir, '1.2.3');
  assert.equal(status, 0, stderr);
  const notes = stdout;
  const installLines = notes.split('\n').filter((line) => line.includes('plugins install'));
  assert.ok(installLines.length > 0, 'notes must include a plugins install command');
  for (const line of installLines) {
    assert.ok(!line.includes('--force'), `ungated --force in plugins-install command: ${line}`);
  }
  assert.ok(!/--force is required/i.test(notes), 'notes must not claim --force is required');
  assert.ok(!/reviewer?\b[^.]*\b--force\b[^.]*\brequired/i.test(notes), 'notes must not gate install on a caller --force');
});

test('generated release notes describe locked production deps and core-only REA', (t) => {
  const { dir } = makeSyntheticNotesRoot(t);
  const { status, stdout, stderr } = runReleaseNotes(dir, '1.2.3');
  assert.equal(status, 0, stderr);
  const notes = stdout;
  // Default reviewed --apply installs locked production dependencies.
  assert.ok(notes.includes(LOCKED_DEPENDENCY_COMMAND), `notes must describe the locked install "${LOCKED_DEPENDENCY_COMMAND}"`);
  // --skip-dependencies is core-only and external REA reports REA_DEPENDENCIES_MISSING.
  assert.ok(notes.includes('--skip-dependencies'), 'notes must mention --skip-dependencies');
  assert.match(notes, /core-only/i, 'notes must describe --skip-dependencies as core-only');
  assert.ok(notes.includes('REA_DEPENDENCIES_MISSING'), 'notes must mention REA_DEPENDENCIES_MISSING');
  // Runtime npx/REA_CLI are not used.
  assert.match(notes, /npx/i, 'notes must address npx');
  assert.match(notes, /REA_CLI/i, 'notes must address REA_CLI');
  // Old drifted guidance must be gone.
  assert.ok(!/only for development/i.test(notes), 'old "npm ci only for development" guidance must be removed');
  assert.ok(!/skipped Node dependencies do not block/i.test(notes), 'old bundled-standalone dependency guidance must be removed');
});

test('release notes distinguish missing and empty changelog sections', (t) => {
  const missing = makeSyntheticNotesRoot(t);
  const absent = runReleaseNotes(missing.dir, '9.9.9');
  assert.notEqual(absent.status, 0);
  assert.match(absent.stderr, /no "## \[9\.9\.9\]" section/i);

  const empty = makeSyntheticNotesRoot(t);
  const changelogPath = path.join(empty.dir, 'CHANGELOG.md');
  writeFileSync(changelogPath, readFileSync(changelogPath, 'utf8').replace('- Older entry.', ''));
  const blank = runReleaseNotes(empty.dir, '1.2.2');
  assert.notEqual(blank.status, 0);
  assert.match(blank.stderr, /empty "## \[1\.2\.2\]" section/i);
});

test('release notes refuse an intentionally skipped version with the dedicated error and no notes', (t) => {
  const { dir } = makeSyntheticNotesRoot(t);
  writeFileSync(path.join(dir, 'release-metadata.json'), `${JSON.stringify({
    schema: 'hermes-browser-release-metadata/v1',
    intentionallySkippedVersions: {
      '1.2.3': 'Intentionally skipped and unpublished; no tag, release, or identified commit exists.',
    },
  }, null, 2)}\n`);
  const changelogPath = path.join(dir, 'CHANGELOG.md');
  writeFileSync(changelogPath, readFileSync(changelogPath, 'utf8').replace('## [1.2.3]', '## [1.2.3] — intentionally skipped'));

  const result = runReleaseNotes(dir, '1.2.3');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /VERSION_INTENTIONALLY_SKIPPED/);
  assert.match(result.stderr, /intentionally skipped/i);
  assert.doesNotMatch(result.stderr, /no "## \[1\.2\.3\]" section/i);
  assert.equal(result.stdout, '', 'skipped versions must not emit release notes');
});

test('generated release notes use Node checksum and in-memory installer guidance', (t) => {
  const { dir } = makeSyntheticNotesRoot(t);
  const { status, stdout, stderr } = runReleaseNotes(dir, '1.2.3');
  assert.equal(status, 0, stderr);
  assert.match(stdout, /node scripts\/verify-release-checksums\.mjs dist/);
  assert.match(stdout, /in-memory ZIP validation/);
  assert.match(stdout, /node scripts\/install-release\.mjs --release-dir dist --extension-dir <dir>/);
  assert.doesNotMatch(stdout, /sha256sum\s+-c|unzip\s+-q/);
});

test('CI-04 release notes derive plugin and skill commands from release.json metadata', (t) => {
  const { dir, repo } = makeSyntheticNotesRoot(t);
  const manifestPath = path.join(dir, 'dist/release.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const commit = 'c'.repeat(40);
  const customRepo = 'example/custom-browser';
  manifest.commit = commit;
  manifest.plugin = {
    name: customRepo,
    ref: commit,
    install: `hermes plugins install --ref ${commit} --enable ${customRepo}`,
  };
  manifest.skills = ['custom-one', 'custom-two'].map((name) => ({
    name,
    path: `skills/${name}/SKILL.md`,
    tap: `${customRepo}@${commit}`,
    identifier: `${customRepo}/${name}`,
  }));
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  const { status, stdout, stderr } = runReleaseNotes(dir, '1.2.3');
  assert.equal(status, 0, stderr);
  assert.ok(stdout.includes(`hermes plugins install --ref ${commit} --enable ${customRepo}`));
  assert.ok(stdout.includes(`hermes skills tap add ${customRepo}@${commit}`));
  assert.ok(stdout.includes(`hermes skills install ${customRepo}/custom-one --yes`));
  assert.ok(stdout.includes(`hermes skills install ${customRepo}/custom-two --yes`));
  assert.equal(stdout.includes(`hermes skills install ${repo}/hermes-browser --yes`), false);
  assert.equal(stdout.includes(`hermes skills install ${repo}/hermes-browser-setup --yes`), false);
});

test('CI-04 release notes refuse missing or incomplete install metadata without emitting guidance', (t) => {
  for (const mutation of ['missing-manifest', 'missing-plugin-install', 'missing-skills', 'missing-dependencies']) {
    const { dir } = makeSyntheticNotesRoot(t);
    const manifestPath = path.join(dir, 'dist/release.json');
    if (mutation === 'missing-manifest') {
      rmSync(manifestPath);
    } else {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      if (mutation === 'missing-plugin-install') delete manifest.plugin.install;
      if (mutation === 'missing-skills') delete manifest.skills;
      if (mutation === 'missing-dependencies') delete manifest.dependencies;
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    }
    const result = runReleaseNotes(dir, '1.2.3');
    assert.notEqual(result.status, 0, mutation);
    assert.match(result.stderr, /release\.json|metadata|install/i, mutation);
    assert.equal(result.stdout, '', `${mutation} must not emit hardcoded fallback guidance`);
  }
});

