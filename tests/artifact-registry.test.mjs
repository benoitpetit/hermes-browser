// USER-RATIFIED prudent capture artifact registry — direct unit tests.
//
// Scope (ratified): an additive, encrypted 'artifacts' state-store collection
// holding strict 'hermes-browser-artifact/1' records. Records carry exact
// root/relative file identities (dev/ino, preferred sha256), committedAt,
// kind 'capture', status 'committed'. No URLs, page content, or credentials.
// Restore validation is strict: invalid paths / duplicate IDs / duplicate
// files / unsupported schemas / identity errors QUARANTINE the registry with
// the original encrypted bytes preserved and deletion disabled. Ratified
// bounds: 10,000 records, 100,000 exact files total, 16 MiB serialized JSON.
// Overflow never evicts provenance.
//
// All fixtures are synthetic (temp dirs, synthetic keys, fake collections).
// No real user files, no real Chrome, no real ~/.hermes state.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import * as registryModule from '../src/artifact-registry.mjs';
import { createStateStore } from '../src/state-store.mjs';

const {
  ARTIFACT_SCHEMA,
  ARTIFACT_COLLECTION,
  MAX_ARTIFACT_RECORDS,
  MAX_ARTIFACT_FILES_TOTAL,
  MAX_REGISTRY_JSON_BYTES,
  validateArtifactRecord,
  validateRegistryRecords,
  measureRegistry,
  checkRegistrationBounds,
  createArtifactRegistry,
} = registryModule;

const TEST_KEY = Buffer.alloc(32, 0x42).toString('base64');
const OTHER_KEY = Buffer.alloc(32, 0x24).toString('base64');
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW_ISO = '2025-06-01T12:00:00.000Z';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function validFile(overrides = {}) {
  return {
    path: 'manifest.json',
    dev: 1,
    ino: 101,
    sha256: 'a'.repeat(64),
    size: 123,
    ...overrides,
  };
}

function validRecord(overrides = {}) {
  return {
    schema: ARTIFACT_SCHEMA,
    id: 'case-1',
    kind: 'capture',
    status: 'committed',
    committedAt: NOW_ISO,
    root: { path: '/tmp/case-1', dev: 1, ino: 100 },
    files: [validFile()],
    ...overrides,
  };
}

function registrationInput(overrides = {}) {
  return {
    id: 'case-1',
    root: { path: '/tmp/case-1', dev: 1, ino: 100 },
    files: [validFile()],
    committedAt: NOW_ISO,
    ...overrides,
  };
}

// A naive in-memory collection with NO internal serialization and small
// awaits, so a registry that fails to serialize its read-modify-write queue
// loses concurrent registrations. Mirrors the state-store collection shape.
function syntheticCollection(initial = [], { delayMs = 0 } = {}) {
  const state = {
    items: JSON.parse(JSON.stringify(initial)),
    writes: 0,
    reads: 0,
  };
  const delay = () => (delayMs > 0 ? new Promise((resolve) => setTimeout(resolve, delayMs)) : Promise.resolve());
  return {
    state,
    async read() {
      state.reads += 1;
      await delay();
      return JSON.parse(JSON.stringify(state.items));
    },
    async write(items) {
      await delay();
      state.writes += 1;
      state.items = JSON.parse(JSON.stringify(items));
      return items;
    },
    async recover() {
      state.items = [];
      return [];
    },
  };
}

async function tempDir(t, prefix = 'hermes-artifact-registry-') {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function openStore(t, dir, key = TEST_KEY) {
  const store = createStateStore({ dir, env: { HERMES_BROWSER_STATE_KEY: key } });
  t.after(() => store.close().catch(() => {}));
  await store.ready;
  return store;
}

// ---------------------------------------------------------------------------
// Module shape / constants
// ---------------------------------------------------------------------------

test('REGISTRY: module exposes the ratified schema, collection, and bounds constants', async (t) => {
  assert.equal(ARTIFACT_SCHEMA, 'hermes-browser-artifact/1');
  assert.equal(ARTIFACT_COLLECTION, 'artifacts');
  assert.equal(MAX_ARTIFACT_RECORDS, 10000);
  assert.equal(MAX_ARTIFACT_FILES_TOTAL, 100000);
  assert.equal(MAX_REGISTRY_JSON_BYTES, 16 * 1024 * 1024);
  assert.equal(typeof validateArtifactRecord, 'function');
  assert.equal(typeof validateRegistryRecords, 'function');
  assert.equal(typeof measureRegistry, 'function');
  assert.equal(typeof checkRegistrationBounds, 'function');
  assert.equal(typeof createArtifactRegistry, 'function');
});

// ---------------------------------------------------------------------------
// Strict record schema validation
// ---------------------------------------------------------------------------

test('REGISTRY validateArtifactRecord: a well-formed committed capture record is accepted', async (t) => {
  const result = validateArtifactRecord(validRecord());
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.record.schema, 'hermes-browser-artifact/1');
  assert.equal(result.record.kind, 'capture');
  assert.equal(result.record.status, 'committed');
});

