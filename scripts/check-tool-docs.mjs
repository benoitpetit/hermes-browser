import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { expectedTools } from './expected-tools.mjs';
import { validateMarkdownLinks } from './markdown-links.mjs';
import { evaluateToolDocumentation } from './tool-docs.mjs';
import { toJsonSchema } from './export-schemas.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const json = process.argv.includes('--json');
const read = async (relativePath) => readFile(path.join(root, relativePath), 'utf8');
const docsHome = mkdtempSync(path.join(tmpdir(), 'hermes-browser-tool-docs-'));
process.on('exit', () => {
  try { rmSync(docsHome, { recursive: true, force: true }); } catch {}
});
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (key.startsWith('HERMES_BROWSER_') || key.startsWith('NODE_TEST_')) delete env[key];
}
const tools = createBrowserTools({
  status: () => ({ connected: false, attachedTabs: [] }),
  request: async () => ({}),
}, {
  extensionId: 'fljmlgmegdhccacggimenpjgpghifmoh',
  extensionDir: path.join(root, 'extension'),
  homeDirectory: docsHome,
  env,
  stateDir: path.join(docsHome, 'state'),
  auditDir: path.join(docsHome, 'audit'),
  audit: false,
  port: 8766,
  tokenConfigured: false,
});

let result;
try {
  await tools.ready;
  const [readme, toolsDoc, schemaText, linkProblems] = await Promise.all([
    read('README.md'),
    read('docs/tools.md'),
    read('docs/schemas/tools.schema.json'),
    validateMarkdownLinks(root, ['README.md', 'docs/tools.md']),
  ]);
  const contractRegistry = new Map([...tools].map(([name, tool]) => [name, {
    ...tool,
    inputSchema: toJsonSchema(tool.inputSchema),
  }]));
  result = evaluateToolDocumentation({
    expectedTools,
    registry: contractRegistry,
    schema: JSON.parse(schemaText),
    readme,
    toolsDoc,
    linkProblems,
  });
} finally {
  await tools.dispose();
}

if (json) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log('Tool documentation, registry, schema, and links');
  console.log('==============================================');
  console.log(`Tools: ${result.tools}; structured rows ${result.documentedRows}; README missing ${result.missingReadme.length}, docs/tools.md missing ${result.missingToolsDoc.length}.`);
  for (const failure of result.failures) console.log(`FAIL ${failure}`);
  console.log(`Result: ${result.ok ? 'PASS' : 'FAIL'}`);
}

if (!result.ok) process.exitCode = 1;
