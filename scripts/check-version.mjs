import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
  if (!new RegExp(`^## \\[${escaped}\\]`, 'm').test(changelog)) {
    problems.push(`CHANGELOG.md has no "## [${version}]" section`);
  }
}

if (problems.length > 0) {
  console.error('Version check failed:');
  for (const problem of problems) console.error(`- ${problem}`);
  process.exit(1);
}

console.log(`Versions OK: ${version} (package.json, plugin.json, extension/manifest.json, server/server.mjs, server/standalone.cjs, docs/schemas/tools.schema.json, package-lock.json, skill)`);
if (process.argv.includes('--changelog')) console.log('CHANGELOG: version section present');