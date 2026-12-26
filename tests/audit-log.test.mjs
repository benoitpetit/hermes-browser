import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { existsSync, lstatSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAuditLog, redactValue, resolveAuditDir } from '../src/audit-log.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';
import { testPosix } from './platform-boundary.mjs';

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'hermes-audit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const WINDOWS_OWNER = 'DOMAIN\\alice';
const WINDOWS_SYSTEM = 'NT AUTHORITY\\SYSTEM';

function windowsAclOutput(target, kind = 'file', { owner = WINDOWS_OWNER, extra = '', inheritanceState = null } = {}) {
  const flags = kind === 'directory' ? '(OI)(CI)(F)' : '(F)';
  const lines = [
    `${target} ${WINDOWS_SYSTEM}:${flags}`,
    `  ${owner}:${flags}`,
  ];
  if (extra) lines.push(`  ${extra}`);
  if (inheritanceState) lines.push(`Inheritance: ${inheritanceState}`);
  lines.push('Successfully processed 1 files; Failed processing 0 files');
  return `${lines.join('\r\n')}\r\n`;
}

function windowsFixture({ calls, onCall = null, output = null, lstat = null, stat: statImpl = null }) {
  const spawnSync = (file, args, options) => {
    const target = args[0];
    let kind = 'file';
    let bytes = null;
    try {
      const info = lstatSync(target);
      kind = info.isDirectory() ? 'directory' : 'file';
      if (info.isFile()) bytes = readFileSync(target).length;
    } catch {
      // Missing targets are useful observations for cleanup assertions.
    }
    const call = { file, target, kind, bytes, args: [...args], options: { ...options } };
    calls.push(call);
    if (onCall) {
      const result = onCall(call);
      if (result) return result;
    }
    return {
      status: 0,
      stdout: args.length === 1
        ? (output?.(call) ?? windowsAclOutput(target, kind))
        : '',
      stderr: '',
    };
  };
  return {
    platform: 'win32',
    owner: WINDOWS_OWNER,
    env: {},
    spawnSync,
    lstat: lstat ?? ((target) => lstatSync(target)),
    stat: statImpl ?? ((target) => statSync(target)),
  };
}

function withIdentity(info, dev, ino) {
  return {
    ...info,
    dev,
    ino,
    isDirectory: () => info.isDirectory(),
    isFile: () => info.isFile(),
    isSymbolicLink: () => info.isSymbolicLink(),
  };
}

test('audit log redacts secrets, chains hashes, and exposes ordered entries', async (t) => {
  const dir = await fixture(t);
  const audit = createAuditLog({ dir, maxBytes: 1024 * 1024, maxFiles: 3 });
  assert.equal(audit.enabled, true);

  const secret = 'super-secret-pass-123';
  const first = await audit.record({
    tool: 'browser_workflow',
    tabId: 7,
    durationMs: 12,
    args: {
      password: secret,
      nested: { api_key: 'sk-live-abcdef1234567890', text: 'filled text' },
      url: 'https://user:pass@example.com/cb?token=abc123&email=someone@example.com',
    },
    result: { ok: true, password: 'result-secret', html: '<html>body</html>', count: 2 },
  });
  assert.equal(first.ok, true);
  await audit.record({ tool: 'browser_status', tabId: 1, durationMs: 3, args: {}, result: { connected: true } });
  await audit.record({ tool: 'browser_audit_log', tabId: 1, durationMs: 1, args: { action: 'list' }, result: { entries: 3 } });

  const listing = audit.list({ limit: 10 });
  assert.equal(listing.count, 3);
  assert.equal(listing.entries.length, 3);
  assert.equal(listing.entries[0].tool, 'browser_audit_log');
  assert.equal(listing.entries[2].tool, 'browser_workflow');
  assert.equal(listing.entries[2].tab_id, 7);
  assert.equal(listing.entries[2].params.password, '[REDACTED]');
  assert.equal(listing.entries[2].params.nested.api_key, '[REDACTED]');
  assert.equal(listing.entries[2].params.nested.text, '[REDACTED]');
  assert.equal(listing.entries[2].result.password, '[REDACTED]');
  assert.equal(listing.entries[2].result.html, '[REDACTED]');
  assert.ok(!JSON.stringify(listing.entries).includes(secret));
  assert.ok(!JSON.stringify(listing.entries).includes('filled text'));
  assert.ok(!JSON.stringify(listing.entries).includes('abc123'));
  assert.ok(!JSON.stringify(listing.entries).includes('someone@example.com'));
  assert.equal(listing.integrity_ok, true);

  const exported = audit.export({ limit: 10 });
  assert.equal(exported.count, 3);
  assert.equal(exported.jsonl.split('\n').filter(Boolean).length, 3);
  const streamed = audit.stream({ limit: 2, offset: 1 });
  assert.equal(streamed.returned, 2);
  assert.equal(streamed.has_more, false);
  assert.match(streamed.jsonl, /"tool":"browser_status"/);

  const verified = audit.verify();
  assert.equal(verified.ok, true);
  assert.equal(verified.records, 3);
  assert.equal(verified.first_seq, 1);
  assert.equal(verified.last_seq, 3);

});

testPosix('audit log enforces private directory, journal, and anchor modes', async (t) => {
  const dir = await fixture(t);
  const audit = createAuditLog({ dir, maxBytes: 1024 * 1024, maxFiles: 3 });
  await audit.record({ tool: 'browser_status', tabId: 1, durationMs: 1, args: {}, result: { ok: true } });
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  assert.equal((await stat(audit.currentPath)).mode & 0o777, 0o600);
  assert.equal((await stat(path.join(dir, 'audit-head.json'))).mode & 0o777, 0o600);
});

test('audit log survives a restart with a continuous hash chain and rotates', async (t) => {
  const dir = await fixture(t);
  const first = createAuditLog({ dir, maxBytes: 1024, maxFiles: 20 });
  for (let index = 0; index < 12; index += 1) {
    const result = await first.record({
      tool: `tool_${index}`,
      tabId: index % 3,
      durationMs: index,
      args: { payload: `x`.repeat(120) },
      result: { ok: true, index },
    });
    assert.equal(result.ok, true);
  }
  const statusBefore = first.status();
  assert.ok(statusBefore.rotations > 0, 'expected rotation with a small maxBytes');
  assert.ok(statusBefore.integrity_ok, 'chain should be intact before restart');

  const second = createAuditLog({ dir, maxBytes: 1024, maxFiles: 20 });
  assert.equal(second.enabled, true);
  const resumed = await second.record({ tool: 'tool_after_restart', args: {}, result: { ok: true } });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.record.seq, statusBefore.last_seq + 1);

  const listing = second.list({ limit: 1000 });
  assert.equal(listing.count, 13);
  assert.equal(listing.entries[0].tool, 'tool_after_restart');
  assert.equal(second.verify().ok, true);
  assert.equal(second.status().integrity_ok, true);
  assert.ok(second.status().rotations > 0);
});

test('audit log detects tampering and rejects disabled logs', async (t) => {
  const dir = await fixture(t);
  const audit = createAuditLog({ dir });
  await audit.record({ tool: 'browser_status', args: { ok: true }, result: { ok: true } });

  const lines = (await readFile(audit.currentPath, 'utf8')).trim().split('\n');
  const record = JSON.parse(lines[0]);
  record.result.ok = false;
  await writeFile(audit.currentPath, `${JSON.stringify(record)}\n`, { mode: 0o600 });

  const verified = audit.verify();
  assert.equal(verified.ok, false);
  assert.equal(verified.integrity_ok, false);
  assert.ok(verified.errors.some((entry) => entry.error === 'hash mismatch' || entry.error === 'broken chain'));

  const disabled = createAuditLog({ dir, enabled: false });
  const refused = await disabled.record({ tool: 'browser_status', args: {}, result: {} });
  assert.equal(refused.ok, false);
  assert.equal(disabled.status().enabled, false);
});

