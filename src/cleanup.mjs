// REL-13 owned temporary-directory cleanup (adversarial-review round 2).
//
// Ratified policy (docs/correction-plan.md section 2, "Retention" row and
// REL-13): only directories whose names start with an EXACT approved prefix
// are candidates, and a candidate is removed only when ALL of these hold:
//   - it is a real directory, never a symlink (symlinks are never followed);
//   - its realpath stays beneath the realpath of the scanned root;
//   - it is owned by the current UID (fails closed when unverifiable);
//   - it carries no LIVE active marker and no UNVERIFIABLE marker (fail
//     closed) — this is what protects an in-use hermes-browser-launch
//     profile from a second server's startup cleanup running before the
//     state lock is acquired;
//   - its newest activity anywhere inside the tree is >= maxAgeMs old
//     (default 24 h) — recent activity inside a dir prevents deletion.
// Lookalike-prefix, foreign-owner, symlinked, live-marked, and too-new
// directories survive. Dead/expired owned dirs remain eligible.
//
// Active-profile registration (parent wires src/launcher.mjs):
//   - registerActiveTempDir(dir, { pid, purpose }) writes ACTIVE_MARKER_NAME
//     inside the dir right after mkdtemp;
//   - unregisterActiveTempDir(dir) removes it on clean release;
//   - cleanup evaluates the marker with an injectable isProcessAlive
//     (tri-state: true live / false dead / null unverifiable). Unverifiable
//     markers (malformed, missing pid, unanswerable liveness) fail closed.
//
// The approved list is deliberately narrow: every prefix below is a temp
// directory this repository actually creates (src/launcher.mjs,
// src/browser-tools.mjs visual-diff temp, and the scripts listed inline).

import { lstat, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const TEMP_PREFIXES = Object.freeze([
  'hermes-browser-launch-',          // src/launcher.mjs ephemeral browser profile
  'hermes-visual-',                  // src/browser-tools.mjs visual-diff temp dir
  'hermes-live-e2e-',                // scripts/live-e2e.mjs
  'hermes-full-checkup-',            // scripts/full-checkup.mjs
  'hermes-rea-report-',              // scripts/capture-rea-report.mjs
  'hermes-ci-chrome-',               // scripts/ci-chrome.mjs
  'hermes-launch-chrome-',           // scripts/launch-chrome.mjs
  'hermes-browser-capability-check-',// scripts/capability-check.mjs
  'hermes-browser-coverage-',        // scripts/check-tool-coverage.mjs
  'hermes-browser-schema-',          // scripts/export-schemas.mjs
  'hermes-browser-release-',         // scripts/install-release.mjs
  'hermes-unit-test-home-',          // scripts/run-unit-tests.mjs
]);

export const TEMP_CLEANUP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Marker filename written inside a temp dir while it is actively in use. */
export const ACTIVE_MARKER_NAME = '.hermes-active.json';

/**
 * Default liveness probe: tri-state true (alive) / false (dead, ESRCH) /
 * null (unverifiable, e.g. EPERM). Injectable in tests and by callers.
 */
export const defaultIsProcessAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'ESRCH' ? false : null;
  }
};

/**
 * Register a temp dir as actively in use by writing its liveness marker.
 * Parent wiring: call immediately after mkdtemp in src/launcher.mjs (and any
 * other long-lived temp-dir creator) so a second server's startup cleanup
 * cannot delete the in-use directory.
 */
export async function registerActiveTempDir(dir, { pid = process.pid, createdAt = Date.now(), purpose = null } = {}) {
  const markerPath = path.join(dir, ACTIVE_MARKER_NAME);
  const marker = { version: 1, pid, createdAt, ...(purpose ? { purpose } : {}) };
  await writeFile(markerPath, `${JSON.stringify(marker)}\n`, { mode: 0o600 });
  return markerPath;
}

/** Cleanly unregister a temp dir (remove its liveness marker). Idempotent. */
export async function unregisterActiveTempDir(dir) {
  const markerPath = path.join(dir, ACTIVE_MARKER_NAME);
  await rm(markerPath, { force: true });
  return markerPath;
}

/**
 * Evaluate a dir's active marker.
 * Returns { status: 'absent' | 'live' | 'dead' | 'unverifiable', pid? }.
 * 'unverifiable' (malformed content, missing/invalid pid, or an liveness
 * probe that cannot answer) must fail closed: the dir is NOT deleted.
 */
export async function evaluateActiveMarker(dir, { isProcessAlive = defaultIsProcessAlive } = {}) {
  const markerPath = path.join(dir, ACTIVE_MARKER_NAME);
  let raw;
  try {
    raw = await readFile(markerPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'absent' };
    return { status: 'unverifiable' };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'unverifiable' };
  }
  if (!parsed || typeof parsed !== 'object' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
    return { status: 'unverifiable' };
  }
  const alive = isProcessAlive(parsed.pid);
  if (alive === true) return { status: 'live', pid: parsed.pid };
  if (alive === false) return { status: 'dead', pid: parsed.pid };
  return { status: 'unverifiable', pid: parsed.pid };
}

