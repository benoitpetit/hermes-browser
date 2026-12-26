import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const documentPaths = [
  'README.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'CODE_OF_CONDUCT.md',
  'docs/README.md',
  'docs/installation.md',
  'docs/releases.md',
  'docs/sec13-operation-matrix.md',
  'docs/migration-v3.md',
  'docs/troubleshooting.md',
  'docs/security-and-privacy.md',
  'skills/hermes-browser/SKILL.md',
  'skills/hermes-browser-setup/SKILL.md',
];

// DOC-01 gates inspect published user-facing artifacts only. They deliberately
// do not import source defaults, validated metadata, credentials, or user state.
const documents = new Map(await Promise.all(documentPaths.map(async (file) => [
  file,
  await readFile(path.join(root, file), 'utf8'),
])));

function document(file) {
  assert.ok(documents.has(file), `Unknown documentation artifact: ${file}`);
  return documents.get(file);
}

function lineStarting(file, prefix) {
  return document(file).split('\n').find((line) => line.startsWith(prefix));
}

test('DOC-01 private repository names become placeholders without losing private-release authentication guidance', () => {
  for (const [file, content] of documents) {
    assert.doesNotMatch(content, /benoitpetit/i, `${file} exposes a private repository name`);
  }
  for (const file of [
    'README.md',
    'SECURITY.md',
    'CODE_OF_CONDUCT.md',
    'docs/README.md',
    'docs/installation.md',
    'docs/releases.md',
  ]) {
    assert.match(document(file), /<owner>\/<repo>/, `${file} lacks the repository placeholder`);
  }
  const releases = document('docs/releases.md');
  assert.match(releases, /The repository is private\./);
  assert.match(releases, /authenticated/i);
  assert.match(releases, /gh release download <tag> --repo <owner>\/<repo>/);
  assert.match(releases, /direct URLs work only for public releases/i);
});

test('DOC-01 browser support is limited to stable Ubuntu/macOS CI and the named historical live run', () => {
  for (const file of ['README.md', 'docs/installation.md']) {
    const content = document(file);
    assert.match(content, /Chrome stable on Ubuntu\/macOS is the CI target\./, file);
    assert.match(content, /The manifest floor is 116; it is not evidence of support\./, file);
    assert.match(content, /Historical live evidence is limited to Chromium 159\.0\.8154\.112\./, file);
  }
  for (const [file, content] of documents) {
    assert.doesNotMatch(content, /Chrome\s+116\s*\+/i, `${file} claims Chrome 116+ support`);
    assert.doesNotMatch(content, /Chromium-based browsers[^.\n]*may work/i, `${file} claims unproven Chromium compatibility`);
    assert.doesNotMatch(content, /Chrome is the tested target/i, `${file} overstates tested browser coverage`);
    for (const match of content.matchAll(/\b(?:Chrome|Chromium)\s+\d+(?:\.\d+)*/gi)) {
      assert.equal(
        match[0].toLowerCase(),
        'chromium 159.0.8154.112',
        `${file} states unproven browser version evidence: ${match[0]}`,
      );
    }
  }
});

test('DOC-01 skill approval guidance marks full-trust and no-per-call claims historical and unverified', () => {
  for (const file of ['skills/hermes-browser/SKILL.md', 'skills/hermes-browser-setup/SKILL.md']) {
    const content = document(file);
    assert.doesNotMatch(content, /should not require per-call approval|with the `full` plugin it should not|Use `full` trust/i, file);
    assert.match(content, /historical/i, file);
    assert.match(content, /unverified/i, file);
    assert.match(content, /confirm\s*:\s*true/, file);
    assert.match(content, /approval policy/i, file);
  }
});

test('DOC-01 user-facing confirmation instructions use confirm:true rather than consent:true', () => {
  for (const [file, content] of documents) {
    assert.doesNotMatch(content, /consent\s*:\s*true|consent-gated/i, file);
  }
  assert.match(
    document('skills/hermes-browser/SKILL.md'),
    /`browser_extension`[^\n]*`confirm:true`/,
  );
});

test('DOC-01 artifacts use dynamic port 0 and contain no fixed debug or legacy test-port instructions', () => {
  for (const [file, content] of documents) {
    assert.doesNotMatch(content, /9222|8776|8786|--debug-port/i, file);
  }
  for (const file of [
    'CONTRIBUTING.md',
    'docs/troubleshooting.md',
    'skills/hermes-browser/SKILL.md',
    'skills/hermes-browser-setup/SKILL.md',
  ]) {
    assert.match(document(file), /port `0`|port 0/i, file);
  }
});

test('DOC-01 skill architecture names the MV3 service worker and launcher-owned authenticated pipe broker', () => {
  const skill = document('skills/hermes-browser/SKILL.md');
  assert.match(skill, /MV3 service worker/);
  assert.doesNotMatch(skill, /extension\/content script|through (?:the )?content script/i);
  assert.match(skill, /launcher-owned ephemeral authenticated pipe broker/i);
  const security = document('docs/security-and-privacy.md');
  assert.match(security, /MV3 service worker/);
  assert.match(security, /no content-script entry/);
});