test('REGISTRY validateArtifactRecord: unsupported schema versions are rejected', async (t) => {
  for (const schema of ['hermes-browser-artifact/2', 'hermes-browser-artifact/0', 'other/1', 1, null, undefined]) {
    const result = validateArtifactRecord(validRecord({ schema }));
    assert.equal(result.ok, false, `schema ${JSON.stringify(schema)} must be rejected`);
    assert.match(result.reason, /schema/i);
  }
});

test('REGISTRY validateArtifactRecord: invalid relative file paths are rejected', async (t) => {
  for (const badPath of ['../escape.txt', '..\\escape.txt', '/etc/passwd', '', 'a/../../x', 'a\0b']) {
    const result = validateArtifactRecord(validRecord({ files: [validFile({ path: badPath })] }));
    assert.equal(result.ok, false, `path ${JSON.stringify(badPath)} must be rejected`);
    assert.match(result.reason, /path/i);
  }
});

test('REGISTRY validateArtifactRecord: identity errors (bad dev/ino) are rejected', async (t) => {
  // Explicit object literals (no spread) so "missing" fields are truly absent.
  const badIdentities = [
    { path: 'manifest.json', dev: 1, ino: 0 },
    { path: 'manifest.json', dev: 1, ino: -5 },
    { path: 'manifest.json', dev: 1, ino: 1.5 },
    { path: 'manifest.json', dev: 'x', ino: 101 },
    { path: 'manifest.json', dev: 1 }, // missing ino
    { path: 'manifest.json', ino: 101 }, // missing dev
  ];
  for (const file of badIdentities) {
    const result = validateArtifactRecord(validRecord({ files: [file] }));
    assert.equal(result.ok, false, `file identity ${JSON.stringify(file)} must be rejected`);
  }
  // Root identity errors are rejected too.
  for (const root of [{ path: '/tmp/case-1', dev: 1, ino: 0 }, { path: '/tmp/case-1', dev: 1 }, { path: '', dev: 1, ino: 2 }, { path: 'relative', dev: 1, ino: 2 }]) {
    const result = validateArtifactRecord(validRecord({ root }));
    assert.equal(result.ok, false, `root ${JSON.stringify(root)} must be rejected`);
  }
});

test('REGISTRY validateArtifactRecord: records carrying URLs / page content / credentials are rejected', async (t) => {
  const withUrl = validRecord();
  withUrl.url = 'https://example.test/';
  assert.equal(validateArtifactRecord(withUrl).ok, false, 'a url field must be rejected');

  const withContent = validRecord();
  withContent.files = [validFile({ content: '<html>page body</html>' })];
  assert.equal(validateArtifactRecord(withContent).ok, false, 'a content field must be rejected');

  const withCredential = validRecord();
  withCredential.root = { path: '/tmp/case-1', dev: 1, ino: 100, credential: 'secret' };
  assert.equal(validateArtifactRecord(withCredential).ok, false, 'a credential field must be rejected');

  const withCookie = validRecord();
  withCookie.files = [validFile({ cookie: 'session=abc' })];
  assert.equal(validateArtifactRecord(withCookie).ok, false, 'a cookie field must be rejected');
});

