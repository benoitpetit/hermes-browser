import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, stat, symlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from '../scripts/capture-rea-run.mjs';
import { registerIsolation } from './test-isolation.mjs';
import { testPosix } from './platform-boundary.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function stream() {
  let value = '';
  return {
    write(chunk) { value += String(chunk); return true; },
    read() { return value; },
  };
}

async function exists(file) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

async function fixture(t) {
  const iso = registerIsolation(t, { prefix: 'hermes-rea-run-' });
  const directory = path.join(iso.root, 'input');
  const capture = path.join(directory, 'capture');
  await mkdir(path.join(capture, 'scripts/sourcemaps'), { recursive: true });
  await mkdir(path.join(capture, 'dom'), { recursive: true });
  await writeFile(path.join(capture, 'manifest.json'), `${JSON.stringify({
    schema: 'hermes-browser-capture/1',
    caseId: 'case-run',
    createdAt: '2026-12-17T00:00:00.000Z',
    status: 'complete',
  }, null, 2)}\n`);
  await writeFile(path.join(capture, 'network.har'), `${JSON.stringify({ log: { entries: [{}, {}] } })}\n`);
  await writeFile(path.join(capture, 'console.json'), `${JSON.stringify({ rows: [{}] })}\n`);
  await writeFile(path.join(capture, 'dom/controls.json'), `${JSON.stringify({ elements: [{}] })}\n`);
  await writeFile(path.join(capture, 'scripts/manifest.json'), `${JSON.stringify({
    count: 1,
    scripts: [{ index: 0, file: 'scripts/app.js', sourceMapFile: 'scripts/sourcemaps/app.map' }],
  }, null, 2)}\n`);
  await writeFile(path.join(capture, 'scripts/app.js'), 'window.app = 1;\n');
  await writeFile(path.join(capture, 'scripts/sourcemaps/app.map'), '{"version":3,"sources":["app.js"],"sourcesContent":["window.app = 1;\\\\n"]}\n');
  const fake = path.join(iso.root, 'fake-rea.mjs');
  await writeFile(fake, `const command = process.argv[2];
process.stdout.write(command === 'analyze-javascript-application' ? '{"kind":"javascript"}\\n' : '{"kind":"network"}\\n');
`);
  const env = iso.spawnEnv({
    HERMES_BROWSER_INPUT_ROOT: directory,
    HERMES_BROWSER_OUTPUT_ROOT: directory,
  });
  return { iso, directory, capture, fake, env };
}

test('capture-rea-run dry-run plans local pinned commands without writing or using REA_CLI', async (t) => {
  const { iso, directory, capture, fake, env } = await fixture(t);
  const out = path.join(directory, 'out');
  const stdout = stream();
  const stderr = stream();
  const code = await main([capture, '--out-dir', out, '--json'], {
    env: iso.spawnEnv({
      HERMES_BROWSER_INPUT_ROOT: env.HERMES_BROWSER_INPUT_ROOT,
      HERMES_BROWSER_OUTPUT_ROOT: env.HERMES_BROWSER_OUTPUT_ROOT,
      REA_CLI: `${process.execPath} ${fake}`,
    }),
    cwd: directory,
    stdout,
    stderr,
  });
  assert.equal(code, 0, stderr.read());
  const plan = JSON.parse(stdout.read());
  assert.equal(plan.schema, 'hermes-browser-rea-run-plan/1');
  assert.equal(plan.commands.length, 2);
  assert.equal(plan.commands[0].name, 'analyze-javascript-application');
  assert.equal(plan.commands[1].name, 'inspect-web-network-capture');
  for (const command of plan.commands) {
    assert.equal(command.argv[0], process.execPath);
    assert.equal(command.argv[1], path.join(root, 'node_modules/rea-agents/scripts/rea.mjs'));
    assert.equal(command.argv.includes('npx'), false);
    assert.equal(command.argv.includes(fake), false);
  }
  assert.equal(await exists(out), false);
});

