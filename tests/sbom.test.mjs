import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SBOM_FILENAME,
  createCycloneDxSbom,
  loadVendoredInventory,
  serializeCycloneDxSbom,
} from '../scripts/sbom.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const releasedAt = '2026-01-02T03:04:05.000Z';

async function realInputs() {
  return {
    pkg: JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')),
    lockfile: JSON.parse(await readFile(path.join(root, 'package-lock.json'), 'utf8')),
    inventory: await loadVendoredInventory(root),
  };
}

test('CI-04 CycloneDX SBOM is deterministic and includes npm, scoped, and vendored components', async () => {
  const { pkg, lockfile, inventory } = await realInputs();
  const first = createCycloneDxSbom({ pkg, lockfile, inventory, releasedAt });
  const second = createCycloneDxSbom({ pkg, lockfile, inventory, releasedAt });
  assert.equal(first.bomFormat, 'CycloneDX');
  assert.equal(first.specVersion, '1.6');
  assert.equal(first.metadata.timestamp, releasedAt);
  assert.equal(first.metadata.component.name, pkg.name);
  assert.equal(first.metadata.component.version, pkg.version);
  const sdk = first.components.find((component) => component.name === '@modelcontextprotocol/sdk');
  assert.equal(sdk.version, '1.32.2');
  assert.equal(sdk.purl, 'pkg:npm/%40modelcontextprotocol/sdk@1.32.2');
  const rea = first.components.find((component) => component.name === 'rea-agents');
  assert.equal(rea.version, '7.2.0');
  const axe = first.components.find((component) => component.name === 'axe-core');
  assert.equal(axe.version, '4.14.1');
  assert.deepEqual(axe.licenses, [{ license: { id: 'MPL-2.0' } }]);
  const properties = Object.fromEntries(axe.properties.map((property) => [property.name, property.value]));
  assert.equal(properties['hermes:origin-tag'], 'v4.14.1');
  assert.equal(properties['hermes:origin-commit'], 'c3f48c6357ceafa6677492091adbf89a72cad527');
  assert.match(properties['hermes:local-modifications'], /none|byte-identical/i);
  assert.match(properties['hermes:update-path'], /review|compare/i);
  assert.equal(SBOM_FILENAME, 'sbom.cyclonedx.json');

  const serialized = serializeCycloneDxSbom(first);
  assert.equal(serialized.equals(serializeCycloneDxSbom(second)), true);
  const reversedLockfile = { ...lockfile, packages: Object.fromEntries(Object.entries(lockfile.packages).reverse()) };
  const reversedInventory = { ...inventory, components: [...inventory.components].reverse() };
  const reordered = createCycloneDxSbom({ pkg, lockfile: reversedLockfile, inventory: reversedInventory, releasedAt });
  assert.equal(serialized.equals(serializeCycloneDxSbom(reordered)), true, 'input object order must not change SBOM bytes');
  assert.equal(serialized.at(-1), 0x0a);
});

test('CI-04 vendored inventory verification refuses tampering and unsafe paths', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'hermes-sbom-tamper-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(path.join(directory, 'vendor'), { recursive: true });
  const good = Buffer.from('synthetic-vendored-bytes\n');
  const digest = createHash('sha256').update(good).digest('hex');
  const document = {
    schema: 'hermes-browser-vendored-inventory/v1',
    components: [{
      name: 'synthetic-vendor',
      version: '1.0.0',
      license: 'MPL-2.0',
      origin: { repository: 'https://example.invalid/repository', tag: 'v1.0.0', commit: 'a'.repeat(40) },
      files: [{ path: 'vendor/input.txt', sha256: digest, role: 'source', notice: 'synthetic notice' }],
      localModifications: 'none',
      updatePath: 'review and compare the official artifact',
    }],
  };
  const inventoryPath = path.join(directory, 'vendor/inventory.json');
  await writeFile(inventoryPath, JSON.stringify(document));
  await writeFile(path.join(directory, 'vendor/input.txt'), good);
  const loaded = await loadVendoredInventory(directory);
  assert.equal(loaded.components[0].name, 'synthetic-vendor');
  await writeFile(path.join(directory, 'vendor/input.txt'), 'tampered\n');
  await assert.rejects(loadVendoredInventory(directory), /sha256|hash|mismatch/i);

  document.components[0].files[0].path = '../outside.txt';
  await writeFile(inventoryPath, JSON.stringify(document));
  await assert.rejects(loadVendoredInventory(directory), /path|traversal|absolute/i);
});

test('CI-04 SBOM creation refuses invalid timestamps and incomplete package metadata', async () => {
  const { pkg, lockfile, inventory } = await realInputs();
  assert.throws(() => createCycloneDxSbom({ pkg, lockfile, inventory, releasedAt: 'not-a-date' }), /releasedAt|timestamp|ISO/i);
  const incomplete = {
    ...lockfile,
    packages: { ...lockfile.packages, 'node_modules/incomplete': { version: '' } },
  };
  assert.throws(() => createCycloneDxSbom({ pkg, lockfile: incomplete, inventory, releasedAt }), /name|version|package/i);
});
