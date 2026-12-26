import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateChangelogOrder } from './changelog.mjs';
import { assertReleaseVersionAllowed, validateReleaseMetadata } from './release-metadata.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (file) => JSON.parse(readFileSync(path.join(root, file), 'utf8'));
const readText = (file) => readFileSync(path.join(root, file), 'utf8');

const pkg = readJson('package.json');
const plugin = readJson('plugin.json');
const manifest = readJson('extension/manifest.json');
const toolSchema = readJson('docs/schemas/tools.schema.json');
const lockPath = path.join(root, 'package-lock.json');
const lock = existsSync(lockPath) ? readJson('package-lock.json') : { packages: {}, version: '' };
const versions = {
  package: pkg.version,
  plugin: plugin.version,
  extension: manifest.version,
  'tool schema': toolSchema.version,
  'package-lock': lock.packages?.['']?.version,
  'package-lock root': lock.version,
};
const semver = /^\d+\.\d+\.\d+$/;
const problems = [];
if (!existsSync(lockPath)) problems.push('package-lock.json is missing');

// P7: the runtime artifact identity carrier (src/artifact-version.mjs) is
// verified when present — its family must match the package name and its
// version joins the consistency set below. Absence is not separately flagged
// here: the build fails on the missing module import, and minimal release
// tooling fixtures may not include src/.
let artifactSource = null;
try {
  artifactSource = readText('src/artifact-version.mjs');
} catch {
  artifactSource = null;
}
if (artifactSource !== null) {
  // Anchored at line start so the documented literal formats in the module
  // header comment are never mistaken for the real export lines.
  const familyMatch = artifactSource.match(/^export const ARTIFACT_FAMILY = '([^']*)'/m);
  const versionMatch = artifactSource.match(/^export const ARTIFACT_VERSION = '([^']*)'/m);
  if (!familyMatch || !versionMatch) {
    problems.push('src/artifact-version.mjs does not declare the ARTIFACT_FAMILY/ARTIFACT_VERSION export literals');
  } else {
    if (familyMatch[1] !== pkg.name) {
      problems.push(`artifact family ${familyMatch[1]} does not match package name ${pkg.name}`);
    }
    versions['artifact version'] = versionMatch[1];
  }
}

for (const [name, version] of Object.entries(versions)) {
  if (!semver.test(version)) problems.push(`${name} version is not major.minor.patch: ${version}`);
}
if (new Set(Object.values(versions)).size !== 1) {
  problems.push(`version mismatch: ${Object.entries(versions).map(([name, value]) => `${name}=${value}`).join(', ')}`);
}
if (plugin.name !== pkg.name) {
  problems.push(`plugin name ${plugin.name} does not match package name ${pkg.name}`);
}

const version = pkg.version;
try {
  assertReleaseVersionAllowed(root, version);
} catch (error) {
  problems.push(error instanceof Error ? error.message : String(error));
}
problems.push(...validateReleaseMetadata(root));
const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const serverSource = readText('server/server.mjs');
const standaloneSource = readText('server/standalone.cjs');
const skill = readText('skills/hermes-browser/SKILL.md');
const serverVersionPattern = new RegExp(`version:\\s*["']${escaped}["']`);
if (!serverVersionPattern.test(serverSource)) problems.push(`server/server.mjs does not contain the MCP server version ${version}`);
if (!serverVersionPattern.test(standaloneSource)) problems.push(`server/standalone.cjs does not contain the MCP server version ${version}`);
if (!skill.includes(version)) problems.push(`skills/hermes-browser/SKILL.md does not mention ${version}`);
if (process.argv.includes('--changelog')) {
  const changelog = readText('CHANGELOG.md');
  problems.push(...validateChangelogOrder(changelog, { requireBodyFor: version }));
  if (!new RegExp(`^## \\[${escaped}\\]`, 'm').test(changelog)) {
    problems.push(`CHANGELOG.md has no "## [${version}]" section`);
  }
}

if (problems.length > 0) {
  console.error('Version check failed:');
  for (const problem of problems) console.error(`- ${problem}`);
  process.exit(1);
}

const carriers = ['package.json', 'plugin.json', 'extension/manifest.json', 'server/server.mjs', 'server/standalone.cjs', 'docs/schemas/tools.schema.json', 'package-lock.json', 'skill'];
if (artifactSource !== null) carriers.push('src/artifact-version.mjs');
console.log(`Versions OK: ${version} (${carriers.join(', ')})`);
if (process.argv.includes('--changelog')) console.log('CHANGELOG: version section present');