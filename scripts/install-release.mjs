import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { assertNoSymbolicLinkComponents, isPathWithin, pathsEqual } from './path-identity.mjs';
import { toolExecFileSync, toolSpawnSync } from './tool-executable.mjs';
import { crc32, validateArchiveEntryName } from './zip.mjs';
export { validateArchiveEntryName } from './zip.mjs';

import { ARTIFACT_FAMILY, ARTIFACT_VERSION } from '../src/artifact-version.mjs';
import {
  REA_INSTALL_ARGS,
  REA_PACKAGE_INTEGRITY,
  REA_PACKAGE_NAME,
  REA_PACKAGE_VERSION,
  assertReaDependencyIdentity,
} from '../src/rea-execution-policy.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
const MAX_ENTRY_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_ENTRY_BYTES = 128 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 4096;
const MAX_ASSET_BYTES = 256 * 1024 * 1024;

const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const within = (parent, candidate) => isPathWithin(parent, candidate);

/** Run only the reviewed locked install; no string command or shell is accepted. */
export function runLockedDependencyInstall(pluginRoot, { spawn = spawnSync, platform = process.platform, env = process.env } = {}) {
  if (typeof pluginRoot !== 'string' || !path.isAbsolute(pluginRoot)) {
    throw new TypeError('locked dependency installation requires an absolute plugin root');
  }
  if (typeof spawn !== 'function') throw new TypeError('locked dependency installation requires a spawn function');
  const args = [...REA_INSTALL_ARGS];
  const result = toolSpawnSync('npm', args, {
    spawnImpl: spawn,
    platform,
    env,
    cwd: pluginRoot,
    stdio: 'inherit',
  });
  if (result?.error) throw result.error;
  if (result?.status !== 0) {
    const status = result?.signal ? `signal ${result.signal}` : `exit ${String(result?.status)}`;
    throw new Error(`locked dependency installation failed (${status}); rerun the reviewed installer or use --skip-dependencies for a core-only install`);
  }
  return result;
}

export function assertSafeAssetName(value, label = 'asset') {
  if (typeof value !== 'string' || !SAFE_NAME.test(value) || value === '.' || value === '..'
    || value.includes('/') || value.includes('\\') || value.includes('\0')
    || path.basename(value) !== value || path.isAbsolute(value) || path.win32.isAbsolute(value)) {
    throw new Error(`${label} name must be one safe relative path segment: ${String(value)}`);
  }
  return value;
}

function assertVersion(value, label = 'release version') {
  if (typeof value !== 'string' || !SEMVER.test(value)) throw new Error(`invalid ${label}: ${String(value)}`);
  return value;
}

function assertRepo(value) {
  if (typeof value !== 'string') throw new Error('invalid repository identity');
  const parts = value.split('/');
  if (parts.length !== 2 || parts.some((part) => !SAFE_NAME.test(part) || part === '.' || part === '..')) {
    throw new Error(`invalid repository identity: ${String(value)}`);
  }
  return value;
}

export function releaseAssetUrl(repo, requestedTag, name) {
  assertRepo(repo);
  assertSafeAssetName(name);
  if (requestedTag === 'latest') return `https://github.com/${repo}/releases/latest/download/${encodeURIComponent(name)}`;
  assertVersion(String(requestedTag).replace(/^v/, ''), 'release tag');
  if (!/^v/.test(requestedTag)) throw new Error(`invalid release tag: ${requestedTag}`);
  return `https://github.com/${repo}/releases/download/${encodeURIComponent(requestedTag)}/${encodeURIComponent(name)}`;
}

export function releaseManifestUrl(repo, requestedTag) {
  return releaseAssetUrl(repo, requestedTag, 'release.json');
}

function taggedManifestAssetUrl(repo, tag, name) {
  return releaseAssetUrl(repo, tag, name);
}

function validateAssetUrl(asset, manifest, repo, requestedTag, remote) {
  if (asset.url === undefined && !remote) return;
  if (typeof asset.url !== 'string') throw new Error(`asset ${asset.name} carries no valid download URL`);
  const tagged = taggedManifestAssetUrl(repo, manifest.tag, asset.name);
  const allowed = new Set([tagged]);
  if (requestedTag === 'latest') allowed.add(releaseAssetUrl(repo, 'latest', asset.name));
  if (requestedTag !== 'latest' && requestedTag !== manifest.tag) throw new Error(`release manifest tag ${manifest.tag} does not match ${requestedTag}`);
  if (!allowed.has(asset.url)) throw new Error(`asset ${asset.name} URL does not match the reviewed repository/release/asset identity`);
  const parsed = new URL(asset.url);
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com' || parsed.username || parsed.password
    || parsed.search || parsed.hash || parsed.origin !== 'https://github.com') {
    throw new Error(`asset ${asset.name} URL origin is not allowed`);
  }
}

