#!/usr/bin/env node
// Official Hermes plugin install from the Git remote, with a fail-closed
// Plugin Guard preflight. Reviewed scanner cautions use stable rule/path
// identities, never workflow line numbers. Only an exact reviewed set can
// activate --force; a caller-supplied --force never widens that set.
//
// Default (plan/verify): verify the installed plugin and print the command.
// --apply: validate the exact local HEAD, back up the synthetic-or-real plugin
// root only after scanner acceptance, install, verify, and restore on failure.

import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expectedTools } from './expected-tools.mjs';
import { assertNoSymbolicLinkComponents, isPathWithin } from './path-identity.mjs';
import { toolSpawnSync } from './tool-executable.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoUrl = 'https://github.com/benoitpetit/hermes-browser.git';

// Identity = severity + rule + canonical repository-relative path. Line/column
// numbers are deliberately excluded so moving a reviewed line changes nothing.
// Aliases are limited to path spellings emitted by known Hermes scanner versions.
export const REVIEWED_SCANNER_FINDINGS = Object.freeze([
  Object.freeze({
    severity: 'dangerous',
    rule: 'read_secrets_file',
    path: 'vendor/axe-core.min.js',
    aliases: Object.freeze(['axe-core.min.js']),
    identity: 'dangerous:read_secrets_file:vendor/axe-core.min.js',
    finding: 'dangerous: read_secrets_file (vendor/axe-core.min.js)',
    reason: 'The reviewed vendored single-line axe-core bundle matches text without reading a secrets file.',
  }),
  Object.freeze({
    severity: 'dangerous',
    rule: 'setuid_setgid',
    path: '.github/workflows/test.yml',
    aliases: Object.freeze(['test.yml']),
    identity: 'dangerous:setuid_setgid:.github/workflows/test.yml',
    finding: 'dangerous: setuid_setgid (.github/workflows/test.yml)',
    reason: 'The reviewed CI step sets the setuid bit on Chrome\'s documented sandbox helper.',
  }),
]);

const SCANNER_CORRECTION = 'Correct the Plugin Guard rule or obtain a new source review for every unreviewed identity. Caller-supplied --force is not authorization and cannot bypass this preflight.';

const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const within = (parent, candidate) => isPathWithin(parent, candidate);

export function normalizeScannerPath(value) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.includes('\\')) {
    throw new Error('scanner finding has an invalid path identity');
  }
  const candidate = value.trim().replace(/^\.\//, '');
  if (path.posix.isAbsolute(candidate) || path.win32.isAbsolute(candidate) || /^[a-zA-Z]:/.test(candidate)) {
    throw new Error('scanner finding path must be repository-relative');
  }
  const normalized = path.posix.normalize(candidate);
  if (normalized === '..' || normalized.startsWith('../') || normalized === '.') {
    throw new Error('scanner finding path escapes the repository');
  }
  return normalized;
}

function parseFindingText(text) {
  const source = String(text ?? '');
  if (!source.trim()) return [];
  const findings = [];
  const pattern = /([A-Za-z][A-Za-z0-9_.-]*)\s*\(([^()\r\n]+?):(\d+)\)/g;
  let match;
  let severity = 'unknown';
  let previousEnd = 0;
  while ((match = pattern.exec(source)) !== null) {
    const prefix = source.slice(previousEnd, match.index);
    const severityMatch = prefix.match(/(dangerous|critical|error|warning|high|medium|low|info)\s*:\s*$/i);
    if (severityMatch) severity = severityMatch[1].toLowerCase();
    try {
      findings.push({
        severity,
        rule: match[1],
        path: normalizeScannerPath(match[2]),
      });
    } catch {
      findings.push({ severity: 'unknown', rule: 'invalid-path', path: 'invalid' });
    }
    previousEnd = pattern.lastIndex;
  }
  const residual = source
    .replace(pattern, '')
    .replace(/\b(?:dangerous|critical|error|warning|high|medium|low|info)\s*:/gi, '')
    .replace(/[\s,;|]/g, '');
  if (!findings.length || residual) {
    findings.push({ severity: 'unknown', rule: 'unparsed-scanner-detail', path: 'invalid' });
  }
  return findings;
}

