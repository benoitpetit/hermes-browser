import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nodeVersionSatisfies, REA_NODE_ENGINES } from '../src/rea-execution-policy.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => readFile(path.join(root, relative), 'utf8');

function jobBlock(workflow, name) {
  const match = new RegExp(`^  ${name}:\\s*$`, 'm').exec(workflow);
  assert.ok(match, `missing workflow job ${name}`);
  const rest = workflow.slice(match.index + match[0].length);
  const next = rest.search(/^  [A-Za-z0-9_-]+:\s*$/m);
  return next === -1 ? rest : rest.slice(0, next);
}

function stepBlock(job, name) {
  const match = new RegExp(`^      - name: ${name}\\s*$`, 'm').exec(job);
  assert.ok(match, `missing step ${name}`);
  const rest = job.slice(match.index + match[0].length);
  const next = rest.search(/^      - name: /m);
  return next === -1 ? rest : rest.slice(0, next);
}

function matrixValues(block, key) {
  const match = new RegExp(`^\\s+${key}:\\s*\\[([^\\]]+)\\]`, 'm').exec(block);
  assert.ok(match, `missing matrix ${key}`);
  return match[1].split(',').map((value) => value.trim().replace(/^['"]|['"]$/g, ''));
}

function topLevelPermissions(workflow) {
  const match = /^permissions:\s*\n((?:[ \t]+[^\n]*\n?)+)/m.exec(workflow);
  assert.ok(match, 'missing top-level permissions block');
  return match[1];
}

function jobPermissions(job) {
  const match = /permissions:\s*\n((?:[ \t]+[^\n]*\n?)+)/.exec(job);
  return match ? match[1] : '';
}

function usesLines(workflow) {
  return workflow.split('\n').filter((line) => /^\s*uses:\s*actions\//.test(line));
}

// CI-04 round-7 ratified pins: exact commit SHAs with their version comments.
const PIN_CHECKOUT = 'actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0';
const PIN_SETUP_NODE = 'actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0';
const PIN_UPLOAD_ARTIFACT = 'actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4.6.2';
const PIN_DOWNLOAD_ARTIFACT = 'actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093 # v4.3.0';
const RATIFIED_PINS = [PIN_CHECKOUT, PIN_SETUP_NODE, PIN_UPLOAD_ARTIFACT, PIN_DOWNLOAD_ARTIFACT];

function assertPinnedLines(workflow, expectedCounts) {
  const lines = usesLines(workflow);
  const total = Object.values(expectedCounts).reduce((sum, count) => sum + count, 0);
  assert.equal(lines.length, total, `expected ${total} action uses lines, got: ${lines.join(' | ')}`);
  for (const line of lines) {
    assert.ok(
      RATIFIED_PINS.some((pin) => line.includes(pin)),
      `action use is not one of the ratified SHA pins: ${line}`,
    );
    assert.match(line, /uses: actions\/[a-z-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+\s*$/, line);
  }
  for (const [pin, count] of Object.entries(expectedCounts)) {
    assert.equal(lines.filter((line) => line.includes(pin)).length, count, `pin count for ${pin}`);
  }
  assert.doesNotMatch(workflow, /uses:\s*actions\/[a-z-]+@v\d/, 'floating version tags are not allowed');
}

test('CI-03 workflow never disables the Chrome namespace sandbox outside the scoped live CI workaround', async () => {
  const workflow = await read('.github/workflows/test.yml');
  const live = jobBlock(workflow, 'live');
  const core = jobBlock(workflow, 'core');
  assert.equal(workflow.includes('--disable-namespace-sandbox'), false);
  assert.equal(core.includes('--no-sandbox'), false);
  assert.equal(workflow.replace(live, '').includes('--no-sandbox'), false);
  // The live job may use no-sandbox only through the explicit CI wrapper and
  // the documented bypass; Core jobs and CHROME_EXTRA_ARGS stay untouched.
  assert.match(live, /HERMES_LIVE_CI_NO_SANDBOX/);
  assert.match(live, /--no-sandbox/);
});

test('CI-03 workflow keeps the reviewed sandbox proof and setuid helper documented', async () => {
  const workflow = await read('.github/workflows/test.yml');
  const helper = [
    await read('scripts/chrome-sandbox.mjs'),
    await read('scripts/ci-chrome.mjs'),
    await read('tests/chrome-sandbox.test.mjs'),
    await read('CONTRIBUTING.md'),
    await read('docs/troubleshooting.md'),
  ].join('\n');
  assert.match(helper, /chrome-sandbox/);
  assert.match(helper, /setuid `chrome-sandbox`/i);
  assert.match(helper, /active sandbox proof|proof that the sandbox is active/i);
  assert.equal(workflow.includes('--disable-namespace-sandbox'), false);
});

test('CI-03 generated CJS artifacts always check out with LF bytes', async () => {
  const attributes = await read('.gitattributes');
  assert.match(attributes, /^\*\.cjs text eol=lf$/m);
});

test('CI-04 core matrix is Ubuntu/macOS only with Node 20/22/24/26 and no Windows boundary step', async () => {
  const workflow = await read('.github/workflows/test.yml');
  const core = jobBlock(workflow, 'core');
  assert.deepEqual(matrixValues(core, 'os'), ['ubuntu-latest', 'macos-latest']);
  assert.deepEqual(matrixValues(core, 'node'), ['20', '22', '24', '26']);
  assert.match(core, /fail-fast:\s*false/);
  assert.match(core, /runs-on:\s*\$\{\{ matrix\.os \}\}/);
  assert.match(core, /node-version:\s*\$\{\{ matrix\.node \}\}/);
  assert.match(core, /run:\s*npm test/);
  // Round-7 decision: Windows is removed from the CORE matrix only; the old
  // support-boundary step is gone and no skip/continue-on-error may replace it.
  assert.doesNotMatch(core, /windows-latest/i);
  assert.doesNotMatch(core, /runner\.os == 'Windows'/);
  assert.doesNotMatch(core, /SUPPORT_BOUNDARY/);
  assert.doesNotMatch(core, /continue-on-error/);
});

test('CI-04 windows-latest survives only inside the REA job matrix', async () => {
  const workflow = await read('.github/workflows/test.yml');
  const rea = jobBlock(workflow, 'rea');
  assert.match(rea, /windows-latest/);
  assert.doesNotMatch(workflow.replace(rea, ''), /windows-latest/);
});

test('CI-03 live matrix is Chromium on Ubuntu/macOS only with active proof', async () => {
  const workflow = await read('.github/workflows/test.yml');
  const live = jobBlock(workflow, 'live');
  assert.deepEqual(matrixValues(live, 'os'), ['ubuntu-latest', 'macos-latest']);
  assert.deepEqual(matrixValues(live, 'node'), ['22', '24', '26']);
  assert.match(live, /fail-fast:\s*false/);
  assert.match(live, /if:\s*runner\.os == 'Linux'/);
  assert.match(live, /Point to Chromium/);
  assert.match(live, /\/usr\/bin\/chromium/);
  assert.match(live, /Playwright|playwright/);
  assert.match(live, /CHROME_CANDIDATES/);
  assert.doesNotMatch(live, /brew install --formula chromium/);
  assert.doesNotMatch(live, /node scripts\/ci-chrome\.mjs/);
  assert.match(live, /HERMES_LIVE_CI_NO_SANDBOX/);
  assert.match(live, /run:\s*npm run test:live:headless/);
});

test('CI-03 REA matrix uses three OS and only versions satisfying the pinned engine range', async () => {
  const workflow = await read('.github/workflows/test.yml');
  const rea = jobBlock(workflow, 'rea');
  const versions = matrixValues(rea, 'node');
  assert.deepEqual(matrixValues(rea, 'os'), ['ubuntu-latest', 'windows-latest', 'macos-latest']);
  assert.deepEqual(versions, ['22.23.4', '24.22.1', '26.12.1']);
  assert.equal(REA_NODE_ENGINES, '^22.23.4 || ^24.22.1 || >=26.12.1');
  for (const version of versions) assert.equal(nodeVersionSatisfies(version, REA_NODE_ENGINES), true, version);
  assert.equal(versions.some((version) => nodeVersionSatisfies(version) === false), false);
  assert.match(rea, /fail-fast:\s*false/);
  assert.match(rea, /run:\s*npm run test:rea/);
});

test('CI-03 local REA matrix command executes behavioral and offline distribution suites', async () => {
  const pkg = JSON.parse(await read('package.json'));
  for (const file of [
    'tests/rea-execution-policy.test.mjs',
    'tests/rea-distribution-apply.test.mjs',
    'tests/capture-rea-run.test.mjs',
    'tests/capture-rea-report.test.mjs',
  ]) {
    assert.ok(pkg.scripts['test:rea']?.includes(file), `test:rea must include ${file}`);
  }
});

test('CI-04 test workflow pins every action use to the ratified SHA and version comment', async () => {
  const workflow = await read('.github/workflows/test.yml');
  assertPinnedLines(workflow, {
    [PIN_CHECKOUT]: 3, // core, live, rea
    [PIN_SETUP_NODE]: 3, // core, live, rea
    [PIN_UPLOAD_ARTIFACT]: 1, // live failure captures
    [PIN_DOWNLOAD_ARTIFACT]: 0,
  });
});

test('CI-04 release workflow pins every action use to the ratified SHA and version comment', async () => {
  const workflow = await read('.github/workflows/release.yml');
  assertPinnedLines(workflow, {
    [PIN_CHECKOUT]: 2, // build, release
    [PIN_SETUP_NODE]: 2, // build, release
    [PIN_UPLOAD_ARTIFACT]: 1, // build assets
    [PIN_DOWNLOAD_ARTIFACT]: 1, // release assets
  });
});

test('CI-04 test workflow grants only contents:read and no job escalates', async () => {
  const workflow = await read('.github/workflows/test.yml');
  const permissions = topLevelPermissions(workflow);
  assert.match(permissions, /contents:\s*read/);
  assert.doesNotMatch(permissions, /write/);
  assert.doesNotMatch(workflow, /contents:\s*write/);
  for (const job of ['core', 'live', 'rea']) {
    assert.doesNotMatch(jobPermissions(jobBlock(workflow, job)), /write/, `${job} must not escalate`);
  }
});

test('CI-04 release workflow is read-only at top level and only the release job writes', async () => {
  const workflow = await read('.github/workflows/release.yml');
  const top = topLevelPermissions(workflow);
  assert.match(top, /contents:\s*read/);
  assert.doesNotMatch(top, /write/);
  const build = jobBlock(workflow, 'build');
  assert.doesNotMatch(build, /permissions:/, 'build inherits the read-only top-level grant');
  assert.doesNotMatch(build, /contents:\s*write/);
  const release = jobBlock(workflow, 'release');
  assert.match(jobPermissions(release), /contents:\s*write/);
});

test('CI-04 same-run artifact download needs no actions:read and the workflow documents why', async () => {
  const workflow = await read('.github/workflows/release.yml');
  assert.doesNotMatch(topLevelPermissions(workflow), /actions:/);
  const release = jobBlock(workflow, 'release');
  assert.doesNotMatch(jobPermissions(release), /actions:/);
  // actions/download-artifact only needs actions:read for cross-run downloads
  // (run-id/github-token). This step downloads from the same run via the
  // runtime token, so the grant is intentionally withheld.
  const download = stepBlock(release, 'Download release assets');
  assert.match(download, /actions\/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093 # v4\.3\.0/);
  assert.doesNotMatch(download, /run-id:/);
  assert.doesNotMatch(download, /github-token:/);
  const comments = workflow.split('\n').filter((line) => line.trimStart().startsWith('#')).join('\n');
  assert.match(comments, /actions:read/);
  assert.match(comments, /runtime token/i);
});

test('CI-04 Dependabot v2 covers npm and github-actions weekly with no auto-merge', async () => {
  const dependabot = await read('.github/dependabot.yml');
  assert.match(dependabot, /^version:\s*2\s*$/m);
  const ecosystems = [...dependabot.matchAll(/package-ecosystem:\s*([a-z-]+)/g)].map((match) => match[1]);
  assert.deepEqual(ecosystems.sort(), ['github-actions', 'npm']);
  const intervals = [...dependabot.matchAll(/interval:\s*([a-z]+)/g)].map((match) => match[1]);
  assert.deepEqual(intervals, ['weekly', 'weekly']);
  assert.equal([...dependabot.matchAll(/directory:\s*["']?\/["']?\s*$/gm)].length, 2);
  // No auto-merge may be configured; comments documenting that fact are fine.
  const config = dependabot.split('\n').filter((line) => !line.trimStart().startsWith('#')).join('\n');
  assert.doesNotMatch(config, /auto-?merge/i);
});