// P7 artifact identity: NEW manifests (either top-level identity field) are
// strict. LEGACY manifests with neither field retain the historical warning +
// checksum-verified path. This function intentionally preserves that distinction.
export function validateArtifactIdentity(manifest) {
  const hasArtifactIdentity = manifest.artifactFamily !== undefined || manifest.artifactVersion !== undefined;
  if (!hasArtifactIdentity) return { legacy: true };
  if (manifest.artifactFamily !== ARTIFACT_FAMILY) {
    throw new Error(`release manifest artifactFamily ${manifest.artifactFamily} does not match expected ${ARTIFACT_FAMILY}; refusing a version-skewed artifact set`);
  }
  if (manifest.artifactVersion !== manifest.version) {
    throw new Error(`release manifest artifactVersion ${manifest.artifactVersion} does not match manifest version ${manifest.version}; refusing a version-skewed artifact set`);
  }
  for (const asset of manifest.assets) {
    const isRuntimeArtifact = asset.kind === 'standalone' || asset.kind === 'standalone-worker';
    if (asset.artifactVersion === undefined) {
      if (isRuntimeArtifact) {
        throw new Error(`asset ${asset.name} (${asset.kind}) carries no artifactVersion metadata for release ${manifest.version}; refusing a version-skewed artifact set`);
      }
      continue;
    }
    if (asset.artifactVersion !== manifest.version) {
      throw new Error(`asset ${asset.name} (${asset.kind}) artifactVersion ${asset.artifactVersion} does not match release ${manifest.version}; refusing a version-skewed artifact set`);
    }
  }
  return { legacy: false };
}

// Dependency metadata is additive. Its absence remains compatible with legacy
// manifests; when present, every security-relevant field must match the fixed
// installer policy rather than supplying a command for the installer to run.
export function validateDependencyMetadata(manifest) {
  if (manifest.dependencies === undefined) return { legacy: true };
  const dependencies = manifest.dependencies;
  if (!isRecord(dependencies) || dependencies.packageManager !== 'npm' || dependencies.shell !== false) {
    throw new Error('release dependency metadata must specify npm with shell:false');
  }
  if (!Array.isArray(dependencies.installArgs)
    || dependencies.installArgs.length !== REA_INSTALL_ARGS.length
    || dependencies.installArgs.some((arg, index) => arg !== REA_INSTALL_ARGS[index])) {
    throw new Error(`release dependency installArgs must exactly match npm ${REA_INSTALL_ARGS.join(' ')}`);
  }
  const rea = dependencies.packages?.[REA_PACKAGE_NAME];
  if (!isRecord(rea) || rea.version !== REA_PACKAGE_VERSION || rea.integrity !== REA_PACKAGE_INTEGRITY) {
    throw new Error(`release dependency metadata must pin exact ${REA_PACKAGE_NAME}@${REA_PACKAGE_VERSION} and its reviewed integrity`);
  }
  return { legacy: false };
}

