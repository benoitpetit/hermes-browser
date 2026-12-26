// REL-13 owned temporary-directory cleanup (adversarial-review round 2).
//
// Ratified policy (docs/correction-plan.md section 2, "Retention" row and
// REL-13): only directories whose names start with an EXACT approved prefix
// are candidates, and a candidate is removed only when ALL of these hold:
//   - it is a real directory, never a symlink (symlinks are never followed);
//   - its realpath stays beneath the realpath of the scanned root;
//   - it is owned by the current UID (fails closed when unverifiable);
//   - it carries no LIVE active marker (registerActiveTempDir) and no
//     UNVERIFIABLE marker (fail closed) — this is what protects an in-use
//     hermes-browser-launch profile from a second server's startup cleanup;
//   - its newest activity anywhere inside the tree is >= maxAgeMs old
//     (default 24 h) — recent activity inside a dir prevents deletion.
// Lookalike-prefix, foreign-owner, symlinked, live-marked, and too-new
// directories survive. Dead/expired owned dirs remain eligible.
//
// All fixtures are synthetic registerIsolation roots; the real os tmpdir is
// never scanned by these tests. Ownership tests inject the fixture owner's
// actual uid (via lstat) so they are portable across platforms; a dedicated
// test pins the uid:null fail-closed no-op everywhere.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { lstat, mkdir, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ACTIVE_MARKER_NAME,
  TEMP_PREFIXES,
  cleanupOldTempDirs,
  registerActiveTempDir,
  unregisterActiveTempDir,
} from '../src/cleanup.mjs';
import { registerIsolation } from './test-isolation.mjs';
import { linkDirectory } from './fake-bin.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2025-06-01T12:00:00.000Z');
const HAS_GETUID = typeof process.getuid === 'function';

async function syntheticRoot(t) {
  const iso = registerIsolation(t, { prefix: 'hermes-cleanup-test-' });
  const root = path.join(iso.root, 'tmp');
  await mkdir(root, { recursive: true });
  return { iso, root };
}

/** The actual owner uid of a fixture path — portable across platforms. */
async function ownerUid(target) {
  return (await lstat(target)).uid;
}

async function setAge(target, ageMs) {
  const when = new Date(NOW - ageMs);
  await utimes(target, when, when);
}

async function makeDir(root, name, ageMs) {
  const target = path.join(root, name);
  await mkdir(target, { recursive: true });
  if (ageMs !== null) await setAge(target, ageMs);
  return target;
}

const skippedReason = (result, target) =>
  result.skipped.find((entry) => entry.path === target)?.reason;

test('REL-13 cleanupOldTempDirs removes only stale matching directories', async (t) => {
  const { root } = await syntheticRoot(t);
  const uid = await ownerUid(root);
  const oldDir = await makeDir(root, 'hermes-live-e2e-old', 48 * 60 * 60 * 1000);
  const freshDir = await makeDir(root, 'hermes-live-e2e-fresh', 1000);
  const unrelatedDir = await makeDir(root, 'unrelated', 48 * 60 * 60 * 1000);
  const oldFile = path.join(root, 'hermes-live-e2e-file');
  await writeFile(oldFile, 'x');
  await setAge(oldFile, 48 * 60 * 60 * 1000);

  const result = await cleanupOldTempDirs({ roots: [root], now: NOW, maxAgeMs: DAY_MS, uid });
  assert.equal(result.removed.includes(oldDir), true);
  assert.equal(existsSync(oldDir), false);
  assert.equal(existsSync(freshDir), true, 'too-new directories survive');
  assert.equal(skippedReason(result, freshDir), 'too-new');
  assert.equal(existsSync(unrelatedDir), true, 'foreign prefixes survive');
  assert.equal(existsSync(oldFile), true, 'plain files are never removed');
  assert.equal(skippedReason(result, oldFile), 'not-directory');
  assert.equal(result.scanned, 2, 'only matching non-symlink directories are scanned');
});

