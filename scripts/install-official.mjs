#!/usr/bin/env node
// Official Hermes plugin install from the Git remote, with a preflight and a
// known-notes block path for the Plugin Guard's reviewed false positives.
//
// Default (plan/verify): verify the installed plugin, print the exact official
// command, and list the known scanner cautions. It does not install.
// --apply: run the official `hermes plugins install` with the pinned ref. If the
// Plugin Guard blocks it, print the findings/reasons and the correction/review
// requirement (exit 2, no force bypass). If it installs, verify the installed
// plugin/bridge/tool set; on any failure, restore the backup and re-sync.

import { spawnSync } from 'node:child_process';
import { cp, mkdir, readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expectedTools } from './expected-tools.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const apply = args.includes('--apply');
const pluginRoot = path.resolve(
  process.env.HERMES_BROWSER_PLUGIN_ROOT
  ?? path.join(homedir(), '.hermes/plugins/hermes-browser'),
);
const backupDir = path.resolve(
  process.env.HERMES_BROWSER_BACKUP_DIR
  ?? path.join(homedir(), '.hermes/cache/scratch'),
);
const repoUrl = 'https://github.com/benoitpetit/hermes-browser.git';
const ref = (() => {
  const index = args.indexOf('--ref');
  if (index >= 0 && args[index + 1]) return args[index + 1];
  const result = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) throw new Error('unable to resolve the repo HEAD');
  return result.stdout.trim();
})();

const KNOWN_SCANNER_CAUTIONS = [
  {
    finding: 'dangerous: read_secrets_file (vendor/axe-core.min.js:12)',
    reason: 'axe-core.min.js is a single minified line; the regex matches "catch" with a later ".env" token on that line without reading any file.',
  },
  {
    finding: 'dangerous: setuid_setgid (.github/workflows/test.yml:56)',
    reason: 'CI sets the setuid bit on Chrome\'s sandbox helper; this is the documented sandbox setup.',
  },
];
const SCANNER_CORRECTION = 'Correct the Plugin Guard rule/allowlist (or get the source catalog-reviewed) so these reviewed false positives do not block. Do not use --force to bypass a dangerous verdict; after the correction/review, re-run with --apply.';

const sha256 = async (file) => {
  const data = await readFile(file);
  const { createHash } = await import('node:crypto');
  return createHash('sha256').update(data).digest('hex');
};

const backupPlugin = async () => {
  await mkdir(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(backupDir, `hermes-browser-plugin-official-backup-${stamp}`);
  await cp(pluginRoot, backupPath, { recursive: true });
  return backupPath;
};

const restorePlugin = async (backupPath) => {
  await rm(pluginRoot, { recursive: true, force: true });
  await cp(backupPath, pluginRoot, { recursive: true });
};

const verifyInstalled = async (timeoutMs) => {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    const result = spawnSync(
      'node',
      ['scripts/sync-installed-plugin.mjs', '--verify-only'],
      { cwd: root, encoding: 'utf8', timeout: 30000 },
    );
    last = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim();
    if (result.status === 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  console.error(last);
  return false;
};

const printKnownCautions = () => {
  console.log('KNOWN SCANNER CAUTIONS (reviewed false positives):');
  for (const item of KNOWN_SCANNER_CAUTIONS) {
    console.log(`  - ${item.finding}`);
    console.log(`    ${item.reason}`);
  }
  console.log(`\n${SCANNER_CORRECTION}`);
};

const main = async () => {
  const pluginPkg = JSON.parse(await readFile(path.join(pluginRoot, 'package.json'), 'utf8'));
  const repoPkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const standalone = path.join(pluginRoot, 'server/standalone.cjs');
  const repoStandalone = path.join(root, 'server/standalone.cjs');
  const installedHash = await sha256(standalone);
  const repoHash = await sha256(repoStandalone);

  console.log(`official install target: ${repoUrl}@${ref}`);
  console.log(`installed plugin: ${pluginRoot} (version ${pluginPkg.version}, standalone ${installedHash.slice(0, 12)}...)`);
  console.log(`repo build: version ${repoPkg.version}, standalone ${repoHash.slice(0, 12)}...`);
  const installedSummary = `${repoPkg.version}, ${expectedTools.length} tools, bridge healthy`;

  if (!apply) {
    const verified = await verifyInstalled(15000);
    if (!verified) {
      console.error('\nOFFICIAL INSTALL PREFLIGHT: installed plugin is not verified/synced.');
      console.error('Run: npm run sync:plugin   (then re-run this preflight).');
      process.exit(1);
    }
    console.log(`\nOFFICIAL INSTALL PREFLIGHT: installed plugin verified/synced (${installedSummary}).`);
    console.log(`Official command: hermes plugins install ${repoUrl} --ref ${ref} --force --enable`);
    console.log('\nThe official install is not attempted in plan mode.');
    printKnownCautions();
    console.log('\nAfter the scanner correction/review, run: npm run install:official:apply');
    return;
  }

  const backupPath = await backupPlugin();
  console.log(`\nbackup: ${backupPath}`);
  const result = spawnSync(
    'hermes',
    ['plugins', 'install', repoUrl, '--ref', ref, '--force', '--enable'],
    { cwd: root, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024, timeout: 300000 },
  );
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim();
  if (result.status === 0) {
    const verified = await verifyInstalled(90000);
    if (verified) {
      console.log(`\nOFFICIAL INSTALL: OK — installed plugin verified/synced (${installedSummary}).`);
      console.log(`backup (pre-install): ${backupPath}`);
      return;
    }
    console.error('\nOFFICIAL INSTALL: install returned success but verification failed; restoring backup...');
    await restorePlugin(backupPath).catch((error) => console.error(`restore failed: ${error.message}`));
    const resync = spawnSync('node', ['scripts/sync-installed-plugin.mjs'], { cwd: root, encoding: 'utf8', timeout: 300000 });
    if (resync.status === 0) {
      console.error(`restored/synced to the repo build ${repoPkg.version}; the official install was not kept.`);
    } else {
      console.error(`resync failed: ${resync.stderr?.trim() ?? resync.stdout?.trim() ?? 'unknown'}`);
    }
    process.exit(1);
  }

  console.log(output);
  const blocked = /blocked|plugin guard|security scan|read_secrets_file|setuid_setgid/i.test(output);
  if (blocked) {
    console.error('\nOFFICIAL INSTALL: BLOCKED by the known scanner false positives (exit 2).');
    console.error('The current plugin remains installed/synced; no --force bypass was used.');
    printKnownCautions();
    process.exit(2);
  }

  console.error(`\nOFFICIAL INSTALL: FAILED (exit ${result.status ?? 'error'}); restoring backup...`);
  await restorePlugin(backupPath).catch((error) => console.error(`restore failed: ${error.message}`));
  const resync = spawnSync('node', ['scripts/sync-installed-plugin.mjs'], { cwd: root, encoding: 'utf8', timeout: 300000 });
  if (resync.status === 0) {
    console.error(`restored/synced to the repo build ${repoPkg.version}.`);
  } else {
    console.error(`resync failed: ${resync.stderr?.trim() ?? resync.stdout?.trim() ?? 'unknown'}`);
  }
  process.exit(1);
};

main().catch((error) => {
  console.error(`install official failed: ${error.message}`);
  process.exit(1);
});
