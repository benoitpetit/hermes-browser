// REL-13 design-review turn 2 — EXACT-FILE retention behavior.
//
// Pins the replacement design for watcher artifact retention:
//   - candidates are EXACT registered relative file paths with recorded
//     identity (dev+ino), never directories and never directory scans;
//   - regular-file-only, symlink refusal, realpath root confinement,
//     current-UID ownership, identity match;
//   - removal is NON-RECURSIVE unlink (a directory is never removed);
//   - inventory pruning happens only after confirmed removal or ENOENT;
//   - legacy records without inventory produce zero candidates;
//   - unregistered files added later always survive;
//   - nothing is deleted while watcher health is latched.
//
// All fixtures are synthetic; no real user files, no real Chrome.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { lstat, mkdir, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import * as retentionModule from '../src/retention.mjs';
import { createWatcherManager } from '../src/watch.mjs';
import { registerIsolation } from './test-isolation.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2025-06-01T12:00:00.000Z');

async function setAge(target, ageMs) {
  const when = new Date(NOW - ageMs);
  await utimes(target, when, when);
}

function syntheticStore() {
  const store = {
    items: [],
    writes: 0,
    read() { return store.items; },
    write(items) { store.writes += 1; store.items = items; return items; },
    recover() { store.items = []; },
  };
  return store;
}

function fakeBroker() {
  const listeners = new Set();
  const broker = {
    calls: [],
    on(event, listener) { if (event === 'browser_event') listeners.add(listener); },
    off(event, listener) { listeners.delete(listener); },
    async request(method, params) {
      broker.calls.push({ method, params });
      if (method === 'browser.snapshot') return { text: 'dom', title: 'T', url: 'https://example.test/' };
      if (method === 'browser.network.list') return [];
      if (method === 'browser.console') return [];
      if (method === 'browser.screenshot') return { data: Buffer.from('png-bytes').toString('base64'), mimeType: 'image/png' };
      return {};
    },
  };
  return broker;
}

async function waitFor(predicate, message, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.fail(message);
}

function makeManager(iso, store, broker = fakeBroker()) {
  return createWatcherManager({
    broker,
    outputRoot: iso.root,
    allowedRoots: [iso.root],
    watchers: store,
  });
}

async function fileFixture(t, { rel = 'watch.jsonl', ageMs = 31 * DAY_MS, content = 'synthetic\n' } = {}) {
  const iso = registerIsolation(t, { prefix: 'hermes-rel13-exact-file-' });
  const root = path.join(iso.root, 'root');
  const absolute = path.join(root, rel);
  await mkdir(path.dirname(absolute), { recursive: true });
  await writeFile(absolute, content);
  await setAge(absolute, ageMs);
  const info = await lstat(absolute);
  return { iso, root, absolute, rel, identity: { path: rel, dev: info.dev, ino: info.ino }, uid: info.uid };
}

// ---------------------------------------------------------------------------
// applyExactFileRetention — unit behavior
// ---------------------------------------------------------------------------

test('EXACT-FILE: expired registered file is removed by non-recursive unlink; fresh and exact-boundary behavior', async (t) => {
  const apply = retentionModule.applyExactFileRetention;
  assert.equal(typeof apply, 'function', 'retention.mjs must export applyExactFileRetention');

  const expired = await fileFixture(t, { rel: 'watch.jsonl', ageMs: 31 * DAY_MS });
  const calls = [];
  const result = await apply({
    root: expired.root,
    files: [expired.identity],
    now: NOW,
    uid: expired.uid,
    unlink: async (target) => { calls.push(target); await import('node:fs/promises').then((fs) => fs.unlink(target)); },
  });
  assert.deepEqual(calls, [expired.absolute], 'exactly one non-recursive unlink of the exact file path');
  assert.deepEqual(result.removed, [expired.absolute]);
  assert.equal(existsSync(expired.absolute), false);
  assert.equal(result.entries[0]?.outcome, 'removed');
  assert.deepEqual(result.prunable, [expired.rel], 'removed entries are prunable');
  assert.equal(result.metadata?.secureErasure, false);
  assert.equal(result.metadata?.erasure, 'ordinary-unlink-not-secure-erasure');

  const fresh = await fileFixture(t, { rel: 'watch.jsonl', ageMs: 29 * DAY_MS });
  const freshResult = await apply({ root: fresh.root, files: [fresh.identity], now: NOW, uid: fresh.uid });
  assert.deepEqual(freshResult.removed, []);
  assert.deepEqual(freshResult.kept, [fresh.absolute]);
  assert.equal(existsSync(fresh.absolute), true);
  assert.deepEqual(freshResult.prunable, [], 'fresh entries are NOT prunable');

  const boundary = await fileFixture(t, { rel: 'watch.jsonl', ageMs: 30 * DAY_MS });
  const boundaryResult = await apply({ root: boundary.root, files: [boundary.identity], now: NOW, uid: boundary.uid });
  assert.deepEqual(boundaryResult.removed, [boundary.absolute], 'exactly 30 days old is expired');
});

