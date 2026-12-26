import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { ARTIFACT_FAMILY, ARTIFACT_VERSION } from './artifact-version.mjs';
import { resolveResourceRoots } from './resource-roots.mjs';

export const REA_PACKAGE_NAME = 'rea-agents';
export const REA_PACKAGE_VERSION = '7.2.0';
export const REA_PACKAGE_INTEGRITY = 'sha512-cI5q3PhNHIhvpKtY3tqkIDcdfo79S2gcM3xtzzkkz1YYqEyfk7uvu20niLCqvMqyS4Eel03cEfxzg3xj8Ku4pg==';
export const REA_NODE_ENGINES = '^22.23.4 || ^24.22.1 || >=26.12.1';
export const REA_SCRIPT_RELATIVE_PATH = 'scripts/rea.mjs';
export const REA_PROJECT_NAME = ARTIFACT_FAMILY;
export const REA_PROJECT_VERSION = ARTIFACT_VERSION;
export const REA_INSTALL_ARGS = Object.freeze(['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund']);
export const REA_DEPENDENCY_REMEDIATION = 'Run the reviewed scripts/install-release.mjs installer with --apply and without --skip-dependencies, then restart Hermes. Do not use npx or runtime network fetches.';

function packageManagerExecutable(command) {
  return ['npx', 'npx.cmd', 'npm', 'npm.cmd'].includes(path.basename(command).toLowerCase());
}

function validateNodePath(nodePath) {
  if (typeof nodePath !== 'string' || !path.isAbsolute(nodePath) || packageManagerExecutable(nodePath)) {
    throw new TypeError('REA execution requires an absolute Node.js executable, not npx/npm.');
  }
  return nodePath;
}

function parseVersion(value) {
  if (typeof value !== 'string') throw new TypeError('Node.js versions must be strings.');
  const match = value.trim().match(/^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!match) throw new TypeError(`Invalid Node.js version: ${value}`);
  return {
    major: Number(match[1]),
    minor: Number(match[2] ?? 0),
    patch: Number(match[3] ?? 0),
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

function comparePrerelease(left, right) {
  if (left.length === 0 || right.length === 0) {
    if (left.length === right.length) return 0;
    return left.length === 0 ? 1 : -1;
  }
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    if (left[index] === undefined) return -1;
    if (right[index] === undefined) return 1;
    if (left[index] === right[index]) continue;
    const leftNumeric = /^\d+$/.test(left[index]);
    const rightNumeric = /^\d+$/.test(right[index]);
    if (leftNumeric && rightNumeric) return Number(left[index]) < Number(right[index]) ? -1 : 1;
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    return left[index] < right[index] ? -1 : 1;
  }
  return 0;
}

function compareVersions(left, right) {
  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
  }
  return comparePrerelease(left.prerelease, right.prerelease);
}

function version(major, minor = 0, patch = 0) {
  return { major, minor, patch, prerelease: [] };
}

function comparatorMatches(actual, operator, expected) {
  const comparison = compareVersions(actual, expected);
  if (operator === '>=') return comparison >= 0;
  if (operator === '>') return comparison > 0;
  if (operator === '<=') return comparison <= 0;
  if (operator === '<') return comparison < 0;
  return comparison === 0;
}

function alternativeMatches(actual, source) {
  const normalized = source.trim().replace(/(>=|<=|\^|~|=|>|<)\s+/g, '$1');
  if (!normalized) throw new TypeError('Node.js engine ranges must not contain empty alternatives.');
  if (normalized === '*' || normalized.toLowerCase() === 'x') return true;
  const tokens = normalized.split(/\s+/);
  return tokens.every((token) => {
    const match = token.match(/^(>=|<=|\^|~|=|>|<)?(v?\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?)$/);
    if (!match) throw new TypeError(`Unsupported Node.js engine comparator: ${token}`);
    const operator = match[1] ?? '=';
    const expected = parseVersion(match[2]);
    if (operator === '^') {
      if (comparatorMatches(actual, '<', expected)) return false;
      const upper = expected.major > 0
        ? version(expected.major + 1)
        : expected.minor > 0
          ? version(0, expected.minor + 1)
          : version(0, 0, expected.patch + 1);
      return comparatorMatches(actual, '<', upper);
    }
    if (operator === '~') {
      if (comparatorMatches(actual, '<', expected)) return false;
      return comparatorMatches(actual, '<', version(expected.major, expected.minor + 1));
    }
    return comparatorMatches(actual, operator, expected);
  });
}

