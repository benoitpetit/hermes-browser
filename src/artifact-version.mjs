// P7 (worker/artifact version skew): shared runtime artifact identity.
//
// The standalone bundle and its adjacent CJS workers (state-store-worker,
// visual-diff-worker) are separate artifacts that can drift apart — a stale
// worker left behind after an upgrade, a partial release-directory copy, or
// mixed manual assets. Every artifact compiled from this module carries the
// same ARTIFACT_FAMILY/ARTIFACT_VERSION literals (esbuild inlines them), and
// each worker refuses to operate when the family+version stamped by the
// parent bundle does not match its own compiled-in identity. The refusal
// happens before any state mutation or image comparison and uses safe
// structured codes only — never echoed paths, versions, or key material.
//
// This module is a version carrier: scripts/release.mjs updates
// ARTIFACT_VERSION on every bump and scripts/check-version.mjs verifies it
// against package.json. Keep the literal formats exactly
//   export const ARTIFACT_FAMILY = '<name>';
//   export const ARTIFACT_VERSION = '<semver>';
// so the release tooling and the skew test fixtures can rewrite them
// deterministically.
//
// The artifact package version is a distinct version domain from the state
// envelope versions (legacy v1 / collection-bound v2 in state-store): envelope
// versions describe the ciphertext format, this version describes the
// artifact build identity.

export const ARTIFACT_FAMILY = 'hermes-browser';
export const ARTIFACT_VERSION = '0.2.16';

// The handshake payload a parent bundle stamps into workerData when starting
// a worker. Structured-clone safe: two plain strings, nothing sensitive.
export function artifactHandshake() {
  return { artifactFamily: ARTIFACT_FAMILY, artifactVersion: ARTIFACT_VERSION };
}

// Worker-side validation: does the parent-stamped handshake match this
// artifact's compiled-in identity? Any absence, wrong type, or mismatch
// fails closed (returns false). No candidate values are echoed anywhere.
export function artifactHandshakeMatches(candidate) {
  return Boolean(candidate)
    && typeof candidate === 'object'
    && candidate.artifactFamily === ARTIFACT_FAMILY
    && candidate.artifactVersion === ARTIFACT_VERSION;
}
