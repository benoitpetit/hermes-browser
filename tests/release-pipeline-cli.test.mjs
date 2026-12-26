import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { toolExecFileSync } from '../scripts/tool-executable.mjs';
import { VERIFY_STEPS } from '../scripts/verify.mjs';
import { linkDirectory, writeFakeExecutable } from './fake-bin.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packageVersion = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).version;
const currentTag = `v${packageVersion}`;

async function makePipelineFixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hermes-release-pipeline-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const entry of ['package.json', 'package-lock.json', 'plugin.json', 'extension', 'skills', 'server', 'src', 'scripts']) {
    await cp(path.join(root, entry), path.join(dir, entry), { recursive: true });
  }
  await mkdir(path.join(dir, 'docs/schemas'), { recursive: true });
  await cp(path.join(root, 'docs/schemas/tools.schema.json'), path.join(dir, 'docs/schemas/tools.schema.json'));
  for (const entry of ['CHANGELOG.md', 'release-metadata.json']) {
    await cp(path.join(root, entry), path.join(dir, entry));
  }
  await linkDirectory(path.join(root, 'node_modules'), path.join(dir, 'node_modules'));

  // Start from artifacts that are fresh under this fixture's own dependency
  // layout, and prove the real version/changelog validation accepts the fixture.
  toolExecFileSync('npm', ['run', 'build'], { cwd: dir, stdio: 'pipe' });
  execFileSync(process.execPath, ['scripts/check-standalone-bundle.mjs'], { cwd: dir, stdio: 'pipe' });
  execFileSync(process.execPath, ['scripts/check-version.mjs', '--changelog'], { cwd: dir, stdio: 'pipe' });

  // The assembler is a sentinel test double. Every test in this file is a
  // negative dry-run: reaching it is a failure, and no real assets are built.
  const assemblerMarker = path.join(dir, 'assembler-called');
  await writeFile(path.join(dir, 'scripts/build-release.mjs'), [
    "import { writeFileSync } from 'node:fs';",
    `writeFileSync(${JSON.stringify(assemblerMarker)}, 'unexpected assembly\\n');`,
    'process.exit(97);',
    '',
  ].join('\n'));

  const dist = path.join(dir, 'dist');
  const sentinel = path.join(dist, 'sentinel.txt');
  await mkdir(dist, { recursive: true });
  await writeFile(sentinel, 'must survive every blocked pipeline\n');

  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'npm-calls.jsonl');
  await mkdir(bin, { recursive: true });
  await writeFakeExecutable(bin, 'npm', [
    "const { appendFileSync } = require('node:fs');",
    "const { spawnSync } = require('node:child_process');",
    'const args = process.argv.slice(2);',
    'const joined = args.join(" ");',
    'appendFileSync(process.env.HERMES_PIPELINE_TEST_LOG, `${JSON.stringify(args)}\\n`);',
    'if (process.env.HERMES_PIPELINE_TEST_REAL_BUNDLE_CHECK === "1" && joined === "run check:bundle") {',
    '  const result = spawnSync(process.execPath, ["scripts/check-standalone-bundle.mjs"], { cwd: process.cwd(), stdio: "inherit", env: process.env });',
    '  process.exit(result.status ?? 1);',
    '}',
    'if (joined === process.env.HERMES_PIPELINE_TEST_FAIL_ARGS) {',
    '  process.exit(Number(process.env.HERMES_PIPELINE_TEST_STATUS || "23"));',
    '}',
    'process.exit(0);',
    '',
  ].join('\n'));

  return { dir, assemblerMarker, sentinel, log, bin };
}

function runPipeline(fixture, args = [], envOverrides = {}) {
  const env = {
    ...process.env,
    PATH: fixture.bin,
    GITHUB_REF_TYPE: '',
    GITHUB_REF_NAME: '',
    HERMES_PIPELINE_TEST_LOG: fixture.log,
    HERMES_PIPELINE_TEST_FAIL_ARGS: '',
    HERMES_PIPELINE_TEST_STATUS: '23',
    HERMES_PIPELINE_TEST_REAL_BUNDLE_CHECK: '0',
    ...envOverrides,
  };
  for (const key of Object.keys(env)) {
    if (key.startsWith('HERMES_BROWSER_')) delete env[key];
  }
  return spawnSync(process.execPath, ['scripts/release-pipeline.mjs', ...args], {
    cwd: fixture.dir,
    env,
    encoding: 'utf8',
  });
}