/** Evaluate the comparator forms used by REA's published Node engine range. */
export function nodeVersionSatisfies(nodeVersion, range = REA_NODE_ENGINES) {
  if (typeof range !== 'string' || !range.trim()) throw new TypeError('A Node.js engine range is required.');
  const actual = parseVersion(nodeVersion);
  return range.split('||').some((alternative) => alternativeMatches(actual, alternative));
}

export class ReaNodeUnsupportedError extends Error {
  constructor({ nodeVersion, requiredNode, reaVersion }) {
    super(`rea-agents@${reaVersion} requires Node.js ${requiredNode}; received ${nodeVersion}. External REA run/report is disabled on this runtime.`);
    this.name = 'ReaNodeUnsupportedError';
    this.code = 'REA_NODE_UNSUPPORTED';
    this.exitCode = 2;
    this.nodeVersion = nodeVersion;
    this.requiredNode = requiredNode;
    this.reaVersion = reaVersion;
  }

  toJSON() {
    return {
      error: {
        code: this.code,
        message: this.message,
        nodeVersion: this.nodeVersion,
        requiredNode: this.requiredNode,
        reaVersion: this.reaVersion,
      },
    };
  }
}

const DEPENDENCY_REASON_TEXT = Object.freeze({
  missing: 'the locked local package is not installed',
  'manifest-unreadable': 'project, lockfile, or installed package metadata is unreadable',
  'project-identity-mismatch': 'the project package name/version identity does not match',
  'lock-identity-mismatch': 'the lockfile root package name/version identity does not match',
  'dependency-pin-mismatch': 'the project and lockfile do not carry the exact REA dependency pin',
  'lock-version-mismatch': 'the lockfile REA version does not match',
  'lock-integrity-mismatch': 'the lockfile REA integrity does not match the reviewed pin',
  'lock-engine-mismatch': 'the lockfile REA Node.js engine range does not match',
  'installed-identity-mismatch': 'the installed REA package name/version identity does not match',
  'installed-engine-mismatch': 'the installed REA Node.js engine range does not match',
  'installed-executable-mismatch': 'the installed REA executable identity does not match',
});

export class ReaDependenciesMissingError extends Error {
  constructor({ reason = 'missing', cause } = {}) {
    const safeReason = Object.hasOwn(DEPENDENCY_REASON_TEXT, reason) ? reason : 'missing';
    super(`Local REA dependencies are missing or invalid: ${DEPENDENCY_REASON_TEXT[safeReason]}. Expected exact ${REA_PACKAGE_NAME}@${REA_PACKAGE_VERSION} with the reviewed lockfile integrity. ${REA_DEPENDENCY_REMEDIATION}`, { cause });
    this.name = 'ReaDependenciesMissingError';
    this.code = 'REA_DEPENDENCIES_MISSING';
    this.exitCode = 2;
    this.reason = safeReason;
    this.packageName = REA_PACKAGE_NAME;
    this.packageVersion = REA_PACKAGE_VERSION;
    this.reaVersion = REA_PACKAGE_VERSION;
    this.remediation = REA_DEPENDENCY_REMEDIATION;
  }

  toJSON() {
    return {
      error: {
        code: this.code,
        message: this.message,
        reason: this.reason,
        packageName: this.packageName,
        packageVersion: this.packageVersion,
        reaVersion: this.reaVersion,
        remediation: this.remediation,
      },
    };
  }
}

const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * Compare project and lockfile identity without reading or executing package code.
 * The returned problem messages are intended for build/install diagnostics; the
 * runtime error serializer uses only the fixed reason and remediation above.
 */
