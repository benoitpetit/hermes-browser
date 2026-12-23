import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => readFileSync(path.join(root, file), 'utf8');
const write = (file, text) => writeFileSync(path.join(root, file), text);
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const run = (file, args) => execFileSync(file, args, { cwd: root, stdio: 'inherit' });

const versions = () => {
  const pkg = JSON.parse(read('package.json'));
  const plugin = JSON.parse(read('plugin.json'));
  const manifest = JSON.parse(read('extension/manifest.json'));
  return { pkg, plugin, manifest, version: pkg.version };
};

const assertVersions = () => {
  const { pkg, plugin, manifest, version } = versions();
  if (plugin.version !== version || manifest.version !== version) {
    throw new Error(`version mismatch: package.json=${version}, plugin.json=${plugin.version}, extension/manifest.json=${manifest.version}`);
  }
  return { pkg, plugin, manifest, version };
};

const bump = (current, command) => {
  const parts = current.split('.').map(Number);
  if (parts.length !== 3 || parts.some((part) => !Number.isInteger(part) || part < 0)) {
    throw new Error(`invalid semantic version: ${current}`);
  }
  const [major, minor, patch] = parts;
  if (command === 'patch') return `${major}.${minor}.${patch + 1}`;
  if (command === 'minor') return `${major}.${minor + 1}.0`;
  if (command === 'major') return `${major + 1}.0.0`;
  throw new Error(`unknown bump: ${command}`);
};

const promoteChangelog = (current, next) => {
  const content = read('CHANGELOG.md');
  const marker = '## [Unreleased]';
  const start = content.indexOf(marker);
  if (start < 0) throw new Error('CHANGELOG.md has no [Unreleased] section');
  const afterMarker = start + marker.length;
  const nextSection = content.indexOf('\n## [', afterMarker);
  const bodyEnd = nextSection < 0 ? content.length : nextSection;
  const body = content.slice(afterMarker, bodyEnd).trim();
  if (!/^\s*-/m.test(body)) {
    throw new Error('add at least one changelog bullet under [Unreleased] before releasing');
  }
  const replacement = `## [${next}]\n\n${body}\n\n## [Unreleased]\n`;
  const updated = content.slice(0, start) + replacement + (nextSection < 0 ? '' : content.slice(nextSection));
  write('CHANGELOG.md', updated);
};

const updateServerAndSkillVersions = (current, next) => {
  const serverFile = 'server/server.mjs';
  const server = read(serverFile);
  const serverVersionText = `version: '${current}'`;
  const serverVersionCount = server.split(serverVersionText).length - 1;
  if (serverVersionCount !== 1) {
    throw new Error(`expected one MCP server version in ${serverFile}, found ${serverVersionCount}`);
  }
  const skillFile = 'skills/hermes-browser/SKILL.md';
  const skill = read(skillFile);
  const skillVersionCount = skill.split(current).length - 1;
  if (skillVersionCount === 0) throw new Error(`${skillFile} does not mention current version ${current}`);
  if (!dryRun) {
    write(serverFile, server.replace(serverVersionText, `version: '${next}'`));
    write(skillFile, skill.replaceAll(current, next));
  }
};

const cmd = process.argv[2] ?? 'check';
const dryRun = process.argv.includes('--dry-run');

if (cmd === 'check') {
  const { version } = assertVersions();
  run(process.execPath, [
    'scripts/check-version.mjs',
    ...(process.argv.includes('--changelog') ? ['--changelog'] : []),
  ]);
  if (process.argv.includes('--clean')) {
    const status = git('status', '--porcelain');
    if (status) throw new Error(`working tree is not clean:\n${status}`);
  }
  if (process.argv.includes('--tag')) {
    const tag = `v${version}`;
    if (git('tag', '--list', tag).trim()) throw new Error(`tag already exists: ${tag}`);
  }
  console.log(`Release check OK: ${version} (all checked version carriers${process.argv.includes('--changelog') ? ' and changelog' : ''})`);
  process.exit(0);
}

if (!['patch', 'minor', 'major'].includes(cmd)) {
  console.error('Usage: node scripts/release.mjs <patch|minor|major> [--dry-run]');
  console.error('       node scripts/release.mjs check [--changelog] [--clean] [--tag]');
  process.exit(1);
}

const { pkg, plugin, manifest, version } = assertVersions();
const next = bump(version, cmd);
updateServerAndSkillVersions(version, next);
const files = [
  ['package.json', pkg],
  ['plugin.json', plugin],
  ['extension/manifest.json', manifest],
];

for (const [file, data] of files) {
  const content = read(file);
  const oldValue = JSON.stringify(data.version);
  const newValue = JSON.stringify(next);
  const count = content.split(oldValue).length - 1;
  if (count !== 1) throw new Error(`expected one version string in ${file}, found ${count}`);
  if (!dryRun) write(file, content.replace(oldValue, newValue));
}

if (dryRun) {
  console.log(`Dry run: ${version} -> ${next}`);
  console.log('Would update package.json, plugin.json, extension/manifest.json, server/server.mjs, package-lock.json, the skill, and CHANGELOG.md; then rebuild server/standalone.cjs and regenerate docs/schemas/tools.schema.json.');
} else {
  promoteChangelog(version, next);
  run('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund']);
  run('npm', ['run', 'build']);
  run('npm', ['run', 'export:schemas']);
  run(process.execPath, ['scripts/check-version.mjs', '--changelog']);
  console.log(`Bumped ${version} -> ${next}.`);
  console.log('Next: review the diff, commit the versioned files, and push the working branch:');
  console.log(`  git add <reviewed-paths> && git commit -m "release: v${next}"`);
  console.log('  git push -u origin <branch>');
  console.log('Open a PR if Checks is PR-gated; wait for blocking CI on the merged default-branch commit.');
  console.log('Do not tag or publish until the release is explicitly authorized and the default-branch CI is green.');
}