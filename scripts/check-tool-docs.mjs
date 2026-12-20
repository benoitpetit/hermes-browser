import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expectedTools } from './expected-tools.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = async (relativePath) => readFile(path.join(root, relativePath), 'utf8');
const json = process.argv.includes('--json');

const readme = await read('README.md');
const toolsDoc = await read('docs/tools.md');

const missingReadme = expectedTools.filter((name) => !readme.includes(`\`${name}\``));
const missingToolsDoc = expectedTools.filter((name) => !toolsDoc.includes(name));

const failures = [];
if (missingReadme.length) failures.push(`README missing: ${missingReadme.join(', ')}`);
if (missingToolsDoc.length) failures.push(`docs/tools.md missing: ${missingToolsDoc.join(', ')}`);

const result = {
  schema: 'hermes-browser-tool-docs/1',
  ok: failures.length === 0,
  tools: expectedTools.length,
  missingReadme,
  missingToolsDoc,
  failures,
};

if (json) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log('Tool documentation');
  console.log('==================');
  console.log(`Tools: ${expectedTools.length}; README missing ${missingReadme.length}, docs/tools.md missing ${missingToolsDoc.length}.`);
  for (const failure of failures) console.log(`FAIL ${failure}`);
  console.log(`Result: ${result.ok ? 'PASS' : 'FAIL'}`);
}

if (failures.length > 0) process.exitCode = 1;