test('REL-13 approved prefixes are exact, include visual temp, and drop the broad catch-all', async (t) => {
  assert.equal(TEMP_PREFIXES.includes('hermes-visual-'), true);
  assert.equal(TEMP_PREFIXES.includes('hermes-browser-launch-'), true);
  assert.equal(TEMP_PREFIXES.includes('hermes-browser-'), false);
  assert.equal(TEMP_PREFIXES.includes('hermes-browser-capture-'), false);

  const { root } = await syntheticRoot(t);
  const uid = await ownerUid(root);
  const approved = [];
  for (const prefix of TEMP_PREFIXES) {
    approved.push(await makeDir(root, `${prefix}abcdef`, 48 * 60 * 60 * 1000));
  }
  const lookalikes = [];
  for (const name of [
    'hermes-visual',
    'hermes-visuals-abc',
    'hermes-visuals',
    'Hermes-visual-abc',
    'xhermes-visual-abc',
    'hermes-browser',
    'hermes-browser-evil',
    'hermes-browser-launch',
    'hermes-browser-capture-abc',
    'hermes-live-e2e',
  ]) {
    lookalikes.push(await makeDir(root, name, 48 * 60 * 60 * 1000));
  }

  const result = await cleanupOldTempDirs({ roots: [root], now: NOW, maxAgeMs: DAY_MS, uid });
  for (const target of approved) {
    assert.equal(existsSync(target), false, `${path.basename(target)} must be removed`);
  }
  for (const target of lookalikes) {
    assert.equal(existsSync(target), true, `${path.basename(target)} is a lookalike and must survive`);
  }
  assert.equal(result.removed.length, approved.length);
});

test('REL-13 cleanup never follows symlinks: symlink entries and their targets survive', async (t) => {
  const { iso, root } = await syntheticRoot(t);
  const uid = await ownerUid(root);
  const outsideVictim = await makeDir(iso.root, 'outside-victim', 48 * 60 * 60 * 1000);
  const insideVictim = await makeDir(root, 'inside-victim', 48 * 60 * 60 * 1000);
  const outsideLink = path.join(root, 'hermes-visual-outside-link');
  const insideLink = path.join(root, 'hermes-visual-inside-link');
  await linkDirectory(outsideVictim, outsideLink);
  await linkDirectory(insideVictim, insideLink);

  const result = await cleanupOldTempDirs({ roots: [root], now: NOW, maxAgeMs: DAY_MS, uid });
  assert.equal(existsSync(outsideLink), true, 'the symlink entry itself is never removed');
  assert.equal(existsSync(insideLink), true);
  assert.equal(existsSync(outsideVictim), true, 'a target outside the root is never touched');
  assert.equal(existsSync(insideVictim), true, 'a target inside the root is never touched via a symlink');
  assert.equal(skippedReason(result, outsideLink), 'symlink');
  assert.equal(skippedReason(result, insideLink), 'symlink');
  assert.deepEqual(result.removed, []);
});

test('REL-13 cleanup resolves the realpath of the root and still cleans beneath a symlinked root path', async (t) => {
  const { iso, root } = await syntheticRoot(t);
  const uid = await ownerUid(root);
  const realRoot = path.join(iso.root, 'real-tmp');
  await mkdir(realRoot, { recursive: true });
  const target = await makeDir(realRoot, 'hermes-visual-abcdef', 48 * 60 * 60 * 1000);
  const linkRoot = path.join(iso.root, 'link-tmp');
  await linkDirectory(realRoot, linkRoot);

  const result = await cleanupOldTempDirs({ roots: [linkRoot], now: NOW, maxAgeMs: DAY_MS, uid });
  assert.equal(existsSync(target), false, 'entries beneath the realpath of a symlinked root are still cleaned');
  assert.equal(result.removed.length, 1);
  assert.equal(existsSync(root), true, 'the empty synthetic root is untouched');
});