test('DOC-01 clipboard guidance permits token copying only with explicit approval', () => {
  for (const [file, content] of documents) {
    for (const line of content.split('\n').filter((entry) => /clipboard/i.test(entry))) {
      assert.match(
        line,
        /explicit approval|opt-in|approved|approve copying|--show-token/i,
        `${file} has unqualified clipboard guidance: ${line}`,
      );
    }
  }
  assert.match(
    document('skills/hermes-browser-setup/SKILL.md'),
    /pairing token to the clipboard only after explicit approval/i,
  );
});

test('DOC-01 security guidance includes the sessions permission', () => {
  assert.match(
    document('docs/security-and-privacy.md'),
    /Manifest permissions[^\n]*`sessions`/,
  );
});

test('DOC-01 sandbox guidance requires the setuid helper and active proof, never a forced namespace disable', () => {
  for (const file of ['CONTRIBUTING.md', 'docs/troubleshooting.md']) {
    const content = document(file);
    assert.match(content, /setuid `chrome-sandbox`/i, file);
    assert.match(content, /active sandbox proof|proof that the sandbox is active/i, file);
    const flagLines = content.split('\n').filter((line) => line.includes('--disable-namespace-sandbox'));
    assert.ok(flagLines.length > 0, `${file} should state the namespace-sandbox prohibition`);
    for (const line of flagLines) {
      assert.match(line, /never forces|must not|do not/i, file);
      assert.doesNotMatch(line, /and forces/i, file);
    }
  }
});

test('DOC-01 npm test, check, and verify descriptions state their distinct gate scope and order', () => {
  const testGate = lineStarting('CONTRIBUTING.md', '- `npm test`');
  assert.ok(testGate, 'Missing npm test gate description');
  for (const fragment of [
    'bundle freshness before and after the build',
    '`server/standalone.cjs`',
    'worker bundles',
    'capability',
    'coverage',
    'tool-docs',
    'Markdown-link',
    'schema',
    'unit-test',
  ]) {
    assert.ok(testGate.includes(fragment), `npm test description lacks ${fragment}`);
  }

  const checkGate = lineStarting('CONTRIBUTING.md', '- `npm run check`');
  assert.ok(checkGate, 'Missing npm run check gate description');
  for (const fragment of [
    'syntax',
    'version-sync',
    'Markdown-link',
    'bundle',
    'capability',
    'does not run unit or live tests',
  ]) {
    assert.ok(checkGate.includes(fragment), `npm run check description lacks ${fragment}`);
  }

  const verifyGate = lineStarting('CONTRIBUTING.md', '- `npm run verify`');
  assert.ok(verifyGate, 'Missing npm run verify gate description');
  assert.match(verifyGate, /first failure/);
  const verifySteps = [
    'bundle freshness before any build',
    '`npm run check`',
    'manifest validation',
    '`npm audit --audit-level=high`',
    '`npm test`',
    'blocking headless live E2E',
  ];
  let previousIndex = -1;
  for (const step of verifySteps) {
    const index = verifyGate.indexOf(step);
    assert.ok(index > previousIndex, `npm run verify step is missing or out of order: ${step}`);
    previousIndex = index;
  }
  assert.doesNotMatch(document('CONTRIBUTING.md'), /`npm run verify` is the aggregate release gate\./);

  const releaseVerify = document('docs/releases.md').split('\n').find((line) =>
    line.includes('Ensure the intended release commit is green with `npm run verify`'));
  assert.ok(releaseVerify, 'Missing release verify description');
  for (const step of verifySteps) {
    assert.ok(releaseVerify.includes(step), `Release verify description lacks ${step}`);
  }
});

test('DOC-01 SEC-13 matrix points to the evidence ledger instead of stale hardcoded counts', () => {
  const matrix = document('docs/sec13-operation-matrix.md');
  assert.doesNotMatch(matrix, /\b\d+\s*\/\s*\d+\b/);
  assert.doesNotMatch(matrix, /\b\d+\s+PASS\b/i);
  assert.doesNotMatch(matrix, /\/tmp\//);
  assert.doesNotMatch(matrix, /current full unit\/static gates[^.\n]*green/i);
  assert.match(matrix, /\[Implementation status\]\(implementation-status\.md\)/);
  assert.match(matrix, /does not duplicate hardcoded counts/i);
});

test('DOC-01 v3 migration specifies native pipe transport and a proof-first authenticated broker', () => {
  const migration = document('docs/migration-v3.md');
  for (const pattern of [
    /remote-debugging-pipe/,
    /proof-first/,
    /launcher-owned/,
    /ephemeral/,
    /authenticated HTTP\/WebSocket broker/,
    /random per-launch credential/,
    /no native unauthenticated CDP TCP fallback/,
  ]) {
    assert.match(migration, pattern);
  }
});
