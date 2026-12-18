#!/usr/bin/env node
// Ensure a non-branded Chrome for Testing build is available and print its path.
// Chrome for Testing is the CI fallback when system Chrome cannot load the
// extension (branded Chrome) or crashes before opening DevTools (distro
// Chromium). The build is downloaded once per output directory and verified
// against a pinned SHA-256 for the default linux64 build, or against the
// checksum published by Chrome for Testing when one is available.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, chmod, constants as fsConstants, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

export const DEFAULT_VERSION = '159.0.8154.112';
// SHA-256 of the pinned linux64 archive; Chrome for Testing artifacts are
// immutable, so the default build stays verifiable without a checksum API.
const PINNED_SHA256 = { linux64: '6b10f4a9d82f26bff4c2ad4884f3ff955245de7cd8c9ec0745eee485fdd2f4eb' };
const MANIFEST_URL = 'https://googlechromelabs.github.io/chrome-for-testing/known-good-versions-with-downloads.json';

export function platformTarget() {
  if (process.platform === 'linux') return { id: 'linux64', directory: 'chrome-linux64', binary: 'chrome' };
  if (process.platform === 'darwin') {
    return process.arch === 'arm64'
      ? { id: 'mac-arm64', directory: 'chrome-mac-arm64', binary: path.join('Chromium.app', 'Contents', 'MacOS', 'Chromium') }
      : { id: 'mac-x64', directory: 'chrome-mac-x64', binary: path.join('Chromium.app', 'Contents', 'MacOS', 'Chromium') };
  }
  if (process.platform === 'win32') return { id: 'win64', directory: 'chrome-win64', binary: 'chrome.exe' };
  throw new Error(`Unsupported platform: ${process.platform}/${process.arch}`);
}

export function chromeBinaryPath(outDir, version, target = platformTarget()) {
  return path.join(outDir, version, target.directory, target.binary);
}

async function getJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`GET ${url} failed (${response.status})`);
  return response.json();
}

async function download(url, destination) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`GET ${url} failed (${response.status})`);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(destination));
}

async function sha256(filePath) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

function extract(zipPath, destination) {
  const unzip = spawnSync('unzip', ['-q', zipPath, '-d', destination]);
  if (unzip.status === 0) return;
  const python = spawnSync('python3', ['-m', 'zipfile', '-e', zipPath, destination]);
  if (python.status === 0) return;
  throw new Error(`Unable to extract ${zipPath}: ${unzip.stderr || python.stderr}`);
}

async function main() {
  const outDir = path.resolve(process.argv[2] ?? path.join(tmpdir(), 'hermes-chrome-for-testing'));
  const version = process.argv[3] ?? process.env.CFT_VERSION ?? DEFAULT_VERSION;
  const target = platformTarget();
  const binary = chromeBinaryPath(outDir, version, target);
  try {
    await access(binary, fsConstants.X_OK);
    process.stdout.write(`${binary}\n`);
    return;
  } catch {
    // download and extract below
  }

  const versionDir = path.join(outDir, version);
  await mkdir(versionDir, { recursive: true });
  const manifest = await getJson(MANIFEST_URL);
  const entry = manifest.versions.find((item) => item.version === version);
  const artifact = entry?.downloads.chrome.find((item) => item.platform === target.id);
  if (!artifact) throw new Error(`No Chrome for Testing ${target.id} build for ${version}`);
  const expected = (version === DEFAULT_VERSION && target.id === 'linux64' ? PINNED_SHA256.linux64 : null) ?? artifact.sha256;
  if (!expected) throw new Error(`No checksum published for ${artifact.url}`);

  const zipPath = path.join(await mkdtemp(path.join(tmpdir(), 'cf-chrome-')), `${target.id}.zip`);
  try {
    await download(artifact.url, zipPath);
    const digest = await sha256(zipPath);
    if (digest !== expected) throw new Error(`Checksum mismatch for ${artifact.url}`);
    extract(zipPath, versionDir);
    if (process.platform !== 'win32') await chmod(binary, 0o755).catch(() => {});
    await access(binary, fsConstants.X_OK);
  } finally {
    await rm(zipPath, { force: true });
  }
  process.stdout.write(`${binary}\n`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    process.stderr.write(`fetch-chrome-for-testing: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}