test('REGISTRY validateArtifactRecord: malformed structure is rejected', async (t) => {
  assert.equal(validateArtifactRecord(null).ok, false);
  assert.equal(validateArtifactRecord([]).ok, false);
  assert.equal(validateArtifactRecord('string').ok, false);
  assert.equal(validateArtifactRecord(validRecord({ id: '' })).ok, false, 'empty id');
  assert.equal(validateArtifactRecord(validRecord({ id: 42 })).ok, false, 'non-string id');
  assert.equal(validateArtifactRecord(validRecord({ kind: 'export' })).ok, false, 'non-capture kind');
  assert.equal(validateArtifactRecord(validRecord({ committedAt: 'not-a-date' })).ok, false, 'bad committedAt');
  assert.equal(validateArtifactRecord(validRecord({ committedAt: 123 })).ok, false, 'non-string committedAt');
  assert.equal(validateArtifactRecord(validRecord({ files: 'not-array' })).ok, false, 'files not array');
  assert.equal(validateArtifactRecord(validRecord({ files: [null] })).ok, false, 'null file entry');
  assert.equal(validateArtifactRecord(validRecord({ root: null })).ok, false, 'null root');
  // sha256, when present, must be 64 lowercase hex; size, when present, a non-negative integer.
  assert.equal(validateArtifactRecord(validRecord({ files: [validFile({ sha256: 'xyz' })] })).ok, false, 'bad sha256');
  assert.equal(validateArtifactRecord(validRecord({ files: [validFile({ size: -1 })] })).ok, false, 'bad size');
  // sha256 and size are optional ("preferred").
  const minimal = validFile();
  delete minimal.sha256;
  delete minimal.size;
  assert.equal(validateArtifactRecord(validRecord({ files: [minimal] })).ok, true, 'sha256/size are optional');
});

test('REGISTRY validateArtifactRecord: non-committed status is structurally valid but not a candidate', async (t) => {
  const pending = validateArtifactRecord(validRecord({ status: 'pending' }));
  assert.equal(pending.ok, true, 'a pending record is structurally valid');
  assert.equal(pending.record.status, 'pending');
  // But validateRegistryRecords must not return it as a candidate. Each record
  // gets a distinct root path (real captures have unique final directories).
  const restored = validateRegistryRecords([
    validRecord({ id: 'case-1', status: 'pending', root: { path: '/tmp/case-1', dev: 1, ino: 100 } }),
    validRecord({ id: 'case-2', root: { path: '/tmp/case-2', dev: 1, ino: 200 } }),
  ]);
  assert.equal(restored.ok, true, JSON.stringify(restored.reasons));
  const candidateIds = restored.candidates.map((record) => record.id);
  assert.deepEqual(candidateIds, ['case-2'], 'only the committed record is a candidate');
});

// ---------------------------------------------------------------------------
// Restore validation — quarantine triggers
// ---------------------------------------------------------------------------

test('REGISTRY validateRegistryRecords: duplicate IDs quarantine the registry', async (t) => {
  const result = validateRegistryRecords([validRecord({ id: 'dup' }), validRecord({ id: 'dup' })]);
  assert.equal(result.ok, false);
  assert.match(result.reasons.join(' '), /duplicate/i);
});

test('REGISTRY validateRegistryRecords: duplicate files within a record quarantine the registry', async (t) => {
  const result = validateRegistryRecords([
    validRecord({ files: [validFile({ path: 'a.json' }), validFile({ path: 'a.json', ino: 102 })] }),
  ]);
  assert.equal(result.ok, false);
  assert.match(result.reasons.join(' '), /duplicate/i);
});

test('REGISTRY validateRegistryRecords: any invalid record quarantines the whole registry', async (t) => {
  const result = validateRegistryRecords([
    validRecord({ id: 'good-1' }),
    validRecord({ id: 'bad', files: [validFile({ path: '../escape' })] }),
    validRecord({ id: 'good-2' }),
  ]);
  assert.equal(result.ok, false, 'one invalid record quarantines the registry');
  assert.equal(result.quarantined >= 1, true);
});

test('REGISTRY validateRegistryRecords: an empty/missing collection is valid with zero candidates', async (t) => {
  const empty = validateRegistryRecords([]);
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.candidates, []);
});

// ---------------------------------------------------------------------------
// Bounds — exact boundary and limit+1
// ---------------------------------------------------------------------------

test('REGISTRY measureRegistry: counts records, files, and serialized JSON bytes', async (t) => {
  const records = [validRecord({ id: 'a' }), validRecord({ id: 'b', files: [validFile(), validFile({ path: 'b.json', ino: 102 })] })];
  const measured = measureRegistry(records);
  assert.equal(measured.records, 2);
  assert.equal(measured.files, 3);
  assert.equal(measured.jsonBytes, Buffer.byteLength(JSON.stringify(records), 'utf8'));
});

