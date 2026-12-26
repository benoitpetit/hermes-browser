import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  assertReleaseVersionAllowed,
  validateReleaseMetadata,
} from '../scripts/release-metadata.mjs';

async function fixture(t, { metadata = true, heading = true } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-release-metadata-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  if (metadata) {
    await writeFile(path.join(root, 'release-metadata.json'), `${JSON.stringify({
      schema: 'hermes-browser-release-metadata/v1',
      intentionallySkippedVersions: {
        '0.2.13': 'Intentionally skipped and unpublished; no v0.2.13 tag, GitHub release, or identified commit exists. Adjacent published releases are 0.2.12 and 0.2.14.',
      },
    }, null, 2)}\n`);
  }
  await writeFile(path.join(root, 'CHANGELOG.md'), [
    '# Changelog',
    '',
    '## [Unreleased]',
    '',
    '## [0.2.15]',
    '',
    '- Current.',
    '',
    heading ? '## [0.2.13] — intentionally skipped' : '## [0.2.13]',
    '',
    '- Factual skip status only.',
    '',
  ].join('\n'));
  return root;
}

test('DOC-02 intentionally skipped version fails with a distinct structured error', async (t) => {
  const root = await fixture(t);
  assert.throws(
    () => assertReleaseVersionAllowed(root, '0.2.13'),
    (error) => {
      assert.equal(error.code, 'VERSION_INTENTIONALLY_SKIPPED');
      assert.match(error.message, /VERSION_INTENTIONALLY_SKIPPED/);
      assert.match(error.message, /intentionally skipped/i);
      assert.match(error.message, /0\.2\.13/);
      return true;
    },
  );
  assert.doesNotThrow(() => assertReleaseVersionAllowed(root, '0.2.15'));
});

test('DOC-02 skip status and release metadata must agree', async (t) => {
  assert.deepEqual(validateReleaseMetadata(await fixture(t)), []);
  const missingHeading = await fixture(t, { heading: false });
  assert.ok(validateReleaseMetadata(missingHeading).some((problem) => /0\.2\.13/.test(problem)));
  const missingMetadata = await fixture(t, { metadata: false });
  assert.ok(validateReleaseMetadata(missingMetadata).some((problem) => /0\.2\.13/.test(problem)));
  assert.throws(() => assertReleaseVersionAllowed(missingMetadata, '0.2.13'), /VERSION_INTENTIONALLY_SKIPPED/);
});

test('DOC-02 metadata validation rejects malformed skip entries', async (t) => {
  const root = await fixture(t);
  await writeFile(path.join(root, 'release-metadata.json'), '{"schema":"wrong","intentionallySkippedVersions":{"0.2.13":""}}\n');
  const problems = validateReleaseMetadata(root);
  assert.ok(problems.some((problem) => /schema/i.test(problem)));
  assert.ok(problems.some((problem) => /reason/i.test(problem)));
});
