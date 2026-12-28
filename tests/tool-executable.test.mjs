import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { writeFile } from 'node:fs/promises';

import { toolExecFileSync, toolExecutable, toolInvocation, toolSpawnSync } from '../scripts/tool-executable.mjs';
import { registerIsolation } from './test-isolation.mjs';
import { runVerify, VERIFY_STEPS } from '../scripts/verify.mjs';
import { runLockedDependencyInstall } from '../scripts/install-release.mjs';

const windowsEnv = (root) => ({ PATH: root, SystemRoot: 'C:\\Windows', PATHEXT: '.CMD;.EXE' });

test('CI-03 Windows executable fallbacks never require a shell', () => {
  const fallback = { env: { PATH: '' } };
  assert.equal(toolExecutable('npm', 'win32', fallback), 'npm.cmd');
  assert.equal(toolExecutable('npx', 'win32', fallback), 'npx.cmd');
  assert.equal(toolExecutable('npm', 'linux', fallback), 'npm');
  assert.equal(toolExecutable('npx', 'darwin', fallback), 'npx');
  assert.equal(toolExecutable('git', 'win32', fallback), 'git.exe');
  assert.equal(toolExecutable('gh', 'win32', fallback), 'gh.exe');
  assert.equal(toolExecutable('hermes', 'win32', fallback), 'hermes.cmd');
});

test('CI-03 Windows resolution selects an explicit fake .cmd before any real tool', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-ci03-executable-path-' });
  for (const name of ['npm', 'gh', 'hermes']) await writeFile(path.join(iso.root, `${name}.cmd`), 'synthetic');
  const options = { env: { PATH: iso.root } };
  assert.equal(toolExecutable('npm', 'win32', options), path.join(iso.root, 'npm.cmd'));
  assert.equal(toolExecutable('gh', 'win32', options), path.join(iso.root, 'gh.cmd'));
  assert.equal(toolExecutable('hermes', 'win32', options), path.join(iso.root, 'hermes.cmd'));
});

test('CI-03 invocation keeps POSIX and absolute exe tools direct with shell false', () => {
  assert.deepEqual(toolInvocation('npm', ['run', 'build'], { platform: 'linux', env: {} }), {
    file: 'npm',
    args: ['run', 'build'],
    options: { shell: false },
  });
  assert.deepEqual(toolInvocation('C:\\Tools\\git.exe', ['status'], { platform: 'win32', env: windowsEnv('') }), {
    file: 'C:\\Tools\\git.exe',
    args: ['status'],
    options: { shell: false },
  });
});