export function validateReleaseManifest(manifest, {
  repo = 'benoitpetit/hermes-browser',
  requestedVersion = undefined,
  requestedTag = 'latest',
  remote = false,
} = {}) {
  assertRepo(repo);
  if (!isRecord(manifest)) throw new Error('release manifest must be an object');
  if (manifest.schema !== 'hermes-browser-release/v1') throw new Error('unsupported release manifest schema');
  assertVersion(manifest.version);
  if (requestedVersion !== undefined) {
    assertVersion(requestedVersion, 'requested version');
    if (manifest.version !== requestedVersion) throw new Error(`release ${manifest.version} does not match requested ${requestedVersion}`);
  }
  if (requestedTag !== 'latest') {
    if (typeof requestedTag !== 'string' || !/^v/.test(requestedTag)) throw new Error(`invalid requested tag: ${requestedTag}`);
    assertVersion(requestedTag.slice(1), 'requested tag');
  }
  if (manifest.tag !== `v${manifest.version}`) throw new Error(`release manifest tag ${manifest.tag} does not match version ${manifest.version}`);
  if (requestedTag !== 'latest' && manifest.tag !== requestedTag) throw new Error(`release manifest tag ${manifest.tag} does not match ${requestedTag}`);
  if (typeof manifest.commit !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(manifest.commit)) {
    throw new Error('release manifest commit must be a full lowercase git object id');
  }
  if (!isRecord(manifest.plugin) || manifest.plugin.name !== repo || manifest.plugin.ref !== manifest.commit) {
    throw new Error('release plugin name/ref does not match the reviewed repository and commit');
  }
  if (manifest.manifest !== undefined && manifest.manifest !== 'release.json') throw new Error('release manifest path must be release.json');
  assertSafeAssetName(manifest.checksums, 'checksums');
  if (manifest.checksums === 'release.json') throw new Error('checksums path collides with release.json');
  if (!Array.isArray(manifest.assets) || manifest.assets.length === 0) throw new Error('release manifest assets must be a non-empty array');

  const names = new Set();
  const kinds = new Set();
  for (const asset of manifest.assets) {
    if (!isRecord(asset)) throw new Error('release asset must be an object');
    assertSafeAssetName(asset.name);
    if (names.has(asset.name)) throw new Error(`duplicate release asset name: ${asset.name}`);
    if (asset.name === 'release.json' || asset.name === manifest.checksums) throw new Error(`release asset path collides with metadata: ${asset.name}`);
    names.add(asset.name);
    if (typeof asset.kind !== 'string' || !/^[a-z][a-z0-9-]{0,49}$/.test(asset.kind)) throw new Error(`asset ${asset.name} has an invalid kind`);
    if (kinds.has(asset.kind) && ['extension', 'skills', 'standalone'].includes(asset.kind)) throw new Error(`duplicate ${asset.kind} asset`);
    kinds.add(asset.kind);
    if (asset.kind === 'extension' && asset.name !== `hermes-browser-extension-${manifest.version}.zip`) {
      throw new Error(`extension asset name ${asset.name} does not match release ${manifest.version}`);
    }
    if (asset.kind === 'skills' && asset.name !== `hermes-browser-skills-${manifest.version}.zip`) {
      throw new Error(`skills asset name ${asset.name} does not match release ${manifest.version}`);
    }
    if (asset.kind === 'standalone' && asset.name !== `hermes-browser-standalone-${manifest.version}.cjs`) {
      throw new Error(`standalone asset name ${asset.name} does not match release ${manifest.version}`);
    }
    if (asset.size !== undefined && (!Number.isSafeInteger(asset.size) || asset.size < 0 || asset.size > MAX_ASSET_BYTES)) {
      throw new Error(`asset ${asset.name} has an invalid size`);
    }
    if (asset.sha256 !== undefined && (typeof asset.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(asset.sha256))) {
      throw new Error(`asset ${asset.name} has an invalid sha256 identity`);
    }
    validateAssetUrl(asset, manifest, repo, requestedTag, remote);
  }
  if (manifest.sbom !== undefined) {
    if (manifest.sbom !== 'sbom.cyclonedx.json') throw new Error('release manifest sbom must be sbom.cyclonedx.json');
    const sbom = manifest.assets.find((asset) => asset.name === manifest.sbom);
    if (!sbom || sbom.kind !== 'sbom') throw new Error('release manifest sbom must reference an asset with kind sbom');
  }
  if (!kinds.has('extension')) throw new Error('release manifest carries no extension asset');
  if (!isRecord(manifest.extension)) throw new Error('release manifest extension must be an object');
  assertSafeAssetName(manifest.extension.asset, 'extension asset');
  const extension = manifest.assets.find((asset) => asset.name === manifest.extension.asset);
  if (!extension || extension.kind !== 'extension') throw new Error('extension asset must reference the manifest extension asset exactly');

  if (!Array.isArray(manifest.skills)) throw new Error('release manifest skills must be an array');
  const skillNames = new Set();
  for (const skill of manifest.skills) {
    if (!isRecord(skill)) throw new Error('release skill must be an object');
    assertSafeAssetName(skill.name, 'skill');
    if (skillNames.has(skill.name)) throw new Error(`duplicate skill name: ${skill.name}`);
    skillNames.add(skill.name);
    if (skill.path !== `skills/${skill.name}/SKILL.md`) throw new Error(`skill ${skill.name} path does not match its reviewed identity`);
    if (skill.identifier !== undefined && skill.identifier !== `${repo}/${skill.name}`) throw new Error(`skill ${skill.name} identifier mismatch`);
    if (skill.tap !== undefined && skill.tap !== `${repo}@${manifest.commit}`) throw new Error(`skill ${skill.name} tap mismatch`);
  }
  const identity = validateArtifactIdentity(manifest);
  const dependencyIdentity = validateDependencyMetadata(manifest);
  return { ...identity, dependencyMetadataLegacy: dependencyIdentity.legacy, extensionAsset: extension };
}

async function regularFile(file, label = 'release file', lstatImpl = lstat) {
  const info = await lstatImpl(file).catch(() => null);
  if (!info || info.isSymbolicLink() || !info.isFile()) throw new Error(`${label} must be a regular file and not a symlink: ${file}`);
  return info;
}

const sha256 = async (file) => {
  await regularFile(file);
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
};

export async function verifyChecksums(dir, manifest, { lstat: lstatImpl = lstat } = {}) {
  const checksumsPath = path.join(dir, assertSafeAssetName(manifest.checksums, 'checksums'));
  await regularFile(checksumsPath, 'checksum metadata', lstatImpl);
  const lines = (await readFile(checksumsPath, 'utf8')).split('\n').filter(Boolean);
  const expected = new Map();
  for (const line of lines) {
    const match = line.match(/^([0-9a-f]{64})\s+(.+)$/);
    if (!match) throw new Error(`malformed checksum line: ${line}`);
    const name = assertSafeAssetName(match[2].trim(), 'checksum entry');
    if (expected.has(name)) throw new Error(`duplicate checksum entry: ${name}`);
    expected.set(name, match[1]);
  }
  const required = new Set([...manifest.assets.map((asset) => asset.name), 'release.json']);
  for (const name of required) if (!expected.has(name)) throw new Error(`missing checksum for ${name}`);
  for (const name of expected.keys()) if (!required.has(name)) throw new Error(`unexpected checksum entry: ${name}`);
  for (const asset of manifest.assets) {
    const file = path.join(dir, asset.name);
    const info = await regularFile(file, `asset ${asset.name}`);
    const actual = await sha256(file);
    if (actual !== expected.get(asset.name)) throw new Error(`checksum mismatch for ${asset.name}`);
    if (asset.size !== undefined && info.size !== asset.size) throw new Error(`size mismatch for ${asset.name}`);
    if (asset.sha256 !== undefined && actual !== asset.sha256) throw new Error(`manifest sha256 mismatch for ${asset.name}`);
  }
  const actualRelease = await sha256(path.join(dir, 'release.json'));
  if (actualRelease !== expected.get('release.json')) throw new Error('checksum mismatch for release.json');
  return true;
}

