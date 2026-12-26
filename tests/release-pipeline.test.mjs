import test from 'node:test';
import assert from 'node:assert/strict';

import { runReleasePipeline, selectReleaseTag } from '../scripts/release-pipeline.mjs';

const silent = { log() {}, error() {} };

function harness(overrides = {}) {
  const calls = [];
  return {
    calls,
    options: {
      packageVersion: '0.2.15',
      intentionallySkippedVersions: { '0.2.13': 'synthetic skipped fixture' },
      logger: silent,
      verifyImpl: async () => { calls.push('verify'); },
      assembleImpl: async (version) => { calls.push(`assemble:${version}`); },
      ...overrides,
    },
  };
}

test('CI-02 release tag policy distinguishes missing, mismatched, and skipped tags', () => {
  assert.throws(() => selectReleaseTag({ tag: null, tagRequired: true, packageVersion: '0.2.15', intentionallySkippedVersions: {} }), (error) => error.code === 'TAG_REQUIRED');
  assert.throws(() => selectReleaseTag({ tag: 'v0.2.14', tagRequired: true, packageVersion: '0.2.15', intentionallySkippedVersions: {} }), (error) => error.code === 'TAG_VERSION_MISMATCH');
  assert.throws(() => selectReleaseTag({ tag: 'v0.2.13', tagRequired: true, packageVersion: '0.2.13', intentionallySkippedVersions: { '0.2.13': 'skip' } }), (error) => error.code === 'VERSION_INTENTIONALLY_SKIPPED');
  assert.throws(() => selectReleaseTag({ tag: 'v0.2.13', tagRequired: true, packageVersion: '0.2.15', intentionallySkippedVersions: { '0.2.13': 'skip' } }), (error) => error.code === 'VERSION_INTENTIONALLY_SKIPPED', 'the dedicated skip error must win even when the current package is newer');
  assert.deepEqual(selectReleaseTag({ tag: 'v0.2.15', tagRequired: true, packageVersion: '0.2.15', intentionallySkippedVersions: {} }), { tag: 'v0.2.15', version: '0.2.15' });
  assert.deepEqual(selectReleaseTag({ tag: null, tagRequired: false, packageVersion: '0.2.15', intentionallySkippedVersions: {} }), { tag: null, version: '0.2.15' });
});

test('CI-02 tag failures happen before verify or asset assembly', async () => {
  for (const [tag, code] of [[null, 'TAG_REQUIRED'], ['v0.2.14', 'TAG_VERSION_MISMATCH'], ['v0.2.13', 'VERSION_INTENTIONALLY_SKIPPED']]) {
    const { calls, options } = harness({ tag, tagRequired: true, packageVersion: tag === 'v0.2.13' ? '0.2.13' : '0.2.15' });
    await assert.rejects(runReleasePipeline(options), (error) => error.code === code);
    assert.deepEqual(calls, []);
  }
});

test('CI-02 any verify failure prevents release asset creation', async () => {
  const { calls, options } = harness({
    tag: 'v0.2.15',
    tagRequired: true,
    verifyImpl: async () => {
      calls.push('verify');
      throw new Error('synthetic blocking gate failure');
    },
  });
  await assert.rejects(runReleasePipeline(options), /synthetic blocking gate failure/);
  assert.deepEqual(calls, ['verify']);
});

test('CI-02 a nonzero verify result prevents assembly even without an exception', async () => {
  const { calls, options } = harness({
    tag: 'v0.2.15',
    tagRequired: true,
    verifyImpl: async () => {
      calls.push('verify');
      return 17;
    },
  });
  await assert.rejects(runReleasePipeline(options), (error) => error.code === 'VERIFY_FAILED' && /17/.test(error.message));
  assert.deepEqual(calls, ['verify']);
});

test('CI-02 matching tagged and optional untagged paths assemble only after verify', async () => {
  const tagged = harness({ tag: 'v0.2.15', tagRequired: true });
  await runReleasePipeline(tagged.options);
  assert.deepEqual(tagged.calls, ['verify', 'assemble:v0.2.15']);

  const untagged = harness({ tag: null, tagRequired: false });
  await runReleasePipeline(untagged.options);
  assert.deepEqual(untagged.calls, ['verify', 'assemble:0.2.15']);
});
