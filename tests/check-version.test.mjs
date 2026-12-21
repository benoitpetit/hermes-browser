import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));

test('check-version covers the server bundle and the skill', async () => {
  const { stdout } = await execFileAsync(process.execPath, [path.join(root, 'scripts/check-version.mjs')]);
  assert.match(stdout, new RegExp(`Versions OK: ${pkg.version}`));
  assert.match(stdout, /server\/server\.mjs/);
  assert.match(stdout, /server\/standalone\.cjs/);
  assert.match(stdout, /skill/);
});

test('release check rejects stale standalone/server/skill versions', async (t) => {
  const temp = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), 'hermes-release-check-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  await mkdir(path.join(temp, 'scripts'), { recursive: true });
  await mkdir(path.join(temp, 'extension'), { recursive: true });
  await mkdir(path.join(temp, 'server'), { recursive: true });
  await mkdir(path.join(temp, 'skills/hermes-browser'), { recursive: true });
  await copyFile(path.join(root, 'scripts/release.mjs'), path.join(temp, 'scripts/release.mjs'));
  await copyFile(path.join(root, 'scripts/check-version.mjs'), path.join(temp, 'scripts/check-version.mjs'));

  const version = '0.2.11';
  await writeFile(path.join(temp, 'package.json'), JSON.stringify({ name: 'hermes-browser', version }));
  await writeFile(path.join(temp, 'plugin.json'), JSON.stringify({ name: 'hermes-browser', version }));
  await writeFile(path.join(temp, 'extension/manifest.json'), JSON.stringify({ version }));
  await writeFile(path.join(temp, 'server/server.mjs'), `version: '${version}'`);
  await writeFile(path.join(temp, 'server/standalone.cjs'), "version: '0.2.10'");
  await writeFile(path.join(temp, 'skills/hermes-browser/SKILL.md'), version);
  await writeFile(path.join(temp, 'CHANGELOG.md'), `## [${version}]`);

  await assert.rejects(
    execFileAsync(process.execPath, [path.join(temp, 'scripts/release.mjs'), 'check', '--changelog']),
    (error) => {
      const output = `${error.stdout ?? ''}${error.stderr ?? ''}`;
      assert.match(output, /Version check failed/);
      assert.ok(output.includes('server/standalone.cjs does not contain'));
      return true;
    },
  );
});
