import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { access, copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const versionArg = process.argv[2] ?? pkg.version;
const tag = versionArg.startsWith('v') ? versionArg : `v${versionArg}`;
const version = tag.replace(/^v/, '');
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

const run = (file, args, options = {}) => execFileSync(file, args, { cwd: root, stdio: 'inherit', ...options });

if (pkg.version !== version) throw new Error(`package.json version ${pkg.version} does not match release ${version}`);

const plugin = JSON.parse(await readFile(path.join(root, 'plugin.json'), 'utf8'));
const manifest = JSON.parse(await readFile(path.join(root, 'extension/manifest.json'), 'utf8'));
if (plugin.version !== version || manifest.version !== version) {
  throw new Error(`version mismatch: package.json=${version}, plugin.json=${plugin.version}, extension/manifest.json=${manifest.version}`);
}

const repo = process.env.GITHUB_REPOSITORY ?? 'benoitpetit/hermes-browser';
const server = process.env.GITHUB_SERVER_URL ?? 'https://github.com';
const downloadBase = `${server}/${repo}/releases/download/${tag}`;
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });

run('npm', ['run', 'build']);

const extensionDir = path.join(root, 'extension');
const skillsDir = path.join(root, 'skills');
const extensionZip = path.join(dist, `hermes-browser-extension-${version}.zip`);
const skillsZip = path.join(dist, `hermes-browser-skills-${version}.zip`);
const standalone = path.join(dist, `hermes-browser-standalone-${version}.cjs`);

run('zip', ['-r', extensionZip, '.'], { cwd: extensionDir });
run('zip', ['-r', skillsZip, '.'], { cwd: skillsDir });
await copyFile(path.join(root, 'server/standalone.cjs'), standalone);

const skillDirs = (await readdir(skillsDir, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();
const skills = [];
for (const name of skillDirs) {
  await access(path.join(skillsDir, name, 'SKILL.md'));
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
const assets = [
  { ...extensionInfo, kind: 'extension', url: `${downloadBase}/${extensionInfo.name}` },
  { ...skillsInfo, kind: 'skills', url: `${downloadBase}/${skillsInfo.name}` },
  { ...standaloneInfo, kind: 'standalone', url: `${downloadBase}/${standaloneInfo.name}` },
];

const releaseJson = {
  schema: 'hermes-browser-release/v1',
  version,
  tag,
  commit,
  plugin: {
    name: repo,
    ref: commit,
    install: `hermes plugins install --ref ${commit} --force --enable ${repo}`,
  },
  skills,
  extension: {
    asset: extensionInfo.name,
    unzip: `unzip -q ${extensionInfo.name} -d <dir>`,
    load: 'chrome://extensions > Developer mode > Load unpacked',
  },
  assets,
  manifest: 'release.json',
  checksums: 'checksums.sha256',
  changelog: `https://github.com/${repo}/blob/${tag}/CHANGELOG.md`,
  releasedAt: new Date().toISOString(),
};

const releaseJsonPath = path.join(dist, 'release.json');
await writeFile(releaseJsonPath, `${JSON.stringify(releaseJson, null, 2)}\n`);

const checksumNames = [extensionInfo.name, skillsInfo.name, standaloneInfo.name, 'release.json'];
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