function findEndOfCentralDirectory(buffer) {
  const earliest = Math.max(0, buffer.length - 22 - 65535);
  for (let offset = buffer.length - 22; offset >= earliest; offset -= 1) {
    if (buffer.readUInt32LE(offset) !== 0x06054b50) continue;
    const commentLength = buffer.readUInt16LE(offset + 20);
    if (offset + 22 + commentLength === buffer.length) return offset;
  }
  throw new Error('malformed ZIP end of central directory');
}

/** Parse and validate every ZIP entry in memory before any extraction write. */
export function parseZipArchive(buffer, { requireManifest = true } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22 || buffer.length > MAX_ARCHIVE_BYTES) {
    throw new Error('invalid or oversized ZIP archive');
  }
  const eocd = findEndOfCentralDirectory(buffer);
  if (buffer.readUInt16LE(eocd + 4) !== 0 || buffer.readUInt16LE(eocd + 6) !== 0) throw new Error('multi-disk ZIP archives are not allowed');
  const diskCount = buffer.readUInt16LE(eocd + 8);
  const count = buffer.readUInt16LE(eocd + 10);
  if (diskCount !== count) throw new Error('inconsistent ZIP entry counts');
  const centralSize = buffer.readUInt32LE(eocd + 12);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  if (count === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) throw new Error('ZIP64 archives are not supported');
  if (count > MAX_ARCHIVE_ENTRIES || centralOffset + centralSize !== eocd) throw new Error('invalid ZIP central directory bounds');
  const entries = [];
  const identities = new Map();
  let cursor = centralOffset;
  let totalBytes = 0;
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > eocd || buffer.readUInt32LE(cursor) !== 0x02014b50) throw new Error('malformed ZIP central entry');
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const expectedCrc = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const externalAttributes = buffer.readUInt32LE(cursor + 38);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const next = cursor + 46 + nameLength + extraLength + commentLength;
    if (next > eocd || compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error('invalid or ZIP64 entry bounds');
    }
    if (flags & 0x2041 || flags & 0x0008) throw new Error('encrypted, masked, or data-descriptor ZIP entries are not supported');
    if (method !== 0 && method !== 8) throw new Error(`unsupported ZIP compression method ${method}`);
    const nameBytes = buffer.subarray(cursor + 46, cursor + 46 + nameLength);
    let rawName;
    try { rawName = new TextDecoder('utf-8', { fatal: true }).decode(nameBytes); } catch { throw new Error('invalid ZIP entry name encoding'); }
    const { name, directory: trailingDirectory } = validateArchiveEntryName(rawName);
    const mode = externalAttributes >>> 16;
    const fileType = mode & 0o170000;
    if (fileType === 0o120000) throw new Error(`archive symlink entry rejected: ${rawName}`);
    if (![0, 0o100000, 0o040000].includes(fileType)) throw new Error(`archive special-file entry rejected: ${rawName}`);
    const dosDirectory = (externalAttributes & 0x10) !== 0;
    const directory = trailingDirectory || fileType === 0o040000 || dosDirectory;
    if (directory !== trailingDirectory || (fileType === 0o100000 && directory) || (fileType === 0o040000 && !directory)) {
      throw new Error(`archive entry type/path mismatch: ${rawName}`);
    }
    const identity = name.toLowerCase();
    if (identities.has(identity)) throw new Error(`duplicate or case-colliding archive entry: ${name}`);
    identities.set(identity, directory ? 'directory' : 'file');
    if (uncompressedSize > MAX_ENTRY_BYTES) throw new Error(`archive entry exceeds size limit: ${name}`);
    totalBytes += uncompressedSize;
    if (totalBytes > MAX_TOTAL_ENTRY_BYTES) throw new Error('archive total uncompressed size exceeds limit');

    if (localOffset + 30 > centralOffset || buffer.readUInt32LE(localOffset) !== 0x04034b50) throw new Error(`invalid local header for ${name}`);
    const localFlags = buffer.readUInt16LE(localOffset + 6);
    const localMethod = buffer.readUInt16LE(localOffset + 8);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataOffset + compressedSize;
    if (localFlags !== flags || localMethod !== method || dataEnd > centralOffset) throw new Error(`local/central mismatch for ${name}`);
    const localName = buffer.subarray(localOffset + 30, localOffset + 30 + localNameLength);
    if (!localName.equals(nameBytes)) throw new Error(`local/central name mismatch for ${name}`);
    const compressed = buffer.subarray(dataOffset, dataEnd);
    let data;
    if (directory) {
      if (compressedSize !== 0 || uncompressedSize !== 0) throw new Error(`directory entry carries data: ${name}`);
      data = Buffer.alloc(0);
    } else if (method === 0) {
      if (compressedSize !== uncompressedSize) throw new Error(`stored entry size mismatch: ${name}`);
      data = Buffer.from(compressed);
    } else {
      try { data = inflateRawSync(compressed, { maxOutputLength: uncompressedSize + 1 }); } catch { throw new Error(`invalid deflated entry: ${name}`); }
    }
    if (data.length !== uncompressedSize || crc32(data) !== expectedCrc) throw new Error(`archive content integrity mismatch: ${name}`);
    entries.push({ name, directory, data });
    cursor = next;
  }
  if (cursor !== eocd) throw new Error('unexpected ZIP central directory payload');
  for (const entry of entries) {
    const parts = entry.name.split('/');
    for (let index = 1; index < parts.length; index += 1) {
      const parent = parts.slice(0, index).join('/').toLowerCase();
      if (identities.get(parent) === 'file') throw new Error(`archive file/directory collision: ${entry.name}`);
    }
  }
  if (requireManifest && !entries.some((entry) => !entry.directory && entry.name === 'manifest.json')) {
    throw new Error('extension archive must contain a root manifest.json regular file');
  }
  return entries;
}