test('EXACT-FILE: regular-file-only — a registered path that is a directory is never removed recursively', async (t) => {
  const apply = retentionModule.applyExactFileRetention;
  const iso = registerIsolation(t, { prefix: 'hermes-rel13-exact-dir-' });
  const root = path.join(iso.root, 'root');
  const dirPath = path.join(root, 'screenshots');
  await mkdir(dirPath, { recursive: true });
  const inside = path.join(dirPath, 'keep.txt');
  await writeFile(inside, 'keep\n');
  await setAge(inside, 31 * DAY_MS);
  await setAge(dirPath, 31 * DAY_MS);
  const dirInfo = await lstat(dirPath);
  const uid = dirInfo.uid;

  const unlinkCalls = [];
  const result = await apply({
    root,
    files: [{ path: 'screenshots', dev: dirInfo.dev, ino: dirInfo.ino }],
    now: NOW,
    uid,
    unlink: async (target) => { unlinkCalls.push(target); },
  });
  assert.deepEqual(unlinkCalls, [], 'no unlink is ever attempted for a directory');
  assert.equal(result.entries[0]?.outcome, 'skipped');
  assert.equal(result.entries[0]?.reason, 'not-regular-file');
  assert.equal(existsSync(dirPath), true, 'the directory survives');
  assert.equal(existsSync(inside), true, 'nested content survives — deletion is never recursive');
});

test('EXACT-FILE: injected symlink evidence at a registered path is refused and its target survives', async (t) => {
  const apply = retentionModule.applyExactFileRetention;
  const iso = registerIsolation(t, { prefix: 'hermes-rel13-exact-symlink-' });
  const root = path.join(iso.root, 'root');
  const outside = path.join(iso.root, 'outside');
  await mkdir(root, { recursive: true });
  await mkdir(outside, { recursive: true });
  const victim = path.join(outside, 'victim.txt');
  await writeFile(victim, 'victim\n');
  await setAge(victim, 31 * DAY_MS);
  const link = path.join(root, 'watch.jsonl');
  const rootInfo = await lstat(root);
  let linkInspected = false;

  const result = await apply({
    root,
    files: [{ path: 'watch.jsonl', dev: 1, ino: 2 }],
    now: NOW,
    uid: rootInfo.uid,
    lstat: async (target) => {
      if (target !== link) return lstat(target);
      linkInspected = true;
      return { isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false };
    },
  });
  assert.equal(result.entries[0]?.reason, 'symlink');
  assert.equal(linkInspected, true);
  assert.deepEqual(result.removed, []);
  assert.equal(existsSync(victim), true, 'the symlink target is never touched');
  assert.equal(existsSync(link), false, 'no privileged OS file symlink is required');
});

test('EXACT-FILE: identity mismatch (replaced file at the registered path) survives', async (t) => {
  const apply = retentionModule.applyExactFileRetention;
  const fixture = await fileFixture(t, { rel: 'watch.jsonl', ageMs: 31 * DAY_MS });
  // Replace the file: same path, new identity. Create the replacement
  // first and rename it into place so tmpfs/inode reuse cannot make the
  // replacement look like the old registered file.
  const { rename, rm, writeFile: wf } = await import('node:fs/promises');
  const replacement = `${fixture.absolute}.replacement-${process.pid}-${Date.now()}`;
  await wf(replacement, 'replacement\n');
  await setAge(replacement, 31 * DAY_MS);
  await rm(fixture.absolute);
  await rename(replacement, fixture.absolute);
  await setAge(fixture.absolute, 31 * DAY_MS);

  const result = await apply({ root: fixture.root, files: [fixture.identity], now: NOW, uid: fixture.uid });
  assert.equal(result.entries[0]?.reason, 'identity-mismatch');
  assert.deepEqual(result.removed, []);
  assert.equal(existsSync(fixture.absolute), true, 'a replaced file at the registered path is not deleted');
  assert.deepEqual(result.prunable, [], 'identity-mismatch entries are NOT pruned');
});