test('disabled audit logs perform no directory I/O and remain inspectable', async (t) => {
  const root = await fixture(t);
  const dir = path.join(root, 'disabled', 'audit');
  const disabled = createAuditLog({ dir, enabled: false });
  await assert.rejects(stat(dir), { code: 'ENOENT' }, 'audit:false must not create the audit directory');
  assert.equal(disabled.status().enabled, false);
  assert.equal(disabled.list().count, 0);
  assert.equal((await disabled.record({ tool: 'browser_status' })).code, 'AUDIT_DISABLED');
  assert.equal((await disabled.rotate()).code, 'AUDIT_DISABLED');
  await assert.rejects(stat(dir), { code: 'ENOENT' });
});

test('PRIV-02 audit readers are structured, sanitized, and perform no I/O after refusal', async (t) => {
  const readersFor = (audit) => [
    () => audit.status(),
    () => audit.list({ limit: 10 }),
    () => audit.verify(),
    () => audit.export({ limit: 10 }),
    () => audit.stream({ limit: 10 }),
  ];
  const readAllSafely = (audit) => readersFor(audit).map((read) => {
    let value;
    assert.doesNotThrow(() => { value = read(); });
    return value;
  });

  const disabledDir = path.join(await fixture(t), 'disabled-absolute-path-canary');
  const disabledCalls = [];
  const disabled = createAuditLog({
    dir: disabledDir,
    enabled: false,
    security: windowsFixture({ calls: disabledCalls }),
  });
  const disabledResults = readAllSafely(disabled);
  assert.equal(disabledCalls.length, 0, 'explicitly disabled readers must not perform ACL or file I/O');
  assert.equal(disabledResults[0].enabled, false);
  assert.equal(disabledResults[0].init_error, null);
  assert.equal(disabledResults[1].count, 0);
  for (const result of disabledResults) {
    assert.equal(result.inspection_performed, false);
    assert.equal(result.integrity_ok, null);
    assert.equal(JSON.stringify(result).includes(disabledDir), false);
  }

  const failedDir = await fixture(t);
  const failedCalls = [];
  const failed = createAuditLog({
    dir: failedDir,
    security: windowsFixture({
      calls: failedCalls,
      output: (call) => windowsAclOutput(call.target, call.kind, { extra: 'Everyone:(F)' }),
    }),
  });
  assert.equal(failed.enabled, false);
  const callsAfterInit = failedCalls.length;
  const failedResults = readAllSafely(failed);
  assert.equal(failedCalls.length, callsAfterInit, 'failed readers must not retry ACL or file I/O');
  assert.equal(failedResults[0].init_error, 'AUDIT_UNAVAILABLE');
  assert.equal(failedResults[2].ok, false);
  for (const result of failedResults) {
    const serialized = JSON.stringify(result);
    assert.equal(result.inspection_performed, false);
    assert.equal(result.integrity_ok, null);
    assert.equal(serialized.includes(failedDir), false);
    assert.equal(serialized.includes('Everyone'), false);
    assert.equal(serialized.includes(WINDOWS_OWNER), false);
  }
  for (const result of [
    await failed.record({ tool: 'browser_must_not_write', args: {}, result: {} }),
    await failed.rotate(),
  ]) {
    assert.equal(result.ok, false);
    assert.equal(result.code, 'AUDIT_UNAVAILABLE');
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes(failedDir), false);
    assert.equal(serialized.includes('Everyone'), false);
    assert.equal(serialized.includes(WINDOWS_OWNER), false);
  }
});

test('PRIV-02 healthy and damaged audit results omit absolute paths and raw parser details', async (t) => {
  const dir = path.join(await fixture(t), 'healthy-absolute-path-canary');
  const audit = createAuditLog({ dir });
  await audit.record({ tool: 'browser_status', args: {}, result: { ok: true } });
  assert.equal(JSON.stringify(audit.status()).includes(dir), false);
  assert.equal(audit.status().dir, '[REDACTED_LOCAL_PATH]');
  assert.equal(audit.status().current_path, '[REDACTED_LOCAL_PATH]');

  const anchorPath = path.join(dir, 'audit-head.json');
  await writeFile(anchorPath, '{"secret":"ANCHOR-CONTENT-CANARY"', { mode: 0o600 });
  const verified = audit.verify();
  const serialized = JSON.stringify(verified);
  assert.equal(verified.ok, false);
  assert.equal(serialized.includes(dir), false);
  assert.equal(serialized.includes('ANCHOR-CONTENT-CANARY'), false);
});

test('browser_audit_log records real calls, skips dry-run writes, and verifies redaction/integrity', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-audit-tools-' });
  const broker = {
    agentTabIds: new Set(),
    calls: [],
    status: () => ({ connected: false, attachedTabs: [] }),
    request(method, params) {
      this.calls.push({ method, params });
      return Promise.resolve({ method, params });
    },
  };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));

  await tools.get('browser_status').handler({});
  const listing = await tools.get('browser_audit_log').handler({ action: 'list', limit: 20 });
  assert.ok(listing.entries.some((entry) => entry.tool === 'browser_status'), 'audit log should record the real tool call');
  const auditFile = path.join(iso.auditDir, 'audit.jsonl');
  const beforeDryRun = await readFile(auditFile);

  const dryRun = await tools.get('browser_workflow').handler({
    tab_id: 1,
    dry_run: true,
    steps: [{ action: 'browser_press', params: { key: 'Enter', password: 'tool-secret-abc' } }],
  });
  assert.equal(dryRun.ok, true);
  assert.equal(dryRun.confirm_required, false, 'the workflow container remains an automation exception');
  assert.ok(!JSON.stringify(dryRun).includes('tool-secret-abc'), 'dry-run output must not echo secrets');

  const after = await tools.get('browser_audit_log').handler({ action: 'list', limit: 20 });
  assert.equal(after.entries.some((entry) => entry.tool === 'browser_workflow'), false, 'dry-run is not an operational audit event');
  assert.ok(!JSON.stringify(after.entries).includes('tool-secret-abc'), 'audit log must not expose tool secrets');
  assert.deepEqual(await readFile(auditFile), beforeDryRun, 'dry-run leaves audit bytes unchanged');

  const verify = await tools.get('browser_audit_log').handler({ action: 'verify' });
  assert.equal(verify.integrity_ok, true);
});

test('SEC-06 required audit initialization failure blocks readiness and browser side effects', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-audit-required-init-' });
  await mkdir(iso.auditDir, { recursive: true });
  await writeFile(path.join(iso.auditDir, 'audit.jsonl'), 'not json\n', { mode: 0o600 });
  let sideEffects = 0;
  const broker = {
    agentTabIds: new Set(),
    status: () => { sideEffects += 1; return { connected: false, attachedTabs: [] }; },
    request: () => { sideEffects += 1; return Promise.resolve({}); },
  };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  await assert.rejects(tools.ready, (error) => {
    assert.equal(error.code, 'AUDIT_UNAVAILABLE');
    assert.equal(error.message.includes(iso.root), false);
    return true;
  });
  await assert.rejects(tools.get('browser_status').handler({}), { code: 'AUDIT_UNAVAILABLE' });
  assert.equal(sideEffects, 0);

  const optOut = iso.trackTools(createBrowserTools(broker, iso.toolOptions({
    audit: false,
    stateDir: path.join(iso.root, 'opt-out-state'),
    auditDir: path.join(iso.root, 'opt-out-audit'),
  })));
  await optOut.ready;
  await optOut.get('browser_status').handler({});
  assert.equal(sideEffects, 1, 'explicit audit:false remains an opt-out');
});

test('SEC-06 required audit write failure surfaces and blocks subsequent calls', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-audit-required-write-' });
  let sideEffects = 0;
  const broker = {
    agentTabIds: new Set(),
    status: () => { sideEffects += 1; return { connected: false, attachedTabs: [] }; },
    request: () => { sideEffects += 1; return Promise.resolve({}); },
  };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));
  await tools.ready;
  await writeFile(path.join(iso.auditDir, 'audit.jsonl'), 'not json\n', { mode: 0o600 });

  await assert.rejects(tools.get('browser_status').handler({}), (error) => {
    assert.equal(error.code, 'AUDIT_UNAVAILABLE');
    assert.equal(error.message.includes(iso.root), false);
    assert.equal(error.message.includes('not json'), false);
    return true;
  });
  const afterFailure = sideEffects;
  await assert.rejects(tools.get('browser_status').handler({}), { code: 'AUDIT_UNAVAILABLE' });
  assert.equal(sideEffects, afterFailure, 'a known audit outage must fail before another browser side effect');
});

