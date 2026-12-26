import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateToolDocumentation, extractReadmeToolBlock, extractToolRows } from '../scripts/tool-docs.mjs';

const expectedTools = ['browser_a', 'browser_b'];
const contracts = expectedTools.map((name) => ({
  name,
  description: `${name} description`,
  annotations: { readOnlyHint: true },
  inputSchema: { type: 'object', properties: {} },
}));
const registry = new Map(contracts.map((tool) => [tool.name, tool]));
const schema = { tool_count: 2, tools: contracts };
const readme = `# Fixture\n\nThe plugin exposes 2 MCP tools.\n\n<details>\n<summary>All 2 tool names</summary>\n- \`browser_a\`, \`browser_b\`\n</details>\n`;
const toolsDoc = `# Tools\n\nFixture exposes **2 MCP tools**.\n\n| Tool | Purpose |\n|---|---|\n| \`browser_a\` | Does A. |\n| \`browser_b\` | Does B. |\n`;

function evaluate(overrides = {}) {
  return evaluateToolDocumentation({
    expectedTools,
    registry,
    schema,
    readme,
    toolsDoc,
    ...overrides,
  });
}

test('CI-01 structured documentation accepts exact rows, README block, contracts, and links', () => {
  const result = evaluate();
  assert.equal(result.ok, true, result.failures.join('\n'));
  assert.equal(result.documentedRows, 2);
  assert.deepEqual(extractToolRows(toolsDoc).map((row) => row.name), expectedTools);
  assert.deepEqual(extractReadmeToolBlock(readme).names, expectedTools);
});

test('CI-01 documentation gate does not mistake prose mentions for tool rows', () => {
  const result = evaluate({ toolsDoc: toolsDoc.replace('| `browser_a` | Does A. |', 'browser_a is mentioned only in prose.') });
  assert.equal(result.ok, false);
  assert.deepEqual(result.missingToolsDoc, ['browser_a']);
});

test('CI-01 documentation gate rejects duplicate, unknown, and empty rows', () => {
  const result = evaluate({
    toolsDoc: `${toolsDoc}| \`browser_a\` | Duplicate. |\n| \`browser_unknown\` | Unknown. |\n| \`browser_b\` |  |\n`,
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.duplicateToolsDoc, ['browser_a', 'browser_b']);
  assert.deepEqual(result.unknownToolsDoc, ['browser_unknown']);
  assert.ok(result.emptyPurposes.includes('browser_b'));
});

test('CI-01 documentation gate rejects README omissions and count drift', () => {
  const result = evaluate({ readme: readme.replace('All 2 tool names', 'All 1 tool names').replace(', `browser_b`', '') });
  assert.equal(result.ok, false);
  assert.deepEqual(result.missingReadme, ['browser_b']);
  assert.ok(result.failures.some((failure) => /declares 1 tools instead of 2/.test(failure)));
});

test('CI-01 documentation gate compares exported contracts and link evidence', () => {
  const drifted = {
    ...schema,
    tools: schema.tools.map((tool, index) => index === 0 ? { ...tool, description: 'drifted' } : tool),
  };
  const result = evaluate({ schema: drifted, linkProblems: ['docs/tools.md: broken anchor'] });
  assert.equal(result.ok, false);
  assert.ok(result.contractMismatches.some((failure) => /browser_a: description drift/.test(failure)));
  assert.deepEqual(result.linkProblems, ['docs/tools.md: broken anchor']);
});
