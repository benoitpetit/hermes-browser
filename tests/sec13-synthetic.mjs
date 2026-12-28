// Synthetic-only fixtures for LOCAL SEC-13 installer tests. No helper in this
// file invokes Hermes, a browser, a real home, or a network service.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { writeFakeExecutable } from './fake-bin.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, makeZip } from '../scripts/zip.mjs';
export { crc32, makeZip } from '../scripts/zip.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SEC13_VERSION = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;
export const SEC13_COMMIT = 'a'.repeat(40);
export const SEC13_REPO = 'benoitpetit/hermes-browser';

export const sha256 = (data) => createHash('sha256').update(data).digest('hex');

export function validExtensionEntries() {
  return [
    { name: 'manifest.json', data: `${JSON.stringify({ manifest_version: 3, name: 'synthetic', version: SEC13_VERSION })}\n` },
    { name: 'options.js', data: '// synthetic extension fixture\n' },
    { name: 'icons/', data: '', mode: 0o40755 },
    { name: 'icons/icon16.png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
  ];
}

export function baseReleaseManifest() {
  const tag = `v${SEC13_VERSION}`;
  const names = [
    ['extension', `hermes-browser-extension-${SEC13_VERSION}.zip`],
    ['skills', `hermes-browser-skills-${SEC13_VERSION}.zip`],
    ['standalone', `hermes-browser-standalone-${SEC13_VERSION}.cjs`],
  ];
  return {
    schema: 'hermes-browser-release/v1',
    version: SEC13_VERSION,
    tag,
    commit: SEC13_COMMIT,
    artifactFamily: 'hermes-browser',
    artifactVersion: SEC13_VERSION,
    plugin: { name: SEC13_REPO, ref: SEC13_COMMIT },
    skills: [],
    extension: { asset: names[0][1] },
    assets: names.map(([kind, name]) => ({
      name,
      kind,
      url: `https://github.com/${SEC13_REPO}/releases/download/${tag}/${name}`,
      artifactVersion: SEC13_VERSION,
      size: 0,
      sha256: '0'.repeat(64),
    })),
    manifest: 'release.json',
    checksums: 'checksums.sha256',
  };
}

export async function writeReleaseFixture(dir, manifest = baseReleaseManifest(), entries = validExtensionEntries(), assetOverrides = new Map()) {
  await mkdir(dir, { recursive: true });
  const assetData = new Map([
    [manifest.assets[0].name, makeZip(entries)],
    [manifest.assets[1].name, makeZip([{ name: 'hermes-browser/SKILL.md', data: '# synthetic\n' }])],
    [manifest.assets[2].name, Buffer.from('// synthetic standalone fixture\n')],
  ]);
  for (const [name, data] of assetOverrides) assetData.set(name, data);
  for (const asset of manifest.assets) {
    const data = assetData.get(asset.name);
    if (!data) throw new Error(`No synthetic data for ${asset.name}`);
    asset.size = data.length;
    asset.sha256 = sha256(data);
    await writeFile(path.join(dir, asset.name), data);
  }
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  await writeFile(path.join(dir, 'release.json'), manifestText);
  const lines = manifest.assets.map((asset) => `${sha256(assetData.get(asset.name))}  ${asset.name}`);
  lines.push(`${sha256(manifestText)}  release.json`);
  await writeFile(path.join(dir, manifest.checksums), `${lines.join('\n')}\n`);
  return { assetData, manifestText };
}

export async function resealReleaseJson(dir, mutate) {
  const releasePath = path.join(dir, 'release.json');
  const manifest = JSON.parse(await readFile(releasePath, 'utf8'));
  const checksumsPath = path.join(dir, manifest.checksums ?? 'checksums.sha256');
  mutate(manifest);
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  await writeFile(releasePath, text);
  const lines = (await readFile(checksumsPath, 'utf8')).split('\n').filter(Boolean);
  const sealed = lines.map((line) => line.endsWith('  release.json') ? `${sha256(text)}  release.json` : line);
  await writeFile(checksumsPath, `${sealed.join('\n')}\n`);
  return manifest;
}

export async function makeFakeBin(dir, { scanReport = '{"ok":true,"checks":[]}' } = {}) {
  await mkdir(dir, { recursive: true });
  const hermes = await writeFakeExecutable(dir, 'hermes', `
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_HERMES_LOG, args.join(' ') + '\\n');
const pair = args.slice(0, 2).join(' ');
if (pair === 'plugins validate') {
  process.stdout.write(process.env.FAKE_SCAN_REPORT ?? ${JSON.stringify(scanReport)});
  process.exit(Number(process.env.FAKE_VALIDATE_STATUS ?? 0));
}
if (pair === 'plugins install') {
  console.error('synthetic install stop');
  process.exit(1);
}
if (pair === 'plugins show') {
  process.stdout.write('${SEC13_VERSION}\\n');
  process.exit(0);
}
process.exit(0);
`);
  const gh = await writeFakeExecutable(dir, 'gh', 'process.exit(1);\n');
  const node = await writeFakeExecutable(dir, 'node', 'process.exit(0);\n');
  const git = await writeFakeExecutable(dir, 'git', `process.stdout.write('${SEC13_COMMIT}\\n');\n`);
  return { hermes: hermes.posix, gh: gh.posix, node: node.posix, git: git.posix, scanReport };
}