test('SEC-07 browser tools legacy baseline requires the explicit migration opt-in', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-audit-legacy-opt-in-' });
  const seed = createAuditLog({ dir: iso.auditDir });
  await seed.record({ tool: 'browser_legacy', args: {}, result: { ok: true } });
  const anchorPath = path.join(iso.auditDir, 'audit-head.json');
  await rm(anchorPath);
  const broker = {
    agentTabIds: new Set(),
    status: () => ({ connected: false, attachedTabs: [] }),
    request: () => Promise.resolve({}),
  };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({
    stateDir: path.join(iso.root, 'legacy-state'),
    env: { HERMES_BROWSER_AUDIT_LEGACY_BASELINE: '1' },
  })));
  await tools.ready;
  assert.equal(existsSync(anchorPath), true);
  assert.equal((await tools.get('browser_audit_log').handler({ action: 'verify' })).integrity_ok, true);
});

test('SEC-06 serializes parallel audit records into one continuous chain', async (t) => {
  const dir = await fixture(t);
  const audit = createAuditLog({ dir, maxBytes: 1024 * 1024, maxFiles: 20 });
  const results = await Promise.all(Array.from({ length: 40 }, (_, index) => audit.record({
    tool: `browser_parallel_${index}`,
    args: { index },
    result: { ok: true },
  })));

  assert.ok(results.every((result) => result.ok), JSON.stringify(results.filter((result) => !result.ok)));
  const records = (await readFile(audit.currentPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(records.map((record) => record.seq), Array.from({ length: 40 }, (_, index) => index + 1));
  assert.equal(records[0].prev_hash, null);
  for (let index = 1; index < records.length; index += 1) {
    assert.equal(records[index].prev_hash, records[index - 1].hash);
  }
  assert.equal(audit.verify().ok, true);
});

test('SEC-06 serializes rotation with concurrent records', async (t) => {
  const dir = await fixture(t);
  const audit = createAuditLog({ dir, maxBytes: 1024, maxFiles: 50 });
  const operations = [];
  for (let index = 0; index < 30; index += 1) {
    operations.push(audit.record({ tool: `browser_rotate_${index}`, args: { payload: 'x'.repeat(120) }, result: { ok: true } }));
    if (index % 5 === 0) operations.push(audit.rotate());
  }
  const results = await Promise.all(operations);
  assert.ok(results.every((result) => result.ok), JSON.stringify(results.filter((result) => !result.ok)));
  const verified = audit.verify();
  assert.equal(verified.ok, true, JSON.stringify(verified.errors));
  assert.equal(verified.records, 30);
  assert.equal(verified.first_seq, 1);
  assert.equal(verified.last_seq, 30);
});

test('SEC-06 recovers after a failed append without sequence gaps', async (t) => {
  const dir = await fixture(t);
  const audit = createAuditLog({ dir });
  const first = await audit.record({ tool: 'browser_before_failure', args: {}, result: { ok: true } });
  assert.equal(first.ok, true);

  const original = await readFile(audit.currentPath, 'utf8');
  await rm(audit.currentPath);
  await mkdir(audit.currentPath);
  const failed = await audit.record({ tool: 'browser_failed_append', args: {}, result: { ok: true } });
  assert.equal(failed.ok, false);

  await rm(audit.currentPath, { recursive: true });
  await writeFile(audit.currentPath, original, { mode: 0o600 });
  const second = await audit.record({ tool: 'browser_after_failure', args: {}, result: { ok: true } });
  assert.equal(second.ok, true);
  assert.equal(second.record.seq, 2);
  assert.equal(second.record.prev_hash, first.record.hash);
  assert.equal(audit.verify().ok, true);
});

test('SEC-07 detects deletion of the first audit record', async (t) => {
  const dir = await fixture(t);
  const audit = createAuditLog({ dir });
  for (let index = 0; index < 3; index += 1) {
    await audit.record({ tool: `browser_prefix_${index}`, args: {}, result: { ok: true } });
  }
  const lines = (await readFile(audit.currentPath, 'utf8')).trim().split('\n');
  await writeFile(audit.currentPath, `${lines.slice(1).join('\n')}\n`, { mode: 0o600 });

  const verified = audit.verify();
  assert.equal(verified.ok, false);
  assert.ok(verified.errors.some((entry) => /prefix|first|anchor|sequence/i.test(entry.error)), JSON.stringify(verified.errors));
});

test('SEC-07 detects suffix truncation with an anchored head', async (t) => {
  const dir = await fixture(t);
  const audit = createAuditLog({ dir });
  for (let index = 0; index < 3; index += 1) {
    await audit.record({ tool: `browser_suffix_${index}`, args: {}, result: { ok: true } });
  }
  const lines = (await readFile(audit.currentPath, 'utf8')).trim().split('\n');
  await writeFile(audit.currentPath, `${lines.slice(0, -1).join('\n')}\n`, { mode: 0o600 });

  const verified = audit.verify();
  assert.equal(verified.ok, false);
  assert.ok(verified.errors.some((entry) => /suffix|head|anchor|sequence/i.test(entry.error)), JSON.stringify(verified.errors));
});

test('SEC-07 fails closed before writing to a truncated log', async (t) => {
  const dir = await fixture(t);
  const audit = createAuditLog({ dir });
  for (let index = 0; index < 3; index += 1) {
    await audit.record({ tool: `browser_runtime_${index}`, args: {}, result: { ok: true } });
  }
  const lines = (await readFile(audit.currentPath, 'utf8')).trim().split('\n');
  await writeFile(audit.currentPath, `${lines.slice(0, -1).join('\n')}\n`, { mode: 0o600 });

  const refused = await audit.record({ tool: 'browser_must_not_append', args: {}, result: { ok: true } });
  assert.equal(refused.ok, false);
  assert.equal(audit.enabled, false);
  assert.equal(audit.verify().ok, false);
});

test('SEC-07 anchorless nonempty logs require explicit valid legacy migration', async (t) => {
  const dir = await fixture(t);
  const seed = createAuditLog({ dir });
  for (let index = 0; index < 3; index += 1) {
    await seed.record({ tool: `browser_legacy_${index}`, args: {}, result: { ok: true } });
  }
  const lines = (await readFile(seed.currentPath, 'utf8')).trim().split('\n');
  await writeFile(seed.currentPath, `${lines.slice(0, -1).join('\n')}\n`, { mode: 0o600 });
  const anchorPath = path.join(dir, 'audit-head.json');
  await rm(anchorPath);
  const before = await readFile(seed.currentPath);

  const refused = createAuditLog({ dir });
  assert.equal(refused.enabled, false, 'truncation plus anchor deletion must not be re-baselined');
  assert.equal(refused.verify().ok, false);
  assert.deepEqual(await readFile(seed.currentPath), before);
  await assert.rejects(stat(anchorPath), { code: 'ENOENT' });

  const migrated = createAuditLog({ dir, allowLegacyBaseline: true });
  assert.equal(migrated.enabled, true, 'an explicit legacy migration may baseline a valid remaining chain');
  assert.equal(migrated.verify().ok, true);
  assert.equal((await stat(anchorPath)).isFile(), true);

  const invalidDir = await fixture(t);
  const invalidSeed = createAuditLog({ dir: invalidDir });
  await invalidSeed.record({ tool: 'browser_invalid_legacy', args: {}, result: { ok: true } });
  const record = JSON.parse(await readFile(invalidSeed.currentPath, 'utf8'));
  record.result = { tampered: true };
  await writeFile(invalidSeed.currentPath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  await rm(path.join(invalidDir, 'audit-head.json'));
  const invalid = createAuditLog({ dir: invalidDir, allowLegacyBaseline: true });
  assert.equal(invalid.enabled, false, 'legacy opt-in must not bypass integrity validation');
  await assert.rejects(stat(path.join(invalidDir, 'audit-head.json')), { code: 'ENOENT' });
});

test('SEC-07 detects archive deletion and blocks restart writes', async (t) => {
  const dir = await fixture(t);
  const audit = createAuditLog({ dir, maxBytes: 1024, maxFiles: 20 });
  for (let index = 0; index < 12; index += 1) {
    await audit.record({ tool: `browser_archive_${index}`, args: { payload: 'x'.repeat(120) }, result: { ok: true } });
  }
  const archives = (await readdir(dir)).filter((name) => /^audit-\d+\.jsonl$/.test(name)).sort();
  assert.ok(archives.length > 0);
  await rm(path.join(dir, archives[0]));

  const verified = audit.verify();
  assert.equal(verified.ok, false);
  assert.ok(verified.errors.some((entry) => /archive|prefix|sequence/i.test(entry.error)), JSON.stringify(verified.errors));
  const restarted = createAuditLog({ dir });
  assert.equal(restarted.enabled, false);
  assert.equal((await restarted.record({ tool: 'browser_blocked', args: {}, result: {} })).ok, false);
});

test('SEC-07 detects out-of-order JSONL records', async (t) => {
  const dir = await fixture(t);
  const audit = createAuditLog({ dir });
  for (let index = 0; index < 3; index += 1) {
    await audit.record({ tool: `browser_order_${index}`, args: {}, result: { ok: true } });
  }
  const lines = (await readFile(audit.currentPath, 'utf8')).trim().split('\n');
  [lines[0], lines[1]] = [lines[1], lines[0]];
  await writeFile(audit.currentPath, `${lines.join('\n')}\n`, { mode: 0o600 });

  const verified = audit.verify();
  assert.equal(verified.ok, false);
  assert.ok(verified.errors.some((entry) => /out-of-order|duplicate/.test(entry.error)), JSON.stringify(verified.errors));
});

test('redactValue is exported and resolves the default audit directory', (t) => {
  const redacted = redactValue({
    authorization: 'Bearer token',
    nested: [{ cookie: 'session=abc', value: 'hidden' }],
    url: 'https://user:pass@example.com/p?token=abc',
  });
  assert.equal(redacted.authorization, '[REDACTED]');
  assert.equal(redacted.nested[0].cookie, '[REDACTED]');
  assert.equal(redacted.nested[0].value, '[REDACTED]');
  assert.ok(!JSON.stringify(redacted).includes('token=abc'));
  assert.equal(resolveAuditDir({ env: { HERMES_BROWSER_AUDIT_DIR: '/tmp/audit-custom' }, homeDirectory: '/home/user' }), '/tmp/audit-custom');
  assert.equal(resolveAuditDir({ env: {}, homeDirectory: '/home/user' }), '/home/user/.hermes/hermes-browser/audit');
});

test('PRIV-04 audit log orders sync Windows ACL apply and verify around sensitive writes', async (t) => {
  const root = await fixture(t);
  const dir = path.join(root, 'new-audit');
  const calls = [];
  const security = windowsFixture({ calls });
  const audit = createAuditLog({ dir, maxBytes: 1024, maxFiles: 5, security });
  assert.equal(audit.enabled, true, 'synthetic Windows initialization should succeed');

  const recorded = await audit.record({ tool: 'browser_status', args: { token: 'secret' }, result: { ok: true } });
  assert.equal(recorded.ok, true, recorded.error);
  const rotated = await audit.rotate();
  assert.equal(rotated.ok, true, rotated.error);
  const verified = audit.verify();
  assert.equal(verified.ok, true, JSON.stringify(verified.errors));

  const modifications = calls.filter((call) => call.args.length > 1);
  assert.ok(modifications.some((call) => call.target === dir), 'the audit directory ACL is applied');
  assert.ok(modifications.some((call) => call.args.some((arg) => arg.startsWith(`${WINDOWS_OWNER}:`))),
    'the approved owner grant is wired through security options');
  assert.ok(modifications.some((call) => call.args.some((arg) => arg.startsWith('*S-1-5-18:'))),
    'the SYSTEM grant is wired through security options');
  assert.ok(modifications.some((call) => call.target === audit.currentPath), 'the journal ACL is applied');
  assert.ok(modifications.some((call) => call.target.endsWith('audit-head.json.tmp')), 'the anchor temporary ACL is applied');
  for (const call of modifications.filter((entry) => entry.target !== dir)) {
    assert.equal(call.bytes, 0, `ACL mutation followed sensitive bytes on ${call.target}`);
  }
  assert.ok(calls.some((call) => call.target === audit.currentPath && call.args.length === 1 && call.bytes > 0),
    'the journal ACL is read back after append');
  assert.ok(calls.some((call) => call.target.endsWith('audit-head.json.tmp') && call.args.length === 1 && call.bytes > 0),
    'the anchor temporary ACL is read back after writing');
  assert.ok(calls.some((call) => call.target.endsWith('audit-1.jsonl') && call.args.length === 1),
    'the renamed archive is verified without reapplying its ACL');
  assert.ok(calls.every((call) => call.options.shell === false && call.options.windowsHide === true));
});

test('PRIV-04 audit log refuses a replaced archive inode instead of reusing rename evidence', async (t) => {
  const root = await fixture(t);
  const dir = path.join(root, 'new-audit');
  const calls = [];
  let replaceArchive = false;
  const security = windowsFixture({
    calls,
    lstat: (target) => {
      const info = lstatSync(target);
      return replaceArchive && target.endsWith('audit-1.jsonl')
        ? withIdentity(info, Number(info.dev) + 1000, Number(info.ino) + 1000)
        : info;
    },
  });
  const audit = createAuditLog({ dir, security });
  assert.equal(audit.enabled, true);
  assert.equal((await audit.record({ tool: 'browser_before_rename', args: {}, result: {} })).ok, true);

  replaceArchive = true;
  const rotated = await audit.rotate();
  assert.equal(rotated.ok, false, 'a replaced inode must fail closed');
  assert.equal(audit.enabled, false);
  assert.match(rotated.error, /ACL|inherit|identity/i);
  const archive = path.join(dir, 'audit-1.jsonl');
  assert.equal(calls.filter((call) => call.target === archive && call.args.length > 1).length, 0,
    'failure must not reapply or broaden the archive ACL');
});

test('PRIV-04 audit log checks an existing journal ACL before reading and never heals it by reapplying', async (t) => {
  const dir = await fixture(t);
  const seed = createAuditLog({ dir });
  assert.equal((await seed.record({ tool: 'browser_seed', args: { secret: 'sensitive' }, result: {} })).ok, true);
  const before = await readFile(seed.currentPath);
  const calls = [];
  const security = windowsFixture({
    calls,
    output: (call) => windowsAclOutput(call.target, call.kind, {
      inheritanceState: 'disabled',
      extra: call.target === seed.currentPath ? 'Everyone:(F)' : '',
    }),
  });

  const restarted = createAuditLog({ dir, security });
  assert.equal(restarted.enabled, false, 'an unsafe existing journal must disable initialization');
  assert.deepEqual(await readFile(seed.currentPath), before);
  assert.equal(calls.filter((call) => call.target === seed.currentPath && call.args.length > 1).length, 0,
    'existing sensitive files are verified, not reapply-healed');
  assert.equal(calls.filter((call) => call.target === dir && call.args.length > 1).length, 0,
    'an existing directory is verified before its historical files, not reapply-healed');
  assert.equal((await restarted.record({ tool: 'browser_must_not_append', args: {}, result: {} })).ok, false);
  assert.deepEqual(await readFile(seed.currentPath), before);
});

test('PRIV-04 audit log cleans up new files and directories when Windows ACL setup fails', async (t) => {
  const root = await fixture(t);
  const parent = path.join(root, 'new-parent');
  const dir = path.join(parent, 'new-audit');
  const calls = [];
  const security = windowsFixture({
    calls,
    onCall: (call) => {
      if (call.target.endsWith('audit-head.json.tmp') && call.args.length > 1) {
        throw Object.assign(new Error('synthetic ACL setup failure'), { code: 'EACCES' });
      }
      return null;
    },
  });

  const audit = createAuditLog({ dir, security });
  assert.equal(audit.enabled, false);
  await assert.rejects(stat(path.join(dir, 'audit-head.json.tmp')), { code: 'ENOENT' });
  await assert.rejects(stat(path.join(dir, 'audit-head.json')), { code: 'ENOENT' });
  await assert.rejects(stat(dir), { code: 'ENOENT' }, 'a newly created empty audit directory is cleaned up');
  await assert.rejects(stat(parent), { code: 'ENOENT' }, 'a newly created empty parent is cleaned up too');
  assert.equal(calls.filter((call) => call.args.length > 1 && call.bytes > 0).length, 0,
    'no ACL mutation is attempted after sensitive bytes');
});

test('PRIV-04 audit log fails closed and rolls back when post-append ACL verification fails', async (t) => {
  const root = await fixture(t);
  const dir = path.join(root, 'new-audit');
  const currentPath = path.join(dir, 'audit.jsonl');
  const calls = [];
  let failPostWrite = false;
  let previousBytes = 0;
  const security = windowsFixture({
    calls,
    output: (call) => windowsAclOutput(call.target, call.kind, {
      extra: failPostWrite && call.target === currentPath && call.args.length === 1 && call.bytes > previousBytes
        ? 'Everyone:(F)'
        : '',
    }),
  });
  const audit = createAuditLog({ dir, security });
  assert.equal(audit.enabled, true);
  assert.equal((await audit.record({ tool: 'browser_before_failure', args: {}, result: {} })).ok, true);
  const before = await readFile(currentPath);
  previousBytes = before.length;

  failPostWrite = true;
  const failed = await audit.record({ tool: 'browser_must_roll_back', args: {}, result: {} });
  assert.equal(failed.ok, false);
  assert.equal(audit.enabled, false);
  assert.deepEqual(await readFile(currentPath), before, 'the partial append is rolled back');
  assert.equal(calls.filter((call) => call.target === currentPath && call.args.length > 1 && call.bytes > previousBytes).length, 0,
    'post-write failure never reapplies or broadens the journal ACL');
  assert.equal((await audit.record({ tool: 'browser_disabled_after_failure', args: {}, result: {} })).ok, false);
  assert.deepEqual(await readFile(currentPath), before);
});

test('PRIV-04 audit log rolls back an append when anchor ACL setup fails before publication', async (t) => {
  const root = await fixture(t);
  const dir = path.join(root, 'new-audit');
  const currentPath = path.join(dir, 'audit.jsonl');
  const anchorPath = path.join(dir, 'audit-head.json');
  const temporaryPath = `${anchorPath}.tmp`;
  const calls = [];
  let failAnchorSetup = false;
  const security = windowsFixture({
    calls,
    onCall: (call) => {
      if (failAnchorSetup && call.target === temporaryPath && call.args.length > 1) {
        throw Object.assign(new Error('synthetic anchor ACL failure'), { code: 'EACCES' });
      }
      return null;
    },
  });
  const audit = createAuditLog({ dir, security });
  assert.equal(audit.enabled, true);
  assert.equal((await audit.record({ tool: 'browser_before_anchor_failure', args: {}, result: {} })).ok, true);
  const beforeJournal = await readFile(currentPath);
  const beforeAnchor = await readFile(anchorPath);

  failAnchorSetup = true;
  const failed = await audit.record({ tool: 'browser_anchor_must_roll_back', args: {}, result: {} });
  assert.equal(failed.ok, false);
  assert.equal(audit.enabled, false);
  assert.deepEqual(await readFile(currentPath), beforeJournal, 'the journal append is rolled back');
  assert.deepEqual(await readFile(anchorPath), beforeAnchor, 'the previous anchor is unchanged');
  await assert.rejects(stat(temporaryPath), { code: 'ENOENT' });
  assert.equal(calls.filter((call) => call.target === temporaryPath && call.args.length > 1 && call.bytes > 0).length, 0,
    'anchor setup failure never applies an ACL after anchor bytes');
});

test('PRIV-04 audit log restores the original journal when fresh rotation ACL setup fails', async (t) => {
  const root = await fixture(t);
  const dir = path.join(root, 'new-audit');
  const currentPath = path.join(dir, 'audit.jsonl');
  const anchorPath = path.join(dir, 'audit-head.json');
  const archivePath = path.join(dir, 'audit-1.jsonl');
  const calls = [];
  let failRotation = false;
  const security = windowsFixture({
    calls,
    onCall: (call) => {
      if (failRotation && call.target === currentPath && call.args.length > 1) {
        throw Object.assign(new Error('synthetic rotation ACL failure'), { code: 'EACCES' });
      }
      return null;
    },
  });
  const audit = createAuditLog({ dir, security });
  assert.equal(audit.enabled, true);
  assert.equal((await audit.record({ tool: 'browser_before_rotation_failure', args: {}, result: {} })).ok, true);
  const beforeJournal = await readFile(currentPath);
  const beforeAnchor = await readFile(anchorPath);

  failRotation = true;
  const failed = await audit.rotate();
  assert.equal(failed.ok, false);
  assert.equal(audit.enabled, false);
  assert.deepEqual(await readFile(currentPath), beforeJournal, 'the original inode is restored at the journal path');
  assert.deepEqual(await readFile(anchorPath), beforeAnchor);
  await assert.rejects(stat(archivePath), { code: 'ENOENT' });
});

test('PRIV-04 audit cleanup preserves a replaced temporary when file identity is unavailable', async (t) => {
  const root = await fixture(t);
  const dir = path.join(root, 'new-audit');
  const temporaryPath = path.join(dir, 'audit-head.json.tmp');
  const calls = [];
  const idless = (target) => {
    const info = lstatSync(target);
    if (target !== temporaryPath) return info;
    return {
      dev: undefined,
      ino: undefined,
      isDirectory: () => info.isDirectory(),
      isFile: () => info.isFile(),
      isSymbolicLink: () => info.isSymbolicLink(),
    };
  };
  const security = windowsFixture({
    calls,
    lstat: idless,
    onCall: (call) => {
      if (call.target === temporaryPath && call.args.length > 1) {
        writeFileSync(call.target, 'attacker-bytes');
        throw Object.assign(new Error('synthetic ACL failure'), { code: 'EACCES' });
      }
      return null;
    },
  });
  const audit = createAuditLog({ dir, security });
  assert.equal(audit.enabled, false);
  assert.equal(existsSync(temporaryPath), true, 'cleanup must not unlink an unidentified replacement');
  assert.equal(readFileSync(temporaryPath, 'utf8'), 'attacker-bytes');
});

testPosix('CI-03 POSIX audit refuses a symlinked journal and preserves its target', async (t) => {
  const root = await fixture(t);
  const dir = path.join(root, 'audit');
  const seed = createAuditLog({ dir });
  assert.equal((await seed.record({ tool: 'browser_seed', args: {}, result: { ok: true } })).ok, true);
  const originalJournal = await readFile(seed.currentPath);
  const originalAnchor = await readFile(path.join(dir, 'audit-head.json'));
  const victim = path.join(root, 'victim.jsonl');
  await writeFile(victim, originalJournal, { mode: 0o600 });
  await rm(seed.currentPath);
  await symlink(victim, seed.currentPath);

  const restarted = createAuditLog({ dir });
  assert.equal(restarted.enabled, false, 'a journal symlink must fail initialization closed');
  const refused = await restarted.record({ tool: 'browser_must_not_append', args: {}, result: {} });
  assert.equal(refused.ok, false);
  assert.deepEqual(await readFile(victim), originalJournal, 'the symlink target must not be appended');
  assert.deepEqual(await readFile(path.join(dir, 'audit-head.json')), originalAnchor);
  assert.equal((await lstatSync(seed.currentPath)).isSymbolicLink(), true, 'the suspicious link is preserved for investigation');
});

testPosix('CI-03 POSIX anchor creation is exclusive and never follows a preplanted temporary symlink', async (t) => {
  const root = await fixture(t);
  const dir = path.join(root, 'audit');
  await mkdir(dir, { mode: 0o700 });
  const victim = path.join(root, 'victim.txt');
  const canary = 'SYNTHETIC-VICTIM-MUST-NOT-BE-OVERWRITTEN\n';
  await writeFile(victim, canary, { mode: 0o600 });
  const temporary = path.join(dir, 'audit-head.json.tmp');
  await symlink(victim, temporary);

  const audit = createAuditLog({ dir });
  assert.equal(audit.enabled, false);
  assert.equal(await readFile(victim, 'utf8'), canary);
  assert.equal((await lstatSync(temporary)).isSymbolicLink(), true, 'exclusive-create failure must not clean up a pre-existing link');
  assert.equal(existsSync(path.join(dir, 'audit-head.json')), false);
});

testPosix('CI-03 POSIX append is rolled back when the anchor cannot be updated', async (t) => {
  const dir = await fixture(t);
  const audit = createAuditLog({ dir });
  assert.equal((await audit.record({ tool: 'browser_before_failure', args: {}, result: {} })).ok, true);
  const beforeJournal = await readFile(audit.currentPath);
  const anchorPath = path.join(dir, 'audit-head.json');
  const beforeAnchor = await readFile(anchorPath);
  const temporary = `${anchorPath}.tmp`;
  await mkdir(temporary, { mode: 0o700 });

  const failed = await audit.record({ tool: 'browser_must_roll_back', args: {}, result: {} });
  assert.equal(failed.ok, false);
  assert.equal(audit.enabled, false);
  assert.deepEqual(await readFile(audit.currentPath), beforeJournal);
  assert.deepEqual(await readFile(anchorPath), beforeAnchor);
  assert.equal((await stat(temporary)).isDirectory(), true, 'cleanup must not remove an unrecognized temporary object');
});

testPosix('CI-03 POSIX rollback failure reports an uncertain write outcome', async (t) => {
  const dir = await fixture(t);
  const audit = createAuditLog({ dir });
  assert.equal((await audit.record({ tool: 'browser_before_uncertain', args: {}, result: {} })).ok, true);
  const anchorPath = path.join(dir, 'audit-head.json');
  const beforeAnchor = await readFile(anchorPath);
  await mkdir(`${anchorPath}.tmp`, { mode: 0o700 });

  const originalFtruncate = fs.ftruncateSync;
  let rollbackAttempts = 0;
  fs.ftruncateSync = () => {
    rollbackAttempts += 1;
    throw Object.assign(new Error('synthetic rollback failure'), { code: 'EIO' });
  };
  syncBuiltinESMExports();
  try {
    const failed = await audit.record({ tool: 'browser_rollback_uncertain', args: {}, result: {} });
    assert.equal(rollbackAttempts, 1, 'the fixture must reach the failing journal rollback');
    assert.match(await readFile(audit.currentPath, 'utf8'), /browser_rollback_uncertain/, 'the append really remains without a successful rollback');
    assert.deepEqual(await readFile(anchorPath), beforeAnchor);
    assert.equal(failed.ok, false);
    assert.equal(audit.enabled, false);
    assert.match(failed.error, /outcome is uncertain/i);
    assert.doesNotMatch(failed.error, /no write was performed/i);

    const latched = await audit.record({ tool: 'browser_must_remain_latched', args: {}, result: {} });
    assert.equal(latched.ok, false);
    assert.match(latched.error, /outcome is uncertain/i, 'the uncertain outcome must remain latched on later writes');
    assert.doesNotMatch(latched.error, /no write was performed/i);
    assert.equal(rollbackAttempts, 1, 'a latched subsequent call must not attempt another write or rollback');
    const latchedRotation = await audit.rotate();
    assert.equal(latchedRotation.ok, false);
    assert.match(latchedRotation.error, /outcome is uncertain/i, 'rotation must retain the same uncertain outcome');
    assert.doesNotMatch(latchedRotation.error, /no write was performed/i);
  } finally {
    fs.ftruncateSync = originalFtruncate;
    syncBuiltinESMExports();
  }
});

for (const operation of ['record', 'rotate']) {
  for (const [label, primitive] of [['string', 'synthetic post-publication failure'], ['null', null]]) {
    testPosix(`CI-03 ${operation} post-publication ${label} primitive failure stays uncertain and latched`, async (t) => {
      const dir = await fixture(t);
      const anchorPath = path.join(dir, 'audit-head.json');
      let renameObserved = false;
      let injected = false;
      const security = {
        lstat: (target) => {
          const info = lstatSync(target);
          if (renameObserved && target === anchorPath && !injected) {
            injected = true;
            return {
              ...info,
              isSymbolicLink: () => { throw primitive; },
            };
          }
          return info;
        },
      };
      const audit = createAuditLog({ dir, security });
      assert.equal((await audit.record({ tool: 'browser_before_primitive', args: {}, result: {} })).ok, true);
      const originalRename = fs.renameSync;
      fs.renameSync = (from, to) => {
        const result = originalRename(from, to);
        if (from === `${anchorPath}.tmp` && to === anchorPath) renameObserved = true;
        return result;
      };
      syncBuiltinESMExports();
      try {
        const failed = operation === 'rotate'
          ? await audit.rotate()
          : await audit.record({ tool: 'browser_primitive_uncertain', args: {}, result: {} });
        assert.equal(renameObserved, true, 'the fixture must reach anchor publication');
        assert.equal(injected, true, 'the fixture must fail post-publication anchor readback');
        assert.equal(failed.ok, false);
        assert.match(failed.error, /outcome is uncertain/i);
        assert.doesNotMatch(failed.error, /no write was performed/i);

        const latched = await audit.record({ tool: 'browser_primitive_latched', args: {}, result: {} });
        assert.equal(latched.ok, false);
        assert.match(latched.error, /outcome is uncertain/i);
        assert.doesNotMatch(latched.error, /no write was performed/i);
        const latchedRotation = await audit.rotate();
        assert.equal(latchedRotation.ok, false);
        assert.match(latchedRotation.error, /outcome is uncertain/i);
        assert.doesNotMatch(latchedRotation.error, /no write was performed/i);
      } finally {
        fs.renameSync = originalRename;
        syncBuiltinESMExports();
      }
    });
  }
}

testPosix('CI-03 automatic rotation followed by append failure reports partial uncertainty', async (t) => {
  const dir = await fixture(t);
  const audit = createAuditLog({ dir, maxBytes: 1024, maxFiles: 3 });
  const seed = await audit.record({
    tool: 'browser_before_automatic_rotation',
    args: Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`field${index}`, 'x'.repeat(500)])),
    result: { ok: true },
  });
  assert.equal(seed.ok, true);
  const anchorPath = path.join(dir, 'audit-head.json');
  const beforeAnchor = await readFile(anchorPath);
  const originalRename = fs.renameSync;
  let anchorRenameAttempts = 0;
  fs.renameSync = (from, to) => {
    if (from === `${anchorPath}.tmp` && to === anchorPath) {
      anchorRenameAttempts += 1;
      // Let automatic rotation publish, then fail only the append anchor.
      if (anchorRenameAttempts === 2) {
        throw Object.assign(new Error('synthetic second anchor publication failure'), { code: 'EIO' });
      }
    }
    return originalRename(from, to);
  };
  syncBuiltinESMExports();
  try {
    const first = audit.record({ tool: 'browser_append_after_rotation', args: {}, result: {} });
    const alreadyQueued = audit.record({ tool: 'browser_already_queued', args: {}, result: {} });
    const [failed, queued] = await Promise.all([first, alreadyQueued]);
    assert.equal(queued.ok, false, 'an operation queued behind a failure must be refused');
    assert.match(queued.error, /outcome is uncertain/i);
    assert.equal(anchorRenameAttempts, 2, 'the queued operation must not publish a third anchor');
    const archive = path.join(dir, 'audit-1.jsonl');
    assert.equal(existsSync(archive), true, 'the completed rotation archive must remain');
    assert.equal((await stat(archive)).size > 0, true);
    assert.equal((await stat(audit.currentPath)).size, 0, 'the failed append itself must be rolled back');
    assert.doesNotMatch(await readFile(audit.currentPath, 'utf8'), /browser_already_queued/);
    assert.notDeepEqual(await readFile(anchorPath), beforeAnchor, 'the post-rotation anchor must remain published');
    assert.equal(JSON.parse(await readFile(anchorPath, 'utf8')).generation, 1);
    assert.equal(failed.ok, false);
    assert.match(failed.error, /outcome is uncertain/i);
    assert.doesNotMatch(failed.error, /no write was performed/i);
    const latched = await audit.record({ tool: 'browser_partial_rotation_latched', args: {}, result: {} });
    assert.equal(latched.ok, false);
    assert.match(latched.error, /outcome is uncertain/i);
    assert.doesNotMatch(latched.error, /no write was performed/i);
  } finally {
    fs.renameSync = originalRename;
    syncBuiltinESMExports();
  }
});

