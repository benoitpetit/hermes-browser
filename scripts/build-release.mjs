import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { assertReleaseVersionAllowed } from './release-metadata.mjs';
import {
  EXTENSION_ALLOWLIST,
  SKILL_ALLOWLIST,
  preflightReleaseAllowlists,
} from './release-allowlists.mjs';
import {
  SBOM_FILENAME,
  createCycloneDxSbom,
  loadVendoredInventory,
  serializeCycloneDxSbom,
} from './sbom.mjs';
import { toolExecFileSync } from './tool-executable.mjs';
import { createZipFromFiles } from './zip.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const lockfile = JSON.parse(await readFile(path.join(root, 'package-lock.json'), 'utf8'));
const { ARTIFACT_FAMILY, ARTIFACT_VERSION } = await import('../src/artifact-version.mjs');
const {
  REA_INSTALL_ARGS,
  REA_PACKAGE_NAME,
  REA_PACKAGE_VERSION,
  inspectReaDependencyIdentity,
} = await import('../src/rea-execution-policy.mjs');
const versionArg = process.argv[2] ?? pkg.version;
const tag = versionArg.startsWith('v') ? versionArg : `v${versionArg}`;
const version = tag.replace(/^v/, '');
// DOC-02: skipped versions fail before version-mismatch handling, git, dist
// removal, npm/zip, or any release-asset side effect.
assertReleaseVersionAllowed(root, version);
const dist = path.join(root, 'dist');

const sha256 = async (file) => {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
};

const info = async (file) => {
  const [statValue, digest] = await Promise.all([stat(file), sha256(file)]);
  return { name: path.basename(file), size: statValue.size, sha256: digest };
};

const run = (file, args, options = {}) => toolExecFileSync(file, args, { cwd: root, stdio: 'inherit', ...options });

// CI-02: prove all three committed artifacts fresh before git, dist removal,
// npm/zip, or any build that could overwrite the evidence being checked.
run(process.execPath, [path.join(root, 'scripts/check-standalone-bundle.mjs')]);

if (pkg.version !== version) throw new Error(`package.json version ${pkg.version} does not match release ${version}`);
// P7: the runtime artifact identity compiled into the bundle and both workers
// must match the release being assembled, otherwise every asset would ship a
// built-in handshake mismatch. release.mjs updates this carrier on every bump.
if (ARTIFACT_FAMILY !== pkg.name) throw new Error(`src/artifact-version.mjs family ${ARTIFACT_FAMILY} does not match package name ${pkg.name}`);
if (ARTIFACT_VERSION !== version) {
  throw new Error(`src/artifact-version.mjs ARTIFACT_VERSION ${ARTIFACT_VERSION} does not match release ${version}; update all version carriers (node scripts/release.mjs <patch|minor|major>)`);
}

const plugin = JSON.parse(await readFile(path.join(root, 'plugin.json'), 'utf8'));
const manifest = JSON.parse(await readFile(path.join(root, 'extension/manifest.json'), 'utf8'));
if (plugin.version !== version || manifest.version !== version) {
  throw new Error(`version mismatch: package.json=${version}, plugin.json=${plugin.version}, extension/manifest.json=${manifest.version}`);
}
const dependencyIdentity = inspectReaDependencyIdentity(pkg, lockfile, { packageName: pkg.name, packageVersion: version });
if (!dependencyIdentity.ok) {
  throw new Error(`release dependency identity invalid (${dependencyIdentity.reason}): ${dependencyIdentity.message}`);
}

// CI-04: preflight every reviewed extension/skill input before git, dist
// removal, npm/zip, or asset copies. Unlisted files are neither read nor
// packaged, and a missing listed input cannot leave a partially assembled release.
const extensionDir = path.join(root, 'extension');
const skillsDir = path.join(root, 'skills');
const { skillDirs } = await preflightReleaseAllowlists(root);
const vendoredInventory = await loadVendoredInventory(root);

const repo = process.env.GITHUB_REPOSITORY ?? 'benoitpetit/hermes-browser';
const server = process.env.GITHUB_SERVER_URL ?? 'https://github.com';
const downloadBase = `${server}/${repo}/releases/download/${tag}`;
const commit = toolExecFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });

run('npm', ['run', 'build']);

const extensionZip = path.join(dist, `hermes-browser-extension-${version}.zip`);
const skillsZip = path.join(dist, `hermes-browser-skills-${version}.zip`);
const standalone = path.join(dist, `hermes-browser-standalone-${version}.cjs`);

