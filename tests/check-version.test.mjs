import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { writeFakeExecutable } from './fake-bin.mjs';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));

test('check-version covers the server bundle, tool schema, and skill', async () => {
  const { stdout } = await execFileAsync(process.execPath, [path.join(root, 'scripts/check-version.mjs')]);
  assert.match(stdout, new RegExp(`Versions OK: ${pkg.version}`));
  assert.match(stdout, /server\/server\.mjs/);
  assert.match(stdout, /server\/standalone\.cjs/);
  assert.match(stdout, /docs\/schemas\/tools\.schema\.json/);
  assert.match(stdout, /skill/);
});

test('release check rejects stale generated version mirrors', async (t) => {
  const temp = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), 'hermes-release-check-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  await mkdir(path.join(temp, 'scripts'), { recursive: true });
  await mkdir(path.join(temp, 'extension'), { recursive: true });
  await mkdir(path.join(temp, 'server'), { recursive: true });
  await mkdir(path.join(temp, 'docs/schemas'), { recursive: true });
  await mkdir(path.join(temp, 'skills/hermes-browser'), { recursive: true });
  await copyFile(path.join(root, 'scripts/release.mjs'), path.join(temp, 'scripts/release.mjs'));
  await copyFile(path.join(root, 'scripts/check-version.mjs'), path.join(temp, 'scripts/check-version.mjs'));
  await copyFile(path.join(root, 'scripts/changelog.mjs'), path.join(temp, 'scripts/changelog.mjs'));
  await copyFile(path.join(root, 'scripts/release-metadata.mjs'), path.join(temp, 'scripts/release-metadata.mjs'));
  await copyFile(path.join(root, 'scripts/tool-executable.mjs'), path.join(temp, 'scripts/tool-executable.mjs'));

  const version = '0.2.11';
  await writeFile(path.join(temp, 'package.json'), JSON.stringify({ name: 'hermes-browser', version }));
  await writeFile(path.join(temp, 'plugin.json'), JSON.stringify({ name: 'hermes-browser', version }));
  await writeFile(path.join(temp, 'extension/manifest.json'), JSON.stringify({ version }));
  await writeFile(path.join(temp, 'server/server.mjs'), `version: '${version}'`);
  await writeFile(path.join(temp, 'server/standalone.cjs'), "version: '0.2.10'");
  await writeFile(path.join(temp, 'docs/schemas/tools.schema.json'), JSON.stringify({ version: '0.2.10' }));
  await writeFile(path.join(temp, 'package-lock.json'), JSON.stringify({
    name: 'hermes-browser',
    version: '0.2.10',
    packages: { '': { name: 'hermes-browser', version: '0.2.10' } },
  }));
  await writeFile(path.join(temp, 'skills/hermes-browser/SKILL.md'), version);
  await writeFile(path.join(temp, 'CHANGELOG.md'), `## [${version}]`);

  await assert.rejects(
    execFileAsync(process.execPath, [path.join(temp, 'scripts/release.mjs'), 'check', '--changelog']),
    (error) => {
      const output = `${error.stdout ?? ''}${error.stderr ?? ''}`;
      assert.match(output, /Version check failed/);
      assert.ok(output.includes('server/standalone.cjs does not contain'));
      assert.ok(output.includes('tool schema=0.2.10'));
      assert.ok(output.includes('package-lock=0.2.10'));
      assert.match(output, /Unreleased/, 'changelog validation must report ordering hygiene as well as stale carriers');
      return true;
    },
  );
});