testPosix('CI-03 post-rotation pre-write failure closes and latches the log', async (t) => {
  const dir = await fixture(t);
  const audit = createAuditLog({ dir, maxBytes: 1024, maxFiles: 3 });
  const seed = await audit.record({
    tool: 'browser_before_pre_write_failure',
    args: Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`field${index}`, 'x'.repeat(500)])),
    result: { ok: true },
  });
  assert.equal(seed.ok, true);
  const entry = {};
  Object.defineProperty(entry, 'tool', {
    get() { throw 'synthetic pre-write body failure'; },
  });
  const failed = await audit.record(entry);
  assert.equal(failed.ok, false);
  assert.match(failed.error, /outcome is uncertain/i);
  assert.equal(existsSync(path.join(dir, 'audit-1.jsonl')), true);
  assert.equal(JSON.parse(await readFile(path.join(dir, 'audit-head.json'), 'utf8')).generation, 1);
  assert.equal((await stat(audit.currentPath)).size, 0);

  const beforeFollowUp = await readFile(audit.currentPath);
  const followUp = await audit.record({ tool: 'browser_must_not_append_after_latch', args: {}, result: {} });
  assert.equal(followUp.ok, false, 'an uncertain latched log must refuse later appends');
  assert.match(followUp.error, /outcome is uncertain/i);
  assert.equal(audit.enabled, false);
  assert.deepEqual(await readFile(audit.currentPath), beforeFollowUp);
});

