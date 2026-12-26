// REL-13 retention/deletion primitives (adversarial-review round 2).
//
// Ratified policy (docs/correction-plan.md section 2, "Retention" row):
//   - captures / traces / watcher output / exports expire after 30 days;
//   - recordings require explicit deletion (never auto-expire);
//   - deletion is an ordinary filesystem unlink, NOT secure erasure.
//
// Round-2 hardening (before any production wiring):
//   - strict root confinement: applyRetention requires an explicit approved
//     root and only removes entries whose realpath stays strictly beneath it;
//   - current-UID ownership verification (injectable uid; fails closed when
//     unverifiable);
//   - exact category AND prefix allowlists (default-deny per category;
//     callers inject prefixes when wiring caller-named artifacts);
//   - symlink protection (never followed, never removed);
//   - positive finite maxAgeMs validation so 0/negative/NaN/Infinity can
//     never expire everything.
//
// All time sources and the uid are injectable; all fixtures are synthetic
// registerIsolation roots. No real user directory is ever touched.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { lstat, mkdir, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ERASURE_METADATA,
  EXPLICIT_DELETION_ONLY_CATEGORIES,
  EXPIRING_CATEGORIES,
  RETENTION_CATEGORY_PREFIXES,
  RETENTION_MAX_AGE_MS,
  applyRetention,
  isRetentionExpired,
  retentionPolicyFor,
} from '../src/retention.mjs';
import { registerIsolation } from './test-isolation.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2025-06-01T12:00:00.000Z');

async function ownerUid(target) {
  return (await lstat(target)).uid;
}

async function setAge(target, ageMs) {
  const when = new Date(NOW - ageMs);
  await utimes(target, when, when);
}

/** Create a synthetic root with one artifact file of a given age. */
async function fixture(t, { dirName = 'artifacts', fileName = 'network.har', ageMs = 31 * DAY_MS } = {}) {
  const iso = registerIsolation(t, { prefix: 'hermes-retention-test-' });
  const root = path.join(iso.root, dirName);
  await mkdir(root, { recursive: true });
  const target = path.join(root, fileName);
  await writeFile(target, 'synthetic');
  await setAge(target, ageMs);
  return { iso, root, target, uid: await ownerUid(root) };
}

test('REL-13 retention policy: captures/traces/watcher/exports expire after 30 days', () => {
  assert.equal(RETENTION_MAX_AGE_MS, 30 * DAY_MS);
  assert.deepEqual([...EXPIRING_CATEGORIES].sort(), ['captures', 'exports', 'traces', 'watcher']);
  for (const category of EXPIRING_CATEGORIES) {
    const policy = retentionPolicyFor(category);
    assert.equal(policy.category, category);
    assert.equal(policy.mode, 'expire');
    assert.equal(policy.maxAgeMs, 30 * DAY_MS);
    assert.equal(policy.erasure, 'ordinary-unlink-not-secure-erasure');
    assert.equal(policy.secureErasure, false);
  }
  assert.equal(retentionPolicyFor('captures', { maxAgeMs: 1000 }).maxAgeMs, 1000);
});

test('REL-13 retention policy: recordings are explicit-deletion-only', () => {
  assert.deepEqual([...EXPLICIT_DELETION_ONLY_CATEGORIES], ['recordings']);
  const policy = retentionPolicyFor('recordings');
  assert.equal(policy.mode, 'explicit-deletion-only');
  assert.equal(policy.maxAgeMs, null);
  assert.equal(policy.erasure, 'ordinary-unlink-not-secure-erasure');
});