test('REL-13 cleanup verifies ownership: foreign-owned dirs survive and the owner uid is injectable (portable)', async (t) => {
  const { root } = await syntheticRoot(t);
  const uid = await ownerUid(root);
  const target = await makeDir(root, 'hermes-visual-abcdef', 48 * 60 * 60 * 1000);

  const foreign = await cleanupOldTempDirs({ roots: [root], now: NOW, maxAgeMs: DAY_MS, uid: uid + 1 });
  assert.equal(existsSync(target), true, 'foreign-owned directories survive');
  assert.equal(skippedReason(foreign, target), 'foreign-owner');
  assert.deepEqual(foreign.removed, []);

  const owned = await cleanupOldTempDirs({ roots: [root], now: NOW, maxAgeMs: DAY_MS, uid });
  assert.equal(existsSync(target), false);
  assert.deepEqual(owned.removed, [target]);
});

test('REL-13 cleanup fails closed when the uid is unverifiable (uid: null) on every platform', async (t) => {
  const { root } = await syntheticRoot(t);
  const target = await makeDir(root, 'hermes-visual-abcdef', 48 * 60 * 60 * 1000);

  const result = await cleanupOldTempDirs({ roots: [root], now: NOW, maxAgeMs: DAY_MS, uid: null });
  assert.equal(existsSync(target), true, 'unverifiable ownership means no deletion, everywhere');
  assert.equal(skippedReason(result, target), 'ownership-unverified');
  assert.deepEqual(result.removed, []);
});

test('REL-13 cleanup defaults to the current uid when process.getuid exists', {
  skip: !HAS_GETUID ? 'process.getuid() is unavailable on this platform' : false,
}, async (t) => {
  const { root } = await syntheticRoot(t);
  const target = await makeDir(root, 'hermes-visual-abcdef', 48 * 60 * 60 * 1000);
  const result = await cleanupOldTempDirs({ roots: [root], now: NOW, maxAgeMs: DAY_MS });
  assert.equal(existsSync(target), false, 'the default uid is the current process uid');
  assert.deepEqual(result.removed, [target]);
});

test('REL-13 cleanup age boundary: exactly 24 h is eligible, one second newer survives', async (t) => {
  const { root } = await syntheticRoot(t);
  const uid = await ownerUid(root);
  const exact = await makeDir(root, 'hermes-visual-exact', DAY_MS);
  const tooNew = await makeDir(root, 'hermes-visual-toonew', DAY_MS - 1000);
  const older = await makeDir(root, 'hermes-visual-older', 2 * DAY_MS);

  const result = await cleanupOldTempDirs({ roots: [root], now: NOW, maxAgeMs: DAY_MS, uid });
  assert.equal(existsSync(exact), false, 'age >= 24 h is eligible for removal');
  assert.equal(existsSync(older), false);
  assert.equal(existsSync(tooNew), true, 'too-new directories survive');
  assert.equal(skippedReason(result, tooNew), 'too-new');
  assert.deepEqual([...result.removed].sort(), [exact, older].sort());
});

test('REL-13 review: recent activity INSIDE a dir prevents deletion even when the dir mtime is old', async (t) => {
  const { root } = await syntheticRoot(t);
  const uid = await ownerUid(root);
  // An in-use launch profile: old top-level mtime, but recently written content.
  // NB: creating children updates a dir's own mtime, so age every node
  // bottom-up and age the profile dir LAST.
  const profile = path.join(root, 'hermes-browser-launch-abcdef');
  await mkdir(profile, { recursive: true });
  const deep = path.join(profile, 'Default', 'Cache');
  await mkdir(deep, { recursive: true });
  const recentFile = path.join(deep, 'data_0');
  await writeFile(recentFile, 'x');
  await setAge(recentFile, 60 * 60 * 1000); // written 1 h ago: recent activity
  await setAge(deep, 48 * 60 * 60 * 1000);
  await setAge(path.join(profile, 'Default'), 48 * 60 * 60 * 1000);
  await setAge(profile, 48 * 60 * 60 * 1000);

  const result = await cleanupOldTempDirs({ roots: [root], now: NOW, maxAgeMs: DAY_MS, uid });
  assert.equal(existsSync(profile), true, 'recent activity deep inside the dir prevents deletion');
  assert.equal(skippedReason(result, profile), 'too-new');
  assert.deepEqual(result.removed, []);
});

