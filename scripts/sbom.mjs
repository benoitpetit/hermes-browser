import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';

export const SBOM_FILENAME = 'sbom.cyclonedx.json';
const INVENTORY_SCHEMA = 'hermes-browser-vendored-inventory/v1';
const SPDX_IDS = new Set([
  'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'BlueOak-1.0.0',
  'CC0-1.0', 'ISC', 'MIT', 'MPL-2.0', 'Unlicense',
]);

function fail(message) {
  throw new Error(`SBOM ${message}`);
}

function validText(value, label, { empty = false } = {}) {
  if (typeof value !== 'string' || (!empty && !value.trim()) || /[\0-\x1f\x7f]/.test(value)) {
    fail(`${label} is missing or invalid`);
  }
  return value;
}

function npmPurl(name, version) {
  validText(name, 'package name');
  validText(version, `package ${name} version`);
  if (!/^[A-Za-z0-9@_.-]+(?:\/[A-Za-z0-9_.-]+)?$/.test(name)) fail(`package name ${name} is invalid`);
  const encodedName = name.startsWith('@') ? `%40${name.slice(1)}` : name;
  return `pkg:npm/${encodedName}@${encodeURIComponent(version)}`;
}

function validRelativeFile(value) {
  validText(value, 'vendored file path');
  if (value.startsWith('/') || value.includes('\\') || path.posix.isAbsolute(value) || path.win32.isAbsolute(value)) {
    fail(`vendored file path ${value} must be relative`);
  }
  const parts = value.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..') || path.posix.normalize(value) !== value) {
    fail(`vendored file path ${value} contains traversal`);
  }
  return value;
}

function validateInventoryDocument(document) {
  if (!document || document.schema !== INVENTORY_SCHEMA || !Array.isArray(document.components)
    || document.components.length === 0) {
    fail(`inventory schema must be ${INVENTORY_SCHEMA} with at least one component`);
  }
  const components = document.components.map((component) => {
    const name = validText(component?.name, 'vendored component name');
    const version = validText(component?.version, `vendored component ${name} version`);
    const license = validText(component?.license, `vendored component ${name} license`);
    const origin = component?.origin;
    validText(origin?.repository, `vendored component ${name} origin repository`);
    validText(origin?.tag, `vendored component ${name} origin tag`);
    if (typeof origin?.commit !== 'string' || !/^[a-f0-9]{40}$/.test(origin.commit)) {
      fail(`vendored component ${name} origin commit is invalid`);
    }
    if (origin.npmTarball !== undefined) validText(origin.npmTarball, `vendored component ${name} npm tarball`);
    if (origin.npmIntegrity !== undefined) validText(origin.npmIntegrity, `vendored component ${name} npm integrity`);
    if (!Array.isArray(component.files) || component.files.length === 0) {
      fail(`vendored component ${name} has no files`);
    }
    const identities = new Set();
    const files = component.files.map((file) => {
      const filePath = validRelativeFile(file?.path);
      const identity = filePath.toLowerCase();
      if (identities.has(identity)) fail(`duplicate vendored file path ${filePath}`);
      identities.add(identity);
      if (typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)) {
        fail(`vendored file ${filePath} has an invalid SHA-256`);
      }
      return {
        path: filePath,
        sha256: file.sha256,
        role: validText(file.role, `vendored file ${filePath} role`),
        notice: validText(file.notice, `vendored file ${filePath} notice`),
      };
    }).sort((left, right) => left.path.localeCompare(right.path));
    return {
      name,
      version,
      type: component.type ?? 'library',
      purl: component.purl ?? npmPurl(name, version),
      license,
      origin: { ...origin },
      files,
      notices: Array.isArray(component.notices) ? [...component.notices].sort() : [],
      localModifications: validText(component.localModifications, `vendored component ${name} local modifications`),
      updatePath: validText(component.updatePath, `vendored component ${name} update path`),
    };
  }).sort((left, right) => left.name.localeCompare(right.name) || left.version.localeCompare(right.version));
  return { schema: INVENTORY_SCHEMA, components };
}

export async function loadVendoredInventory(root) {
  const inventoryPath = path.join(path.resolve(root), 'vendor/inventory.json');
  const inventoryStat = await lstat(inventoryPath);
  if (!inventoryStat.isFile() || inventoryStat.isSymbolicLink()) fail('vendor/inventory.json must be a regular file');
  let document;
  try {
    document = JSON.parse(await readFile(inventoryPath, 'utf8'));
  } catch (error) {
    fail(`vendor/inventory.json is unreadable or malformed: ${error.message}`);
  }
  const inventory = validateInventoryDocument(document);
  for (const component of inventory.components) {
    for (const file of component.files) {
      const absolute = path.resolve(root, ...file.path.split('/'));
      const relative = path.relative(path.resolve(root), absolute);
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) fail(`vendored file ${file.path} escapes the root`);
      const stats = await lstat(absolute);
      if (!stats.isFile() || stats.isSymbolicLink()) fail(`vendored file ${file.path} must be a regular non-symlink file`);
      const digest = createHash('sha256').update(await readFile(absolute)).digest('hex');
      if (digest !== file.sha256) fail(`vendored file ${file.path} SHA-256 mismatch`);
    }
  }
  return inventory;
}

