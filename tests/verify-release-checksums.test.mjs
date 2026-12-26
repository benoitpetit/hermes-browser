import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { verifyReleaseChecksumsDirectory } from '../scripts/verify-release-checksums.mjs';
import { validateReleaseManifest } from '../scripts/install-release.mjs';
import { SBOM_FILENAME } from '../scripts/sbom.mjs';
import { registerIsolation } from './test-isolation.mjs';
import { writeReleaseFixture } from './sec13-synthetic.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('CI-03 Node checksum verification accepts a valid release and rejects tampering', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-ci03-checksums-' });
  const releaseDir = path.join(iso.root, 'dist');
  const fixture = await writeReleaseFixture(releaseDir);
  const manifest = JSON.parse(fixture.manifestText);
  const valid = await verifyReleaseChecksumsDirectory(releaseDir);
  assert.equal(valid.ok, true);
  assert.equal(valid.assets, manifest.assets.length + 1);

  const asset = manifest.assets[0];
  await writeFile(path.join(releaseDir, asset.name), Buffer.from('tampered'));
  await assert.rejects(verifyReleaseChecksumsDirectory(releaseDir), /checksum mismatch|size mismatch/i);
});

test('CI-03 release workflow uses the portable Node verifier in both jobs', async () => {
  const workflow = await readFile(path.join(root, '.github/workflows/release.yml'), 'utf8');
  assert.equal(workflow.includes('sha256sum'), false);
  assert.equal(workflow.split('node scripts/verify-release-checksums.mjs dist').length - 1, 2);
});

test('CI-04 sbom manifest references require an exact matching asset while legacy manifests remain valid', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-ci04-sbom-manifest-' });
  const releaseDir = path.join(iso.root, 'dist');
  const fixture = await writeReleaseFixture(releaseDir);
  const manifest = JSON.parse(fixture.manifestText);
  const options = { repo: manifest.plugin.name };
  assert.doesNotThrow(() => validateReleaseManifest(manifest, options), 'the legacy fixture has no sbom field and remains compatible');
  assert.throws(() => validateReleaseManifest({ ...manifest, sbom: SBOM_FILENAME }, options), /kind sbom/);
  assert.throws(() => validateReleaseManifest({ ...manifest, sbom: 'other.json' }, options), /sbom\.cyclonedx\.json/);

  const url = manifest.assets[0].url.replace(/[^/]+$/, SBOM_FILENAME);
  const valid = {
    ...manifest,
    sbom: SBOM_FILENAME,
    assets: [...manifest.assets, {
      name: SBOM_FILENAME,
      kind: 'sbom',
      url,
      size: 0,
      sha256: '0'.repeat(64),
      artifactVersion: manifest.version,
    }],
  };
  assert.doesNotThrow(() => validateReleaseManifest(valid, options));
});