/**
 * Newest mtime anywhere inside a dir tree (including the dir itself).
 * Bounded recursive scan that never follows symlinks. Returns null when the
 * activity cannot be verified (read error or scan bounds exceeded) — callers
 * must fail closed in that case.
 */
async function newestActivityMs(dir, { maxDepth = 32, maxEntries = 100000 } = {}) {
  const state = { newest: -Infinity, count: 0, failed: false };
  const walk = async (current, depth) => {
    if (state.failed) return;
    if (depth > maxDepth) { state.failed = true; return; }
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      state.failed = true;
      return;
    }
    for (const entry of entries) {
      state.count += 1;
      if (state.count > maxEntries) { state.failed = true; return; }
      const full = path.join(current, entry.name);
      let info;
      try {
        info = await lstat(full);
      } catch {
        state.failed = true;
        return;
      }
      if (info.mtimeMs > state.newest) state.newest = info.mtimeMs;
      if (entry.isDirectory() && !entry.isSymbolicLink()) await walk(full, depth + 1);
      if (state.failed) return;
    }
  };
  let info;
  try {
    info = await lstat(dir);
  } catch {
    return null;
  }
  state.newest = info.mtimeMs;
  await walk(dir, 1);
  return state.failed ? null : state.newest;
}

export async function cleanupOldTempDirs({
  roots = [tmpdir()],
  prefixes = TEMP_PREFIXES,
  maxAgeMs = TEMP_CLEANUP_MAX_AGE_MS,
  now = Date.now(),
  uid = typeof process.getuid === 'function' ? process.getuid() : null,
  isProcessAlive = defaultIsProcessAlive,
  maxScanDepth = 32,
  maxScanEntries = 100000,
} = {}) {
  const removed = [];
  const skipped = [];
  let scanned = 0;
  for (const root of roots) {
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    let rootReal;
    try {
      rootReal = await realpath(root);
    } catch {
      continue;
    }
    for (const entry of entries) {
      // Exact approved prefixes only: lookalike and foreign names are not
      // even scanned.
      if (!prefixes.some((prefix) => entry.name.startsWith(prefix))) continue;
      const fullPath = path.join(root, entry.name);
      // No symlinks, defense in depth: the dirent check plus an lstat
      // re-check below (dirent types can be unknown on some filesystems).
      if (entry.isSymbolicLink()) {
        skipped.push({ path: fullPath, reason: 'symlink' });
        continue;
      }
      if (!entry.isDirectory()) {
        skipped.push({ path: fullPath, reason: 'not-directory' });
        continue;
      }
      scanned += 1;
      let info;
      try {
        info = await lstat(fullPath);
      } catch {
        skipped.push({ path: fullPath, reason: 'lstat-failed' });
        continue;
      }
      if (info.isSymbolicLink()) {
        skipped.push({ path: fullPath, reason: 'symlink' });
        continue;
      }
      if (!info.isDirectory()) {
        skipped.push({ path: fullPath, reason: 'not-directory' });
        continue;
      }
      // The resolved path must stay beneath the resolved root.
      let real;
      try {
        real = await realpath(fullPath);
      } catch {
        skipped.push({ path: fullPath, reason: 'realpath-failed' });
        continue;
      }
      if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
        skipped.push({ path: fullPath, reason: 'outside-root' });
        continue;
      }
      // Current-UID ownership; fail closed when it cannot be verified.
      if (uid === null || uid === undefined) {
        skipped.push({ path: fullPath, reason: 'ownership-unverified' });
        continue;
      }
      if (info.uid !== uid) {
        skipped.push({ path: fullPath, reason: 'foreign-owner' });
        continue;
      }
      // Active-profile liveness marker: a live marker means the dir is in
      // use (e.g. another server's launch profile); an unverifiable marker
      // fails closed. Dead or absent markers do not block eligibility.
      const marker = await evaluateActiveMarker(fullPath, { isProcessAlive });
      if (marker.status === 'live') {
        skipped.push({ path: fullPath, reason: 'active-marker-live' });
        continue;
      }
      if (marker.status === 'unverifiable') {
        skipped.push({ path: fullPath, reason: 'active-marker-unverifiable' });
        continue;
      }
      // Age is measured from the NEWEST activity anywhere inside the tree,
      // so recently written content protects an in-use dir whose top-level
      // mtime looks old. Unverifiable activity fails closed.
      const activityMs = await newestActivityMs(fullPath, { maxDepth: maxScanDepth, maxEntries: maxScanEntries });
      if (activityMs === null) {
        skipped.push({ path: fullPath, reason: 'activity-unverifiable' });
        continue;
      }
      if (now - activityMs < maxAgeMs) {
        skipped.push({ path: fullPath, reason: 'too-new' });
        continue;
      }
      try {
        await rm(fullPath, { recursive: true, force: true });
        removed.push(fullPath);
      } catch {
        skipped.push({ path: fullPath, reason: 'remove-failed' });
      }
    }
  }
  return { scanned, removed, skipped };
}