export function resolveExtensionTarget(extensionDir, version) {
  assertVersion(version);
  const resolvedRoot = path.resolve(extensionDir);
  const basename = `hermes-browser-${version}`;
  const target = path.resolve(resolvedRoot, basename);
  if (target === resolvedRoot || path.dirname(target) !== resolvedRoot || path.basename(target) !== basename) {
    throw new Error('extension deletion root mismatch');
  }
  return { extensionDir: resolvedRoot, target, basename };
}

export async function assertExtensionDeletionRoot(resolved, { repoRoot = root, releaseRoot, homeDir = homedir() } = {}) {
  const extensionDir = path.resolve(resolved.extensionDir);
  const target = path.resolve(resolved.target);
  if (path.dirname(target) !== extensionDir || target !== path.join(extensionDir, resolved.basename)) {
    throw new Error('extension deletion root mismatch');
  }
  for (const protectedRoot of [path.parse(extensionDir).root, path.resolve(homeDir), path.resolve(repoRoot), ...(releaseRoot ? [path.resolve(releaseRoot)] : [])]) {
    if (extensionDir === protectedRoot || target === protectedRoot) throw new Error('extension deletion root matches a protected root');
  }
  if (releaseRoot && (within(target, path.resolve(releaseRoot)) || within(path.resolve(releaseRoot), target))) {
    throw new Error('extension deletion root overlaps the release asset root');
  }
  const rootInfo = await lstat(extensionDir).catch(() => null);
  if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new Error('extension deletion root must be a real directory and not a symlink');
  }
  await assertNoSymbolicLinkComponents(extensionDir);
  const targetInfo = await lstat(target).catch(() => null);
  if (targetInfo) {
    if (targetInfo.isSymbolicLink() || !targetInfo.isDirectory()) {
      throw new Error('extension target deletion root must be a real directory and not a symlink');
    }
    await assertNoSymbolicLinkComponents(target);
    if (!pathsEqual(path.dirname(await realpath(target)), await realpath(extensionDir))) throw new Error('extension deletion root mismatch');
    const expectedVersion = resolved.basename.slice('hermes-browser-'.length);
    let currentManifest;
    try {
      const manifestPath = path.join(target, 'manifest.json');
      await regularFile(manifestPath, 'installed extension manifest');
      currentManifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    } catch {
      throw new Error('extension deletion root identity cannot be verified from its manifest.json');
    }
    if (!isRecord(currentManifest) || currentManifest.version !== expectedVersion) {
      throw new Error(`extension deletion root version identity mismatch: expected ${expectedVersion}`);
    }
  }
  return { extensionDir, target };
}

export function validateDependencyRootPaths({
  pluginRoot,
  repoRoot = root,
  releaseRoot,
  extensionDir,
  extensionTarget,
  homeDir = homedir(),
  pluginBasename = 'hermes-browser',
} = {}) {
  if (typeof pluginRoot !== 'string' || !pluginRoot) throw new Error('plugin install root is required');
  assertSafeAssetName(pluginBasename, 'plugin root basename');
  const resolved = {
    pluginRoot: path.resolve(pluginRoot),
    repoRoot: path.resolve(repoRoot),
    releaseRoot: releaseRoot ? path.resolve(releaseRoot) : null,
    extensionDir: extensionDir ? path.resolve(extensionDir) : null,
    extensionTarget: extensionTarget ? path.resolve(extensionTarget) : null,
    homeDir: path.resolve(homeDir),
  };
  const { pluginRoot: plugin, repoRoot: repo, releaseRoot: release, extensionDir: extension, extensionTarget: target, homeDir: home } = resolved;
  if (path.basename(plugin) !== pluginBasename) throw new Error(`plugin install root must be the intended ${pluginBasename} directory`);
  if (plugin === path.parse(plugin).root || plugin === home) throw new Error('plugin install root matches a protected root');
  const pairs = [
    ['plugin install and repository roots', plugin, repo],
    ['plugin install and release asset roots', plugin, release],
    ['plugin install and extension install roots', plugin, extension],
    ['plugin install and extension deletion roots', plugin, target],
  ];
  for (const [label, left, right] of pairs) {
    if (right && (within(left, right) || within(right, left))) throw new Error(`${label} must be disjoint`);
  }
  return resolved;
}