test('EXACT-FILE: foreign-owner and unverifiable-uid fail closed', async (t) => {
  const apply = retentionModule.applyExactFileRetention;
  const fixture = await fileFixture(t, { rel: 'watch.jsonl', ageMs: 31 * DAY_MS });

  const foreign = await apply({ root: fixture.root, files: [fixture.identity], now: NOW, uid: fixture.uid + 1 });
  assert.equal(foreign.entries[0]?.reason, 'foreign-owner');
  assert.equal(existsSync(fixture.absolute), true);

  const unverifiable = await apply({ root: fixture.root, files: [fixture.identity], now: NOW, uid: null });
  assert.equal(unverifiable.entries[0]?.reason, 'ownership-unverified');
  assert.equal(existsSync(fixture.absolute), true);
});

test('EXACT-FILE: root confinement and relative-path validation reject escapes', async (t) => {
  const apply = retentionModule.applyExactFileRetention;
  const fixture = await fileFixture(t, { rel: 'watch.jsonl', ageMs: 31 * DAY_MS });
  const outside = path.join(fixture.iso.root, 'outside.txt');
  await writeFile(outside, 'outside\n');
  await setAge(outside, 31 * DAY_MS);

  for (const badPath of ['../outside.txt', '..\\outside.txt', '/etc/passwd', '', 'a/../../outside.txt']) {
    const result = await apply({
      root: fixture.root,
      files: [{ path: badPath, dev: 1, ino: 1 }],
      now: NOW,
      uid: fixture.uid,
    });
    assert.deepEqual(result.removed, [], `path ${JSON.stringify(badPath)} produces no removal`);
    assert.equal(result.entries[0]?.outcome, 'skipped');
    assert.equal(result.entries[0]?.reason, 'invalid-path');
  }
  assert.equal(existsSync(outside), true, 'the outside file survives');

  await assert.rejects(
    () => apply({ root: path.join(fixture.root, 'missing'), files: [fixture.identity], now: NOW, uid: fixture.uid }),
    (error) => error.code === 'RETENTION_ROOT_UNVERIFIABLE',
    'an unverifiable root fails closed',
  );
  await assert.rejects(
    () => apply({ root: '', files: [fixture.identity], now: NOW, uid: fixture.uid }),
    (error) => error.code === 'RETENTION_ROOT_REQUIRED',
  );
  await assert.rejects(
    () => apply({ root: fixture.root, files: [fixture.identity], now: NOW, uid: fixture.uid, maxAgeMs: 0 }),
    (error) => error.code === 'RETENTION_MAX_AGE_INVALID',
  );
});

test('EXACT-FILE: already-gone (ENOENT) entries are reported prunable without error', async (t) => {
  const apply = retentionModule.applyExactFileRetention;
  const fixture = await fileFixture(t, { rel: 'watch.jsonl', ageMs: 31 * DAY_MS });
  const { rm } = await import('node:fs/promises');
  await rm(fixture.absolute);

  const result = await apply({ root: fixture.root, files: [fixture.identity], now: NOW, uid: fixture.uid });
  assert.equal(result.entries[0]?.outcome, 'already-gone');
  assert.deepEqual(result.alreadyGone, [fixture.absolute]);
  assert.deepEqual(result.prunable, [fixture.rel], 'ENOENT-confirmed entries are prunable');
  assert.deepEqual(result.removed, []);
});

// ---------------------------------------------------------------------------
// Watcher manager — inventory registration and exact-file retention behavior
// ---------------------------------------------------------------------------