test('REL-13 review: maxAgeMs must be positive and finite — 0/negative/NaN/Infinity can never expire everything', () => {
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '30', null]) {
    assert.throws(
      () => retentionPolicyFor('captures', { maxAgeMs: bad }),
      (error) => error.code === 'RETENTION_MAX_AGE_INVALID',
      `maxAgeMs=${String(bad)} must be rejected`,
    );
    assert.throws(
      () => isRetentionExpired('captures', NOW - 1000, { now: NOW, maxAgeMs: bad }),
      (error) => error.code === 'RETENTION_MAX_AGE_INVALID',
    );
  }
  // Recordings never expire, so their (unused) maxAgeMs is not a hazard.
  assert.equal(retentionPolicyFor('recordings', { maxAgeMs: 0 }).maxAgeMs, null);
  assert.equal(isRetentionExpired('recordings', 0, { now: NOW, maxAgeMs: 0 }), false);
});

test('REL-13 expiry boundaries are injectable and exact: fresh inside 30 days, expired at exactly 30 days', () => {
  for (const category of EXPIRING_CATEGORIES) {
    assert.equal(isRetentionExpired(category, NOW - 1000, { now: NOW }), false);
    assert.equal(isRetentionExpired(category, NOW - 30 * DAY_MS + 1000, { now: NOW }), false, 'one second inside the window stays fresh');
    assert.equal(isRetentionExpired(category, NOW - 30 * DAY_MS, { now: NOW }), true, 'exactly 30 days old is expired');
    assert.equal(isRetentionExpired(category, NOW - 31 * DAY_MS, { now: NOW }), true);
  }
  assert.equal(isRetentionExpired('captures', NOW - 1000, { now: NOW, maxAgeMs: 500 }), true);
  assert.equal(isRetentionExpired('captures', NOW - 1000, { now: NOW, maxAgeMs: 2000 }), false);
  assert.equal(isRetentionExpired('captures', Number.NaN, { now: NOW }), false, 'unreadable mtime fails closed (keep)');
});

test('REL-13 recordings never auto-expire, regardless of age', () => {
  assert.equal(isRetentionExpired('recordings', NOW - 365 * DAY_MS, { now: NOW }), false);
  assert.equal(isRetentionExpired('recordings', 0, { now: NOW }), false);
});

test('REL-13 unknown retention categories fail closed with a structured error', () => {
  for (const fn of [
    () => retentionPolicyFor('secrets'),
    () => isRetentionExpired('secrets', NOW, { now: NOW }),
  ]) {
    assert.throws(fn, (error) => {
      assert.equal(error.code, 'RETENTION_CATEGORY_UNKNOWN');
      assert.match(error.code, /^[A-Z][A-Z0-9_]{1,63}$/);
      return true;
    });
  }
});

test('REL-13 review: applyRetention requires an explicit approved root', async (t) => {
  const { root, target, uid } = await fixture(t);
  await assert.rejects(
    () => applyRetention({ category: 'captures', entries: [target], now: NOW, uid }),
    (error) => error.code === 'RETENTION_ROOT_REQUIRED',
    'a missing root fails closed',
  );
  await assert.rejects(
    () => applyRetention({ category: 'captures', root: path.join(root, 'does-not-exist'), entries: [target], now: NOW, uid }),
    (error) => error.code === 'RETENTION_ROOT_UNVERIFIABLE',
    'an unresolvable root fails closed',
  );
  assert.equal(existsSync(target), true, 'nothing is removed when the root is invalid');
});

test('REL-13 review: applyRetention deletes expired items by ordinary unlink and keeps fresh ones (confined to root)', async (t) => {
  const { root, uid } = await fixture(t, { fileName: 'placeholder.txt', ageMs: 31 * DAY_MS });
  const expired = path.join(root, 'network.har');
  const boundary = path.join(root, 'console.json');
  const fresh = path.join(root, 'manifest.json');
  for (const target of [expired, boundary, fresh]) await writeFile(target, 'synthetic');
  await setAge(expired, 31 * DAY_MS);
  await setAge(boundary, 30 * DAY_MS);
  await setAge(fresh, 30 * DAY_MS - 1000);

  const result = await applyRetention({
    category: 'captures',
    root,
    entries: [expired, boundary, fresh],
    now: NOW,
    uid,
  });
  assert.equal(result.mode, 'expire');
  assert.deepEqual([...result.removed].sort(), [boundary, expired].sort(), 'expired and exactly-30-day items are deleted');
  assert.deepEqual(result.kept, [fresh], 'the too-fresh item survives');
  assert.equal(existsSync(expired), false);
  assert.equal(existsSync(boundary), false);
  assert.equal(existsSync(fresh), true);

  assert.equal(result.metadata.erasure, 'ordinary-unlink-not-secure-erasure');
  assert.equal(result.metadata.secureErasure, false);
  assert.match(result.metadata.note, /not secure erasure/i);
});

