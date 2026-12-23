import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
  const npmStub = path.join(binDir, 'npm');
  await writeFile(npmStub, `#!/bin/sh
if [ "$2" = "build" ]; then
  printf "version: '0.2.12'" > server/standalone.cjs
elif [ "$2" = "export:schemas" ]; then
  printf '{"version":"0.2.12"}' > docs/schemas/tools.schema.json
elif [ "$1" = "install" ]; then
  sed -i 's/0\\.2\\.11/0.2.12/g' package-lock.json
fi
`);
  await chmod(npmStub, 0o755);

  const { stdout } = await execFileAsync(process.execPath, [path.join(temp, 'scripts/release.mjs'), 'patch'], {
    cwd: temp,
    env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}` },
  });
  assert.match(stdout, /git push -u origin <branch>/);
  assert.match(stdout, /Open a PR if Checks is PR-gated/);
  assert.match(stdout, /Do not tag or publish until the release is explicitly authorized/);
  assert.doesNotMatch(stdout, /git push origin main|git tag -a|git push origin v/);
});
