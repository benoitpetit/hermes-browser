import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { buildSchemaDocument } from '../scripts/export-schemas.mjs';
import { redactUrl } from '../extension/helpers.mjs';

test('performance budgets: registry build, redaction and schema export', () => {
  const fake = { agentTabIds: new Set(), status: () => ({ connected: false, attachedTabs: [] }), request: async () => ({}) };
  createBrowserTools(fake);
  let start = performance.now();
  for (let i = 0; i < 5; i += 1) createBrowserTools(fake);
  const registryMs = (performance.now() - start) / 5;
  start = performance.now();
  for (let i = 0; i < 20000; i += 1) redactUrl('https://example.com/path?token=abc&x=1');
  const redactMs = performance.now() - start;
  start = performance.now();
  const doc = buildSchemaDocument();
  const schemaMs = performance.now() - start;
  assert.ok(doc.tool_count > 0 && doc.tools.length === doc.tool_count);
  assert.ok(registryMs < 500, `registry build took ${registryMs.toFixed(1)}ms (budget 500ms)`);
  assert.ok(redactMs < 2000, `20k redactions took ${redactMs.toFixed(1)}ms (budget 2000ms)`);
  assert.ok(schemaMs < 1500, `schema export took ${schemaMs.toFixed(1)}ms (budget 1500ms)`);
});