test('REL-13 review: entries outside the approved root are never removed', async (t) => {
  const { iso, root, uid } = await fixture(t);
  const outsideDir = path.join(iso.root, 'elsewhere');
  await mkdir(outsideDir, { recursive: true });
  const outside = path.join(outsideDir, 'network.har');
  await writeFile(outside, 'synthetic');
  await setAge(outside, 31 * DAY_MS);

  const result = await applyRetention({
    category: 'captures',
    root,
    entries: [outside, root],
    now: NOW,
    uid,
  });
  assert.deepEqual(result.removed, []);
  assert.equal(existsSync(outside), true, 'an expired artifact outside the root survives');
  assert.equal(existsSync(root), true, 'the root itself is never removed');
  assert.deepEqual(
    result.skipped.map((entry) => entry.reason).sort(),
    ['outside-root', 'outside-root'],
  );
});

test('REL-13 review: applyRetention verifies current-UID ownership (injectable, fail closed)', async (t) => {
  const { root, target, uid } = await fixture(t);

  const foreign = await applyRetention({ category: 'captures', root, entries: [target], now: NOW, uid: uid + 1 });
  assert.equal(existsSync(target), true, 'foreign-owned artifacts survive');
  assert.equal(foreign.skipped[0]?.reason, 'foreign-owner');

  const unverifiable = await applyRetention({ category: 'captures', root, entries: [target], now: NOW, uid: null });
  assert.equal(existsSync(target), true, 'unverifiable ownership fails closed on every platform');
  assert.equal(unverifiable.skipped[0]?.reason, 'ownership-unverified');

  const owned = await applyRetention({ category: 'captures', root, entries: [target], now: NOW, uid });
  assert.equal(existsSync(target), false);
  assert.deepEqual(owned.removed, [target]);
});

test('REL-13 review: exact prefix allowlists are enforced and default-deny', async (t) => {
  const { root, uid } = await fixture(t, { fileName: 'placeholder.txt', ageMs: 31 * DAY_MS });
  const allowed = path.join(root, 'network.har');
  const lookalike = path.join(root, 'evil-network.har');
  const unrelated = path.join(root, 'notes.txt');
  for (const target of [allowed, lookalike, unrelated]) {
    await writeFile(target, 'synthetic');
    await setAge(target, 31 * DAY_MS);
  }

  // Default captures allowlist (grounded in src/capture-case.mjs artifact names).
  const result = await applyRetention({ category: 'captures', root, entries: [allowed, lookalike, unrelated], now: NOW, uid });
  assert.deepEqual(result.removed, [allowed], 'only exact allowed prefixes are removed');
  assert.equal(existsSync(lookalike), true);
  assert.equal(existsSync(unrelated), true);
  assert.deepEqual(
    result.skipped.map((entry) => entry.reason).sort(),
    ['prefix-not-allowed', 'prefix-not-allowed'],
  );

  // Categories with caller-named artifacts default to an empty allowlist:
  // fail closed until the parent wires explicit prefixes.
  assert.deepEqual([...RETENTION_CATEGORY_PREFIXES.traces], []);
  assert.deepEqual([...RETENTION_CATEGORY_PREFIXES.exports], []);
  const tracesDir = path.join(root, 'traces');
  await mkdir(tracesDir);
  const traceFile = path.join(tracesDir, 'trace.json');
  await writeFile(traceFile, 'synthetic');
  await setAge(traceFile, 31 * DAY_MS);
  const denied = await applyRetention({ category: 'traces', root, entries: [traceFile], now: NOW, uid });
  assert.deepEqual(denied.removed, [], 'empty default allowlist removes nothing');
  assert.equal(denied.skipped[0]?.reason, 'prefix-not-allowed');
  assert.equal(existsSync(traceFile), true);

  // Injectable prefixes enable wiring for caller-named artifacts.
  const allowed2 = await applyRetention({
    category: 'traces', root, entries: [traceFile], now: NOW, uid, prefixes: ['trace.'],
  });
  assert.deepEqual(allowed2.removed, [traceFile]);
  assert.equal(existsSync(traceFile), false);
});

