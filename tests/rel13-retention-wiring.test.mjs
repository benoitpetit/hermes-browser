// REL-13 retention WIRING tests — design-review turn 2 exact-file semantics.
// (The hardened primitives live in src/retention.mjs and are covered by
// tests/retention.test.mjs and tests/rel13-retention-exact-files.test.mjs;
// the fail-closed legacy/latch behavior is covered by
// tests/rel13-retention-failclosed.test.mjs.)
//
// These tests prove the composition wiring in src/browser-tools.mjs
// (tools.runRetention) and server/server.mjs (startup starter AFTER
// tools.ready), under the turn-2 design:
//   - only EXACT registered relative files with matching dev+ino identity are
//     candidates, removed by non-recursive unlink;
//   - legacy records without inventory, unregistered files, replaced files,
//     foreign-owned files, symlinks and directories all survive;
//   - a second instance that fails readiness (STATE_LOCKED) deletes nothing.
//
// Category reality (unchanged from turn 1): traces have no file artifacts;
// exports/captures have caller-chosen paths with no root registry and remain
// unwired pending parent design/limit ratification; recordings are
// explicit-deletion-only. All fixtures are synthetic registerIsolation roots.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync, utimesSync } from 'node:fs';
import { lstat, mkdir, utimes, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { createStateStore } from '../src/state-store.mjs';
import { registerIsolation } from './test-isolation.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extensionId = 'fljmlgmegdhccacggimenpjgpghifmoh';
const fixtureToken = 'a'.repeat(64);

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2025-06-01T12:00:00.000Z');

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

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

async function setAge(target, ageMs, now = NOW) {
  const when = new Date(now - ageMs);
  await utimes(target, when, when);
}

/** Persist raw watcher records into the synthetic encrypted store, then release the lock. */
async function seedWatcherState(stateDir, env, records) {
  const state = createStateStore({ dir: stateDir, env });
  await state.ready;
  await state.watchers.write(records);
  await state.close();
}

/** Build a record with an exact file inventory matching the real file's identity. */
async function registeredRecord(id, outputDir, relativePath) {
  const info = await lstat(path.join(outputDir, relativePath));
  return {
    id,
    tab_id: 1,
    mode: 'polling',
    outputDir,
    startedAt: NOW,
    intervalMs: 1000,
    durationMs: 0,
    maxEvents: 10,
    events: [],
    eventSeq: 0,
    retentionFiles: [{ path: relativePath, dev: info.dev, ino: info.ino }],
  };
}

test('WIRING: tools.runRetention removes only exact registered expired files and survives everything else', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel13-wiring-exact-' });
  const outputDir = path.join(iso.root, 'out');
  await mkdir(path.join(outputDir, 'screenshots'), { recursive: true });

  // Registered + expired → removed.
  const expiredLog = path.join(outputDir, 'watch.jsonl');
  await writeFile(expiredLog, 'expired\n');
  await setAge(expiredLog, 31 * DAY_MS);
  // Registered + fresh → kept.
  const freshShot = path.join(outputDir, 'screenshots', 'watch_1-1.png');
  await writeFile(freshShot, 'png');
  await setAge(freshShot, 2 * DAY_MS);
  // Unregistered + expired → survives.
  const foreign = path.join(outputDir, 'screenshots', 'keep.txt');
  await writeFile(foreign, 'foreign\n');
  await setAge(foreign, 31 * DAY_MS);

  const records = [
    await registeredRecord('watch_1', outputDir, 'watch.jsonl'),
    await registeredRecord('watch_2', outputDir, 'screenshots/watch_1-1.png'),
  ];
  await seedWatcherState(iso.stateDir, iso.env, records);

  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions({ audit: false })));
  const report = await tools.runRetention({ now: NOW });

  assert.equal(existsSync(expiredLog), false, 'the registered expired file is unlinked');
  assert.equal(existsSync(freshShot), true, 'the registered fresh file is kept');
  assert.equal(existsSync(foreign), true, 'the unregistered expired file survives');
  assert.deepEqual(report.removed, [expiredLog]);
  assert.deepEqual(report.kept, [freshShot]);
  assert.equal(report.metadata?.secureErasure, false);
  assert.equal(typeof report.health?.ok, 'boolean', 'the report carries watcher health');

  // Inventory pruning persisted: the removed entry is gone, the fresh one
  // stays. Dispose tools first so the state writer lock is released before
  // the verification read.
  await tools.dispose('test_read');
  const state = createStateStore({ dir: iso.stateDir, env: iso.env });
  await state.ready;
  const stored = await state.watchers.read();
  await state.close();
  const pruned = stored.find((entry) => entry.id === 'watch_1');
  const keptRecord = stored.find((entry) => entry.id === 'watch_2');
  assert.deepEqual(pruned.retentionFiles, [], 'confirmed removal is pruned from the persisted inventory');
  assert.equal(keptRecord.retentionFiles.length, 1, 'the fresh entry stays registered');
});