function structuredFinding(value, inheritedSeverity = 'unknown') {
  if (!isRecord(value)) return null;
  if (typeof value.finding === 'string') return null;
  const rule = value.rule ?? value.ruleId ?? value.rule_id ?? value.check ?? value.type;
  const location = isRecord(value.location) ? value.location : {};
  const file = value.path ?? value.file ?? value.filename ?? location.path ?? location.file;
  if (typeof rule !== 'string' || typeof file !== 'string') return null;
  try {
    return {
      severity: String(value.severity ?? value.level ?? inheritedSeverity).toLowerCase(),
      rule,
      path: normalizeScannerPath(file),
    };
  } catch {
    return { severity: 'unknown', rule: 'invalid-path', path: 'invalid' };
  }
}

export function extractScannerFindings(report) {
  if (!isRecord(report)) throw new Error('malformed scanner report');
  const checks = Array.isArray(report.checks) ? report.checks.filter(isRecord) : [];
  const securityChecks = checks.filter((check) => String(check.name ?? '').toLowerCase().replace(/[_-]/g, ' ') === 'security scan');
  const structured = [];
  const collections = [
    report.findings,
    isRecord(report.security) ? report.security.findings : null,
    ...securityChecks.map((check) => check.findings),
  ];
  for (const collection of collections) {
    if (!Array.isArray(collection)) continue;
    for (const value of collection) {
      if (typeof value === 'string') structured.push(...parseFindingText(value));
      else {
        const finding = structuredFinding(value);
        if (finding) structured.push(finding);
        else if (isRecord(value) && typeof value.finding === 'string') structured.push(...parseFindingText(value.finding));
        else structured.push({ severity: 'unknown', rule: 'unparsed-finding', path: 'invalid' });
      }
    }
  }
  if (structured.length) return structured;
  const findings = [];
  for (const check of securityChecks) {
    if (typeof check.detail === 'string' && check.detail.trim()) findings.push(...parseFindingText(check.detail));
  }
  if (!findings.length && typeof report.detail === 'string') findings.push(...parseFindingText(report.detail));
  return findings;
}

function reviewedScannerIdentity(severity, rule, findingPath, sourceRoot) {
  const direct = REVIEWED_SCANNER_FINDINGS.find((entry) => entry.severity === severity
    && entry.rule === rule && entry.path === findingPath);
  if (direct || !sourceRoot) return direct ?? null;
  const alias = REVIEWED_SCANNER_FINDINGS.find((entry) => entry.severity === severity
    && entry.rule === rule && entry.aliases.includes(findingPath));
  if (!alias) return null;
  const resolvedRoot = path.resolve(sourceRoot);
  const aliasPath = path.resolve(resolvedRoot, findingPath);
  const reviewedPath = path.resolve(resolvedRoot, alias.path);
  if (!within(resolvedRoot, aliasPath) || !within(resolvedRoot, reviewedPath)) return null;
  // A basename alias is accepted only when it cannot name a different real
  // source file and the canonical reviewed file is present. Otherwise the
  // alias is ambiguous and fails closed rather than inheriting review.
  if (existsSync(aliasPath)) return null;
  try {
    return statSync(reviewedPath).isFile() ? alias : null;
  } catch {
    return null;
  }
}