export async function assertPluginDependencyRoot(options) {
  const resolved = validateDependencyRootPaths(options);
  const {
    packageName = ARTIFACT_FAMILY,
    packageVersion = ARTIFACT_VERSION,
  } = options;
  const { pluginRoot } = resolved;
  const rootInfo = await lstat(pluginRoot).catch(() => null);
  if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new Error('plugin install root must be a real directory with no symbolic-link component');
  }
  await assertNoSymbolicLinkComponents(pluginRoot);
  const packagePath = path.join(pluginRoot, 'package.json');
  const lockPath = path.join(pluginRoot, 'package-lock.json');
  await regularFile(packagePath, 'installed plugin package manifest');
  await regularFile(lockPath, 'installed plugin lockfile');
  let packageManifest;
  let lockfile;
  try {
    [packageManifest, lockfile] = await Promise.all([
      readFile(packagePath, 'utf8').then(JSON.parse),
      readFile(lockPath, 'utf8').then(JSON.parse),
    ]);
  } catch (error) {
    throw new Error(`plugin root package/lockfile identity is unreadable: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  let identity;
  try {
    identity = assertReaDependencyIdentity(packageManifest, lockfile, { packageName, packageVersion });
  } catch (error) {
    if (error?.code !== 'REA_DEPENDENCIES_MISSING') throw error;
    throw new Error(`plugin root/lockfile identity validation failed (${error.reason}); expected ${packageName}@${packageVersion} with exact ${REA_PACKAGE_NAME}@${REA_PACKAGE_VERSION} and reviewed lock integrity`, { cause: error });
  }
  // Recheck the canonical root after reading identity files and immediately
  // before the caller spawns npm with this cwd.
  await assertNoSymbolicLinkComponents(pluginRoot);
  if ((await lstat(pluginRoot)).isSymbolicLink()) {
    throw new Error('plugin install root changed before locked dependency installation');
  }
  return { ...resolved, packageManifest, lockfile, identity };
}

export async function prepareExtensionArchive(archivePath, extensionDir, version, options = {}) {
  const info = await regularFile(archivePath, 'extension archive');
  if (info.size > MAX_ARCHIVE_BYTES) throw new Error('extension archive exceeds size limit');
  // Complete parsing, path/type validation, decompression, and CRC checks happen
  // before mkdir, recursive deletion, plugin commands, or extraction writes.
  const entries = parseZipArchive(await readFile(archivePath));
  const resolved = resolveExtensionTarget(extensionDir, version);
  await mkdir(resolved.extensionDir, { recursive: true });
  await assertExtensionDeletionRoot(resolved, options);
  return { ...resolved, entries };
}

async function installPreparedExtension(prepared, options = {}) {
  const resolved = resolveExtensionTarget(prepared.extensionDir, path.basename(prepared.target).slice('hermes-browser-'.length));
  if (resolved.target !== prepared.target) throw new Error('extension deletion root changed before extraction');
  await assertExtensionDeletionRoot(resolved, options);
  const staging = await mkdtemp(path.join(resolved.extensionDir, '.hermes-browser-extract-'));
  let renamed = false;
  try {
    for (const entry of prepared.entries) {
      const destination = path.resolve(staging, ...entry.name.split('/'));
      if (destination !== staging && !within(staging, destination)) throw new Error('archive extraction root mismatch');
      if (entry.directory) {
        await mkdir(destination, { recursive: true, mode: 0o700 });
      } else {
        await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
        await writeFile(destination, entry.data, { flag: 'wx', mode: 0o600 });
      }
    }
    await assertExtensionDeletionRoot(resolved, options);
    await rm(resolved.target, { recursive: true, force: true });
    await rename(staging, resolved.target);
    renamed = true;
  } finally {
    if (!renamed) await rm(staging, { recursive: true, force: true });
  }
}

async function download(url, destination, workDir) {
  if (path.dirname(destination) !== workDir) throw new Error('download destination escapes the release work root');
  assertSafeAssetName(path.basename(destination), 'download');
  const response = await fetch(url);
  if (!response.ok) throw new Error(`download failed (${response.status}) for ${url}`);
  if (Number(response.headers.get('content-length') ?? 0) > MAX_ASSET_BYTES) throw new Error(`download exceeds size limit: ${url}`);
  await pipeline(response.body, createWriteStream(destination, { flags: 'wx' }));
  const info = await regularFile(destination, 'downloaded asset');
  if (info.size > MAX_ASSET_BYTES) throw new Error(`download exceeds size limit: ${url}`);
}

async function removeWorkDir(workDir) {
  if (!workDir) return;
  const parent = path.resolve(tmpdir());
  if (path.dirname(workDir) !== parent || !path.basename(workDir).startsWith('hermes-browser-release-')) {
    throw new Error('temporary release deletion root mismatch');
  }
  await rm(workDir, { recursive: true, force: true });
}

export async function main(argv = process.argv.slice(2)) {
  const getArg = (name, fallback = undefined) => {
    const index = argv.indexOf(`--${name}`);
    return index >= 0 ? argv[index + 1] : fallback;
  };
  const hasFlag = (name) => argv.includes(`--${name}`);
  if (hasFlag('force')) throw new Error('scanner bypass --force is disabled for release installation; use the reviewed official-installer gate');

  const repo = assertRepo(getArg('repo', 'benoitpetit/hermes-browser'));
  const requestedVersion = getArg('version');
  if (requestedVersion !== undefined) assertVersion(requestedVersion, 'requested version');
  const requestedTag = getArg('tag') ?? (requestedVersion ? `v${requestedVersion}` : 'latest');
  if (requestedTag !== 'latest') {
    if (!/^v/.test(requestedTag)) throw new Error(`invalid release tag: ${requestedTag}`);
    assertVersion(requestedTag.slice(1), 'release tag');
  }
  const releaseDir = getArg('release-dir') ? path.resolve(getArg('release-dir')) : null;
  const extensionDir = getArg('extension-dir') ? path.resolve(getArg('extension-dir')) : path.join(root, 'hermes-browser-extension');
  const pluginRootArg = getArg('plugin-root');
  if (hasFlag('plugin-root') && (typeof pluginRootArg !== 'string' || !pluginRootArg || pluginRootArg.startsWith('--'))) {
    throw new Error('--plugin-root requires a directory path');
  }
  const pluginRoot = pluginRootArg ? path.resolve(pluginRootArg) : path.join(homedir(), '.hermes/plugins', path.basename(repo));
  const apply = hasFlag('apply');
  const skipPlugin = hasFlag('skip-plugin');
  const skipSkills = hasFlag('skip-skills');
  const skipExtension = hasFlag('skip-extension');
  const skipDependencies = hasFlag('skip-dependencies');
  const run = (file, fileArgs, options = {}) => toolExecFileSync(file, fileArgs, { cwd: root, stdio: 'inherit', ...options });
  const capture = (file, fileArgs) => toolExecFileSync(file, fileArgs, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const attempt = (file, fileArgs) => toolSpawnSync(file, fileArgs, { cwd: root, encoding: 'utf8' });

  const workDir = releaseDir ? null : await mkdtemp(path.join(tmpdir(), 'hermes-browser-release-'));
  let dir = releaseDir;
  try {
    let manifest;
    let manifestText;
    let validation;
    if (releaseDir) {
      const manifestPath = path.join(releaseDir, 'release.json');
      await regularFile(manifestPath, 'release manifest');
      manifestText = await readFile(manifestPath, 'utf8');
      manifest = JSON.parse(manifestText);
      validation = validateReleaseManifest(manifest, { repo, requestedVersion, requestedTag, remote: false });
    } else {
      let hasGh = false;
      try {
        hasGh = toolSpawnSync('gh', ['--version'], { encoding: 'utf8' }).status === 0;
      } catch (error) {
        if (error?.code !== 'TOOL_EXECUTABLE_NOT_FOUND') throw error;
      }
      if (hasGh) {
        const downloadGh = (pattern) => {
          const ghArgs = ['release', 'download'];
          if (requestedTag !== 'latest') ghArgs.push(requestedTag);
          ghArgs.push('--pattern', pattern, '--repo', repo, '--dir', workDir);
          const downloaded = toolSpawnSync('gh', ghArgs, { cwd: root, encoding: 'utf8' });
          if (downloaded.status !== 0) throw new Error(`gh release download failed:\n${downloaded.stderr || downloaded.stdout}`);
        };
        // Never use --pattern '*': only the manifest is fetched before its
        // version/name/path/URL identities have been validated.
        downloadGh('release.json');
        dir = workDir;
        const manifestPath = path.join(workDir, 'release.json');
        await regularFile(manifestPath, 'release manifest');
        manifestText = await readFile(manifestPath, 'utf8');
        manifest = JSON.parse(manifestText);
        validation = validateReleaseManifest(manifest, { repo, requestedVersion, requestedTag, remote: true });
        for (const asset of manifest.assets) downloadGh(asset.name);
        downloadGh(manifest.checksums);
      } else {
        const manifestUrl = releaseManifestUrl(repo, requestedTag);
        const response = await fetch(manifestUrl);
        if (!response.ok) {
          throw new Error(`release manifest not found (${response.status}): ${manifestUrl}\nFor a private repository, install/configure gh and re-run, or use --release-dir with a downloaded release.`);
        }
        manifestText = await response.text();
        if (manifestText.length > 1024 * 1024) throw new Error('release manifest exceeds size limit');
        manifest = JSON.parse(manifestText);
        validation = validateReleaseManifest(manifest, { repo, requestedVersion, requestedTag, remote: true });
        dir = workDir;
        // The validated response bytes are sealed by checksums.sha256 below.
        await writeFile(path.join(workDir, 'release.json'), manifestText, { flag: 'wx' });
        for (const asset of manifest.assets) {
          await download(releaseAssetUrl(repo, requestedTag, asset.name), path.join(workDir, asset.name), workDir);
        }
        await download(releaseAssetUrl(repo, requestedTag, manifest.checksums), path.join(workDir, manifest.checksums), workDir);
      }
    }

    await verifyChecksums(dir, manifest);
    if (validation.legacy) {
      console.error(`WARNING: legacy release manifest ${manifest.version} carries no artifact family/version identity metadata; skipping artifact version validation (checksums are still verified). Rebuild the release with the current scripts/build-release.mjs to include identity metadata.`);
    }

    console.log(`Release: ${manifest.version} (${manifest.tag}) commit ${manifest.commit}`);
    console.log(`Plugin: ${manifest.plugin.name} @ ${manifest.plugin.ref}`);
    console.log(`Skills: ${manifest.skills.map((skill) => skill.name).join(', ')}`);
    console.log(`Extension: ${manifest.extension.asset}`);

    const pluginInstall = `hermes plugins install --ref ${manifest.plugin.ref} --enable ${manifest.plugin.name}`;
    const skillCommands = [
      `hermes skills tap remove ${repo}`,
      `hermes skills tap add ${repo}@${manifest.commit}`,
      ...manifest.skills.map((skill) => `hermes skills install ${repo}/${skill.name} --yes`),
    ];
    const extensionTarget = resolveExtensionTarget(extensionDir, manifest.version).target;
    const dependencyCommand = `npm ${REA_INSTALL_ARGS.join(' ')}`;
    if (!apply) {
      console.log('\nDry run. Re-run with --apply to install/update.');
      console.log(`  ${pluginInstall}`);
      for (const command of skillCommands) console.log(`  ${command}`);
      console.log(`  validate/extract ${manifest.extension.asset} -d ${extensionTarget} (traversal, absolute-path, and symlink checks enforced)`);
      if (skipDependencies) {
        console.log('  skip locked dependency installation (core-only; external REA run/report returns REA_DEPENDENCIES_MISSING)');
      } else {
        console.log(`  ${dependencyCommand}`);
        console.log(`    cwd: ${pluginRoot}; argv array; shell: false`);
      }
      console.log(`\nAssets are verified against ${manifest.checksums}.`);
      return 0;
    }

    const dependencyRootOptions = {
      pluginRoot,
      repoRoot: root,
      releaseRoot: dir,
      extensionDir,
      extensionTarget,
      homeDir: homedir(),
      pluginBasename: path.basename(repo),
    };
    if (!skipDependencies) {
      if (manifest.version !== ARTIFACT_VERSION) {
        throw new Error(`locked dependency installation is reviewed only for ${ARTIFACT_FAMILY}@${ARTIFACT_VERSION}; use --skip-dependencies for a core-only legacy install`);
      }
      // Refuse overlapping install/deletion roots before archive writes,
      // plugin commands, recursive deletion, or npm execution.
      validateDependencyRootPaths(dependencyRootOptions);
    }

    let preparedExtension = null;
    const extensionOptions = { repoRoot: root, releaseRoot: dir };
    if (!skipExtension) {
      // Prepare and validate the complete archive before any external install
      // command or recursive deletion. Extraction uses the in-memory entries.
      preparedExtension = await prepareExtensionArchive(
        path.join(dir, manifest.extension.asset),
        extensionDir,
        manifest.version,
        extensionOptions,
      );
    }

    if (!skipPlugin) {
      run('hermes', ['plugins', 'install', '--ref', manifest.plugin.ref, '--enable', manifest.plugin.name]);
      const shown = capture('hermes', ['plugins', 'show', path.basename(repo)]);
      if (!shown.includes(manifest.version)) throw new Error(`plugin version verification failed: ${manifest.version} not found in plugins show`);
    }
    if (!skipDependencies) {
      const validated = await assertPluginDependencyRoot(dependencyRootOptions);
      console.log(`Dependencies: ${dependencyCommand} (cwd: ${validated.pluginRoot}; argv array; shell: false)`);
      runLockedDependencyInstall(validated.pluginRoot);
    }
    if (!skipSkills) {
      for (const target of [repo, `${repo}@${manifest.commit}`]) {
        const removed = attempt('hermes', ['skills', 'tap', 'remove', target]);
        if (removed.status === 0) break;
      }
      run('hermes', ['skills', 'tap', 'add', `${repo}@${manifest.commit}`]);
      for (const skill of manifest.skills) run('hermes', ['skills', 'install', `${repo}/${skill.name}`, '--yes']);
    }
    if (preparedExtension) await installPreparedExtension(preparedExtension, extensionOptions);

    if (!skipSkills) {
      const skills = capture('hermes', ['skills', 'list']);
      const pluginSkillsRoot = path.join(pluginRoot, 'skills');
      for (const skill of manifest.skills) {
        const globalOk = skills.includes(skill.name);
        const localOk = existsSync(path.join(pluginSkillsRoot, skill.name, 'SKILL.md'));
        if (!globalOk && !localOk) throw new Error(`skill verification failed: ${skill.name} not found (neither global nor plugin skills)`);
      }
    }

    console.log('\nInstalled/updated:');
    if (!skipPlugin) console.log(`- plugin ${manifest.plugin.name} @ ${manifest.plugin.ref}`);
    if (!skipSkills) console.log(`- skills: ${manifest.skills.map((skill) => skill.name).join(', ')}`);
    if (!skipExtension) console.log(`- extension: ${extensionTarget}`);
    if (skipDependencies) console.log('- dependencies: skipped (core-only; external REA run/report returns REA_DEPENDENCIES_MISSING until reinstalled without --skip-dependencies)');
    else console.log(`- dependencies: ${dependencyCommand} in ${pluginRoot}`);
    console.log('\nNext: load/update the extension folder in chrome://extensions, restart Hermes/gateway, then run browser_setup/browser_status.');
    return 0;
  } finally {
    await removeWorkDir(workDir);
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    console.error(`install release failed: ${error.message}`);
    process.exitCode = 1;
  });
}
