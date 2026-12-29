// USER-RATIFIED prudent capture artifact registry — registry-driven retention.
//
// Pins the ratified retention behavior for applyArtifactRegistryRetention
// (src/retention.mjs), which reuses/extends applyExactFileRetention so that
// candidates come ONLY from validated, committed registry records:
//   - exact normalized relative-path equality, regular files only,
//     non-recursive unlink, realpath root confinement, current UID,
//     final/intermediate symlink refusal, recorded dev/ino identity match,
//     no parent/root directory removal;
//   - pruning only after confirmed removal or ENOENT (never on EACCES or
//     uncertain I/O);
//   - pending/uncommitted/legacy/unregistered records and files added after
//     capture completion are never candidates;
//   - a registry quarantine/recovery latch disables the pass.
//
// Expiry is measured from the record's committedAt (encrypted, tamper-evident)
// with the same exact 30-day boundary as isRetentionExpired.
//
// All fixtures are synthetic (temp dirs, synthetic collections). No real user
// files, no real Chrome, no real ~/.hermes state.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { lstat, link, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import * as retentionModule from '../src/retention.mjs';
import { createArtifactRegistry } from '../src/artifact-registry.mjs';
import { linkDirectory } from './fake-bin.mjs';

const { applyArtifactRegistryRetention } = retentionModule;

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2025-06-01T12:00:00.000Z');

// A naive in-memory collection (no internal serialization), mirroring the
// state-store collection shape used by the registry.
function syntheticCollection(initial = []) {
  const state = { items: JSON.parse(JSON.stringify(initial)), writes: 0 };
  return {
    state,
    async read() { return JSON.parse(JSON.stringify(state.items)); },
    async write(items) { state.writes += 1; state.items = JSON.parse(JSON.stringify(items)); return items; },
    async recover() { state.items = []; return []; },
  };
}