export function inspectReaDependencyIdentity(projectManifest, lockfile, {
  packageName = REA_PROJECT_NAME,
  packageVersion = REA_PROJECT_VERSION,
} = {}) {
  if (typeof packageName !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(packageName)
    || typeof packageVersion !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(packageVersion)) {
    throw new TypeError('A valid expected package name and semantic version are required.');
  }
  const problem = (reason, message) => ({ ok: false, reason, message });
  if (!isRecord(projectManifest)) return problem('manifest-unreadable', 'project package.json must contain an object');
  if (projectManifest.name !== packageName || projectManifest.version !== packageVersion) {
    return problem('project-identity-mismatch', `project package identity must be ${packageName}@${packageVersion}`);
  }
  if (!isRecord(lockfile) || !isRecord(lockfile.packages) || !isRecord(lockfile.packages[''])) {
    return problem('manifest-unreadable', 'package-lock.json must contain a root packages entry');
  }
  const lockRoot = lockfile.packages[''];
  if (lockRoot.name !== packageName || lockRoot.version !== packageVersion) {
    return problem('lock-identity-mismatch', `lockfile root identity must be ${packageName}@${packageVersion}`);
  }
  if (projectManifest.dependencies?.[REA_PACKAGE_NAME] !== REA_PACKAGE_VERSION
    || lockRoot.dependencies?.[REA_PACKAGE_NAME] !== REA_PACKAGE_VERSION) {
    return problem('dependency-pin-mismatch', `project and lockfile must pin exact ${REA_PACKAGE_NAME}@${REA_PACKAGE_VERSION}`);
  }
  const locked = lockfile.packages[`node_modules/${REA_PACKAGE_NAME}`];
  if (!isRecord(locked)) return problem('lock-version-mismatch', `lockfile must contain node_modules/${REA_PACKAGE_NAME}`);
  if (locked.version !== REA_PACKAGE_VERSION) {
    return problem('lock-version-mismatch', `lockfile REA version must be ${REA_PACKAGE_VERSION}`);
  }
  if (locked.integrity !== REA_PACKAGE_INTEGRITY) {
    return problem('lock-integrity-mismatch', 'lockfile REA integrity does not match the reviewed pin');
  }
  if (locked.engines?.node !== REA_NODE_ENGINES) {
    return problem('lock-engine-mismatch', `lockfile REA Node.js engine range must be ${REA_NODE_ENGINES}`);
  }
  return {
    ok: true,
    packageName,
    packageVersion,
    locked: {
      version: locked.version,
      integrity: locked.integrity,
      engines: { node: locked.engines.node },
    },
  };
}

export function assertReaDependencyIdentity(projectManifest, lockfile, options = {}) {
  const identity = inspectReaDependencyIdentity(projectManifest, lockfile, options);
  if (!identity.ok) throw new ReaDependenciesMissingError({ reason: identity.reason });
  return identity;
}

export function assertReaNodeSupported(execution, { nodeVersion = execution.nodeVersion ?? process.version } = {}) {
  const requiredNode = execution.requiredNode ?? execution.engines?.node ?? REA_NODE_ENGINES;
  const reaVersion = execution.version ?? REA_PACKAGE_VERSION;
  if (!nodeVersionSatisfies(nodeVersion, requiredNode)) {
    throw new ReaNodeUnsupportedError({ nodeVersion, requiredNode, reaVersion });
  }
  return { nodeSupported: true, nodeVersion, requiredNode, reaVersion };
}

export function formatReaError(error) {
  if (!['REA_NODE_UNSUPPORTED', 'REA_DEPENDENCIES_MISSING'].includes(error?.code)) return null;
  const payload = typeof error.toJSON === 'function'
    ? error.toJSON()
    : {
      error: {
        code: error.code,
        message: error.message,
        ...(error?.code === 'REA_NODE_UNSUPPORTED' ? {
          nodeVersion: error.nodeVersion,
          requiredNode: error.requiredNode,
          reaVersion: error.reaVersion,
        } : {
          reason: error.reason,
          packageName: error.packageName ?? REA_PACKAGE_NAME,
          packageVersion: error.packageVersion ?? REA_PACKAGE_VERSION,
          reaVersion: error.reaVersion ?? REA_PACKAGE_VERSION,
          remediation: error.remediation ?? REA_DEPENDENCY_REMEDIATION,
        }),
      },
    };
  return `${JSON.stringify(payload)}\n`;
}

function trustedTestDouble(reaCli, nodePath, nodeVersion) {
  if (reaCli === undefined || reaCli === null) return null;
  if (typeof reaCli !== 'object' || Array.isArray(reaCli)) {
    throw new TypeError('The explicit REA CLI module option must be an object with command and args.');
  }
  const { command, args = [] } = reaCli;
  if (typeof command !== 'string' || !path.isAbsolute(command) || packageManagerExecutable(command)) {
    throw new TypeError('The explicit REA CLI module option requires an absolute executable; npx/npm are not allowed.');
  }
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string' || arg.includes('\0'))) {
    throw new TypeError('The explicit REA CLI module option args must be an array of strings.');
  }
  validateNodePath(nodePath);
  return {
    command,
    args: [...args],
    argv: [command, ...args],
    version: REA_PACKAGE_VERSION,
    integrity: REA_PACKAGE_INTEGRITY,
    requiredNode: REA_NODE_ENGINES,
    engines: { node: REA_NODE_ENGINES },
    nodeVersion,
    nodeSupported: nodeVersionSatisfies(nodeVersion),
    trustedOverride: true,
    testDouble: true,
  };
}

