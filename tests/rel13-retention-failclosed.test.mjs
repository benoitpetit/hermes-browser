// REL-13 retention design-review turn 2 — FAIL-CLOSED behavioral proofs.
//
// Review findings against the turn-1 wiring:
//   1. applyWatcherOutputRetention passed the whole screenshots DIRECTORY and
//      the default remove was rm recursive → an expired dir deleted
//      UNREGISTERED files inside it (e.g. screenshots/keep.txt).
//   2. persistAll snapshotted every watcher → a persistent peer could persist
//      persist:false (ephemeral) records.
//   3. tools.runRetention ignored watcher health/latch state.
//
// These tests pin the required fail-closed behavior:
//   - legacy watcher records WITHOUT an exact file inventory produce ZERO
//     retention candidates (the destructive legacy path is disabled);
//   - an expired UNREGISTERED nested file (screenshots/keep.txt) survives;
//   - while watcher health is latched (quarantine/recovery), retention
//     deletes NOTHING.
//
// All fixtures are synthetic registerIsolation roots; no real user files.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { createStateStore } from '../src/state-store.mjs';
import { registerIsolation } from './test-isolation.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2025-06-01T12:00:00.000Z');

function fakeBroker() {
  return {
    agentTabIds: new Set(),
    calls: [],
    status: () => ({ connected: false, attachedTabs: [] }),
    request(method, params) {
      this.calls.push({ method, params });
      return Promise.resolve({ method, params });
    },
  };
}

async function setAge(target, ageMs) {
  const when = new Date(NOW - ageMs);
  await utimes(target, when, when);
}

/** Persist raw watcher records into the synthetic encrypted store, then release the lock. */
async function seedWatcherState(stateDir, env, records) {
  const state = createStateStore({ dir: stateDir, env });
  await state.ready;
  await state.watchers.write(records);
  await state.close();
}

/** Legacy record shape (turn-1): outputDir but NO exact file inventory. */
function legacyRecord(id, outputDir) {
  return { id, tab_id: 1, mode: 'polling', outputDir, startedAt: NOW, intervalMs: 1000, durationMs: 0, maxEvents: 10, events: [], eventSeq: 0 };
}

test('DESIGN-REVIEW-2: an expired UNREGISTERED nested screenshots/keep.txt survives runRetention', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel13-failclosed-keep-' });
  const outputDir = path.join(iso.root, 'watcher-out');
  await mkdir(path.join(outputDir, 'screenshots', 'nested'), { recursive: true });

  // Registered-looking artifacts AND unregistered foreign files, all expired.
  const files = [
    path.join(outputDir, 'watch.jsonl'),
    path.join(outputDir, 'screenshots', 'keep.txt'),
    path.join(outputDir, 'screenshots', 'nested', 'deep.txt'),
  ];
  for (const file of files) {
    await writeFile(file, 'synthetic\n');
    await setAge(file, 31 * DAY_MS);
  }
  await setAge(path.join(outputDir, 'screenshots', 'nested'), 31 * DAY_MS);
  await setAge(path.join(outputDir, 'screenshots'), 31 * DAY_MS);
  await setAge(outputDir, 31 * DAY_MS);

  // Legacy record: outputDir present, NO exact file inventory.
  await seedWatcherState(iso.stateDir, iso.env, [legacyRecord('watch_1', outputDir)]);

  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions({ audit: false })));
  const report = await tools.runRetention({ now: NOW });

  for (const file of files) {
    assert.equal(existsSync(file), true, `${path.relative(outputDir, file)} must survive: unregistered files are never retention candidates`);
  }
  assert.deepEqual(report.removed, [], 'a legacy record without exact file inventory produces zero removals');
  assert.equal(report.metadata?.secureErasure, false, 'honest erasure metadata is preserved');
});

test('DESIGN-REVIEW-2: legacy watcher records without exact file inventory produce zero candidates', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel13-failclosed-legacy-' });
  const outputDir = path.join(iso.root, 'watcher-out');
  await mkdir(outputDir, { recursive: true });
  const log = path.join(outputDir, 'watch.jsonl');
  await writeFile(log, 'expired\n');
  await setAge(log, 31 * DAY_MS);
  await setAge(outputDir, 31 * DAY_MS);

  await seedWatcherState(iso.stateDir, iso.env, [legacyRecord('watch_1', outputDir)]);

  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions({ audit: false })));
  const report = await tools.runRetention({ now: NOW });

  assert.deepEqual(report.removed, [], 'zero candidates means zero removals');
  assert.equal(existsSync(log), true, 'the expired legacy watch.jsonl survives');
  assert.ok(Array.isArray(report.skipped) && report.skipped.length > 0, 'the skip is reported with a structured reason');
  assert.match(
    report.skipped.map((entry) => entry.reason).join(','),
    /legacy|inventory|unregistered|health-latched/i,
    'the skip reason names the fail-closed cause',
  );
});

test('DESIGN-REVIEW-2: retention deletes nothing while watcher health/recovery is latched', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel13-failclosed-latched-' });
  const outputDir = path.join(iso.root, 'watcher-out');
  await mkdir(outputDir, { recursive: true });
  const log = path.join(outputDir, 'watch.jsonl');
  await writeFile(log, 'expired\n');
  await setAge(log, 31 * DAY_MS);
  await setAge(outputDir, 31 * DAY_MS);

  // One invalid record (empty id) quarantines the store and latches health;
  // one valid legacy record restores read-only beside it.
  await seedWatcherState(iso.stateDir, iso.env, [{ id: '' }, legacyRecord('watch_1', outputDir)]);

  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions({ audit: false })));
  const report = await tools.runRetention({ now: NOW });

  assert.deepEqual(report.removed, [], 'a latched manager must delete nothing');
  assert.equal(existsSync(log), true, 'expired artifacts survive while health is latched');
  assert.match(
    report.skipped.map((entry) => entry.reason).join(','),
    /health-latched|latched|recovery/i,
    'the latch is reported as the skip reason',
  );
});
