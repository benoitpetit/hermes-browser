import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { expectedTools } from './expected-tools.mjs';
import { runCapabilitySuites } from './capability-suites.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const capabilityHome = mkdtempSync(path.join(tmpdir(), 'hermes-browser-capability-check-'));
process.on('exit', () => {
  try { rmSync(capabilityHome, { recursive: true, force: true }); } catch {}
});
const hardFailures = [];
const warnings = ['Automatic Chrome Web Store installation/update is not automated; unpacked load/reload is supported.'];
const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail });
  if (!ok) hardFailures.push(name);
}

const capabilityEnv = { ...process.env };
for (const key of Object.keys(capabilityEnv)) {
  if (key.startsWith('HERMES_BROWSER_') || key.startsWith('NODE_TEST_')) delete capabilityEnv[key];
}
delete capabilityEnv.HERMES_LIVE_E2E_COVERAGE_REPORT;
delete capabilityEnv.HERMES_LIVE_E2E_RUN_ID;
const tools = createBrowserTools({
  status: () => ({ connected: false, attachedTabs: [] }),
  request: async (method, params) => ({ method, params }),
}, {
  env: capabilityEnv,
  homeDirectory: capabilityHome,
  stateDir: path.join(capabilityHome, 'state'),
  auditDir: path.join(capabilityHome, 'audit'),
  audit: false,
  extensionDir: path.join(root, 'extension'),
  port: 8766,
  tokenConfigured: false,
  detectExtension: () => ({ detected: false, profiles: [], rootsScanned: 0, note: 'not checked' }),
});

let behavioral;
try {
  await tools.ready;
  check('tool registry exposes the expected tools', tools.size === expectedTools.length, `found ${tools.size}, expected ${expectedTools.length}`);
  check('tool names are exact and ordered', JSON.stringify([...tools.keys()]) === JSON.stringify(expectedTools));
  for (const name of expectedTools) {
    const tool = tools.get(name);
    check(`${name} has a schema, description, and annotations`, Boolean(tool && tool.inputSchema && tool.description && tool.annotations));
  }

  // Behavioral evidence comes only from executing real test suites. No source
  // text, live-E2E regex, or runtime coverage report is read in this process.
  behavioral = runCapabilitySuites({ root, env: capabilityEnv });
  for (const suite of behavioral.suites) {
    check(`behavioral suite: ${suite.name}`, suite.ok, suite.detail);
  }
  const approvedSkips = behavioral.totalApprovedSkips ?? 0;
  const unapprovedSkips = behavioral.totalUnapprovedSkips ?? 0;
  check(
    'behavioral suites are non-vacuous and fully green',
    behavioral.ok && behavioral.totalTests > 0
      && behavioral.totalPassed + approvedSkips === behavioral.totalTests
      && unapprovedSkips === 0,
    `${behavioral.totalPassed}/${behavioral.totalTests} tests passed${approvedSkips ? `; ${approvedSkips} ratified Windows-live skip(s)` : ''}`,
  );
} finally {
  await tools.dispose();
}

const result = {
  schema: 'hermes-browser-capability-check/2',
  mode: 'registry-and-behavioral-suites',
  ok: hardFailures.length === 0,
  tools: expectedTools.length,
  totalBehavioralTests: behavioral?.totalTests ?? 0,
  totalBehavioralPassed: behavioral?.totalPassed ?? 0,
  totalBehavioralApprovedSkips: behavioral?.totalApprovedSkips ?? 0,
  totalBehavioralUnapprovedSkips: behavioral?.totalUnapprovedSkips ?? 0,
  behavioralSuites: behavioral?.suites ?? [],
  runtimeCoverage: 'consumed-only-by-run-live-e2e-after-cleanup',
  hardFailures,
  warnings,
  checks,
};

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log('Hermes Browser capability check');
  console.log('==============================');
  console.log(`Tools: ${expectedTools.length} registered; behavioral tests: ${result.totalBehavioralPassed}/${result.totalBehavioralTests}${result.totalBehavioralApprovedSkips ? `; ratified Windows-live skips: ${result.totalBehavioralApprovedSkips}` : ''}.`);
  for (const suite of behavioral?.suites ?? []) {
    console.log(`${suite.ok ? 'PASS' : 'FAIL'} ${suite.name} — ${suite.ok ? suite.detail : `see ${suite.files.join(', ')}`}`);
    if (!suite.ok && suite.detail) console.log(suite.detail);
  }
  for (const entry of checks) {
    if (!entry.ok && !entry.name.startsWith('behavioral suite:')) console.log(`FAIL ${entry.name}${entry.detail ? ` — ${entry.detail}` : ''}`);
  }
  console.log('Runtime invocation coverage is evaluated separately by the live wrapper after cleanup.');
  console.log(`Result: ${result.ok ? 'PASS' : 'FAIL'} (${hardFailures.length} hard failure(s), ${warnings.length} warning(s)).`);
  for (const warning of warnings) console.log(`WARN ${warning}`);
}

if (hardFailures.length > 0) process.exitCode = 1;