test('capture-rea-run creates index, evidence, and summary with an explicit fake REA CLI', async (t) => {
  const { directory, capture, fake, env } = await fixture(t);
  const out = path.join(directory, 'out');
  const stdout = stream();
  const stderr = stream();
  const code = await main([capture, '--out-dir', out, '--run', '--confirm', '--json'], {
    env,
    cwd: directory,
    reaCli: { command: process.execPath, args: [fake] },
    stdout,
    stderr,
  });
  assert.equal(code, 0, stderr.read());
  const summary = JSON.parse(stdout.read());
  assert.equal(summary.schema, 'hermes-browser-rea-run/1');
  assert.equal(summary.status, 'complete');
  assert.equal(summary.commands.length, 2);
  assert.ok(summary.artifacts.appEvidence.bytes > 0);
  assert.ok(summary.artifacts.networkEvidence.bytes > 0);
  assert.ok(summary.artifacts.handoffIndex.bytes > 0);
  assert.equal(JSON.parse(await readFile(path.join(out, 'summary.json'), 'utf8')).status, 'complete');
  assert.ok(await exists(path.join(out, 'index.json')));
});

testPosix('capture-rea-run rejects unlisted symlinks inside the analyzed application tree', async (t) => {
  const { iso, directory, capture, env } = await fixture(t);
  const outside = path.join(iso.root, 'outside-unlisted.js');
  await writeFile(outside, 'synthetic outside code\n');
  await symlink(outside, path.join(capture, 'scripts/unlisted.js'));
  const out = path.join(directory, 'out');
  const stdout = stream();
  const stderr = stream();
  const code = await main([capture, '--out-dir', out, '--json'], {
    env,
    cwd: directory,
    stdout,
    stderr,
  });
  assert.equal(code, 2);
  assert.match(stderr.read(), /symbolic link|symlink/i);
  assert.equal(await exists(out), false);
});

test('capture-rea-run requires explicit confirmation before creating output or executing REA', async (t) => {
  const { directory, capture, fake, env } = await fixture(t);
  const out = path.join(directory, 'out');
  const stdout = stream();
  const stderr = stream();
  const code = await main([capture, '--out-dir', out, '--run', '--json'], {
    env,
    cwd: directory,
    reaCli: { command: process.execPath, args: [fake] },
    stdout,
    stderr,
  });
  assert.equal(code, 2);
  assert.match(stderr.read(), /confirm/i);
  assert.equal(await exists(out), false);
});

test('capture-rea-run rejects unsupported Node with structured REA_NODE_UNSUPPORTED before output or execution', async (t) => {
  const { iso, directory, capture, fake, env } = await fixture(t);
  const out = path.join(directory, 'out');
  const marker = path.join(iso.root, 'unsupported-node-executed');
  await writeFile(fake, `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'executed');\n`);
  const stdout = stream();
  const stderr = stream();
  const code = await main([capture, '--out-dir', out, '--run', '--confirm', '--json'], {
    env,
    cwd: directory,
    nodeVersion: 'v20.19.0',
    reaCli: { command: process.execPath, args: [fake] },
    stdout,
    stderr,
  });
  assert.equal(code, 2, stderr.read());
  const payload = JSON.parse(stderr.read());
  assert.equal(payload.error.code, 'REA_NODE_UNSUPPORTED');
  assert.equal(payload.error.nodeVersion, 'v20.19.0');
  assert.equal(payload.error.requiredNode, '^22.23.4 || ^24.22.1 || >=26.12.1');
  assert.equal(payload.error.reaVersion, '7.2.0');
  assert.equal(await exists(out), false);
  assert.equal(await exists(marker), false);
});

test('capture-rea-run native plan remains available on unsupported Node', async (t) => {
  const { directory, capture, env } = await fixture(t);
  const out = path.join(directory, 'out');
  const stdout = stream();
  const stderr = stream();
  const code = await main([capture, '--out-dir', out, '--json'], {
    env,
    cwd: directory,
    nodeVersion: 'v20.19.0',
    stdout,
    stderr,
  });
  assert.equal(code, 0, stderr.read());
  const plan = JSON.parse(stdout.read());
  assert.equal(plan.schema, 'hermes-browser-rea-run-plan/1');
  assert.equal(plan.commands.length, 2);
  assert.equal(await exists(out), false);
});
