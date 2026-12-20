import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAuditLog, redactValue, resolveAuditDir } from '../src/audit-log.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'hermes-audit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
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

  const dirStat = await stat(dir);
  const fileStat = await stat(audit.currentPath);
  assert.equal(dirStat.mode & 0o777, 0o700);
  assert.equal(fileStat.mode & 0o777, 0o600);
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

test('browser_audit_log tool records and verifies audited tool calls with redaction', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'hermes-audit-tools-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { ...process.env };
  delete env.HERMES_BROWSER_STATE_KEY;
  const broker = {
    agentTabIds: new Set(),
    calls: [],
    status: () => ({ connected: false, attachedTabs: [] }),
    request(method, params) {
      this.calls.push({ method, params });
      return Promise.resolve({ method, params });
    },
  };
  const tools = createBrowserTools(broker, {
    homeDirectory: home,
    env,
    stateDir: path.join(home, 'state'),
    auditDir: path.join(home, 'audit'),
    tokenConfigured: false,
  });

  await tools.get('browser_status').handler({});
  const listing = await tools.get('browser_audit_log').handler({ action: 'list', limit: 20 });
  assert.ok(listing.entries.some((entry) => entry.tool === 'browser_status'), 'audit log should record the tool call');

  const dryRun = await tools.get('browser_workflow').handler({
    tab_id: 1,
    dry_run: true,
    steps: [{ action: 'browser_press', params: { key: 'Enter', password: 'tool-secret-abc' } }],
  });
  assert.equal(dryRun.ok, true);

  const after = await tools.get('browser_audit_log').handler({ action: 'list', limit: 20 });
  const workflowEntry = after.entries.find((entry) => entry.tool === 'browser_workflow');
  assert.ok(workflowEntry, 'audit log should record the dry-run workflow');
  assert.equal(workflowEntry.params.steps[0].params.password, '[REDACTED]');
  assert.ok(!JSON.stringify(after.entries).includes('tool-secret-abc'), 'audit log must not expose tool secrets');

  const verify = await tools.get('browser_audit_log').handler({ action: 'verify' });
  assert.equal(verify.integrity_ok, true);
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