test('WIRING: identity mismatch, foreign uid, injected symlink and directory candidates survive tools.runRetention', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel13-wiring-survival-' });
  const outputDir = path.join(iso.root, 'out');
  await mkdir(outputDir, { recursive: true });

  // Registered path now replaced by a different file (identity mismatch).
  const replaced = path.join(outputDir, 'watch.jsonl');
  await writeFile(replaced, 'original\n');
  const originalInfo = await lstat(replaced);
  await setAge(replaced, 31 * DAY_MS);

  // Registered path with injected symlink evidence; no privileged file link.
  const victim = path.join(iso.root, 'victim.txt');
  await writeFile(victim, 'victim\n');
  await setAge(victim, 31 * DAY_MS);
  const linkPath = path.join(outputDir, 'link.jsonl');
  const linkInfo = { dev: 1, ino: 2 };
  let linkInspected = false;
  const lstatImpl = async (target) => {
    if (target !== linkPath) return lstat(target);
    linkInspected = true;
    return { isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false };
  };

  // Registered path that is a DIRECTORY with nested content.
  const dirPath = path.join(outputDir, 'screenshots');
  await mkdir(dirPath, { recursive: true });
  const nested = path.join(dirPath, 'keep.txt');
  await writeFile(nested, 'keep\n');
  await setAge(nested, 31 * DAY_MS);
  await setAge(dirPath, 31 * DAY_MS);
  const dirInfo = await lstat(dirPath);

  await seedWatcherState(iso.stateDir, iso.env, [
    { id: 'watch_1', tab_id: 1, outputDir, startedAt: NOW, events: [], eventSeq: 0, retentionFiles: [{ path: 'watch.jsonl', dev: originalInfo.dev, ino: originalInfo.ino + 999999 }] },
    { id: 'watch_2', tab_id: 1, outputDir, startedAt: NOW, events: [], eventSeq: 0, retentionFiles: [{ path: 'link.jsonl', dev: linkInfo.dev, ino: linkInfo.ino }] },
    { id: 'watch_3', tab_id: 1, outputDir, startedAt: NOW, events: [], eventSeq: 0, retentionFiles: [{ path: 'screenshots', dev: dirInfo.dev, ino: dirInfo.ino }] },
  ]);
  // Replace watch.jsonl AFTER seeding so its identity no longer matches.
  const { rm, writeFile: wf } = await import('node:fs/promises');
  await rm(replaced);
  await wf(replaced, 'replacement\n');
  await setAge(replaced, 31 * DAY_MS);

  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions({ audit: false })));
  const uid = (await lstat(outputDir)).uid;

  const foreign = await tools.runRetention({ now: NOW, uid: uid + 1, lstat: lstatImpl });
  assert.deepEqual(foreign.removed, [], 'foreign uid removes nothing');
  assert.equal(existsSync(replaced), true);

  const report = await tools.runRetention({ now: NOW, uid, lstat: lstatImpl });
  assert.deepEqual(report.removed, [], 'nothing is removed');
  assert.equal(existsSync(replaced), true, 'identity-mismatched replacement survives');
  assert.equal(existsSync(victim), true, 'symlink target survives');
  assert.equal(linkInspected, true, 'the composed watcher pass consumed the injected lstat evidence');
  assert.equal(existsSync(linkPath), false, 'no privileged OS file symlink was created');
  assert.equal(existsSync(dirPath), true, 'directory candidate survives');
  assert.equal(existsSync(nested), true, 'nested content survives — deletion is never recursive');
  const reasons = report.skipped.map((entry) => entry.reason);
  assert.ok(reasons.includes('identity-mismatch'), `identity mismatch reported: ${reasons}`);
  assert.ok(reasons.includes('symlink'), `symlink refusal reported: ${reasons}`);
  assert.ok(reasons.includes('not-regular-file'), `directory refusal reported: ${reasons}`);
});

