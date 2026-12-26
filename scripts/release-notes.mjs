import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findChangelogSection } from './changelog.mjs';
import { assertReleaseVersionAllowed } from './release-metadata.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const version = process.argv[2];
if (!version) {
  console.error('Usage: node scripts/release-notes.mjs <version> [--release-json <path>]');
  process.exit(1);
}
try {
  assertReleaseVersionAllowed(root, version);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
const releaseJsonFlag = process.argv.indexOf('--release-json');
const releaseJsonPath = releaseJsonFlag >= 0 ? process.argv[releaseJsonFlag + 1] : path.join(root, 'dist/release.json');
const releaseJson = existsSync(releaseJsonPath) ? JSON.parse(readFileSync(releaseJsonPath, 'utf8')) : null;
const changelog = readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
const heading = `## [${version}]`;
const section = findChangelogSection(changelog, version);
if (!section) {
  console.error(`CHANGELOG.md has no "${heading}" section`);
  process.exit(1);
}
const { body } = section;
if (!body) {
  console.error(`CHANGELOG.md has an empty "${heading}" section`);
  process.exit(1);
}

const REVIEWED_INSTALL_ARGS = Object.freeze(['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund']);
const REVIEWED_UNZIP = 'node scripts/install-release.mjs --release-dir dist --extension-dir <dir> --skip-plugin --skip-skills --skip-dependencies --apply';

function deriveInstallMetadata(manifest) {
  const fail = (message) => { throw new Error(`release.json ${message}`); };
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) fail('install metadata is required; refusing hardcoded fallback guidance');
  const repo = manifest.plugin?.name;
  const commit = manifest.plugin?.ref;
  const tag = manifest.tag;
  if (typeof repo !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) fail('plugin.name must be a safe owner/repository identifier');
  if (typeof commit !== 'string' || !/^[a-f0-9]{40}$/.test(commit) || manifest.commit !== commit) {
    fail('plugin.ref and commit must be the same 40-character lowercase commit SHA');
  }
  if (tag !== `v${version}`) fail(`tag must be v${version}`);
  const pluginInstall = manifest.plugin?.install;
  const expectedPluginInstall = `hermes plugins install --ref ${commit} --enable ${repo}`;
  if (pluginInstall !== expectedPluginInstall) fail('plugin.install does not match the reviewed pinned install command');
  if (!Array.isArray(manifest.skills) || manifest.skills.length === 0) fail('skills metadata is required');
  const names = new Set();
  const skills = manifest.skills.map((skill) => {
    const name = skill?.name;
    if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(name) || names.has(name)) {
      fail('skills contain an invalid or duplicate name');
    }
    names.add(name);
    if (skill.path !== `skills/${name}/SKILL.md`
      || skill.tap !== `${repo}@${commit}`
      || skill.identifier !== `${repo}/${name}`) {
      fail(`skill ${name} has inconsistent path/tap/identifier metadata`);
    }
    return { name, tap: skill.tap, identifier: skill.identifier };
  });
  const unzip = manifest.extension?.unzip;
  if (unzip !== REVIEWED_UNZIP) fail('extension.unzip does not match the reviewed in-memory installer command');
  const extensionLoad = manifest.extension?.load;
  if (typeof extensionLoad !== 'string' || !extensionLoad.trim() || extensionLoad.length > 300 || /[\0-\x1f\x7f]/.test(extensionLoad)) {
    fail('extension.load metadata is invalid');
  }
  const dependencies = manifest.dependencies;
  if (dependencies?.packageManager !== 'npm' || dependencies?.shell !== false
    || JSON.stringify(dependencies?.installArgs) !== JSON.stringify(REVIEWED_INSTALL_ARGS)) {
    fail('dependencies metadata does not match the reviewed locked npm install policy');
  }
  return {
    repo,
    commit,
    tag,
    pluginInstall,
    skills,
    unzip,
    extensionLoad,
    lockedCommand: `npm ${dependencies.installArgs.join(' ')}`,
  };
}

let install;
try {
  install = deriveInstallMetadata(releaseJson);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
const { repo, commit, tag, pluginInstall, skills, unzip, extensionLoad, lockedCommand } = install;
const tapCommands = [
  `hermes skills tap remove ${repo}`,
  `hermes skills tap add ${repo}@${commit}`,
];
const skillInstallCommands = skills.map((skill) => `hermes skills install ${skill.identifier} --yes`);
const lines = [
  `# Hermes Browser ${version}`,
  '',
  body,
  '',
  '## Install / update',
  '',
  `Pinned commit: \`${commit}\` (\`${tag}\`).`,
  '',
  '### Plugin',
  '',
  '```bash',
  pluginInstall,
  '```',
  '',
  'Install with the reviewed `scripts/install-release.mjs` (or the official installer), which verifies artifact identity and checksums first. A caller-supplied `--force` is rejected: a scanner-bypass `--force` is derived only by the official installer\'s reviewed scanner gate for exact reviewed identities, never from these notes. By default a reviewed `--apply` installs the locked production dependencies with `' + lockedCommand + '`. `--skip-dependencies` is a core-only install; external REA run/report then returns `REA_DEPENDENCIES_MISSING` until dependencies are installed. Runtime `npx`/`REA_CLI` are not used.',
  '',
  '### Skills',
  '',
  '```bash',
  ...tapCommands,
  ...skillInstallCommands,
  '```',
  '',
  'The tap is pinned to the release commit. Re-run these commands (or the installer) after upgrading to a new release.',
  '',
  '### Extension',
  '',
  'Download the release assets into `dist/` from the matching source checkout, then verify and extract the extension with in-memory ZIP validation:',
  '',
  '```bash',
  'node scripts/verify-release-checksums.mjs dist',
  unzip,
  '```',
  '',
  `Load \`<dir>\` with ${extensionLoad}. To update, replace the unpacked folder and reload the extension; the extension ID is pinned.`,
  '',
  '### Verify',
  '',
  'From the matching source checkout, place the downloaded assets in `dist/` and run:',
  '',
  '```bash',
  'node scripts/verify-release-checksums.mjs dist',
  '```',
  '',
  'Then check `browser_setup`/`browser_status` in Hermes. For a full smoke test, run `npm run test:live:headless` from a source checkout.',
  '',
  '### Rollback',
  '',
  'Install the previous release/commit with the same pinned commands. For the plugin, use the previous commit SHA; for skills, re-pin the tap to that commit; for the extension, use the previous release zip. There is no automatic downgrade.',
  '',
  '## Machine-readable manifest',
  '',
  'See `release.json` and `checksums.sha256` in this release. The pinned plugin ref and skill tap are recorded there for `scripts/install-release.mjs`.',
  '',
];

process.stdout.write(`${lines.join('\n')}\n`);