testPosix('CI-03 rotate already queued behind a failed record is refused without I/O', async (t) => {
  const dir = await fixture(t);
  const audit = createAuditLog({ dir, maxBytes: 1024, maxFiles: 3 });
  const seed = await audit.record({
    tool: 'browser_before_queued_rotate',
    args: Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`field${index}`, 'x'.repeat(500)])),
    result: { ok: true },
  });
  assert.equal(seed.ok, true);
  const anchorPath = path.join(dir, 'audit-head.json');
  const originalRename = fs.renameSync;
  let anchorRenameAttempts = 0;
  fs.renameSync = (from, to) => {
    if (from === `${anchorPath}.tmp` && to === anchorPath) {
      anchorRenameAttempts += 1;
      if (anchorRenameAttempts === 2) {
        throw Object.assign(new Error('synthetic append anchor failure'), { code: 'EIO' });
      }
    }
    return originalRename(from, to);
  };
  syncBuiltinESMExports();
  try {
    const first = audit.record({ tool: 'browser_failed_before_queued_rotate', args: {}, result: {} });
    const queuedRotation = audit.rotate();
    const [failed, rotation] = await Promise.all([first, queuedRotation]);
    assert.equal(failed.ok, false);
    assert.match(failed.error, /outcome is uncertain/i);
    assert.equal(rotation.ok, false, 'rotate must recheck the disabled state inside the queue');
    assert.match(rotation.error, /outcome is uncertain/i);
    assert.equal(anchorRenameAttempts, 2, 'queued rotate must not publish another anchor');
    assert.equal((await stat(audit.currentPath)).size, 0);
    assert.equal(existsSync(path.join(dir, 'audit-1.jsonl')), true);
  } finally {
    fs.renameSync = originalRename;
    syncBuiltinESMExports();
  }
});