test('CI-03 invocation wraps an absolute cmd tool in a deterministic command processor line', () => {
  const invocation = toolInvocation('C:\\Tools With Spaces\\hermes.cmd', ['chat', '-q', 'hello world'], {
    platform: 'win32',
    env: windowsEnv(''),
  });
  assert.equal(invocation.file, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(invocation.args, [
    '/d', '/v:off', '/s', '/c',
    '""C:\\Tools With Spaces\\hermes.cmd" "chat" "-q" "hello world""',
  ]);
  assert.deepEqual(invocation.options, { shell: false, windowsVerbatimArguments: true });
});

test('CI-03 invocation fails closed for relative Windows tools and unsafe batch metacharacters', () => {
  for (const name of ['npm.cmd', 'git.exe']) {
    assert.throws(
      () => toolInvocation(name, ['--version'], { platform: 'win32', env: windowsEnv('') }),
      /TOOL_EXECUTABLE_NOT_FOUND/,
    );
  }
  for (const argument of ['hello & whoami', '%PATH%', '" & calc', 'line\nbreak', 'caret^', 'pipe|redirection>']) {
    assert.throws(
      () => toolInvocation('C:\\Tools\\hermes.cmd', [argument], { platform: 'win32', env: windowsEnv('') }),
      /UNSAFE_WINDOWS_COMMAND_ARGUMENT/,
      argument,
    );
  }
  assert.doesNotThrow(
    () => toolInvocation('C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\hermes.cmd', ['run', 'test'], {
      platform: 'win32',
      env: windowsEnv(''),
    }),
    'Windows short-name tilde in a legitimate temp path',
  );
  assert.throws(
    () => toolInvocation('C:\\Tools & Evil\\hermes.cmd', ['--version'], { platform: 'win32', env: windowsEnv('') }),
    /UNSAFE_WINDOWS_COMMAND_ARGUMENT/,
  );
});

test('CI-03 sync wrappers execute the exact invocation seam and preserve caller options', () => {
  const spawnCalls = [];
  const spawnResult = toolSpawnSync('C:\\Tools\\hermes.cmd', ['plugins', 'validate', '.'], {
    platform: 'win32',
    env: windowsEnv(''),
    cwd: 'C:\\synthetic root',
    spawnImpl(file, args, options) {
      spawnCalls.push({ file, args, options });
      return { status: 0 };
    },
  });
  assert.equal(spawnResult.status, 0);
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].file, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(spawnCalls[0].options.cwd, 'C:\\synthetic root');
  assert.equal(spawnCalls[0].options.shell, false);
  assert.equal(spawnCalls[0].options.windowsVerbatimArguments, true);
  assert.equal(spawnCalls[0].options.env.PATH, '');

  const execCalls = [];
  toolExecFileSync('npm', ['run', 'check'], {
    platform: 'linux',
    env: { SYNTHETIC: '1' },
    execFileImpl(file, args, options) {
      execCalls.push({ file, args, options });
      return Buffer.from('ok');
    },
  });
  assert.deepEqual(execCalls, [{
    file: 'npm',
    args: ['run', 'check'],
    options: { env: { SYNTHETIC: '1' }, shell: false },
  }]);
});

test('CI-03 verify resolves its default npm through the portable command-processor seam', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-ci03-verify-executable-' });
  const npmCmd = path.join(iso.root, 'npm.cmd');
  await writeFile(npmCmd, 'synthetic');
  const env = windowsEnv(iso.root);
  const calls = [];
  const result = runVerify({
    platform: 'win32',
    env,
    runImpl: (file, args, options) => { calls.push({ file, args, options }); },
    logger: { log() {}, error() {} },
  });
  assert.equal(result, 0);
  assert.equal(calls.length, VERIFY_STEPS.length);
  for (const [index, call] of calls.entries()) {
    assert.equal(call.file, 'C:\\Windows\\System32\\cmd.exe');
    assert.deepEqual(call.args.slice(0, 4), ['/d', '/v:off', '/s', '/c']);
    const expectedLine = `""${npmCmd}" ${VERIFY_STEPS[index].args.map((argument) => `"${argument}"`).join(' ')}"`;
    assert.equal(call.args[4], expectedLine);
    assert.equal(call.options.shell, false);
    assert.equal(call.options.windowsVerbatimArguments, true);
  }
});

test('CI-03 locked dependency installation honors an injected Windows platform', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-ci03-locked-executable-' });
  const npmCmd = path.join(iso.root, 'npm.cmd');
  await writeFile(npmCmd, 'synthetic');
  const calls = [];
  const cwd = path.join(path.sep, 'tmp', 'synthetic-plugin');
  runLockedDependencyInstall(cwd, {
    platform: 'win32',
    env: windowsEnv(iso.root),
    spawn(file, args, options) {
      calls.push({ file, args, options });
      return { status: 0 };
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(calls[0].args.slice(0, 4), ['/d', '/v:off', '/s', '/c']);
  assert.equal(calls[0].args[4], `""${npmCmd}" "ci" "--omit=dev" "--ignore-scripts" "--no-audit" "--no-fund""`);
  assert.equal(calls[0].options.shell, false);
  assert.equal(calls[0].options.windowsVerbatimArguments, true);
});