test('EXACT-FILE manager: new watcher records register exact file inventory as files are created', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel13-inventory-register-' });
  const store = syntheticStore();
  const manager = makeManager(iso, store);
  t.after(() => manager.dispose('test').catch(() => {}));
  const outputDir = path.join(iso.root, 'out');

  const started = await manager.start({
    tab_id: 1,
    output_dir: outputDir,
    interval_ms: 250,
    include_network: false,
    include_console: false,
    include_screenshots: true,
    max_events: 10,
  });
  await waitFor(
    () => existsSync(path.join(outputDir, 'watch.jsonl')) && existsSync(path.join(outputDir, 'screenshots')),
    'watcher did not write artifacts',
  );
  await waitFor(() => store.items[0]?.retentionFiles?.length >= 1 || false, 'inventory was not persisted', 1500).catch(() => {});
  await manager.stop(started.watcher_id);

  const record = store.items.find((item) => item.id === started.watcher_id);
  assert.ok(record, 'the persistent record was written');
  assert.ok(Array.isArray(record.retentionFiles), 'the record carries an exact file inventory');
  const registeredPaths = record.retentionFiles.map((entry) => entry.path).sort();
  assert.ok(registeredPaths.includes('watch.jsonl'), `watch.jsonl is registered: ${registeredPaths}`);
  assert.ok(
    registeredPaths.some((entry) => /^screenshots\/watch_1-\d+\.png$/.test(entry)),
    `screenshot files are registered with exact relative paths: ${registeredPaths}`,
  );
  for (const entry of record.retentionFiles) {
    assert.equal(typeof entry.path, 'string');
    assert.ok(!path.isAbsolute(entry.path), 'inventory paths are relative');
    assert.ok(Number.isInteger(entry.dev) && Number.isInteger(entry.ino) && entry.ino > 0, 'identity is recorded');
    const info = await lstat(path.join(outputDir, entry.path));
    assert.equal(info.dev, entry.dev, 'registered dev matches the real file');
    assert.equal(info.ino, entry.ino, 'registered ino matches the real file');
    assert.equal(info.isFile(), true);
  }
});

test('EXACT-FILE manager: expired REGISTERED files are unlinked; unregistered files added later survive; pruning follows confirmed removal', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel13-exact-manager-' });
  const store = syntheticStore();
  const manager = makeManager(iso, store);
  t.after(() => manager.dispose('test').catch(() => {}));
  const outputDir = path.join(iso.root, 'out');

  const started = await manager.start({
    tab_id: 1,
    output_dir: outputDir,
    interval_ms: 250,
    include_network: false,
    include_console: false,
    include_screenshots: true,
    max_events: 10,
  });
  await waitFor(
    () => existsSync(path.join(outputDir, 'watch.jsonl')) && existsSync(path.join(outputDir, 'screenshots')),
    'watcher did not write artifacts',
  );
  await manager.stop(started.watcher_id);

  const record = store.items.find((item) => item.id === started.watcher_id);
  assert.ok(record?.retentionFiles?.length >= 1, 'inventory was persisted');
  const registeredAbsolute = record.retentionFiles.map((entry) => path.join(outputDir, entry.path));

  // Age every REGISTERED file past expiry, and add an UNREGISTERED foreign
  // file (also expired) that must survive.
  for (const absolute of registeredAbsolute) await setAge(absolute, 31 * DAY_MS);
  const foreign = path.join(outputDir, 'screenshots', 'keep.txt');
  await writeFile(foreign, 'foreign\n');
  await setAge(foreign, 31 * DAY_MS);

  const report = await manager.runRetention({ now: NOW });
  assert.equal(report.category, 'watcher');
  for (const absolute of registeredAbsolute) {
    assert.equal(existsSync(absolute), false, `${absolute} was registered+expired and must be unlinked`);
  }
  assert.equal(existsSync(foreign), true, 'the unregistered foreign file survives even when expired');
  assert.equal(report.removed.length, registeredAbsolute.length, 'exactly the registered files are removed');

  // Pruning: removed entries leave the inventory and the pruned state persists.
  const prunedRecord = store.items.find((item) => item.id === started.watcher_id);
  assert.deepEqual(prunedRecord.retentionFiles, [], 'confirmed removals are pruned from the persisted inventory');

  // A second pass is a no-op (nothing left registered).
  const second = await manager.runRetention({ now: NOW });
  assert.deepEqual(second.removed, []);
  assert.equal(existsSync(foreign), true);
});