test('REGISTRY bounds: exact record limit is allowed, limit+1 is rejected (no eviction)', async (t) => {
  // Build exactly MAX records worth of existing state without allocating
  // 10,000 full objects by testing checkRegistrationBounds directly.
  const existing = Array.from({ length: MAX_ARTIFACT_RECORDS }, (_, index) => validRecord({ id: `case-${index}` }));
  const atLimit = checkRegistrationBounds(existing.slice(0, MAX_ARTIFACT_RECORDS - 1), validRecord({ id: 'new' }));
  assert.equal(atLimit.ok, true, 'reaching exactly 10,000 records is allowed');

  const overLimit = checkRegistrationBounds(existing, validRecord({ id: 'new' }));
  assert.equal(overLimit.ok, false, '10,001 records is rejected');
  assert.match(overLimit.reason, /record/i);
});

test('REGISTRY bounds: exact file limit is allowed, limit+1 is rejected', async (t) => {
  // Minimal files (no sha256/size) keep the serialized JSON well under 16 MiB
  // so this test isolates the FILES bound. One existing record holds MAX-1
  // files; adding a 1-file record reaches exactly MAX.
  const minimalFile = (index) => ({ path: `f${index}.json`, dev: 1, ino: 1000 + index });
  const manyFiles = Array.from({ length: MAX_ARTIFACT_FILES_TOTAL - 1 }, (_, index) => minimalFile(index));
  const existing = [validRecord({ id: 'big', files: manyFiles })];
  const atLimit = checkRegistrationBounds(existing, validRecord({ id: 'new', files: [{ path: 'new.json', dev: 1, ino: 7 }] }));
  assert.equal(atLimit.ok, true, `reaching exactly 100,000 files is allowed (jsonBytes=${atLimit.bounds?.jsonBytes})`);

  const overLimit = checkRegistrationBounds(existing, validRecord({ id: 'new', files: [{ path: 'new.json', dev: 1, ino: 7 }, { path: 'x.json', dev: 1, ino: 8 }] }));
  assert.equal(overLimit.ok, false, '100,001 files is rejected');
  assert.equal(overLimit.reason, 'files');
});

test('REGISTRY bounds: serialized JSON over 16 MiB is rejected while record/file counts stay in bounds', async (t) => {
  // Isolate the JSON bound: few records, few files, but long paths push the
  // serialized form over 16 MiB. 20,000 files (< 100,000) with ~900-char paths
  // produce > 16 MiB of JSON.
  const longPathFile = (index) => ({ path: `${'p'.repeat(880)}/${index}.json`, dev: 1, ino: 1000 + index });
  const files = Array.from({ length: 20000 }, (_, index) => longPathFile(index));
  const bigRecord = validRecord({ id: 'big', files });
  const measured = measureRegistry([bigRecord]);
  assert.ok(measured.files <= MAX_ARTIFACT_FILES_TOTAL, `files ${measured.files} within bound`);
  assert.ok(measured.jsonBytes > MAX_REGISTRY_JSON_BYTES, `fixture exceeds 16 MiB (got ${measured.jsonBytes})`);

  const result = checkRegistrationBounds([], bigRecord);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'json', 'the JSON bound is the rejecting bound');

  // And a small record under all bounds is accepted.
  const small = checkRegistrationBounds([], validRecord({ id: 'small' }));
  assert.equal(small.ok, true);
});

// ---------------------------------------------------------------------------
// Registration — serialized read-modify-write, bounds, duplicates
// ---------------------------------------------------------------------------

test('REGISTRY registerCapture: writes a strict committed record through the collection', async (t) => {
  const collection = syntheticCollection();
  const registry = createArtifactRegistry({ collection, now: () => new Date(NOW_ISO) });
  await registry.ready;

  const result = await registry.registerCapture(registrationInput());
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.record.schema, 'hermes-browser-artifact/1');
  assert.equal(result.record.kind, 'capture');
  assert.equal(result.record.status, 'committed');
  assert.equal(result.record.committedAt, NOW_ISO);
  assert.deepEqual(result.record.root, { path: '/tmp/case-1', dev: 1, ino: 100 });
  assert.equal(result.record.files.length, 1);

  assert.equal(collection.state.writes, 1, 'exactly one write');
  assert.equal(collection.state.items.length, 1);
  assert.equal(collection.state.items[0].id, 'case-1');
});

