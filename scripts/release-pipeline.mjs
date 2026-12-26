import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runVerify } from './verify.mjs';
import {
  assertReleaseVersionAllowed,
  loadIntentionallySkippedVersions,
} from './release-metadata.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function releaseError(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  return error;
}

export function selectReleaseTag({ tag = null, tagRequired = false, packageVersion, intentionallySkippedVersions = {} }) {
  if (tagRequired && (typeof tag !== 'string' || !tag)) {
    throw releaseError('TAG_REQUIRED', 'a release tag is required in tagged release mode');
  }
  const version = tag ? String(tag).replace(/^v/, '') : packageVersion;
  // A historically skipped tag keeps its dedicated error even when the current
  // package has moved on; otherwise the mismatch would hide the reviewed skip.
  if (Object.hasOwn(intentionallySkippedVersions, version)) {
    throw releaseError('VERSION_INTENTIONALLY_SKIPPED', `${version} — intentionally skipped. ${intentionallySkippedVersions[version]}`);
  }
  if (tag !== null && tag !== undefined && tag !== `v${packageVersion}`) {
    throw releaseError('TAG_VERSION_MISMATCH', `tag ${String(tag)} does not match package version v${packageVersion}`);
  }
  return { tag: tag || null, version };
}

/** Select the release, validate it, run every gate, then assemble exactly once. */
export async function runReleasePipeline({
  tag = null,
  tagRequired = false,
  packageVersion,
  intentionallySkippedVersions = {},
  validateVersionImpl = null,
  verifyImpl,
  assembleImpl,
  logger = console,
}) {
  if (typeof verifyImpl !== 'function' || typeof assembleImpl !== 'function') {
    throw new TypeError('verifyImpl and assembleImpl are required');
  }
  const selection = selectReleaseTag({ tag, tagRequired, packageVersion, intentionallySkippedVersions });
  if (validateVersionImpl) await validateVersionImpl(selection.version);
  logger.log(`Release gate: verifying ${selection.tag ?? selection.version} before asset creation.`);
  const verifyStatus = await verifyImpl();
  if (Number.isInteger(verifyStatus) && verifyStatus !== 0) {
    throw releaseError('VERIFY_FAILED', `verify failed with status ${verifyStatus}; no release assets were created`);
  }
  logger.log(`Release gate: all checks passed; assembling ${selection.tag ?? selection.version}.`);
  return assembleImpl(selection.tag ?? selection.version);
}

async function main() {
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const tagFlag = process.argv.indexOf('--tag');
  const tagRequired = tagFlag >= 0 || process.env.GITHUB_REF_TYPE === 'tag';
  let tag = null;
  if (tagFlag >= 0) {
    const candidate = process.argv[tagFlag + 1];
    tag = candidate && !candidate.startsWith('--') ? candidate : null;
  } else if (tagRequired) {
    tag = process.env.GITHUB_REF_NAME ?? null;
  }
  const intentionallySkippedVersions = loadIntentionallySkippedVersions(root);
  await runReleasePipeline({
    tag,
    tagRequired,
    packageVersion: pkg.version,
    intentionallySkippedVersions,
    validateVersionImpl: (version) => {
      assertReleaseVersionAllowed(root, version);
      execFileSync(
        process.execPath,
        [path.join(root, 'scripts/check-version.mjs'), '--changelog'],
        { cwd: root, stdio: 'inherit', env: process.env },
      );
    },
    verifyImpl: () => runVerify(),
    assembleImpl: (version) => execFileSync(
      process.execPath,
      [path.join(root, 'scripts/build-release.mjs'), version],
      { cwd: root, stdio: 'inherit', env: process.env },
    ),
  });
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invokedPath && invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