function licenseEntries(value) {
  if (value === undefined || value === null) return [];
  const values = Array.isArray(value) ? value : [value];
  return values.map((entry) => {
    const identifier = typeof entry === 'string' ? entry : entry?.type ?? entry?.name ?? entry?.id;
    validText(identifier, 'package license');
    return SPDX_IDS.has(identifier) ? { license: { id: identifier } } : { license: { name: identifier } };
  });
}

function lockfileComponents(pkg, lockfile) {
  if (!lockfile || typeof lockfile.packages !== 'object' || Array.isArray(lockfile.packages)) {
    fail('lockfile packages metadata is required');
  }
  const components = [];
  for (const [lockPath, entry] of Object.entries(lockfile.packages)) {
    if (!lockPath) continue;
    const marker = 'node_modules/';
    const index = lockPath.lastIndexOf(marker);
    const derivedName = index >= 0 ? lockPath.slice(index + marker.length) : null;
    const name = entry?.name ?? derivedName;
    if (!name || (derivedName && entry?.name && entry.name !== derivedName)) {
      fail(`lockfile package ${lockPath} has an invalid name`);
    }
    const version = validText(entry?.version, `lockfile package ${lockPath} version`);
    const purl = npmPurl(name, version);
    components.push({
      type: 'library',
      'bom-ref': `lockfile:${lockPath}`,
      name,
      version,
      purl,
      licenses: licenseEntries(entry?.license),
      properties: [{ name: 'hermes:lockfile-path', value: lockPath }],
    });
  }
  return components;
}

function vendoredComponents(inventory) {
  return inventory.components.map((component) => {
    const properties = [
      { name: 'hermes:origin-repository', value: component.origin.repository },
      { name: 'hermes:origin-tag', value: component.origin.tag },
      { name: 'hermes:origin-commit', value: component.origin.commit },
      { name: 'hermes:local-modifications', value: component.localModifications },
      { name: 'hermes:update-path', value: component.updatePath },
    ];
    if (component.origin.npmTarball) properties.push({ name: 'hermes:origin-npm-tarball', value: component.origin.npmTarball });
    if (component.origin.npmIntegrity) properties.push({ name: 'hermes:origin-npm-integrity', value: component.origin.npmIntegrity });
    for (const file of component.files) {
      properties.push(
        { name: `hermes:file-sha256:${file.path}`, value: file.sha256 },
        { name: `hermes:file-role:${file.path}`, value: file.role },
        { name: `hermes:file-notice:${file.path}`, value: file.notice },
      );
    }
    return {
      type: component.type,
      'bom-ref': `vendored:${component.purl}`,
      name: component.name,
      version: component.version,
      purl: component.purl,
      licenses: licenseEntries(component.license),
      properties,
    };
  });
}

export function createCycloneDxSbom({ pkg, lockfile, inventory, releasedAt }) {
  const name = validText(pkg?.name, 'root package name');
  const version = validText(pkg?.version, 'root package version');
  if (typeof releasedAt !== 'string' || Number.isNaN(Date.parse(releasedAt))
    || new Date(releasedAt).toISOString() !== releasedAt) {
    fail('releasedAt must be an exact ISO timestamp');
  }
  const normalizedInventory = validateInventoryDocument(inventory);
  const rootPurl = npmPurl(name, version);
  const components = [
    ...lockfileComponents(pkg, lockfile),
    ...vendoredComponents(normalizedInventory),
  ].sort((left, right) => left.name.localeCompare(right.name)
    || left.version.localeCompare(right.version)
    || left['bom-ref'].localeCompare(right['bom-ref']));
  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    version: 1,
    metadata: {
      timestamp: releasedAt,
      component: {
        type: 'application',
        'bom-ref': rootPurl,
        name,
        version,
        purl: rootPurl,
      },
      properties: [{
        name: 'hermes:generator',
        value: 'scripts/sbom.mjs local deterministic generator; no SLSA provenance or signature claimed',
      }],
    },
    components,
  };
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]));
  }
  return value;
}

export function serializeCycloneDxSbom(document) {
  if (document?.bomFormat !== 'CycloneDX' || document?.specVersion !== '1.6' || !Array.isArray(document?.components)) {
    fail('document is not a CycloneDX 1.6 SBOM');
  }
  return Buffer.from(`${JSON.stringify(canonicalize(document), null, 2)}\n`, 'utf8');
}