for (const operation of ['rotate', 'record']) {
  testPosix(`CI-03 ${operation} rotation rollback failure reports uncertainty and preserves residual evidence`, async (t) => {
    const dir = await fixture(t);
    const audit = createAuditLog({ dir, maxBytes: 1024, maxFiles: 3 });
    const seed = await audit.record({
      tool: 'browser_before_rotation_rollback',
      args: Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`field${index}`, 'x'.repeat(500)])),
      result: { ok: true },
    });
    assert.equal(seed.ok, true);
    const anchorPath = path.join(dir, 'audit-head.json');
    const beforeAnchor = await readFile(anchorPath);
    const archive = path.join(dir, 'audit-1.jsonl');
    const temporary = `${anchorPath}.tmp`;
    // Fail anchor creation before publication, then fail the archive→current
    // rollback rename. The current→archive rename remains real.
    await mkdir(temporary, { mode: 0o700 });
    const originalRename = fs.renameSync;
    let rollbackAttempts = 0;
    fs.renameSync = (from, to) => {
      if (from === archive && to === audit.currentPath) {
        rollbackAttempts += 1;
        throw Object.assign(new Error('synthetic rotation rollback failure'), { code: 'EIO' });
      }
      return originalRename(from, to);
    };
    syncBuiltinESMExports();
    try {
      const failed = operation === 'rotate'
        ? await audit.rotate()
        : await audit.record({ tool: 'browser_automatic_rotation_rollback', args: {}, result: {} });
      assert.equal(rollbackAttempts, 1, 'the fixture must reach the failing archive rollback');
      assert.equal(existsSync(archive), true, 'the moved journal must remain as residual evidence');
      assert.equal(existsSync(audit.currentPath), false, 'the failed rollback must not invent a healthy current journal');
      assert.deepEqual(await readFile(anchorPath), beforeAnchor, 'the anchor must remain unpublished');
      assert.equal(failed.ok, false);
      assert.equal(audit.enabled, false);
      assert.match(failed.error, /outcome is uncertain/i);
      assert.doesNotMatch(failed.error, /no write was performed/i);
      const latched = await audit.record({ tool: 'browser_rotation_latched', args: {}, result: {} });
      assert.equal(latched.ok, false);
      assert.match(latched.error, /outcome is uncertain/i);
      assert.doesNotMatch(latched.error, /no write was performed/i);
    } finally {
      fs.renameSync = originalRename;
      syncBuiltinESMExports();
    }
  });
}

