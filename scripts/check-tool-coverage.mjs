import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { expectedTools, coverageSummary } from './expected-tools.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = async (relativePath) => readFile(path.join(root, relativePath), 'utf8');
const json = process.argv.includes('--json');

const broker = {
  status: () => ({ connected: false, attachedTabs: [] }),
  request: async () => ({}),
};

const tools = createBrowserTools(broker, {
  extensionId: 'fljmlgmegdhccacggimenpjgpghifmoh',
  extensionDir: path.join(root, 'extension'),
  homeDirectory: tmpdir(),
  port: 8766,
  tokenConfigured: false,
});

const missingRegistry = expectedTools.filter((name) => !tools.has(name));
const extraTools = [...tools.keys()].filter((name) => !expectedTools.includes(name));
const missingContract = expectedTools.filter((name) => {
  const tool = tools.get(name);
  return !tool || !tool.inputSchema || !tool.description || !tool.annotations;
});

const liveSource = await read('scripts/live-e2e.mjs');
const { covered, uncovered, exceptions } = coverageSummary(liveSource);

const failures = [];
if (missingRegistry.length) failures.push(`missing from registry: ${missingRegistry.join(', ')}`);
if (extraTools.length) failures.push(`not in expected registry: ${extraTools.join(', ')}`);
if (missingContract.length) failures.push(`missing contract/schema: ${missingContract.join(', ')}`);
if (uncovered.length) failures.push(`no live E2E coverage: ${uncovered.join(', ')}`);

const result = {
  schema: 'hermes-browser-tool-coverage/1',
  ok: failures.length === 0,
  tools: expectedTools.length,
  registered: tools.size,
  covered: covered.length,
  exceptions: exceptions,
  exceptionCount: exceptions.length,
  uncovered,
  missingRegistry,
  missingContract,
  extraTools,
  failures,
};

if (json) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log('Tool coverage');
  console.log('============');
  console.log(`Tools: ${expectedTools.length} expected, ${tools.size} registered, ${covered.length} live-covered, ${exceptions.length} explicit OS GUI exception(s).`);
  for (const failure of failures) console.log(`FAIL ${failure}`);
  console.log(`Result: ${result.ok ? 'PASS' : 'FAIL'}`);
}

if (failures.length > 0) process.exitCode = 1;