async function readJson(file, label) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read ${label} at ${file}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/**
 * Resolve only the exact dependency installed at <root>/node_modules/rea-agents.
 * `reaCli` is a trusted module-only test injection point. It is deliberately
 * not read from process.env, command-line arguments, captures, or tool input.
 * Resolution reports Node support so external callers can gate execution and
 * keep native index/plan available on Node.js 20+. Missing or skewed local
 * dependencies fail closed with structured REA_DEPENDENCIES_MISSING instead.
 */
export async function resolveReaExecution({
  root: rootOption,
  nodePath = process.execPath,
  nodeVersion = process.version,
  reaCli,
} = {}) {
  validateNodePath(nodePath);
  const override = trustedTestDouble(reaCli, nodePath, nodeVersion);
  if (override) return override;

  // Resolve lazily: source ESM uses the helper module URL, while a CJS bundle
  // falls back to its own artifact path instead of evaluating module metadata here.
  const packageRoot = path.resolve(rootOption ?? resolveResourceRoots().root);
  const packageDir = path.join(packageRoot, 'node_modules', REA_PACKAGE_NAME);
  let projectManifest;
  let lockfile;
  try {
    [projectManifest, lockfile] = await Promise.all([
      readJson(path.join(packageRoot, 'package.json'), 'the project manifest'),
      readJson(path.join(packageRoot, 'package-lock.json'), 'the project lockfile'),
    ]);
  } catch (error) {
    throw new ReaDependenciesMissingError({ reason: 'manifest-unreadable', cause: error });
  }
  assertReaDependencyIdentity(projectManifest, lockfile);
  const locked = lockfile.packages[`node_modules/${REA_PACKAGE_NAME}`];

  let installedManifest;
  try {
    installedManifest = await readJson(path.join(packageDir, 'package.json'), 'the installed REA manifest');
  } catch (error) {
    const reason = error?.cause?.code === 'ENOENT' ? 'missing' : 'manifest-unreadable';
    throw new ReaDependenciesMissingError({ reason, cause: error });
  }
  if (!isRecord(installedManifest) || installedManifest.name !== REA_PACKAGE_NAME || installedManifest.version !== REA_PACKAGE_VERSION) {
    throw new ReaDependenciesMissingError({ reason: 'installed-identity-mismatch' });
  }
  const requiredNode = installedManifest.engines?.node;
  if (requiredNode !== REA_NODE_ENGINES) {
    throw new ReaDependenciesMissingError({ reason: 'installed-engine-mismatch' });
  }
  const configuredBin = typeof installedManifest.bin === 'object' && installedManifest.bin !== null
    ? installedManifest.bin.rea ?? installedManifest.bin[REA_PACKAGE_NAME]
    : installedManifest.bin;
  if (configuredBin !== REA_SCRIPT_RELATIVE_PATH) {
    throw new ReaDependenciesMissingError({ reason: 'installed-executable-mismatch' });
  }

  const scriptPath = path.join(packageDir, REA_SCRIPT_RELATIVE_PATH);
  let scriptStat;
  try {
    scriptStat = await lstat(scriptPath);
  } catch (error) {
    const reason = error?.code === 'ENOENT' ? 'missing' : 'manifest-unreadable';
    throw new ReaDependenciesMissingError({ reason, cause: error });
  }
  if (!scriptStat.isFile() || scriptStat.isSymbolicLink()) {
    throw new ReaDependenciesMissingError({ reason: 'installed-executable-mismatch' });
  }

  return {
    command: nodePath,
    args: [scriptPath],
    argv: [nodePath, scriptPath],
    version: REA_PACKAGE_VERSION,
    packageDir,
    scriptPath,
    integrity: locked.integrity,
    requiredNode,
    engines: installedManifest.engines,
    nodeVersion,
    nodeSupported: nodeVersionSatisfies(nodeVersion, requiredNode),
    trustedOverride: false,
  };
}

export async function resolveReaCli(options = {}) {
  return (await resolveReaExecution(options)).argv;
}

export function sanitizeReaEnv(env = process.env) {
  const clean = { ...env };
  delete clean.REA_CLI;
  return clean;
}
