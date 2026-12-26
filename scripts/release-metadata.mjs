import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { findChangelogSection, parseChangelog } from './changelog.mjs';

export const RELEASE_METADATA_SCHEMA = 'hermes-browser-release-metadata/v1';
const SEMVER = /^\d+\.\d+\.\d+$/;

function readMetadata(root) {
  const file = path.join(root, 'release-metadata.json');
  if (!existsSync(file)) return { values: {}, problems: [] };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    return { values: {}, problems: [`release-metadata.json is invalid JSON: ${error.message}`] };
  }
  const problems = [];
  if (parsed?.schema !== RELEASE_METADATA_SCHEMA) {
    problems.push(`release-metadata.json schema must be ${RELEASE_METADATA_SCHEMA}`);
  }
  const entries = parsed?.intentionallySkippedVersions;
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
    problems.push('release-metadata.json intentionallySkippedVersions must be an object');
    return { values: {}, problems };
  }
  const values = {};
  for (const [version, reason] of Object.entries(entries)) {
    if (!SEMVER.test(version)) problems.push(`invalid intentionally skipped version: ${version}`);
    if (typeof reason !== 'string' || !reason.trim()) problems.push(`missing reason for intentionally skipped version ${version}`);
    else values[version] = reason.trim();
  }
  return { values, problems };
}

export function loadIntentionallySkippedVersions(root) {
  const { values, problems } = readMetadata(root);
  if (problems.length > 0) {
    const error = new Error(`RELEASE_METADATA_INVALID: ${problems.join('; ')}`);
    error.code = 'RELEASE_METADATA_INVALID';
    throw error;
  }
  const { content, problem } = readChangelog(root);
  if (problem) {
    const error = new Error(`RELEASE_METADATA_INVALID: ${problem}`);
    error.code = 'RELEASE_METADATA_INVALID';
    throw error;
  }
  // Tag selection happens before full metadata/changelog agreement validation.
  // Preserve the dedicated skip error even if the human changelog is the only
  // remaining carrier; the inconsistent metadata still fails later validation.
  for (const section of parseChangelog(content ?? '')) {
    if (section.status === 'intentionally skipped' && !Object.hasOwn(values, section.version)) {
      values[section.version] = 'The CHANGELOG marks this version intentionally skipped, but release-metadata.json is missing or inconsistent.';
    }
  }
  return { ...values };
}

function readChangelog(root) {
  const file = path.join(root, 'CHANGELOG.md');
  if (!existsSync(file)) return { content: null, problem: null };
  try {
    return { content: readFileSync(file, 'utf8'), problem: null };
  } catch (error) {
    return { content: null, problem: `CHANGELOG.md is unreadable: ${error.message}` };
  }
}

function skippedError(version, reason) {
  const error = new Error(`VERSION_INTENTIONALLY_SKIPPED: ${version} — intentionally skipped. ${reason}`);
  error.code = 'VERSION_INTENTIONALLY_SKIPPED';
  return error;
}

/** Refuse a skipped version before notes, assets, or destructive build steps. */
export function assertReleaseVersionAllowed(root, version) {
  const { values, problems } = readMetadata(root);
  if (problems.length > 0) {
    const error = new Error(`RELEASE_METADATA_INVALID: ${problems.join('; ')}`);
    error.code = 'RELEASE_METADATA_INVALID';
    throw error;
  }
  const { content, problem } = readChangelog(root);
  if (problem) {
    const error = new Error(`RELEASE_METADATA_INVALID: ${problem}`);
    error.code = 'RELEASE_METADATA_INVALID';
    throw error;
  }
  const section = content === null ? null : findChangelogSection(content, version);
  const headingSkipped = section?.status === 'intentionally skipped';
  const reason = values[version] ?? (headingSkipped
    ? 'The CHANGELOG marks this version intentionally skipped, but release-metadata.json is missing or inconsistent.'
    : null);
  if (reason) throw skippedError(version, reason);
}

/** Compare machine-readable skip metadata with the human changelog status. */
export function validateReleaseMetadata(root) {
  const { values, problems } = readMetadata(root);
  const { content, problem } = readChangelog(root);
  if (problem) problems.push(problem);
  if (content === null) {
    if (Object.keys(values).length > 0) problems.push('CHANGELOG.md is missing for intentionally skipped version metadata');
    return problems;
  }
  const headingSkipped = new Set(
    String(content).split('\n')
      .filter((line) => /^## \[[^\]]+\][\t ]+—[\t ]*intentionally skipped[\t ]*$/.test(line))
      .map((line) => /^## \[([^\]]+)\]/.exec(line)?.[1])
      .filter(Boolean),
  );
  for (const version of Object.keys(values)) {
    if (!headingSkipped.has(version)) problems.push(`${version} is intentionally skipped in metadata but not in CHANGELOG.md`);
  }
  for (const version of headingSkipped) {
    if (!Object.hasOwn(values, version)) problems.push(`${version} is intentionally skipped in CHANGELOG.md but not in release-metadata.json`);
  }
  return problems;
}
