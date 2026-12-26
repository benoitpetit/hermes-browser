import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function poisonedFixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'hermes-test-isolation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const canary = {
    state: path.join(dir, 'canary-state'),
    audit: path.join(dir, 'canary-audit'),
    output: path.join(dir, 'canary-output'),
    input: path.join(dir, 'canary-input'),
    token: path.join(dir, 'canary-token'),
  };
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('NODE_TEST_')) delete env[key];
  }
  Object.assign(env, {
    HOME: home,
    HERMES_BROWSER_STATE_DIR: canary.state,
    HERMES_BROWSER_STATE_KEY: Buffer.alloc(32, 0x42).toString('base64'),
    HERMES_BROWSER_AUDIT_DIR: canary.audit,
    HERMES_BROWSER_OUTPUT_ROOT: canary.output,
    HERMES_BROWSER_INPUT_ROOT: canary.input,
    HERMES_BROWSER_TOKEN: 'a'.repeat(64),
    HERMES_BROWSER_TOKEN_FILE: canary.token,
  });
  return { dir, env, canary };
}

function assertCanariesUntouched(canary) {
  for (const [name, target] of Object.entries(canary)) {
    assert.equal(existsSync(target), false, `test command used inherited HERMES_BROWSER_${name.toUpperCase()} path: ${target}`);
  }
}

for (const script of ['tests/standalone-bundle.test.mjs', 'tests/build-release-workers.test.mjs']) {
  test(`isolation: ${script} does not leak inherited paths into spawned bundles`, async (t) => {
    const { env, canary } = await poisonedFixture(t);
    const result = spawnSync(process.execPath, ['--test', '--test-concurrency=1', script], {
      cwd: root,
      env,
      encoding: 'utf8',
      timeout: 240000,
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assertCanariesUntouched(canary);
  });
}

for (const script of ['scripts/capability-check.mjs', 'scripts/check-tool-coverage.mjs']) {
  test(`isolation: ${script} ignores inherited Hermes paths`, async (t) => {
    const { env, canary } = await poisonedFixture(t);
    const result = spawnSync(process.execPath, [script], {
      cwd: root,
      env,
      encoding: 'utf8',
      // The expanded behavioral capability gate runs ten real suites. Keep a
      // finite bound, but do not confuse a loaded full-suite run with a product
      // failure at the old 60 s harness timeout.
      timeout: script === 'scripts/capability-check.mjs' ? 240000 : 60000,
    });
    assert.equal(result.error, undefined, `spawn failed: ${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
    assert.equal(result.signal, null, `child terminated by ${result.signal}\n${result.stdout}\n${result.stderr}`);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assertCanariesUntouched(canary);
  });
}

test('isolation: unit runner contains an unconfigured createBrowserTools call', async (t) => {
  const { dir, env, canary } = await poisonedFixture(t);
  const output = path.join(dir, 'observed.json');
  const fixture = path.join(dir, 'ambient.test.mjs');
  const moduleUrl = pathToFileURL(path.join(root, 'src/browser-tools.mjs')).href;
  const canaryPaths = Object.values(canary);
  await writeFile(fixture, `
import test from 'node:test';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createBrowserTools } from ${JSON.stringify(moduleUrl)};

test('ambient fixture', async () => {
  const broker = { status: () => ({ connected: false, attachedTabs: [] }), request: async () => ({}) };
  const tools = createBrowserTools(broker);
  try {
    await tools.get('browser_status').handler();
    const observed = {
      home: process.env.HOME,
      stateEnv: process.env.HERMES_BROWSER_STATE_DIR ?? null,
      auditEnv: process.env.HERMES_BROWSER_AUDIT_DIR ?? null,
      canaryExists: ${JSON.stringify(canaryPaths)}.some((entry) => existsSync(entry)),
      defaultStateExists: existsSync(path.join(process.env.HOME, '.hermes', 'hermes-browser', 'state', 'state.key')),
      defaultAuditExists: existsSync(path.join(process.env.HOME, '.hermes', 'hermes-browser', 'audit', 'audit.jsonl')),
    };
    writeFileSync(${JSON.stringify(output)}, JSON.stringify(observed));
  } finally {
    await tools.dispose();
  }
});
`);
  const result = spawnSync(process.execPath, ['scripts/run-unit-tests.mjs', fixture], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const observed = JSON.parse(await readFile(output, 'utf8'));
  assert.notEqual(observed.home, env.HOME, 'runner must replace the inherited HOME');
  assert.match(observed.home, /hermes-unit-test-home-/);
  assert.equal(observed.stateEnv, null);
  assert.equal(observed.auditEnv, null);
  assert.equal(observed.canaryExists, false);
  assert.equal(observed.defaultStateExists, true, 'default state must be created only below the synthetic HOME');
  assert.equal(observed.defaultAuditExists, true, 'default audit must be created only below the synthetic HOME');
  assertCanariesUntouched(canary);
});

test('isolation: unit runner strips inherited NODE_TEST variables and executes every requested file', async (t) => {
  const { dir, env } = await poisonedFixture(t);
  const output = path.join(dir, 'nested-test-env.json');
  const fixture = path.join(dir, 'nested-env.test.mjs');
  Object.assign(env, {
    NODE_TEST_CONTEXT: 'hermes-parent-context-canary',
    NODE_TEST_REPORTER: 'hermes-parent-reporter-canary',
    NODE_TEST_MODE: 'hermes-parent-mode-canary',
  });
  await writeFile(fixture, `
import test from 'node:test';
import { writeFileSync } from 'node:fs';
test('nested environment observation', () => {
  writeFileSync(${JSON.stringify(output)}, JSON.stringify({
    context: process.env.NODE_TEST_CONTEXT ?? null,
    reporter: process.env.NODE_TEST_REPORTER ?? null,
    mode: process.env.NODE_TEST_MODE ?? null,
  }));
});
`);
  const result = spawnSync(process.execPath, ['scripts/run-unit-tests.mjs', fixture], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /ℹ tests 1/);
  assert.match(result.stdout, /ℹ pass 1/);
  const observed = JSON.parse(await readFile(output, 'utf8'));
  assert.notEqual(observed.context, 'hermes-parent-context-canary');
  assert.notEqual(observed.reporter, 'hermes-parent-reporter-canary');
  assert.notEqual(observed.mode, 'hermes-parent-mode-canary');
});