test('REGISTRY registerCapture: rejects an invalid record before any side effect', async (t) => {
  const collection = syntheticCollection();
  const registry = createArtifactRegistry({ collection, now: () => new Date(NOW_ISO) });
  await registry.ready;

  const result = await registry.registerCapture(registrationInput({ files: [validFile({ path: '../escape' })] }));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'ARTIFACT_REGISTRY_INVALID_RECORD');
  assert.equal(collection.state.writes, 0, 'no write on invalid record (reject before side effect)');
  assert.equal(collection.state.items.length, 0);
});

test('REGISTRY registerCapture: rejects a duplicate id without overwriting provenance', async (t) => {
  const collection = syntheticCollection();
  const registry = createArtifactRegistry({ collection, now: () => new Date(NOW_ISO) });
  await registry.ready;

  const first = await registry.registerCapture(registrationInput({ id: 'dup' }));
  assert.equal(first.ok, true);
  const second = await registry.registerCapture(registrationInput({ id: 'dup', files: [validFile({ ino: 999 })] }));
  assert.equal(second.ok, false);
  assert.equal(second.code, 'ARTIFACT_REGISTRY_DUPLICATE_ID');
  assert.equal(collection.state.items.length, 1, 'the original record is preserved, not overwritten');
  assert.equal(collection.state.items[0].files[0].ino, 101, 'original file identity intact');
});

test('REGISTRY registerCapture: concurrent registrations are serialized and none are lost', async (t) => {
  const collection = syntheticCollection([], { delayMs: 2 });
  const registry = createArtifactRegistry({ collection, now: () => new Date(NOW_ISO) });
  await registry.ready;

  const total = 24;
  const results = await Promise.all(
    Array.from({ length: total }, (_, index) => registry.registerCapture(registrationInput({ id: `case-${index}`, root: { path: `/tmp/case-${index}`, dev: 1, ino: 100 + index } }))),
  );
  assert.ok(results.every((result) => result.ok), `all registrations succeed: ${JSON.stringify(results.filter((r) => !r.ok))}`);
  assert.equal(collection.state.items.length, total, `all ${total} concurrent registrations are persisted (none lost)`);
  const ids = new Set(collection.state.items.map((record) => record.id));
  assert.equal(ids.size, total, 'all ids are distinct and present');
});

test('REGISTRY registerCapture: bounds overflow rejects before write and never evicts', async (t) => {
  // Pre-fill the collection to exactly MAX records via the collection directly.
  // Each record gets a unique root path (real captures have unique final dirs)
  // so the cross-record duplicate-file check does not quarantine the fixture.
  const existing = Array.from({ length: MAX_ARTIFACT_RECORDS }, (_, index) => validRecord({
    id: `case-${index}`,
    root: { path: `/tmp/case-${index}`, dev: 1, ino: 100 + index },
    files: [validFile({ ino: 100000 + index })],
  }));
  const collection = syntheticCollection(existing);
  const registry = createArtifactRegistry({ collection, now: () => new Date(NOW_ISO) });
  await registry.ready;

  const result = await registry.registerCapture(registrationInput({ id: 'overflow' }));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'ARTIFACT_REGISTRY_BOUNDS_EXCEEDED');
  assert.equal(collection.state.items.length, MAX_ARTIFACT_RECORDS, 'no eviction: existing provenance intact');
  assert.equal(collection.state.writes, 0, 'reject before side effect: no write occurred');
});

test('REGISTRY health: at-cap is within bounds; overflow engages the GLOBAL latch and degrades health', async (t) => {
  // Pre-fill to exactly MAX records (unique roots so no duplicate-file quarantine).
  const existing = Array.from({ length: MAX_ARTIFACT_RECORDS }, (_, index) => validRecord({
    id: `case-${index}`,
    root: { path: `/tmp/case-${index}`, dev: 1, ino: 100 + index },
    files: [validFile({ ino: 100000 + index })],
  }));
  const collection = syntheticCollection(existing);
  const registry = createArtifactRegistry({ collection, now: () => new Date(NOW_ISO) });
  await registry.ready;

  // At the exact cap the registry is WITHIN bounds (not over) → not latched.
  const atCapacity = await registry.health();
  assert.equal(atCapacity.boundsPressure, true, 'at the records bound is reported as bounds pressure');
  assert.equal(atCapacity.status, 'ok', 'at-cap (not over) is not latched');
  assert.equal(atCapacity.ok, true);
  assert.equal(atCapacity.latched, false);
  assert.equal(atCapacity.boundsLatch, null, 'no bounds latch at the exact cap');

  // A further registration overflows → rejects AND engages the GLOBAL latch.
  const rejected = await registry.registerCapture(registrationInput({ id: 'overflow', root: { path: '/tmp/overflow', dev: 1, ino: 7 } }));
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'ARTIFACT_REGISTRY_BOUNDS_EXCEEDED');
  assert.equal(rejected.latched, true, 'overflow engages the global latch');
  const after = await registry.health();
  assert.ok(after.lastBoundsRejection, 'the bounds rejection is surfaced in health');
  assert.ok(after.boundsLatch, 'the global bounds latch is reported');
  assert.equal(after.status, 'degraded', 'overflow degrades health via the global latch');
  assert.equal(after.ok, false);

  // A non-full registry is healthy.
  const smallCollection = syntheticCollection([validRecord({ id: 'only' })]);
  const smallRegistry = createArtifactRegistry({ collection: smallCollection, now: () => new Date(NOW_ISO) });
  await smallRegistry.ready;
  const smallHealth = await smallRegistry.health();
  assert.equal(smallHealth.boundsPressure, false);
  assert.equal(smallHealth.status, 'ok');
});

