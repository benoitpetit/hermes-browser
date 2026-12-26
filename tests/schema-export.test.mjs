import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildSchemaDocument, schemaDocumentText, SCHEMA_PATH, CONTRACT_VERSION } from '../scripts/export-schemas.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';

test('exported tool JSON Schema is in sync and follows the tool contract', async () => {
  const doc = await buildSchemaDocument();
  assert.equal(doc.contract, CONTRACT_VERSION);
  assert.equal(doc.tool_count, expectedTools.length);
  assert.deepEqual(doc.tools.map((tool) => tool.name), expectedTools);
  assert.ok(doc.tools.every((tool) => tool.inputSchema && tool.inputSchema.type === 'object'));
  const bounds = doc.tools.find((tool) => tool.name === 'browser_windows_set_bounds');
  assert.ok(bounds.inputSchema.properties.window_id);
  assert.ok(bounds.inputSchema.properties.state);
  assert.equal(readFileSync(SCHEMA_PATH, 'utf8'), await schemaDocumentText());
});

test('SEC-01/SEC-03/SEC-04 v2 security migration remains documented and confirmed inputs are preserved', async () => {
  const doc = await buildSchemaDocument();
  for (const name of ['browser_upload', 'browser_pdf_merge', 'browser_pdf_split', 'browser_pdf_bookmarks', 'browser_pdf_attachments']) {
    const tool = doc.tools.find((entry) => entry.name === name);
    assert.equal(tool.inputSchema.properties.confirm?.const, true, `${name} must restrict confirm to true when present`);
    assert.ok(tool.inputSchema.properties.dry_run, `${name} must allow side-effect-free dry_run without confirmation`);
    assert.match(tool.description, /confirm\s*:?\s*true/i, `${name} must document the real-execution confirmation gate`);
  }
  const schedule = doc.tools.find((entry) => entry.name === 'browser_schedule');
  assert.ok(schedule.inputSchema.properties.action.enum.includes('resume'));
  const migration = readFileSync(new URL('../docs/migration-v2.md', import.meta.url), 'utf8');
  assert.match(migration, /security exception/i);
  assert.match(migration, /HERMES_BROWSER_INPUT_ROOT/);
  assert.match(migration, /paused/i);
});

test('SEC-08/SEC-09/SEC-10/SEC-11/SEC-13/REL-13 migration uses contract v3 with all 107 tools', async () => {
  assert.equal(CONTRACT_VERSION, 'hermes-browser-tools/3');
  assert.equal(expectedTools.length, 107);
  const doc = await buildSchemaDocument();
  assert.equal(doc.contract, 'hermes-browser-tools/3');
  assert.equal(doc.tool_count, 107);
  assert.deepEqual(doc.tools.map((tool) => tool.name), expectedTools);
  assert.match(doc.policy.compatibility, /hermes-browser-tools\/3/);
  assert.match(doc.policy.compatibility, /migration-v3\.md/);
  assert.match(doc.policy.deprecation, /minor release/i);
  assert.match(doc.policy.deprecation, /deferred/i);

  const setup = doc.tools.find((tool) => tool.name === 'browser_setup');
  assert.ok(setup.inputSchema.properties.action.enum.includes('prune_artifact_registry'));
  assert.ok(setup.inputSchema.properties.collection.enum.includes('artifacts'));
  const select = doc.tools.find((tool) => tool.name === 'browser_select_tab');
  assert.match(select.description, /confirm: true/);
  assert.match(select.description, /TAB_ATTACH_REQUIRED/);
  const watcher = doc.tools.find((tool) => tool.name === 'browser_watch_start');
  assert.match(watcher.description, /EPHEMERAL_OUTPUT_DIR_FORBIDDEN/);
  assert.match(watcher.description, /persist:false is memory-only/i);
  const rea = doc.tools.find((tool) => tool.name === 'browser_rea');
  assert.match(rea.description, /rea-agents@7\.2\.0/);
  assert.match(rea.description, /REA_DEPENDENCIES_MISSING/);

  const migration = readFileSync(new URL('../docs/migration-v3.md', import.meta.url), 'utf8');
  assert.match(migration, /107-tool registry remains unchanged/i);
  assert.match(migration, /REA_CLI[^\n]*(removed|ignored|stripped)/i);
  assert.match(migration, /prune_artifact_registry/);
});

test('schema export ignores inherited Hermes credentials and paths', async () => {
  const saved = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('HERMES_BROWSER_')));
  const temporary = mkdtempSync(path.join(tmpdir(), 'hermes-schema-env-'));
  const canaryState = path.join(temporary, 'canary-state');
  const canaryAudit = path.join(temporary, 'canary-audit');
  try {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('HERMES_BROWSER_')) delete process.env[key];
    }
    Object.assign(process.env, {
      HERMES_BROWSER_STATE_KEY: 'not-a-valid-key',
      HERMES_BROWSER_STATE_DIR: canaryState,
      HERMES_BROWSER_AUDIT_DIR: canaryAudit,
      HERMES_BROWSER_TOKEN: 'inherited-token-must-not-be-used',
    });
    const doc = await buildSchemaDocument();
    assert.equal(doc.tool_count, expectedTools.length);
    assert.equal(existsSync(canaryState), false);
    assert.equal(existsSync(canaryAudit), false);
  } finally {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('HERMES_BROWSER_')) delete process.env[key];
    }
    Object.assign(process.env, saved);
    rmSync(temporary, { recursive: true, force: true });
  }
});