test('WIRING: server.mjs runs retention only after readiness; a STATE_LOCKED second instance deletes nothing', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel13-wiring-order-' });
  const stateDir = path.join(iso.root, 'shared-state');
  const dirA = path.join(iso.root, 'out-a');
  const dirB = path.join(iso.root, 'out-b');
  const tmpFirst = path.join(iso.root, 'tmp-first');
  const tmpSecond = path.join(iso.root, 'tmp-second');
  for (const dir of [dirA, dirB, tmpFirst, tmpSecond]) mkdirSync(dir, { recursive: true });

  // watch_1: registered EXPIRED file — instance 1's post-readiness pass must
  // remove it (proving the pass ran). watch_2: registered file that starts
  // FRESH (kept, inventory intact) and is aged to expired ONLY AFTER
  // instance 1's pass — so it is a live deletion candidate for any incorrect
  // second-instance retention.
  const fileA = path.join(dirA, 'watch.jsonl');
  const fileB = path.join(dirB, 'watch.jsonl');
  writeFileSync(fileA, 'expired-a\n');
  writeFileSync(fileB, 'candidate-b\n');
  const aged = new Date(Date.now() - 31 * DAY_MS);
  utimesSync(fileA, aged, aged);

  await seedWatcherState(stateDir, iso.env, [
    await registeredRecord('watch_1', dirA, 'watch.jsonl'),
    await registeredRecord('watch_2', dirB, 'watch.jsonl'),
  ]);

  const serverEntry = path.join(projectRoot, 'server', 'server.mjs');
  const port1 = await freePort();
  const first = iso.trackChild(spawn(process.execPath, [serverEntry], {
    cwd: projectRoot,
    env: iso.spawnEnv({
      HERMES_BROWSER_PORT: String(port1),
      HERMES_BROWSER_EXTENSION_ID: extensionId,
      HERMES_BROWSER_TOKEN: fixtureToken,
      HERMES_BROWSER_TOKEN_FILE: undefined,
      HERMES_BROWSER_STATE_DIR: stateDir,
      TMPDIR: tmpFirst,
    }),
    stdio: ['pipe', 'pipe', 'pipe'],
  }));
  let firstStderr = '';
  first.stderr.on('data', (chunk) => { firstStderr += chunk.toString(); });
  await waitForText(first.stderr, `127.0.0.1:${port1}`, first);

  const lockFile = path.join(stateDir, 'state.lock');
  const lockDeadline = Date.now() + 10000;
  while (!existsSync(lockFile) && Date.now() < lockDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(existsSync(lockFile), 'first instance should hold the state writer lock');

  // Instance 1's retention pass removes the registered expired file (poll:
  // the startup pass is intentionally fire-and-forget).
  const deletionDeadline = Date.now() + 8000;
  while (existsSync(fileA) && Date.now() < deletionDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(existsSync(fileA), false, `instance 1 must run exact-file retention after readiness; stderr: ${firstStderr}`);
  assert.equal(existsSync(fileB), true, 'the fresh registered file is kept by instance 1');

  // Age fileB past expiry WITHOUT changing its identity (utimes preserves
  // dev+ino), so it is now a registered, identity-matching, expired candidate.
  utimesSync(fileB, aged, aged);

  // Second instance on the SAME state dir fails readiness (STATE_LOCKED) and
  // must delete nothing — fileB would be deleted if its retention ran.
  const port2 = await freePort();
  const second = iso.trackChild(spawn(process.execPath, [serverEntry], {
    cwd: projectRoot,
    env: iso.spawnEnv({
      HERMES_BROWSER_PORT: String(port2),
      HERMES_BROWSER_EXTENSION_ID: extensionId,
      HERMES_BROWSER_TOKEN: fixtureToken,
      HERMES_BROWSER_TOKEN_FILE: undefined,
      HERMES_BROWSER_STATE_DIR: stateDir,
      TMPDIR: tmpSecond,
    }),
    stdio: ['pipe', 'pipe', 'pipe'],
  }));
  let secondStderr = '';
  second.stderr.on('data', (chunk) => { secondStderr += chunk.toString(); });
  const secondExit = once(second, 'exit').then(() => true);
  await waitForText(second.stderr, 'State writer lock', second).catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 750));

  assert.match(secondStderr, /State writer lock|STATE_LOCKED/i, 'second instance should fail readiness on the held state lock');
  assert.equal(existsSync(fileB), true, 'a second instance that fails readiness must perform zero retention deletions');
  assert.equal(readFileSync(fileB, 'utf8'), 'candidate-b\n', 'the candidate file content is untouched');

  const exited = await Promise.race([
    secondExit,
    new Promise((resolve) => setTimeout(() => resolve(false), 5000)),
  ]);
  assert.equal(exited, true, 'a server that fails readiness must exit rather than hang');
});

async function waitForText(stream, find, child, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => finish(new Error(`Timed out waiting for: ${find}`)), timeoutMs);
    const onData = (chunk) => {
      buffer += chunk.toString();
      if (buffer.includes(find)) finish();
    };
    const onExit = (code) => finish(new Error(`Server exited before ready (${code}): ${buffer}`));
    function finish(error) {
      clearTimeout(timer);
      stream.off('data', onData);
      child.off('exit', onExit);
      error ? reject(error) : resolve(buffer);
    }
    stream.on('data', onData);
    child.on('exit', onExit);
  });
}
