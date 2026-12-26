import test from 'node:test';
import assert from 'node:assert/strict';

import {
  findChangelogSection,
  parseChangelog,
  promoteChangelog,
  validateChangelogOrder,
} from '../scripts/changelog.mjs';

const VERSIONED = `# Changelog

Intro.

## [0.2.15]

- Current.

## [Unreleased]

- Next fix.

## [0.2.14]

- Previous.

## [0.2.13] — intentionally skipped

- Intentionally skipped and unpublished; no historical notes.

## [0.2.12]

- Older.
`;

test('DOC-02 promoteChangelog moves Unreleased and the new release above every released version', () => {
  const promoted = promoteChangelog(VERSIONED, '0.2.16');
  const sections = parseChangelog(promoted);
  assert.deepEqual(sections.map((section) => section.version), [
    'Unreleased', '0.2.16', '0.2.15', '0.2.14', '0.2.13', '0.2.12',
  ]);
  assert.equal(sections[1].body, '- Next fix.');
  assert.equal(sections[0].body, '');
  assert.deepEqual(validateChangelogOrder(promoted), []);
  assert.equal((promoted.match(/## \[Unreleased\]/g) ?? []).length, 1);
});

test('DOC-02 changelog validation rejects misplaced Unreleased and non-newest-first versions', () => {
  assert.ok(validateChangelogOrder(VERSIONED).some((problem) => /Unreleased/i.test(problem)));
  const inverted = VERSIONED.replace('## [0.2.15]', '## [0.2.14]').replace('## [0.2.14]\n\n- Previous.', '## [0.2.15]\n\n- Previous.');
  assert.ok(validateChangelogOrder(inverted).length > 0);
});

test('DOC-02 section lookup distinguishes valid, missing, and empty sections', () => {
  assert.equal(findChangelogSection(VERSIONED, '0.2.15')?.body, '- Current.');
  assert.equal(findChangelogSection(VERSIONED, '9.9.9'), null);
  assert.equal(findChangelogSection(VERSIONED, 'Unreleased')?.body, '- Next fix.');
  const empty = findChangelogSection(promoteChangelog(VERSIONED, '0.2.16'), 'Unreleased');
  assert.equal(empty?.body, '');
  assert.equal(findChangelogSection(VERSIONED, '0.2.13')?.status, 'intentionally skipped');
});

test('DOC-02 validation rejects an empty current release section without rewriting historical requirements', () => {
  const valid = `# Changelog\n\n## [Unreleased]\n\n## [0.2.15]\n\n- Current.\n\n## [0.2.14]\n\n- Previous.\n`;
  assert.deepEqual(validateChangelogOrder(valid, { requireBodyFor: '0.2.15' }), []);
  const empty = valid.replace('- Current.', '');
  assert.ok(validateChangelogOrder(empty, { requireBodyFor: '0.2.15' }).some((problem) => /empty/i.test(problem) && /0\.2\.15/.test(problem)));
  assert.equal(validateChangelogOrder(empty).some((problem) => /empty/i.test(problem)), false, 'older empty sections remain historical data, not a new global rule');
});

test('DOC-02 promotion refuses an empty Unreleased body or duplicate target version', () => {
  assert.throws(() => promoteChangelog(VERSIONED.replace('- Next fix.', ''), '0.2.16'), /at least one changelog bullet/i);
  assert.throws(() => promoteChangelog(VERSIONED, '0.2.15'), /already exists/i);
});
