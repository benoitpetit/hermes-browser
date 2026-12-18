import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const getArg = (name, fallback = undefined) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};
const hasFlag = (name) => args.includes(`--${name}`);

const repo = getArg('repo', 'benoitpetit/hermes-browser');
const version = getArg('version');
const tag = getArg('tag') ?? (version ? `v${version}` : 'latest');
const releaseDir = getArg('release-dir') ? path.resolve(getArg('release-dir')) : null;
const extensionDir = path.resolve(getArg('extension-dir', 'hermes-browser-extension'));
const apply = hasFlag('apply');
const skipPlugin = hasFlag('skip-plugin');
const skipSkills = hasFlag('skip-skills');
const skipExtension = hasFlag('skip-extension');

const sha256 = async (file) => {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
};

const run = (file, fileArgs, options = {}) => execFileSync(file, fileArgs, { cwd: root, stdio: 'inherit', ...options });
const capture = (file, fileArgs) => execFileSync(file, fileArgs, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const attempt = (file, fileArgs) => spawnSync(file, fileArgs, { cwd: root, encoding: 'utf8' });
const hasGh = spawnSync('gh', ['--version'], { encoding: 'utf8' }).status === 0;

const verifyChecksums = async (dir, manifest) => {
  const checksumsPath = path.join(dir, manifest.checksums);
  const lines = (await readFile(checksumsPath, 'utf8')).split('\n').filter(Boolean);
  const expected = new Map();
  for (const line of lines) {
    const match = line.match(/^([0-9a-f]{64})\s+(.+)$/);
    if (!match) throw new Error(`malformed checksum line: ${line}`);
    expected.set(match[2].trim(), match[1]);
  }
  for (const asset of manifest.assets) {
    if (!expected.has(asset.name)) throw new Error(`missing checksum for ${asset.name}`);
    const actual = await sha256(path.join(dir, asset.name));
    if (actual !== expected.get(asset.name)) throw new Error(`checksum mismatch for ${asset.name}`);
  }
  if (!expected.has('release.json')) throw new Error('missing checksum for release.json');
  const actualRelease = await sha256(path.join(dir, 'release.json'));
  if (actualRelease !== expected.get('release.json')) throw new Error('checksum mismatch for release.json');
};

const download = async (url, destination) => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`download failed (${response.status}) for ${url}`);
  await mkdir(path.dirname(destination), { recursive: true });
  await pipeline(response.body, createWriteStream(destination));
};

const workDir = releaseDir ? null : await mkdtemp(path.join(tmpdir(), 'hermes-browser-release-'));
let dir = releaseDir;
let manifest;
try {
  if (releaseDir) {
    manifest = JSON.parse(await readFile(path.join(releaseDir, 'release.json'), 'utf8'));
  } else if (hasGh) {
    const ghArgs = ['release', 'download'];
    if (tag === 'latest') ghArgs.push('--pattern', '*');
    else ghArgs.push(tag);
    ghArgs.push('--repo', repo, '--dir', workDir);
    const downloaded = spawnSync('gh', ghArgs, { cwd: root, encoding: 'utf8' });
    if (downloaded.status !== 0) throw new Error(`gh release download failed:\n${downloaded.stderr || downloaded.stdout}`);
    dir = workDir;
    manifest = JSON.parse(await readFile(path.join(workDir, 'release.json'), 'utf8'));
  } else {
    const releaseJsonUrl = `https://github.com/${repo}/releases/${tag === 'latest' ? 'latest/download' : `download/${tag}`}/release.json`;
    const response = await fetch(releaseJsonUrl);
    if (!response.ok) {
      throw new Error(`release manifest not found (${response.status}): ${releaseJsonUrl}\nFor a private repository, install/configure gh and re-run, or use --release-dir with a downloaded release.`);
    }
    const releaseJsonPath = path.join(workDir, 'release.json');
    await writeFile(releaseJsonPath, await response.text());
    manifest = JSON.parse(await readFile(releaseJsonPath, 'utf8'));
    dir = workDir;
    for (const asset of manifest.assets) {
      const destination = path.join(workDir, asset.name);
      await download(asset.url, destination);
    }
    const checksumsUrl = `https://github.com/${repo}/releases/download/${tag}/${manifest.checksums}`;
    await download(checksumsUrl, path.join(workDir, manifest.checksums));
  }
  await verifyChecksums(dir, manifest);
  if (version && manifest.version !== version) throw new Error(`release ${manifest.version} does not match requested ${version}`);
  if (tag !== 'latest' && manifest.tag !== tag) throw new Error(`release manifest tag ${manifest.tag} does not match ${tag}`);

  console.log(`Release: ${manifest.version} (${manifest.tag}) commit ${manifest.commit}`);
  console.log(`Plugin: ${manifest.plugin.name} @ ${manifest.plugin.ref}`);
  console.log(`Skills: ${manifest.skills.map((skill) => skill.name).join(', ')}`);
  console.log(`Extension: ${manifest.extension.asset}`);

  const pluginInstall = `hermes plugins install --ref ${manifest.plugin.ref} --force --enable ${manifest.plugin.name}`;
  const skillCommands = [
    `hermes skills tap remove ${repo}`,
    `hermes skills tap add ${repo}@${manifest.commit}`,
    ...manifest.skills.map((skill) => `hermes skills install ${repo}/${skill.name} --yes`),
  ];
  const extensionTarget = path.join(extensionDir, `hermes-browser-${manifest.version}`);

  if (!apply) {
    console.log('\nDry run. Re-run with --apply to install/update.');
    console.log(`  ${pluginInstall}`);
    for (const command of skillCommands) console.log(`  ${command}`);
    console.log(`  unzip -q ${manifest.extension.asset} -d ${extensionTarget}`);
    console.log(`\nAssets are verified against ${manifest.checksums}.`);
    process.exit(0);
  }

  if (!skipPlugin) {
    run('hermes', ['plugins', 'install', '--ref', manifest.plugin.ref, '--force', '--enable', manifest.plugin.name]);
  }

  if (!skipSkills) {
    for (const target of [repo, `${repo}@${manifest.commit}`]) {
      const removed = attempt('hermes', ['skills', 'tap', 'remove', target]);
      if (removed.status === 0) break;
    }
    run('hermes', ['skills', 'tap', 'add', `${repo}@${manifest.commit}`]);
    for (const skill of manifest.skills) {
      run('hermes', ['skills', 'install', `${repo}/${skill.name}`, '--yes']);
    }
  }

  if (!skipExtension) {
    await rm(extensionTarget, { recursive: true, force: true });
    await mkdir(extensionTarget, { recursive: true });
    run('unzip', ['-q', path.join(dir, manifest.extension.asset), '-d', extensionTarget]);
  }

  if (!skipPlugin) {
    const shown = capture('hermes', ['plugins', 'show', path.basename(repo)]);
    if (!shown.includes(manifest.version)) throw new Error(`plugin version verification failed: ${manifest.version} not found in plugins show`);
  }
  if (!skipSkills) {
    const skills = capture('hermes', ['skills', 'list']);
    const pluginSkillsRoot = path.join(homedir(), '.hermes/plugins', path.basename(repo), 'skills');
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
  console.log('\nNext: load/update the extension folder in chrome://extensions, restart Hermes/gateway, then run browser_setup/browser_status.');
} finally {
  if (workDir) await rm(workDir, { recursive: true, force: true });
}