const output = (result) => `${result.stdout ?? ''}${result.stderr ?? ''}`;

async function npmCalls(fixture) {
  if (!existsSync(fixture.log)) return [];
  return (await readFile(fixture.log, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function assertBlocked(fixture, result, expectedMessage) {
  const text = output(result);
  assert.notEqual(result.status, 0, text);
  assert.match(text, expectedMessage);
  assert.equal(existsSync(fixture.assemblerMarker), false, `assembler must not run:\n${text}`);
  assert.equal(await readFile(fixture.sentinel, 'utf8'), 'must survive every blocked pipeline\n');
  assert.deepEqual(await readdir(path.join(fixture.dir, 'dist')), ['sentinel.txt']);
  return text;
}

test('CI-02 real CLI rejects missing, mismatched, and skipped tags before verify or assembly', async (t) => {
  const fixture = await makePipelineFixture(t);
  for (const [args, env, code] of [
    [['--tag'], {}, 'TAG_REQUIRED'],
    [[], { GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: '' }, 'TAG_REQUIRED'],
    [['--tag', 'v0.0.0'], { GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v0.0.0' }, 'TAG_VERSION_MISMATCH'],
    [['--tag', 'v0.2.13'], { GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v0.2.13' }, 'VERSION_INTENTIONALLY_SKIPPED'],
  ]) {
    const result = runPipeline(fixture, args, env);
    await assertBlocked(fixture, result, new RegExp(code));
    assert.deepEqual(await npmCalls(fixture), [], `${code} must happen before npm verify`);
  }
});

test('CI-02 a changelog-only skip keeps its dedicated error before tag mismatch', async (t) => {
  const fixture = await makePipelineFixture(t);
  await rm(path.join(fixture.dir, 'release-metadata.json'));
  const result = runPipeline(fixture, ['--tag', 'v0.2.13'], { GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v0.2.13' });
  await assertBlocked(fixture, result, /VERSION_INTENTIONALLY_SKIPPED/);
  assert.deepEqual(await npmCalls(fixture), []);
});

test('CI-02 real CLI runs changelog/version validation before verify or assembly', async (t) => {
  const fixture = await makePipelineFixture(t);
  const changelog = path.join(fixture.dir, 'CHANGELOG.md');
  const original = await readFile(changelog, 'utf8');
  await writeFile(changelog, original.replace(`## [${packageVersion}]`, `## [${packageVersion} removed]`));
  const result = runPipeline(fixture, ['--tag', currentTag], { GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: currentTag });
  await assertBlocked(fixture, result, /Version check failed|CHANGELOG/);
  assert.deepEqual(await npmCalls(fixture), [], 'validation failure must happen before npm verify');
});

test('CI-02 real CLI rejects an empty current changelog section before verify or assembly', async (t) => {
  const fixture = await makePipelineFixture(t);
  const changelog = path.join(fixture.dir, 'CHANGELOG.md');
  const original = await readFile(changelog, 'utf8');
  const heading = `## [${packageVersion}]`;
  const headingAt = original.indexOf(heading);
  const nextHeadingAt = original.indexOf('\n## [', headingAt + heading.length);
  assert.ok(headingAt >= 0 && nextHeadingAt > headingAt);
  const bodyAt = headingAt + heading.length;
  await writeFile(changelog, `${original.slice(0, bodyAt)}\n${original.slice(nextHeadingAt)}`);
  const result = runPipeline(fixture, ['--tag', currentTag], { GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: currentTag });
  await assertBlocked(fixture, result, /empty changelog section/i);
  assert.deepEqual(await npmCalls(fixture), [], 'empty current notes must fail before npm verify');
});

test('CI-02 real CLI stops at every verify gate and never assembles assets', async (t) => {
  const fixture = await makePipelineFixture(t);
  for (let index = 0; index < VERIFY_STEPS.length; index += 1) {
    await writeFile(fixture.log, '');
    const step = VERIFY_STEPS[index];
    const result = runPipeline(fixture, ['--tag', currentTag], {
      GITHUB_REF_TYPE: 'tag',
      GITHUB_REF_NAME: currentTag,
      HERMES_PIPELINE_TEST_FAIL_ARGS: step.args.join(' '),
    });
    await assertBlocked(fixture, result, /VERIFY_FAILED: verify failed with status 23/);
    assert.deepEqual(await npmCalls(fixture), VERIFY_STEPS.slice(0, index + 1).map((entry) => entry.args), step.name);
  }
});

test('CI-02 real CLI executes the actual freshness check and blocks a stale bundle', async (t) => {
  const fixture = await makePipelineFixture(t);
  const standalone = path.join(fixture.dir, 'server/standalone.cjs');
  await writeFile(standalone, Buffer.concat([await readFile(standalone), Buffer.from('\n// intentional stale pipeline fixture\n')]));
  const result = runPipeline(fixture, ['--tag', currentTag], {
    GITHUB_REF_TYPE: 'tag',
    GITHUB_REF_NAME: currentTag,
    HERMES_PIPELINE_TEST_REAL_BUNDLE_CHECK: '1',
  });
  await assertBlocked(fixture, result, /standalone\.cjs is stale[\s\S]*VERIFY_FAILED/);
  assert.deepEqual(await npmCalls(fixture), [['run', 'check:bundle']]);
});

test('CI-02 real CLI keeps the optional untagged local path behind every gate', async (t) => {
  const fixture = await makePipelineFixture(t);
  const result = runPipeline(fixture, [], { HERMES_PIPELINE_TEST_FAIL_ARGS: 'run validate:manifest' });
  await assertBlocked(fixture, result, /VERIFY_FAILED/);
  assert.deepEqual(await npmCalls(fixture), [['run', 'check:bundle'], ['run', 'check'], ['run', 'validate:manifest']]);
});

test('CI-02 release workflow runs clean validation and the full pipeline once before upload', async () => {
  const workflow = await readFile(path.join(root, '.github/workflows/release.yml'), 'utf8');
  const command = 'node scripts/release-pipeline.mjs --tag "$GITHUB_REF_NAME"';
  assert.ok(workflow.includes(command), 'the tagged workflow must exercise release-pipeline --tag');
  assert.equal(workflow.includes('node scripts/build-release.mjs'), false, 'the workflow must not bypass verify by calling the assembler directly');
  assert.ok(workflow.includes('node scripts/release.mjs check --changelog --clean'), 'the tagged checkout must validate versions, changelog, and cleanliness');
  assert.equal(/^  verify:/m.test(workflow), false, 'verify and assembly must share one job so verification is not duplicated or bypassed');

  const buildStart = workflow.indexOf('\n  build:');
  const releaseStart = workflow.indexOf('\n  release:');
  assert.ok(buildStart >= 0 && releaseStart > buildStart);
  const build = workflow.slice(buildStart, releaseStart);
  const release = workflow.slice(releaseStart);
  assert.ok(build.includes('run: npm ci'));
  assert.ok(build.indexOf('run: npm ci') < build.indexOf(command));
  assert.ok(build.indexOf(command) < build.indexOf('actions/upload-artifact'), 'assets must be uploaded only after the full pipeline');
  assert.match(release, /needs: build/);
  assert.equal(workflow.split(command).length - 1, 1, 'the full pipeline must be invoked exactly once');
  assert.equal(workflow.includes('scripts/build-release.mjs'), false, 'no alternate direct-assembler bypass may remain');
  const createCommand = release.match(/gh release create[\s\S]*?--verify-tag/)?.[0] ?? '';
  assert.ok(createCommand, 'the release job must create the release');
  assert.doesNotMatch(createCommand, /dist\/\*\s+release-notes\.md/, 'notes are not an unchecksummed positional release asset');
  assert.match(createCommand, /--notes-file release-notes\.md/);
});