test('EXACT-FILE manager: legacy records without inventory produce zero candidates; ENOENT prunes; fresh entries are kept registered', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel13-exact-legacy-' });
  const store = syntheticStore();
  const outputDir = path.join(iso.root, 'out');
  await mkdir(outputDir, { recursive: true });
  const legacyLog = path.join(outputDir, 'watch.jsonl');
  await writeFile(legacyLog, 'expired\n');
  await setAge(legacyLog, 31 * DAY_MS);

  // Legacy record (no retentionFiles) + a record whose registered file is
  // already gone (entry-level ENOENT; the root itself exists) + a record with
  // a fresh registered file.
  const goneDir = path.join(iso.root, 'gone');
  await mkdir(goneDir, { recursive: true });
  const goneInfo = { path: 'watch.jsonl', dev: 1, ino: 1 };
  const freshAbs = path.join(outputDir, 'fresh.jsonl');
  await writeFile(freshAbs, 'fresh\n');
  await setAge(freshAbs, 2 * DAY_MS);
  const freshInfo = await lstat(freshAbs);

  store.items = [
    { id: 'watch_1', tab_id: 1, outputDir, startedAt: NOW, events: [], eventSeq: 0 },
    { id: 'watch_2', tab_id: 1, outputDir: goneDir, startedAt: NOW, events: [], eventSeq: 0, retentionFiles: [goneInfo] },
    { id: 'watch_3', tab_id: 1, outputDir, startedAt: NOW, events: [], eventSeq: 0, retentionFiles: [{ path: 'fresh.jsonl', dev: freshInfo.dev, ino: freshInfo.ino }] },
  ];
  const manager = makeManager(iso, store);
  t.after(() => manager.dispose('test').catch(() => {}));
  await manager.ready;

  const report = await manager.runRetention({ now: NOW });
  assert.deepEqual(report.removed, [], 'legacy + ENOENT + fresh produce zero removals');
  assert.equal(existsSync(legacyLog), true, 'the legacy expired file survives (zero candidates)');
  assert.equal(existsSync(freshAbs), true, 'the fresh registered file survives');

  const after = store.items;
  const legacyRecord = after.find((item) => item.id === 'watch_1');
  assert.ok(!legacyRecord.retentionFiles || legacyRecord.retentionFiles.length === 0, 'legacy record gains no candidates');
  const goneRecord = after.find((item) => item.id === 'watch_2');
  assert.deepEqual(goneRecord.retentionFiles, [], 'ENOENT-confirmed entries are pruned');
  const freshRecord = after.find((item) => item.id === 'watch_3');
  assert.equal(freshRecord.retentionFiles.length, 1, 'fresh entries stay registered (not pruned)');
});

test('EXACT-FILE manager: retention deletes nothing while health is latched', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel13-exact-latched-' });
  const store = syntheticStore();
  const outputDir = path.join(iso.root, 'out');
  await mkdir(outputDir, { recursive: true });
  const log = path.join(outputDir, 'watch.jsonl');
  await writeFile(log, 'expired\n');
  await setAge(log, 31 * DAY_MS);
  const info = await lstat(log);

  // Invalid record quarantines+latches; valid record carries a registered
  // expired file that MUST NOT be deleted while latched.
  store.items = [
    { id: '' },
    { id: 'watch_1', tab_id: 1, outputDir, startedAt: NOW, events: [], eventSeq: 0, retentionFiles: [{ path: 'watch.jsonl', dev: info.dev, ino: info.ino }] },
  ];
  const manager = makeManager(iso, store);
  t.after(() => manager.dispose('test').catch(() => {}));
  await manager.ready;
  assert.equal((await manager.health()).ok, false, 'the store is latched');

  const report = await manager.runRetention({ now: NOW });
  assert.deepEqual(report.removed, [], 'latched health means zero deletions');
  assert.equal(existsSync(log), true, 'the registered expired file survives the latch');
  assert.match(report.skipped.map((entry) => entry.reason).join(','), /health-latched|latched/i);
  assert.equal(store.writes, 0, 'a latched pass never rewrites the store');
});