export function evaluateScannerReport(report, { forceRequested = false, sourceRoot = null } = {}) {
  if (!isRecord(report)) {
    return { allowInstall: false, useForce: false, findings: [], unreviewed: ['malformed scanner report'], reason: 'malformed scanner report', forceRequested };
  }
  const checks = Array.isArray(report.checks) ? report.checks.filter(isRecord) : [];
  const securityChecks = checks.filter((check) => String(check.name ?? '').toLowerCase().replace(/[_-]/g, ' ') === 'security scan');
  const otherFailures = checks.filter((check) => check.ok === false && !securityChecks.includes(check));
  let findings;
  try {
    findings = extractScannerFindings(report);
  } catch {
    findings = [{ severity: 'unknown', rule: ' malformed-report', path: 'invalid' }];
  }
  const unreviewed = [...otherFailures.map((check) => `other check: ${String(check.name ?? 'unknown')}`)];
  const seen = new Set();
  const identities = [];
  for (const finding of findings) {
    const severity = String(finding.severity ?? 'unknown').toLowerCase();
    const rule = String(finding.rule ?? 'unknown');
    let findingPath = 'invalid';
    try { findingPath = normalizeScannerPath(finding.path); } catch {}
    const reviewed = reviewedScannerIdentity(severity, rule, findingPath, sourceRoot);
    const identity = reviewed?.identity ?? `${severity}:${rule}:${findingPath}`;
    identities.push(identity);
    if (!reviewed || seen.has(identity)) unreviewed.push(identity);
    seen.add(identity);
  }
  const securityFailed = securityChecks.some((check) => check.ok === false);
  const clean = report.ok === true && !securityFailed && otherFailures.length === 0 && findings.length === 0;
  const reviewedOnly = report.ok === false && securityFailed && otherFailures.length === 0
    && findings.length > 0 && unreviewed.length === 0;
  const allowInstall = clean || reviewedOnly;
  return {
    allowInstall,
    // Force is derived only from the exact reviewed set. forceRequested is
    // recorded for audit but has no authority over either decision.
    useForce: reviewedOnly,
    findings: identities,
    unreviewed,
    reason: clean
      ? 'scanner report is clean'
      : reviewedOnly
        ? 'every finding matches a reviewed stable identity; force is gated by this preflight'
        : `installation blocked: ${unreviewed.join(', ') || 'missing or inconsistent security scan result'}`,
    forceRequested,
  };
}

export function officialInstallArgs(ref, { useForce = false } = {}) {
  if (typeof ref !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(ref) || ref.includes('..')) {
    throw new Error('invalid pinned ref');
  }
  return [
    'plugins', 'install', repoUrl, '--ref', ref,
    ...(useForce ? ['--force'] : []),
    '--enable',
  ];
}

export function validateInstallerRootPaths({ repoRoot, pluginRoot, backupDir, homeDir = homedir() }) {
  const resolved = {
    repoRoot: path.resolve(repoRoot),
    pluginRoot: path.resolve(pluginRoot),
    backupDir: path.resolve(backupDir),
    homeDir: path.resolve(homeDir),
  };
  const { repoRoot: repo, pluginRoot: plugin, backupDir: backup, homeDir: home } = resolved;
  if (path.basename(plugin) !== 'hermes-browser') throw new Error('plugin root deletion root must be the intended hermes-browser directory');
  for (const [label, value] of [['plugin root', plugin], ['backup root', backup]]) {
    if (value === path.parse(value).root || value === home || value === repo) throw new Error(`${label} deletion root mismatch`);
  }
  if (within(repo, plugin) || within(plugin, repo)) throw new Error('plugin root and repository root must be disjoint');
  if (within(repo, backup) || within(backup, repo)) throw new Error('backup root and repository root must be disjoint');
  if (within(plugin, backup) || within(backup, plugin)) throw new Error('plugin and backup deletion roots must be disjoint');
  return resolved;
}

async function existingDirectory(value, label) {
  const info = await lstat(value).catch(() => null);
  if (!info) return false;
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`${label} deletion root must be a real directory, not a symlink`);
  await assertNoSymbolicLinkComponents(value);
  return true;
}

export async function assertOfficialInstallerRoots(options) {
  const resolved = validateInstallerRootPaths(options);
  if (!await existingDirectory(resolved.pluginRoot, 'plugin root')) throw new Error('installed plugin root is missing');
  const pkg = JSON.parse(await readFile(path.join(resolved.pluginRoot, 'package.json'), 'utf8'));
  if (pkg.name !== 'hermes-browser') throw new Error('plugin root package identity mismatch');
  await existingDirectory(resolved.backupDir, 'backup root');
  return resolved;
}