test('REL-13 review: a fully expired dir with only old content remains eligible', async (t) => {
  const { root } = await syntheticRoot(t);
  const uid = await ownerUid(root);
  const profile = path.join(root, 'hermes-browser-launch-abcdef');
  await mkdir(profile, { recursive: true });
  const inner = path.join(profile, 'Default');
  await mkdir(inner);
  const oldFile = path.join(inner, 'old.dat');
  await writeFile(oldFile, 'x');
  await setAge(oldFile, 48 * 60 * 60 * 1000);
  await setAge(inner, 48 * 60 * 60 * 1000);
  await setAge(profile, 48 * 60 * 60 * 1000); // age the dir last (children update its mtime)

  const result = await cleanupOldTempDirs({ roots: [root], now: NOW, maxAgeMs: DAY_MS, uid });
  assert.equal(existsSync(profile), false, 'dead/expired owned dirs remain eligible');
  assert.deepEqual(result.removed, [profile]);
});

test('REL-13 review: a LIVE active marker protects an in-use launch profile (second-server scenario)', async (t) => {
  const { root } = await syntheticRoot(t);
  const uid = await ownerUid(root);
  const profile = await makeDir(root, 'hermes-browser-launch-abcdef', 48 * 60 * 60 * 1000);
  // Simulate server A having registered its in-use profile; server B's
  // startup cleanup must not delete it even though the dir looks old.
  await registerActiveTempDir(profile, { pid: 4242, purpose: 'browser-profile' });
  await setAge(path.join(profile, ACTIVE_MARKER_NAME), 48 * 60 * 60 * 1000);
  await setAge(profile, 48 * 60 * 60 * 1000); // marker creation updated the dir mtime

  const result = await cleanupOldTempDirs({
    roots: [root],
    now: NOW,
    maxAgeMs: DAY_MS,
    uid,
    isProcessAlive: (pid) => pid === 4242, // server A's process is alive
  });
  assert.equal(existsSync(profile), true, 'a live marker prevents deletion');
  assert.equal(skippedReason(result, profile), 'active-marker-live');
  assert.deepEqual(result.removed, []);
});

test('REL-13 review: a DEAD marker leaves an expired owned dir eligible, and clean unregister re-enables cleanup', async (t) => {
  const { root } = await syntheticRoot(t);
  const uid = await ownerUid(root);

  // Dead process: the marker does not protect the dir; age decides.
  const deadProfile = await makeDir(root, 'hermes-browser-launch-dead01', 48 * 60 * 60 * 1000);
  await registerActiveTempDir(deadProfile, { pid: 4242 });
  await setAge(path.join(deadProfile, ACTIVE_MARKER_NAME), 48 * 60 * 60 * 1000);
  await setAge(deadProfile, 48 * 60 * 60 * 1000); // marker creation updated the dir mtime
  const dead = await cleanupOldTempDirs({
    roots: [root],
    now: NOW,
    maxAgeMs: DAY_MS,
    uid,
    isProcessAlive: () => false,
  });
  assert.equal(existsSync(deadProfile), false, 'a dead marker does not block an expired dir');
  assert.deepEqual(dead.removed, [deadProfile]);

  // Clean unregister: register (live) → protected; unregister → eligible again.
  const profile = await makeDir(root, 'hermes-browser-launch-live01', 48 * 60 * 60 * 1000);
  await registerActiveTempDir(profile, { pid: 4242 });
  await setAge(path.join(profile, ACTIVE_MARKER_NAME), 48 * 60 * 60 * 1000);
  await setAge(profile, 48 * 60 * 60 * 1000);
  const protectedResult = await cleanupOldTempDirs({
    roots: [root], now: NOW, maxAgeMs: DAY_MS, uid, isProcessAlive: () => true,
  });
  assert.equal(existsSync(profile), true);
  assert.equal(skippedReason(protectedResult, profile), 'active-marker-live');

  await unregisterActiveTempDir(profile);
  assert.equal(existsSync(path.join(profile, ACTIVE_MARKER_NAME)), false, 'unregister removes the marker cleanly');
  await setAge(profile, 48 * 60 * 60 * 1000); // unregister updated the dir mtime
  const afterUnregister = await cleanupOldTempDirs({
    roots: [root], now: NOW, maxAgeMs: DAY_MS, uid, isProcessAlive: () => true,
  });
  assert.equal(existsSync(profile), false, 'after clean unregister the expired dir is eligible again');
  assert.deepEqual(afterUnregister.removed, [profile]);
});