test('REL-13 review: applyRetention refuses injected symlink evidence and skips missing entries', async (t) => {
  const { iso, root, uid } = await fixture(t, { fileName: 'placeholder.txt', ageMs: 31 * DAY_MS });
  const victim = path.join(iso.root, 'victim.json');
  await writeFile(victim, 'synthetic');
  await setAge(victim, 31 * DAY_MS);
  const link = path.join(root, 'network.har');
  let linkInspected = false;
  const result = await applyRetention({
    category: 'captures',
    root,
    entries: [link, path.join(root, 'missing.har')],
    now: NOW,
    uid,
    lstat: async (target) => {
      if (target !== link) return lstat(target);
      linkInspected = true;
      return { isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false };
    },
  });
  assert.deepEqual(result.removed, []);
  assert.equal(linkInspected, true, 'the final candidate must be inspected without following it');
  assert.equal(existsSync(victim), true, 'the symlink target is never touched');
  assert.equal(existsSync(link), false, 'the policy fixture does not require OS symlink privilege');
  assert.deepEqual(
    result.skipped.map((entry) => entry.reason).sort(),
    ['stat-failed', 'symlink'],
  );
});

test('REL-13 applyRetention never deletes recordings (explicit-deletion-only)', async (t) => {
  const { root, target, uid } = await fixture(t, { dirName: 'recordings', fileName: 'ancient.json', ageMs: 400 * DAY_MS });
  const result = await applyRetention({ category: 'recordings', root, entries: [target], now: NOW, uid });
  assert.equal(result.mode, 'explicit-deletion-only');
  assert.deepEqual(result.removed, [], 'recordings are never auto-expired');
  assert.deepEqual(result.kept, [target]);
  assert.equal(existsSync(target), true, 'the ancient recording survives');
  assert.equal(result.metadata.erasure, 'ordinary-unlink-not-secure-erasure');
});

test('REL-13 applyRetention rejects unknown categories and invalid maxAgeMs with structured errors', async (t) => {
  const { root, target, uid } = await fixture(t);
  await assert.rejects(
    () => applyRetention({ category: 'secrets', root, entries: [target], now: NOW, uid }),
    (error) => error.code === 'RETENTION_CATEGORY_UNKNOWN',
  );
  await assert.rejects(
    () => applyRetention({ category: 'captures', root, entries: [target], now: NOW, uid, maxAgeMs: 0 }),
    (error) => error.code === 'RETENTION_MAX_AGE_INVALID',
    'maxAgeMs=0 can never expire everything',
  );
  assert.equal(existsSync(target), true);
});

test('REL-13 erasure metadata is exported and honest about ordinary unlink', () => {
  assert.equal(ERASURE_METADATA.erasure, 'ordinary-unlink-not-secure-erasure');
  assert.equal(ERASURE_METADATA.secureErasure, false);
  assert.match(ERASURE_METADATA.note, /ordinary filesystem unlink/i);
  assert.match(ERASURE_METADATA.note, /not secure erasure/i);
  assert.match(ERASURE_METADATA.note, /accepted-risk/i);
});