await writeFile(extensionZip, await createZipFromFiles(extensionDir, EXTENSION_ALLOWLIST));
await writeFile(skillsZip, await createZipFromFiles(skillsDir, SKILL_ALLOWLIST));
await copyFile(path.join(root, 'server/standalone.cjs'), standalone);
// REL-04/REL-10: the bundled server resolves both CJS workers as runtime
// siblings next to standalone.cjs (visual-diff via process.argv[1], state-store
// via __dirname), so local release assembly must ship them adjacent to the
// standalone asset under their exact runtime names. Additive only: the existing
// standalone asset and the release.json v1 schema are unchanged.
const workerNames = ['visual-diff-worker.cjs', 'state-store-worker.cjs'];
for (const name of workerNames) {
  try {
    await copyFile(path.join(root, 'server', name), path.join(dist, name));
  } catch (error) {
    throw new Error(`release assembly requires server/${name}; run npm run build first (${error.code ?? error.message})`);
  }
}

const skills = [];
for (const name of skillDirs) {
  skills.push({
    name,
    path: `skills/${name}/SKILL.md`,
    tap: `${repo}@${commit}`,
    identifier: `${repo}/${name}`,
  });
}

const extensionInfo = await info(extensionZip);
const skillsInfo = await info(skillsZip);
const standaloneInfo = await info(standalone);
const workerInfos = await Promise.all(workerNames.map((name) => info(path.join(dist, name))));
const releasedAt = new Date().toISOString();
const sbomPath = path.join(dist, SBOM_FILENAME);
const sbomDocument = createCycloneDxSbom({ pkg, lockfile, inventory: vendoredInventory, releasedAt });
await writeFile(sbomPath, serializeCycloneDxSbom(sbomDocument));
const sbomInfo = await info(sbomPath);
// P7: every asset carries the artifact version handshake metadata so
// install-release can refuse a version-skewed asset set (standalone bundle +
// worker siblings must match manifest.version) during its checksum/dry-run
// flow. Additive only: the release.json v1 schema and existing fields are
// unchanged.
const assets = [
  { ...extensionInfo, kind: 'extension', url: `${downloadBase}/${extensionInfo.name}`, artifactVersion: ARTIFACT_VERSION },
  { ...skillsInfo, kind: 'skills', url: `${downloadBase}/${skillsInfo.name}`, artifactVersion: ARTIFACT_VERSION },
  { ...standaloneInfo, kind: 'standalone', url: `${downloadBase}/${standaloneInfo.name}`, artifactVersion: ARTIFACT_VERSION },
  { ...sbomInfo, kind: 'sbom', url: `${downloadBase}/${sbomInfo.name}`, artifactVersion: ARTIFACT_VERSION },
  ...workerInfos.map((workerInfo) => ({
    ...workerInfo,
    kind: 'standalone-worker',
    url: `${downloadBase}/${workerInfo.name}`,
    artifactVersion: ARTIFACT_VERSION,
  })),
];

const releaseJson = {
  schema: 'hermes-browser-release/v1',
  version,
  tag,
  commit,
  // P7 follow-up: top-level artifact identity lets install-release
  // distinguish new manifests (strict fail-closed validation) from legacy
  // manifests with neither field (clear warning + continue). Additive only.
  artifactFamily: ARTIFACT_FAMILY,
  artifactVersion: ARTIFACT_VERSION,
  // Additive locked-distribution metadata. The installer independently
  // validates these values and never executes a manifest-provided string.
  dependencies: {
    packageManager: 'npm',
    installArgs: [...REA_INSTALL_ARGS],
    shell: false,
    packages: {
      [REA_PACKAGE_NAME]: {
        version: REA_PACKAGE_VERSION,
        integrity: dependencyIdentity.locked.integrity,
      },
    },
  },
  plugin: {
    name: repo,
    ref: commit,
    install: `hermes plugins install --ref ${commit} --enable ${repo}`,
  },
  skills,
  extension: {
    asset: extensionInfo.name,
    unzip: 'node scripts/install-release.mjs --release-dir dist --extension-dir <dir> --skip-plugin --skip-skills --skip-dependencies --apply',
    load: 'chrome://extensions > Developer mode > Load unpacked',
  },
  assets,
  manifest: 'release.json',
  checksums: 'checksums.sha256',
  sbom: SBOM_FILENAME,
  changelog: `https://github.com/${repo}/blob/${tag}/CHANGELOG.md`,
  releasedAt,
};

const releaseJsonPath = path.join(dist, 'release.json');
await writeFile(releaseJsonPath, `${JSON.stringify(releaseJson, null, 2)}\n`);

const checksumNames = [extensionInfo.name, skillsInfo.name, standaloneInfo.name, sbomInfo.name, ...workerNames, 'release.json'];
const checksumLines = [];
for (const name of checksumNames) {
  const { sha256: digest } = await info(path.join(dist, name));
  checksumLines.push(`${digest}  ${name}`);
}
await writeFile(path.join(dist, 'checksums.sha256'), `${checksumLines.join('\n')}\n`);

console.log(`Built release ${tag} (${commit})`);
for (const asset of assets) console.log(`- ${asset.name} (${asset.size} bytes, sha256 ${asset.sha256})`);
console.log('- release.json');
console.log('- checksums.sha256');