test('REL-13 review: unverifiable active markers fail closed', async (t) => {
  const { root } = await syntheticRoot(t);
  const uid = await ownerUid(root);

  // Malformed marker content.
  const malformed = await makeDir(root, 'hermes-browser-launch-bad001', 48 * 60 * 60 * 1000);
  await writeFile(path.join(malformed, ACTIVE_MARKER_NAME), 'this is not json{');
  await setAge(path.join(malformed, ACTIVE_MARKER_NAME), 48 * 60 * 60 * 1000);
  await setAge(malformed, 48 * 60 * 60 * 1000);

  // Well-formed JSON but no verifiable pid.
  const noPid = await makeDir(root, 'hermes-browser-launch-bad002', 48 * 60 * 60 * 1000);
  await writeFile(path.join(noPid, ACTIVE_MARKER_NAME), JSON.stringify({ version: 1, createdAt: NOW }));
  await setAge(path.join(noPid, ACTIVE_MARKER_NAME), 48 * 60 * 60 * 1000);
  await setAge(noPid, 48 * 60 * 60 * 1000);

  // Valid marker whose liveness check cannot be answered (e.g. EPERM).
  const unknown = await makeDir(root, 'hermes-browser-launch-bad003', 48 * 60 * 60 * 1000);
  await registerActiveTempDir(unknown, { pid: 4242 });
  await setAge(path.join(unknown, ACTIVE_MARKER_NAME), 48 * 60 * 60 * 1000);
  await setAge(unknown, 48 * 60 * 60 * 1000);

  const result = await cleanupOldTempDirs({
    roots: [root],
    now: NOW,
    maxAgeMs: DAY_MS,
    uid,
    isProcessAlive: () => null, // liveness unverifiable
  });
  for (const target of [malformed, noPid, unknown]) {
    assert.equal(existsSync(target), true, `${path.basename(target)} survives: unverifiable markers fail closed`);
    assert.equal(skippedReason(result, target), 'active-marker-unverifiable');
  }
  assert.deepEqual(result.removed, []);
});

test('REL-13 cleanup tolerates unreadable roots and injectable prefixes', async (t) => {
  const { root } = await syntheticRoot(t);
  const uid = await ownerUid(root);
  const missing = path.join(root, 'does-not-exist');
  const result = await cleanupOldTempDirs({ roots: [missing, root], now: NOW, maxAgeMs: DAY_MS, uid });
  assert.deepEqual(result.removed, []);
  assert.equal(result.scanned, 0);

  const custom = await makeDir(root, 'hermes-visual-abcdef', 48 * 60 * 60 * 1000);
  const narrowed = await cleanupOldTempDirs({
    roots: [root],
    prefixes: ['hermes-visual-'],
    now: NOW,
    maxAgeMs: DAY_MS,
    uid,
  });
  assert.deepEqual(narrowed.removed, [custom]);
  const refused = await makeDir(root, 'hermes-visual-ghijkl', 48 * 60 * 60 * 1000);
  const emptyList = await cleanupOldTempDirs({ roots: [root], prefixes: [], now: NOW, maxAgeMs: DAY_MS, uid });
  assert.equal(existsSync(refused), true, 'an empty approved list removes nothing');
  assert.deepEqual(emptyList.removed, []);
});
