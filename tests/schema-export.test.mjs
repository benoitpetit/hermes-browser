import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildSchemaDocument, schemaDocumentText, SCHEMA_PATH, CONTRACT_VERSION } from '../scripts/export-schemas.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';

test('exported tool JSON Schema is in sync and follows the tool contract', () => {
  const doc = buildSchemaDocument();
  assert.equal(doc.contract, CONTRACT_VERSION);
  assert.equal(doc.tool_count, expectedTools.length);
  assert.deepEqual(doc.tools.map((tool) => tool.name), expectedTools);
  assert.ok(doc.tools.every((tool) => tool.inputSchema && tool.inputSchema.type === 'object'));
  const bounds = doc.tools.find((tool) => tool.name === 'browser_windows_set_bounds');
  assert.ok(bounds.inputSchema.properties.window_id);
  assert.ok(bounds.inputSchema.properties.state);
  assert.equal(readFileSync(SCHEMA_PATH, 'utf8'), schemaDocumentText());
});