testPosix('CI-03 POSIX rotation failure restores the original journal and anchor', async (t) => {
  const dir = await fixture(t);
  const audit = createAuditLog({ dir, maxFiles: 3 });
  assert.equal((await audit.record({ tool: 'browser_before_rotation', args: {}, result: {} })).ok, true);
  const beforeJournal = await readFile(audit.currentPath);
  const anchorPath = path.join(dir, 'audit-head.json');
  const beforeAnchor = await readFile(anchorPath);
  const archive = path.join(dir, 'audit-1.jsonl');
  const temporary = `${anchorPath}.tmp`;
  await mkdir(temporary, { mode: 0o700 });

  const failed = await audit.rotate();
  assert.equal(failed.ok, false);
  assert.equal(audit.enabled, false);
  assert.deepEqual(await readFile(audit.currentPath), beforeJournal);
  assert.deepEqual(await readFile(anchorPath), beforeAnchor);
  assert.equal(existsSync(archive), false, 'the failed rotation archive must be rolled back');
  assert.equal((await stat(temporary)).isDirectory(), true);
});

testPosix('CI-03 POSIX rotation failure restores archives pruned before an anchor failure', async (t) => {
  const dir = await fixture(t);
  const audit = createAuditLog({ dir, maxFiles: 1 });
  assert.equal((await audit.record({ tool: 'browser_archive_one', args: {}, result: {} })).ok, true);
  assert.equal((await audit.rotate()).ok, true);
  assert.equal((await audit.record({ tool: 'browser_archive_two', args: {}, result: {} })).ok, true);
  const firstArchive = path.join(dir, 'audit-1.jsonl');
  const secondArchive = path.join(dir, 'audit-2.jsonl');
  const beforeCurrent = await readFile(audit.currentPath);
  const beforeFirstArchive = await readFile(firstArchive);
  const anchorPath = path.join(dir, 'audit-head.json');
  const beforeAnchor = await readFile(anchorPath);
  const temporary = `${anchorPath}.tmp`;
  await mkdir(temporary, { mode: 0o700 });

  const failed = await audit.rotate();
  assert.equal(failed.ok, false);
  assert.equal(audit.enabled, false);
  assert.deepEqual(await readFile(audit.currentPath), beforeCurrent);
  assert.deepEqual(await readFile(firstArchive), beforeFirstArchive, 'a pruned archive must be restorable after anchor failure');
  assert.equal(existsSync(secondArchive), false);
  assert.deepEqual(await readFile(anchorPath), beforeAnchor);
  assert.deepEqual((await readdir(dir)).filter((name) => name.includes('rollback')).sort(), []);
});