// ---------------------------------------------------------------------------
// Quarantine — latch, preserved bytes, deletion disabled
// ---------------------------------------------------------------------------

test('REGISTRY quarantine: an invalid stored record latches the registry and disables retention', async (t) => {
  const collection = syntheticCollection([
    validRecord({ id: 'good' }),
    validRecord({ id: 'bad', files: [validFile({ path: '../escape' })] }),
  ]);
  const registry = createArtifactRegistry({ collection, now: () => new Date(NOW_ISO) });
  await registry.ready;

  const gate = await registry.retentionGate();
  assert.equal(gate.ok, false, 'retention is disabled while quarantined');
  assert.equal(gate.latched, true);

  const health = await registry.health();
  assert.equal(health.ok, false);
  assert.equal(health.status, 'degraded');
  assert.equal(health.latched, true);

  // Registration is refused while quarantined (original bytes preserved).
  const before = JSON.stringify(collection.state.items);
  const registration = await registry.registerCapture(registrationInput({ id: 'new' }));
  assert.equal(registration.ok, false);
  assert.equal(registration.code, 'ARTIFACT_REGISTRY_QUARANTINED');
  assert.equal(JSON.stringify(collection.state.items), before, 'quarantine preserves the original records (no rewrite)');
  assert.equal(collection.state.writes, 0, 'no write while quarantined');
});

test('REGISTRY quarantine: retentionGate returns only committed capture candidates when clean', async (t) => {
  const collection = syntheticCollection([
    validRecord({ id: 'committed-1', root: { path: '/tmp/c1', dev: 1, ino: 11 } }),
    validRecord({ id: 'pending-1', status: 'pending', root: { path: '/tmp/c2', dev: 1, ino: 22 } }),
    validRecord({ id: 'committed-2', root: { path: '/tmp/c3', dev: 1, ino: 33 } }),
  ]);
  const registry = createArtifactRegistry({ collection, now: () => new Date(NOW_ISO) });
  await registry.ready;

  const gate = await registry.retentionGate();
  assert.equal(gate.ok, true);
  assert.deepEqual(gate.records.map((record) => record.id).sort(), ['committed-1', 'committed-2'], 'pending records are never candidates');
});

// ---------------------------------------------------------------------------
// Pruning — only confirmed paths, through the serialized queue
// ---------------------------------------------------------------------------

test('REGISTRY pruneFiles: removes only the named file entries from the named record', async (t) => {
  const collection = syntheticCollection();
  const registry = createArtifactRegistry({ collection, now: () => new Date(NOW_ISO) });
  await registry.ready;
  await registry.registerCapture(registrationInput({
    id: 'case-1',
    files: [validFile({ path: 'a.json', ino: 101 }), validFile({ path: 'b.json', ino: 102 }), validFile({ path: 'c.json', ino: 103 })],
  }));

  const result = await registry.pruneFiles('case-1', ['a.json', 'c.json']);
  assert.equal(result.ok, true);
  const record = collection.state.items.find((item) => item.id === 'case-1');
  assert.deepEqual(record.files.map((file) => file.path), ['b.json'], 'only the confirmed paths are pruned');

  // Pruning a non-existent record or path is a no-op, never an error that
  // could mask a confirmed deletion.
  const missing = await registry.pruneFiles('no-such-record', ['a.json']);
  assert.equal(missing.ok, true);
  const missingPath = await registry.pruneFiles('case-1', ['not-there.json']);
  assert.equal(missingPath.ok, true);
  assert.deepEqual(collection.state.items.find((item) => item.id === 'case-1').files.map((file) => file.path), ['b.json']);
});

