import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { expectedTools, osGuiExceptionTools } from './expected-tools.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const json = process.argv.includes('--json');
const broker = {
  status: () => ({ connected: false, attachedTabs: [] }),
  request: async () => ({}),
};

const coverageHome = mkdtempSync(path.join(tmpdir(), 'hermes-browser-coverage-'));
process.on('exit', () => {
  try { rmSync(coverageHome, { recursive: true, force: true }); } catch {}
});
const coverageEnv = { ...process.env };
for (const key of Object.keys(coverageEnv)) {
  if (key.startsWith('HERMES_BROWSER_') || key.startsWith('NODE_TEST_')) delete coverageEnv[key];
}
const tools = createBrowserTools(broker, {
  extensionId: 'fljmlgmegdhccacggimenpjgpghifmoh',
  extensionDir: path.join(root, 'extension'),
  homeDirectory: coverageHome,
  env: coverageEnv,
  stateDir: path.join(coverageHome, 'state'),
  auditDir: path.join(coverageHome, 'audit'),
  audit: false,
  port: 8766,
  tokenConfigured: false,
});

let result;
try {
  await tools.ready;
  const missingRegistry = expectedTools.filter((name) => !tools.has(name));
  const extraTools = [...tools.keys()].filter((name) => !expectedTools.includes(name));
  const missingContract = expectedTools.filter((name) => {
    const tool = tools.get(name);
    return !tool || !tool.inputSchema || !tool.description || !tool.annotations;
  });
  const failures = [];
  if (missingRegistry.length) failures.push(`missing from registry: ${missingRegistry.join(', ')}`);
  if (extraTools.length) failures.push(`not in expected registry: ${extraTools.join(', ')}`);
  if (missingContract.length) failures.push(`missing contract/schema: ${missingContract.join(', ')}`);

  // Deliberately no live-source parsing and no runtime report consumption here.
  // scripts/run-live-e2e.mjs is the sole runtime-coverage consumer, after the
  // real live child exits and cleans up. This keeps npm test non-recursive and
  // prevents a stale report from making the unit gate green.
  result = {
    schema: 'hermes-browser-tool-coverage/2',
    mode: 'registry-contract-only',
    ok: failures.length === 0,
    tools: expectedTools.length,
    registered: tools.size,
    runtimeCoverage: 'consumed-only-by-run-live-e2e-after-cleanup',
    osGuiExceptionTools: [...osGuiExceptionTools],
    missingRegistry,
    missingContract,
    extraTools,
    failures,
  };
} finally {
  await tools.dispose();
}

if (json) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log('Tool registry and contract coverage');
  console.log('===================================');
  console.log(`Tools: ${expectedTools.length} expected, ${tools.size} registered.`);
  console.log('Runtime invocation coverage is evaluated only by the live wrapper after cleanup.');
  for (const failure of result.failures) console.log(`FAIL ${failure}`);
  console.log(`Result: ${result.ok ? 'PASS' : 'FAIL'}`);
}

if (!result.ok) process.exitCode = 1;