test('CI-03 direct audit readers honor limits above the MCP schema maximum', async (t) => {
  const dir = await fixture(t);
  const records = [];
  let previousHash = null;
  for (let seq = 1; seq <= 1200; seq += 1) {
    const body = {
      seq,
      ts: new Date(0).toISOString(),
      session_id: 'hermes-browser',
      tool: 'browser_status',
      tab_id: null,
      params: {},
      result: { ok: true },
      duration_ms: 0,
      prev_hash: previousHash,
    };
    const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
    records.push({ ...body, hash });
    previousHash = hash;
  }
  const content = `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
  await writeFile(path.join(dir, 'audit.jsonl'), content, { mode: 0o600 });
  await writeFile(path.join(dir, 'audit-head.json'), `${JSON.stringify({
    version: 1,
    first_seq: 1,
    first_hash: records[0].hash,
    last_seq: records.at(-1).seq,
    last_hash: records.at(-1).hash,
    generation: 0,
    current_bytes: Buffer.byteLength(content),
  })}\n`, { mode: 0o600 });

  const audit = createAuditLog({ dir });
  assert.equal(audit.enabled, true, JSON.stringify(audit.verify().errors));
  const exported = audit.export({ limit: 2000 });
  assert.equal(exported.limit, 2000);
  assert.equal(exported.count, 1200);
  assert.equal(exported.returned, 1200);
  assert.equal(exported.integrity_ok, true);
  const listed = audit.list({ limit: 1000 });
  assert.equal(listed.entries.length, 1000);
  assert.equal(listed.has_more, true);
  const streamed = audit.stream({ limit: 2000 });
  assert.equal(streamed.returned, 1200);
  assert.equal(streamed.has_more, false);
  const clamped = audit.list({ limit: 20000 });
  assert.equal(clamped.limit, 10000);
  assert.equal(clamped.entries.length, 1200);
  assert.equal(clamped.has_more, false);
});

testPosix('CI-03 POSIX audit reads refuse a regular-file inode swap before returning bytes', async (t) => {
  const dir = await fixture(t);
  const currentPath = path.join(dir, 'audit.jsonl');
  const replacement = 'SYNTHETIC-REGULAR-FILE-REPLACEMENT\n';
  let swap = false;
  let swapped = false;
  let originalIdentity = null;
  const security = {
    lstat: (target) => {
      if (target !== currentPath || !swap) return lstatSync(target);
      originalIdentity ??= lstatSync(target);
      if (!swapped) {
        swapped = true;
        rmSync(target);
        writeFileSync(target, replacement, { mode: 0o600 });
      }
      return originalIdentity;
    },
  };
  const audit = createAuditLog({ dir, security });
  assert.equal((await audit.record({ tool: 'browser_before_swap', args: {}, result: {} })).ok, true);
  swap = true;

  const verified = audit.verify();
  assert.equal(verified.inspection_performed, false, 'an inode swap is an unavailable read, not an ordinary integrity result');
  assert.equal(audit.enabled, false);
  assert.equal(readFileSync(currentPath, 'utf8'), replacement);
  assert.equal(JSON.stringify(verified.errors).includes('invalid json line'), false, 'the replacement bytes must not be parsed');
});

testPosix('CI-03 POSIX anchor safety failures are unavailable rather than swallowed as integrity problems', async (t) => {
  const root = await fixture(t);
  const dir = path.join(root, 'audit');
  const audit = createAuditLog({ dir });
  assert.equal((await audit.record({ tool: 'browser_before_anchor_swap', args: {}, result: {} })).ok, true);
  const anchorPath = path.join(dir, 'audit-head.json');
  const anchorBytes = await readFile(anchorPath);
  const victim = path.join(root, 'anchor-target.json');
  await writeFile(victim, anchorBytes, { mode: 0o600 });
  await rm(anchorPath);
  await symlink(victim, anchorPath);

  const verified = audit.verify();
  assert.equal(verified.inspection_performed, false);
  assert.equal(audit.enabled, false);
  assert.deepEqual(await readFile(victim), anchorBytes);
  assert.equal((await lstatSync(anchorPath)).isSymbolicLink(), true);
});

testPosix('CI-03 POSIX audit does not treat an lstat I/O error as proof of absence', async (t) => {
  const dir = await fixture(t);
  const currentPath = path.join(dir, 'audit.jsonl');
  let failRead = false;
  const security = {
    lstat: (target) => {
      if (failRead && target === currentPath) {
        throw Object.assign(new Error('synthetic lstat I/O failure'), { code: 'EACCES' });
      }
      return lstatSync(target);
    },
  };
  const audit = createAuditLog({ dir, security });
  assert.equal((await audit.record({ tool: 'browser_before_lstat_error', args: {}, result: {} })).ok, true);
  failRead = true;

  const verified = audit.verify();
  assert.equal(verified.inspection_performed, false);
  assert.equal(audit.enabled, false);
  assert.equal(verified.audit_status, 'unavailable');
});

testPosix('CI-03 POSIX prune never unlinks a replaced archive and preserves restoration evidence', async (t) => {
  const dir = await fixture(t);
  const firstArchive = path.join(dir, 'audit-1.jsonl');
  const backup = `${firstArchive}.prune-backup`;
  const replacement = 'SYNTHETIC-PRUNED-ARCHIVE-REPLACEMENT\n';
  let attack = false;
  let swapped = false;
  const security = {
    lstat: (target) => {
      const info = lstatSync(target);
      if (attack && target === backup && !swapped) {
        swapped = true;
        rmSync(firstArchive);
        writeFileSync(firstArchive, replacement, { mode: 0o600 });
      }
      return info;
    },
  };
  const audit = createAuditLog({ dir, maxFiles: 1, security });
  assert.equal((await audit.record({ tool: 'browser_archive_one', args: {}, result: {} })).ok, true);
  assert.equal((await audit.rotate()).ok, true);
  assert.equal((await audit.record({ tool: 'browser_archive_two', args: {}, result: {} })).ok, true);
  const beforeCurrent = await readFile(audit.currentPath);
  const anchorPath = path.join(dir, 'audit-head.json');
  const beforeAnchor = await readFile(anchorPath);
  attack = true;

  const failed = await audit.rotate();
  assert.equal(failed.ok, false, 'a replaced prune candidate must fail rotation closed');
  assert.equal(audit.enabled, false);
  assert.equal(await readFile(firstArchive, 'utf8'), replacement, 'the replacement directory entry must not be unlinked');
  assert.equal(existsSync(backup), true, 'the original inode backup is preserved for investigation');
  assert.deepEqual(await readFile(audit.currentPath), beforeCurrent);
  assert.deepEqual(await readFile(anchorPath), beforeAnchor);
  assert.equal(existsSync(path.join(dir, 'audit-2.jsonl')), false);
});