// ---------------------------------------------------------------------------
// Encryption at rest — canary, wrong key, tamper, collection swap
// ---------------------------------------------------------------------------

test('REGISTRY encryption: artifacts collection is encrypted at rest (canary) and missing file reads []', async (t) => {
  const dir = await tempDir(t);
  const store = await openStore(t, dir);
  assert.ok(store.artifacts, 'the state store exposes an artifacts collection');

  // Missing artifacts.json reads as an empty collection.
  assert.deepEqual(await store.artifacts.read(), [], 'missing artifacts.json reads []');

  const registry = createArtifactRegistry({ collection: store.artifacts, now: () => new Date(NOW_ISO) });
  await registry.ready;
  const canary = 'CANARY-secret-provenance-marker';
  const result = await registry.registerCapture(registrationInput({ id: canary }));
  assert.equal(result.ok, true);

  const raw = await readFile(path.join(dir, 'artifacts.json'), 'utf8');
  assert.doesNotMatch(raw, new RegExp(canary), 'the plaintext id canary must not appear in the encrypted file');
  assert.doesNotMatch(raw, /manifest\.json/, 'file paths must not appear in plaintext');

  // Round-trip: a fresh store with the same key reads the record back.
  const restarted = await openStore(t, dir);
  const registry2 = createArtifactRegistry({ collection: restarted.artifacts, now: () => new Date(NOW_ISO) });
  await registry2.ready;
  const gate = await registry2.retentionGate();
  assert.equal(gate.ok, true);
  assert.deepEqual(gate.records.map((record) => record.id), [canary]);
});

test('REGISTRY encryption: a wrong key fails closed and disables retention (no deletion)', async (t) => {
  const dir = await tempDir(t);
  const store = await openStore(t, dir, TEST_KEY);
  const registry = createArtifactRegistry({ collection: store.artifacts, now: () => new Date(NOW_ISO) });
  await registry.ready;
  await registry.registerCapture(registrationInput({ id: 'case-1' }));
  await store.close();

  // Reopen with the WRONG key: decryption must fail closed.
  const wrongStore = createStateStore({ dir, env: { HERMES_BROWSER_STATE_KEY: OTHER_KEY } });
  t.after(() => wrongStore.close().catch(() => {}));
  await wrongStore.ready;
  const wrongRegistry = createArtifactRegistry({ collection: wrongStore.artifacts, now: () => new Date(NOW_ISO) });
  await wrongRegistry.ready;

  const gate = await wrongRegistry.retentionGate();
  assert.equal(gate.ok, false, 'wrong key disables retention (fail closed)');
  assert.equal(gate.latched, true);

  // The original encrypted bytes are preserved (not overwritten).
  const raw = await readFile(path.join(dir, 'artifacts.json'), 'utf8');
  assert.ok(raw.length > 0);
  const health = await wrongRegistry.health();
  assert.equal(health.ok, false);
});

test('REGISTRY encryption: a tampered ciphertext fails closed and preserves the original bytes', async (t) => {
  const dir = await tempDir(t);
  const store = await openStore(t, dir);
  const registry = createArtifactRegistry({ collection: store.artifacts, now: () => new Date(NOW_ISO) });
  await registry.ready;
  await registry.registerCapture(registrationInput({ id: 'case-1' }));
  await store.close();

  const filePath = path.join(dir, 'artifacts.json');
  const original = await readFile(filePath, 'utf8');
  const envelope = JSON.parse(original);
  // Flip a character in the ciphertext data (tamper).
  const data = envelope.data;
  envelope.data = `${data.slice(0, 8)}${data[8] === 'A' ? 'B' : 'A'}${data.slice(9)}`;
  await writeFile(filePath, JSON.stringify(envelope), 'utf8');
  const tampered = await readFile(filePath, 'utf8');
  assert.notEqual(tampered, original, 'the test actually tampered with the bytes');

  const reopened = await openStore(t, dir);
  const reopenedRegistry = createArtifactRegistry({ collection: reopened.artifacts, now: () => new Date(NOW_ISO) });
  await reopenedRegistry.ready;
  const gate = await reopenedRegistry.retentionGate();
  assert.equal(gate.ok, false, 'tampered ciphertext disables retention');
  assert.equal(gate.latched, true);
  // Original (tampered) bytes are preserved — the registry never rewrites.
  assert.equal(await readFile(filePath, 'utf8'), tampered, 'the tampered file is preserved unmodified');
});