test('release helper recommends pushing the working branch and does not suggest tagging', async (t) => {
  const temp = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), 'hermes-release-instructions-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  await mkdir(path.join(temp, 'scripts'), { recursive: true });
  await mkdir(path.join(temp, 'extension'), { recursive: true });
  await mkdir(path.join(temp, 'server'), { recursive: true });
  await mkdir(path.join(temp, 'docs/schemas'), { recursive: true });
  await mkdir(path.join(temp, 'skills/hermes-browser'), { recursive: true });
  const binDir = path.join(temp, 'bin');
  await mkdir(binDir, { recursive: true });
  await copyFile(path.join(root, 'scripts/release.mjs'), path.join(temp, 'scripts/release.mjs'));
  await copyFile(path.join(root, 'scripts/check-version.mjs'), path.join(temp, 'scripts/check-version.mjs'));
  await copyFile(path.join(root, 'scripts/changelog.mjs'), path.join(temp, 'scripts/changelog.mjs'));
  await copyFile(path.join(root, 'scripts/release-metadata.mjs'), path.join(temp, 'scripts/release-metadata.mjs'));
  await copyFile(path.join(root, 'scripts/tool-executable.mjs'), path.join(temp, 'scripts/tool-executable.mjs'));

  const version = '0.2.11';
  await writeFile(path.join(temp, 'package.json'), JSON.stringify({ version }));
  await writeFile(path.join(temp, 'plugin.json'), JSON.stringify({ version }));
  await writeFile(path.join(temp, 'extension/manifest.json'), JSON.stringify({ version }));
  await writeFile(path.join(temp, 'server/server.mjs'), `version: '${version}'`);
  await writeFile(path.join(temp, 'server/standalone.cjs'), `version: '${version}'`);
  await writeFile(path.join(temp, 'docs/schemas/tools.schema.json'), JSON.stringify({ version }));
  await writeFile(path.join(temp, 'package-lock.json'), JSON.stringify({
    name: 'hermes-browser',
    version,
    packages: { '': { name: 'hermes-browser', version } },
  }));
  await writeFile(path.join(temp, 'skills/hermes-browser/SKILL.md'), version);
  await writeFile(path.join(temp, 'CHANGELOG.md'), `## [Unreleased]\n\n- Release-helper instructions test.\n\n## [${version}]\n`);
  await writeFakeExecutable(binDir, 'npm', `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'run' && args[1] === 'build') {
  fs.writeFileSync('server/standalone.cjs', "version: '0.2.12'");
} else if (args[0] === 'run' && args[1] === 'export:schemas') {
  fs.writeFileSync('docs/schemas/tools.schema.json', '{"version":"0.2.12"}');
} else if (args[0] === 'install') {
  const file = 'package-lock.json';
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll('0.2.11', '0.2.12'));
}
`);

  const { stdout } = await execFileAsync(process.execPath, [path.join(temp, 'scripts/release.mjs'), 'patch'], {
    cwd: temp,
    env: { ...process.env, PATH: binDir },
  });
  assert.match(stdout, /git push -u origin <branch>/);
  assert.match(stdout, /Open a PR if Checks is PR-gated/);
  assert.match(stdout, /Do not tag or publish until the release is explicitly authorized/);
  assert.doesNotMatch(stdout, /git push origin main|git tag -a|git push origin v/);
  const promoted = await readFile(path.join(temp, 'CHANGELOG.md'), 'utf8');
  const unreleasedAt = promoted.indexOf('## [Unreleased]');
  const nextAt = promoted.indexOf('## [0.2.12]');
  const currentAt = promoted.indexOf('## [0.2.11]');
  assert.ok(unreleasedAt >= 0 && unreleasedAt < nextAt && nextAt < currentAt,
    `Unreleased, next, and current must be newest-first:\n${promoted}`);
});

test('DOC-02 release helper refuses a skipped next version before writes or npm', async (t) => {
  const temp = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), 'hermes-release-skipped-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  for (const directory of ['scripts', 'extension', 'server', 'docs/schemas', 'skills/hermes-browser', 'bin']) {
    await mkdir(path.join(temp, directory), { recursive: true });
  }
  for (const script of ['release.mjs', 'check-version.mjs', 'changelog.mjs', 'release-metadata.mjs', 'tool-executable.mjs']) {
    await copyFile(path.join(root, 'scripts', script), path.join(temp, 'scripts', script));
  }
  const version = '0.2.12';
  await writeFile(path.join(temp, 'package.json'), JSON.stringify({ name: 'hermes-browser', version }));
  await writeFile(path.join(temp, 'plugin.json'), JSON.stringify({ name: 'hermes-browser', version }));
  await writeFile(path.join(temp, 'extension/manifest.json'), JSON.stringify({ version }));
  await writeFile(path.join(temp, 'server/server.mjs'), `version: '${version}'`);
  await writeFile(path.join(temp, 'server/standalone.cjs'), `version: '${version}'`);
  await writeFile(path.join(temp, 'docs/schemas/tools.schema.json'), JSON.stringify({ version }));
  await writeFile(path.join(temp, 'package-lock.json'), JSON.stringify({
    name: 'hermes-browser', version, packages: { '': { name: 'hermes-browser', version } },
  }));
  await writeFile(path.join(temp, 'skills/hermes-browser/SKILL.md'), version);
  await writeFile(path.join(temp, 'CHANGELOG.md'), [
    '## [Unreleased]', '', '- Next fix.', '', '## [0.2.12]', '', '- Current.',
    '', '## [0.2.13] — intentionally skipped', '', '- Factual status only.', '',
  ].join('\n'));
  await writeFile(path.join(temp, 'release-metadata.json'), `${JSON.stringify({
    schema: 'hermes-browser-release-metadata/v1',
    intentionallySkippedVersions: {
      '0.2.13': 'Intentionally skipped and unpublished; no tag, release, or identified commit exists.',
    },
  }, null, 2)}\n`);
  const marker = path.join(temp, 'npm-called');
  await writeFakeExecutable(path.join(temp, 'bin'), 'npm', `
require('node:fs').appendFileSync(process.env.CI03_NPM_MARKER, 'called\\n');
process.exit(0);
`);

  await assert.rejects(
    execFileAsync(process.execPath, [path.join(temp, 'scripts/release.mjs'), 'patch'], {
      cwd: temp,
      env: { ...process.env, PATH: path.join(temp, 'bin'), CI03_NPM_MARKER: marker },
    }),
    (error) => {
      const output = `${error.stdout ?? ''}${error.stderr ?? ''}`;
      assert.match(output, /VERSION_INTENTIONALLY_SKIPPED/);
      assert.match(output, /intentionally skipped/i);
      return true;
    },
  );
  assert.equal(JSON.parse(await readFile(path.join(temp, 'package.json'), 'utf8')).version, version);
  assert.equal(await readFile(marker, 'utf8').then(() => true, () => false), false, 'npm must not run for a skipped bump');
});
