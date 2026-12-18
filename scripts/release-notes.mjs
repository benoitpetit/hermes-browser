import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const version = process.argv[2];
if (!version) {
  console.error('Usage: node scripts/release-notes.mjs <version> [--release-json <path>]');
  process.exit(1);
}
const releaseJsonFlag = process.argv.indexOf('--release-json');
const releaseJsonPath = releaseJsonFlag >= 0 ? process.argv[releaseJsonFlag + 1] : path.join(root, 'dist/release.json');
const releaseJson = existsSync(releaseJsonPath) ? JSON.parse(readFileSync(releaseJsonPath, 'utf8')) : null;
const changelog = readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
const heading = `## [${version}]`;
const start = changelog.indexOf(heading);
if (start < 0) {
  console.error(`CHANGELOG.md has no "${heading}" section`);
  process.exit(1);
}
const afterHeading = start + heading.length;
const nextSection = changelog.indexOf('\n## [', afterHeading);
const body = changelog.slice(afterHeading, nextSection < 0 ? undefined : nextSection).trim();
if (!body) {
  console.error(`CHANGELOG.md has an empty "${heading}" section`);
  process.exit(1);
}

const repo = releaseJson?.plugin?.name ?? 'benoitpetit/hermes-browser';
const commit = releaseJson?.commit ?? '<commit>';
const tag = releaseJson?.tag ?? `v${version}`;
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
  `hermes plugins install --ref ${commit} --force --enable ${repo}`,
  '```',
  '',
  'This self-hosted plugin triggers a caution from Hermes\' security scan; `--force` is required for this trusted repository. Review the scan output before using `--force` on any other plugin. The plugin ships a bundled `server/standalone.cjs`, so skipped Node dependencies do not block the MCP server; run `npm ci` in the plugin directory only for development.',
  '',
  '### Skills',
  '',
  '```bash',
  `hermes skills tap remove ${repo}`,
  `hermes skills tap add ${repo}@${commit}`,
  `hermes skills install ${repo}/hermes-browser --yes`,
  `hermes skills install ${repo}/hermes-browser-setup --yes`,
  '```',
  '',
  'The tap is pinned to the release commit. Re-run these commands (or the installer) after upgrading to a new release.',
  '',
  '### Extension',
  '',
  'Download `hermes-browser-extension-' + version + '.zip` from this release, verify it with `checksums.sha256`, unzip it, and load the folder with `chrome://extensions` → Developer mode → Load unpacked. To update, replace the unpacked folder and reload the extension; the extension ID is pinned.',
  '',
  '### Verify',
  '',
  '```bash',
  'sha256sum -c checksums.sha256',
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