test('REGISTRY encryption: a collection swap (v2 AAD binding) fails closed', async (t) => {
  const dir = await tempDir(t);
  const store = await openStore(t, dir);
  // Write a jobs record and an artifacts record under the same key.
  await store.jobs.write([{ id: 'job-1', secret: 'jobs-secret' }]);
  const registry = createArtifactRegistry({ collection: store.artifacts, now: () => new Date(NOW_ISO) });
  await registry.ready;
  await registry.registerCapture(registrationInput({ id: 'case-1' }));
  await store.close();

  // Swap: copy jobs.json over artifacts.json. The v2 collection AAD binding
  // means the artifacts collection can no longer decrypt the jobs ciphertext.
  const jobsRaw = await readFile(path.join(dir, 'jobs.json'), 'utf8');
  await writeFile(path.join(dir, 'artifacts.json'), jobsRaw, 'utf8');

  const reopened = await openStore(t, dir);
  const reopenedRegistry = createArtifactRegistry({ collection: reopened.artifacts, now: () => new Date(NOW_ISO) });
  await reopenedRegistry.ready;
  const gate = await reopenedRegistry.retentionGate();
  assert.equal(gate.ok, false, 'a collection swap fails closed (AAD binding)');
  assert.equal(gate.latched, true);
});

// ---------------------------------------------------------------------------
// Second-instance STATE_LOCKED
// ---------------------------------------------------------------------------

test('REGISTRY locking: a second process cannot open the store (STATE_LOCKED) and cannot register or delete', async (t) => {
  const dir = await tempDir(t);
  const store = await openStore(t, dir);
  const registry = createArtifactRegistry({ collection: store.artifacts, now: () => new Date(NOW_ISO) });
  await registry.ready;
  await registry.registerCapture(registrationInput({ id: 'case-1' }));

  const storeUrl = new URL('../src/state-store.mjs', import.meta.url).href;
  const childProgram = `
    import { createStateStore } from ${JSON.stringify(storeUrl)};
    const store = createStateStore({ dir: process.env.HERMES_TEST_STATE_DIR, env: { HERMES_BROWSER_STATE_KEY: process.env.HERMES_TEST_STATE_KEY } });
    try {
      await store.ready;
      process.send({ type: 'acquired' });
    } catch (error) {
      process.send({ type: 'error', code: error?.code });
    } finally {
      try { await store.close?.(); } catch {}
      if (process.connected) process.disconnect();
    }
  `;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', childProgram], {
    env: { ...process.env, HERMES_TEST_STATE_DIR: dir, HERMES_TEST_STATE_KEY: TEST_KEY },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const message = await new Promise((resolve, reject) => {
    child.on('message', resolve);
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`child exited early code=${code}`)));
  });
  assert.equal(message.type, 'error', 'the second process must not acquire the store');
  assert.equal(message.code, 'STATE_LOCKED');

  // The owner registry is unaffected and still holds its record.
  const gate = await registry.retentionGate();
  assert.equal(gate.ok, true);
  assert.deepEqual(gate.records.map((record) => record.id), ['case-1']);
});

// ---------------------------------------------------------------------------
// Health / measurement reporting
// ---------------------------------------------------------------------------

test('REGISTRY health: reports bounds utilization and candidate count when clean', async (t) => {
  const collection = syntheticCollection();
  const registry = createArtifactRegistry({ collection, now: () => new Date(NOW_ISO) });
  await registry.ready;
  await registry.registerCapture(registrationInput({ id: 'case-1', files: [validFile(), validFile({ path: 'b.json', ino: 102 })] }));

  const health = await registry.health();
  assert.equal(health.ok, true);
  assert.equal(health.status, 'ok');
  assert.equal(health.latched, false);
  assert.equal(health.bounds.records, 1);
  assert.equal(health.bounds.files, 2);
  assert.equal(health.bounds.maxRecords, MAX_ARTIFACT_RECORDS);
  assert.equal(health.bounds.maxFilesTotal, MAX_ARTIFACT_FILES_TOTAL);
  assert.equal(health.bounds.maxJsonBytes, MAX_REGISTRY_JSON_BYTES);
  assert.equal(health.candidates, 1);
});