const sha256 = async (file) => createHash('sha256').update(await readFile(file)).digest('hex');

function printKnownCautions() {
  console.log('KNOWN SCANNER CAUTIONS (reviewed stable identities; line numbers are not identities):');
  for (const item of REVIEWED_SCANNER_FINDINGS) {
    console.log(`  - ${item.finding}`);
    console.log(`    ${item.reason}`);
  }
  console.log(`\n${SCANNER_CORRECTION}`);
}

async function main(argv = process.argv.slice(2)) {
  const apply = argv.includes('--apply');
  const forceRequested = argv.includes('--force');
  const refIndex = argv.indexOf('--ref');
  const requestedRef = refIndex >= 0 ? argv[refIndex + 1] : null;
  for (const arg of argv) {
    if (!['--apply', '--force', '--ref', requestedRef].includes(arg)) throw new Error(`unknown installer argument: ${arg}`);
  }
  if (refIndex >= 0 && !requestedRef) throw new Error('--ref requires a value');

  const headResult = toolSpawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
  if (headResult.status !== 0) throw new Error('unable to resolve the repo HEAD');
  const head = headResult.stdout.trim();
  const ref = requestedRef ?? head;
  officialInstallArgs(ref); // Validate before any scanner or install side effect.
  if (apply && ref !== head) {
    console.error('OFFICIAL INSTALL: BLOCKED (exit 2): the scanner preflight covers only the exact local HEAD; fetch and review that ref separately.');
    return 2;
  }

  const paths = await assertOfficialInstallerRoots({
    repoRoot: root,
    pluginRoot: process.env.HERMES_BROWSER_PLUGIN_ROOT ?? path.join(homedir(), '.hermes/plugins/hermes-browser'),
    backupDir: process.env.HERMES_BROWSER_BACKUP_DIR ?? path.join(homedir(), '.hermes/cache/scratch'),
  });
  const { pluginRoot, backupDir } = paths;

  let evaluation = { allowInstall: true, useForce: false, findings: [], unreviewed: [], reason: 'plan mode' };
  let scannerOutput = '';
  if (apply) {
    const scanned = toolSpawnSync('hermes', ['plugins', 'validate', '.', '--json'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
      timeout: 300000,
    });
    scannerOutput = `${scanned.stdout ?? ''}\n${scanned.stderr ?? ''}`.trim();
    let report = null;
    try { report = JSON.parse(scannerOutput); } catch {}
    evaluation = evaluateScannerReport(report, { forceRequested, sourceRoot: root });
    if (!evaluation.allowInstall) {
      console.error(scannerOutput);
      console.error(`OFFICIAL INSTALL: BLOCKED (exit 2): ${evaluation.reason}`);
      printKnownCautions();
      return 2;
    }
    console.log(`Scanner preflight: ${evaluation.reason}`);
    if (evaluation.useForce) console.log('Reviewed scanner gate: --force is enabled only for the exact identities listed below.');
    printKnownCautions();
  }

  const pluginPkg = JSON.parse(await readFile(path.join(pluginRoot, 'package.json'), 'utf8'));
  const repoPkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const installedHash = await sha256(path.join(pluginRoot, 'server/standalone.cjs'));
  const repoHash = await sha256(path.join(root, 'server/standalone.cjs'));
  console.log(`official install target: ${repoUrl}@${ref}`);
  console.log(`installed plugin: ${pluginRoot} (version ${pluginPkg.version}, standalone ${installedHash.slice(0, 12)}...)`);
  console.log(`repo build: version ${repoPkg.version}, standalone ${repoHash.slice(0, 12)}...`);
  const installedSummary = `${repoPkg.version}, ${expectedTools.length} tools, bridge healthy`;
  const syncArgs = (verifyOnly) => [
    'scripts/sync-installed-plugin.mjs',
    '--plugin-root', pluginRoot,
    '--backup-dir', backupDir,
    ...(verifyOnly ? ['--verify-only'] : []),
  ];
  const verifyInstalled = async (timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    let last = '';
    while (Date.now() < deadline) {
      const result = toolSpawnSync('node', syncArgs(true), { cwd: root, encoding: 'utf8', timeout: 30000 });
      last = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim();
      if (result.status === 0) return true;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    console.error(last);
    return false;
  };

  if (!apply) {
    const verified = await verifyInstalled(15000);
    if (!verified) {
      console.error('\nOFFICIAL INSTALL PREFLIGHT: installed plugin is not verified/synced.');
      console.error('Run: npm run sync:plugin   (then re-run this preflight).');
      return 1;
    }
    console.log(`\nOFFICIAL INSTALL PREFLIGHT: installed plugin verified/synced (${installedSummary}).`);
    console.log(`Official command after scanner acceptance: hermes ${officialInstallArgs(ref).join(' ')}`);
    console.log('A reviewed finding set may add --force only through the apply-time scanner gate; caller --force has no authority.');
    console.log('\nThe official install is not attempted in plan mode.');
    printKnownCautions();
    return 0;
  }

  await mkdir(backupDir, { recursive: true });
  await assertOfficialInstallerRoots(paths);
  const backupPath = await mkdtemp(path.join(backupDir, 'hermes-browser-plugin-official-backup-'));
  await rm(backupPath, { recursive: true, force: false });
  await cp(pluginRoot, backupPath, { recursive: true, force: false, errorOnExist: true });
  console.log(`\nbackup: ${backupPath}`);

  const restore = async () => {
    // Revalidate the lexical roots and the backup immediately before recursive
    // deletion. A failed installer may have removed the plugin directory.
    validateInstallerRootPaths(paths);
    await existingDirectory(backupDir, 'backup root');
    if (path.dirname(backupPath) !== backupDir || !path.basename(backupPath).startsWith('hermes-browser-plugin-official-backup-')) {
      throw new Error('backup deletion root mismatch');
    }
    if (!await existingDirectory(backupPath, 'backup root')) throw new Error('backup root is missing');
    const backupPkg = JSON.parse(await readFile(path.join(backupPath, 'package.json'), 'utf8'));
    if (backupPkg.name !== 'hermes-browser') throw new Error('backup package identity mismatch');
    await existingDirectory(path.dirname(pluginRoot), 'plugin parent');
    if (await existingDirectory(pluginRoot, 'plugin root')) {
      const current = JSON.parse(await readFile(path.join(pluginRoot, 'package.json'), 'utf8'));
      if (current.name !== 'hermes-browser') throw new Error('plugin root package identity changed; restore refused');
    }
    await rm(pluginRoot, { recursive: true, force: true });
    await cp(backupPath, pluginRoot, { recursive: true });
  };
  const resync = () => toolSpawnSync('node', syncArgs(false), { cwd: root, encoding: 'utf8', timeout: 300000 });

  const result = toolSpawnSync('hermes', officialInstallArgs(ref, { useForce: evaluation.useForce }), {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
    timeout: 300000,
  });
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim();
  if (result.status === 0) {
    const verified = await verifyInstalled(90000);
    if (verified) {
      console.log(`\nOFFICIAL INSTALL: OK — installed plugin verified/synced (${installedSummary}).`);
      console.log(`backup (pre-install): ${backupPath}`);
      return 0;
    }
    console.error('\nOFFICIAL INSTALL: install returned success but verification failed; restoring backup...');
  } else {
    console.log(output);
    console.error(`\nOFFICIAL INSTALL: FAILED (exit ${result.status ?? 'error'}); restoring backup...`);
  }
  await restore().catch((error) => console.error(`restore failed: ${error.message}`));
  const resynced = resync();
  if (resynced.status === 0) console.error(`restored/synced to the repo build ${repoPkg.version}; the official install was not kept.`);
  else console.error(`resync failed: ${resynced.stderr?.trim() ?? resynced.stdout?.trim() ?? 'unknown'}`);
  return 1;
}

export { main };

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    console.error(`install official failed: ${error.message}`);
    process.exitCode = 1;
  });
}