async function makeCaptureFixture(t, { id, ageDays = 31, files: fileSpecs = ['manifest.json'] } = {}) {
  const base = await mkdtemp(path.join(tmpdir(), 'hermes-retention-registry-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'capture');
  await mkdir(root, { recursive: true });
  const files = [];
  for (const rel of fileSpecs) {
    const abs = path.join(root, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, `content:${rel}\n`);
    const info = await lstat(abs);
    files.push({ path: rel, dev: info.dev, ino: info.ino, size: info.size, sha256: 'a'.repeat(64) });
  }
  const rootInfo = await lstat(root);
  const record = {
    schema: 'hermes-browser-artifact/1',
    id,
    kind: 'capture',
    status: 'committed',
    committedAt: new Date(NOW - ageDays * DAY_MS).toISOString(),
    root: { path: root, dev: rootInfo.dev, ino: rootInfo.ino },
    files,
  };
  return { base, root, files, record, uid: rootInfo.uid };
}

async function registryFor(records) {
  const collection = syntheticCollection(records);
  const registry = createArtifactRegistry({ collection, now: () => new Date(NOW) });
  await registry.ready;
  return { collection, registry };
}

// ---------------------------------------------------------------------------
// Fresh / exact-30-day / expired (committedAt-based, exact boundary)
// ---------------------------------------------------------------------------

test('RETENTION-REGISTRY: fresh is kept; exact-30-day and expired are removed', async (t) => {
  assert.equal(typeof applyArtifactRegistryRetention, 'function', 'retention.mjs must export applyArtifactRegistryRetention');
  const fresh = await makeCaptureFixture(t, { id: 'fresh', ageDays: 29 });
  const boundary = await makeCaptureFixture(t, { id: 'boundary', ageDays: 30 });
  const expired = await makeCaptureFixture(t, { id: 'expired', ageDays: 31 });
  const { registry } = await registryFor([fresh.record, boundary.record, expired.record]);

  const result = await applyArtifactRegistryRetention({ registry, now: NOW, uid: fresh.uid });
  assert.equal(result.ok, true);
  assert.equal(result.latched, false);
  assert.equal(existsSync(path.join(fresh.root, 'manifest.json')), true, 'fresh capture (<30d) is kept');
  assert.equal(existsSync(path.join(boundary.root, 'manifest.json')), false, 'exactly 30 days old is expired');
  assert.equal(existsSync(path.join(expired.root, 'manifest.json')), false, 'expired (>30d) is removed');
  assert.equal(result.metadata?.secureErasure, false, 'honest erasure metadata');
  assert.equal(result.metadata?.erasure, 'ordinary-unlink-not-secure-erasure');
});

// ---------------------------------------------------------------------------
// Foreign UID / root replacement / file replacement / hardlink
// ---------------------------------------------------------------------------

test('RETENTION-REGISTRY: foreign UID fails closed', async (t) => {
  const fixture = await makeCaptureFixture(t, { id: 'case', ageDays: 31 });
  const { registry } = await registryFor([fixture.record]);
  const result = await applyArtifactRegistryRetention({ registry, now: NOW, uid: fixture.uid + 1 });
  assert.equal(existsSync(path.join(fixture.root, 'manifest.json')), true, 'foreign-owner file survives');
  assert.ok(result.skipped.some((entry) => entry.reason === 'foreign-owner'), JSON.stringify(result.skipped));
  assert.deepEqual(result.removed, []);
});

test('RETENTION-REGISTRY: root replacement (stale recorded root identity) fails closed', async (t) => {
  const fixture = await makeCaptureFixture(t, { id: 'case', ageDays: 31 });
  const staleRecord = { ...fixture.record, root: { ...fixture.record.root, ino: fixture.record.root.ino + 999999 } };
  const { registry } = await registryFor([staleRecord]);
  const result = await applyArtifactRegistryRetention({ registry, now: NOW, uid: fixture.uid });
  assert.equal(existsSync(path.join(fixture.root, 'manifest.json')), true, 'file survives root-identity-mismatch');
  assert.ok(result.skipped.some((entry) => entry.reason === 'root-identity-mismatch'), JSON.stringify(result.skipped));
  assert.deepEqual(result.removed, []);
});

test('RETENTION-REGISTRY: file replacement at a registered path survives (identity-mismatch)', async (t) => {
  const fixture = await makeCaptureFixture(t, { id: 'case', ageDays: 31 });
  const target = path.join(fixture.root, 'manifest.json');
  // Replace via a pre-created temp file so tmpfs inode reuse cannot make the
  // replacement look identical to the registered file.
  const replacement = `${target}.replacement-${process.pid}-${Date.now()}`;
  await writeFile(replacement, 'replacement\n');
  await rm(target);
  await rename(replacement, target);
  const { registry } = await registryFor([fixture.record]);
  const result = await applyArtifactRegistryRetention({ registry, now: NOW, uid: fixture.uid });
  assert.equal(existsSync(target), true, 'a replaced file at the registered path is not deleted');
  assert.ok(result.skipped.some((entry) => entry.reason === 'identity-mismatch'), JSON.stringify(result.skipped));
});

test('RETENTION-REGISTRY: a hardlink swapped onto a registered path is an identity mismatch', async (t) => {
  const fixture = await makeCaptureFixture(t, { id: 'case', ageDays: 31 });
  const target = path.join(fixture.root, 'manifest.json');
  const other = path.join(fixture.root, 'other.json');
  await writeFile(other, 'other\n');
  await rm(target);
  await link(other, target); // registered path now points at a different inode
  const { registry } = await registryFor([fixture.record]);
  const result = await applyArtifactRegistryRetention({ registry, now: NOW, uid: fixture.uid });
  assert.equal(existsSync(target), true, 'the hardlink at the registered path survives');
  assert.equal(existsSync(other), true, 'the hardlink target survives');
  assert.ok(result.skipped.some((entry) => entry.reason === 'identity-mismatch'), JSON.stringify(result.skipped));
});

// ---------------------------------------------------------------------------
// Non-regular files / symlinks (final + intermediate)
// ---------------------------------------------------------------------------

test('RETENTION-REGISTRY: a registered path that became a directory is never removed recursively', async (t) => {
  const fixture = await makeCaptureFixture(t, { id: 'case', ageDays: 31 });
  const target = path.join(fixture.root, 'manifest.json');
  await rm(target);
  await mkdir(target);
  await writeFile(path.join(target, 'nested.txt'), 'nested\n');
  const { registry } = await registryFor([fixture.record]);
  const result = await applyArtifactRegistryRetention({ registry, now: NOW, uid: fixture.uid });
  assert.equal(existsSync(target), true, 'the directory survives');
  assert.equal(existsSync(path.join(target, 'nested.txt')), true, 'nested content survives — deletion is never recursive');
  assert.ok(result.skipped.some((entry) => entry.reason === 'not-regular-file'), JSON.stringify(result.skipped));
});

test('RETENTION-REGISTRY: injected final-component symlink evidence is refused and its target survives', async (t) => {
  const fixture = await makeCaptureFixture(t, { id: 'case', ageDays: 31 });
  const target = path.join(fixture.root, 'manifest.json');
  const outside = path.join(fixture.base, 'outside.txt');
  await writeFile(outside, 'outside\n');
  await rm(target);
  let targetInspected = false;
  const { registry } = await registryFor([fixture.record]);
  const result = await applyArtifactRegistryRetention({
    registry,
    now: NOW,
    uid: fixture.uid,
    lstat: async (current) => {
      if (current !== target) return lstat(current);
      targetInspected = true;
      return { isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false };
    },
  });
  assert.equal(await readFile(outside, 'utf8'), 'outside\n', 'the symlink target is never touched');
  assert.equal(targetInspected, true);
  assert.equal(existsSync(target), false, 'no privileged OS file symlink is required');
  assert.ok(result.skipped.some((entry) => entry.reason === 'symlink'), JSON.stringify(result.skipped));
});

test('RETENTION-REGISTRY: an intermediate symlink is refused even when it stays within the root', async (t) => {
  const fixture = await makeCaptureFixture(t, { id: 'case', ageDays: 31, files: ['subdir/file.json'] });
  const subdir = path.join(fixture.root, 'subdir');
  const elsewhere = path.join(fixture.root, 'elsewhere');
  await mkdir(elsewhere);
  await writeFile(path.join(elsewhere, 'file.json'), 'elsewhere\n');
  await rm(subdir, { recursive: true });
  await linkDirectory(elsewhere, subdir); // within-root intermediate junction/link
  const { registry } = await registryFor([fixture.record]);
  const result = await applyArtifactRegistryRetention({ registry, now: NOW, uid: fixture.uid });
  assert.ok(result.skipped.some((entry) => entry.reason === 'intermediate-symlink'), JSON.stringify(result.skipped));
  assert.equal(existsSync(path.join(elsewhere, 'file.json')), true, 'the within-root symlink target survives');
  assert.deepEqual(result.removed, []);
});

// ---------------------------------------------------------------------------
// Non-candidates: unregistered / late-added / pending / legacy
// ---------------------------------------------------------------------------

test('RETENTION-REGISTRY: files added after capture completion are never candidates', async (t) => {
  const fixture = await makeCaptureFixture(t, { id: 'case', ageDays: 31, files: ['manifest.json'] });
  const late = path.join(fixture.root, 'late-added.txt');
  await writeFile(late, 'late\n'); // added after registration; not in the record
  const { registry } = await registryFor([fixture.record]);
  await applyArtifactRegistryRetention({ registry, now: NOW, uid: fixture.uid });
  assert.equal(existsSync(path.join(fixture.root, 'manifest.json')), false, 'registered+expired file is removed');
  assert.equal(existsSync(late), true, 'the unregistered late-added file survives');
});

test('RETENTION-REGISTRY: pending/uncommitted records are never candidates', async (t) => {
  const fixture = await makeCaptureFixture(t, { id: 'case', ageDays: 31 });
  const pendingRecord = { ...fixture.record, status: 'pending' };
  const { registry } = await registryFor([pendingRecord]);
  const result = await applyArtifactRegistryRetention({ registry, now: NOW, uid: fixture.uid });
  assert.equal(existsSync(path.join(fixture.root, 'manifest.json')), true, 'pending record files are never deleted');
  assert.deepEqual(result.removed, []);
});

test('RETENTION-REGISTRY: a quarantined registry disables the retention pass entirely', async (t) => {
  const valid = await makeCaptureFixture(t, { id: 'valid', ageDays: 31 });
  const invalidRecord = {
    ...valid.record,
    id: 'invalid',
    root: { path: '/tmp/other', dev: 1, ino: 999 },
    files: [{ path: '../escape', dev: 1, ino: 5 }],
  };
  const { registry } = await registryFor([valid.record, invalidRecord]);
  const result = await applyArtifactRegistryRetention({ registry, now: NOW, uid: valid.uid });
  assert.equal(result.latched, true, 'the pass is disabled by the quarantine latch');
  assert.deepEqual(result.removed, [], 'zero deletions while latched');
  assert.equal(existsSync(path.join(valid.root, 'manifest.json')), true, "even the valid record's expired file survives the latch");
});

// ---------------------------------------------------------------------------
// Pruning semantics + directory preservation
// ---------------------------------------------------------------------------

test('RETENTION-REGISTRY: pruning follows confirmed removal/ENOENT, never EACCES', async (t) => {
  const fixture = await makeCaptureFixture(t, { id: 'case', ageDays: 31, files: ['a.json', 'b.json'] });
  const { collection, registry } = await registryFor([fixture.record]);
  const result = await applyArtifactRegistryRetention({
    registry,
    now: NOW,
    uid: fixture.uid,
    unlink: async (target) => {
      if (target.endsWith('b.json')) {
        const error = new Error('denied');
        error.code = 'EACCES';
        throw error;
      }
      const fs = await import('node:fs/promises');
      return fs.unlink(target);
    },
  });
  assert.equal(existsSync(path.join(fixture.root, 'a.json')), false, 'a.json removed');
  assert.equal(existsSync(path.join(fixture.root, 'b.json')), true, 'b.json survives EACCES');
  assert.ok(result.skipped.some((entry) => entry.reason === 'remove-failed'), 'EACCES is remove-failed, not pruned');
  const record = collection.state.items.find((item) => item.id === 'case');
  assert.deepEqual(record.files.map((file) => file.path), ['b.json'], 'only the confirmed removal is pruned; the EACCES file stays registered');
});

test('RETENTION-REGISTRY: ENOENT (already-gone) entries are pruned and the emptied record is auto-pruned', async (t) => {
  const fixture = await makeCaptureFixture(t, { id: 'case', ageDays: 31, files: ['gone.json'] });
  await rm(path.join(fixture.root, 'gone.json')); // already absent → confirmed ENOENT
  const { collection, registry } = await registryFor([fixture.record]);
  const result = await applyArtifactRegistryRetention({ registry, now: NOW, uid: fixture.uid });
  assert.deepEqual(result.removed, [], 'nothing to remove (already absent)');
  // Follow-up turn 2: when EVERY file is confirmed removed/ENOENT, the emptied
  // record itself is automatically pruned (frees capacity; never live records).
  assert.deepEqual(result.prunedRecords, ['case'], 'the fully-confirmed-absent record is auto-pruned');
  assert.equal(collection.state.items.find((item) => item.id === 'case'), undefined, 'the emptied record is removed from the registry');
});

test('RETENTION-REGISTRY: parent and root directories are never removed', async (t) => {
  const fixture = await makeCaptureFixture(t, { id: 'case', ageDays: 31, files: ['subdir/file.json'] });
  const { registry } = await registryFor([fixture.record]);
  await applyArtifactRegistryRetention({ registry, now: NOW, uid: fixture.uid });
  assert.equal(existsSync(path.join(fixture.root, 'subdir', 'file.json')), false, 'the file is removed');
  assert.equal(existsSync(path.join(fixture.root, 'subdir')), true, 'the parent directory survives');
  assert.equal(existsSync(fixture.root), true, 'the root directory survives');
});

test('RETENTION-REGISTRY: retention processes every committed record across distinct roots', async (t) => {
  const fixtures = [];
  for (let index = 0; index < 5; index += 1) {
    fixtures.push(await makeCaptureFixture(t, { id: `case-${index}`, ageDays: 31 }));
  }
  const { registry } = await registryFor(fixtures.map((fixture) => fixture.record));
  const result = await applyArtifactRegistryRetention({ registry, now: NOW, uid: fixtures[0].uid });
  for (const fixture of fixtures) {
    assert.equal(existsSync(path.join(fixture.root, 'manifest.json')), false, `${fixture.record.id} file removed`);
  }
  assert.equal(result.removed.length, fixtures.length, 'every committed record is processed');
});
