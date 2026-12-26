import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  evaluateChromeSandboxPage,
  evaluateLinuxSandboxProcesses,
  proveChromeSandbox,
  proveChromeSandboxWithRetry,
  readLinuxProcessTree,
} from '../scripts/chrome-sandbox.mjs';
import { registerIsolation } from './test-isolation.mjs';

const status = (seccomp, noNewPrivs) => `Name:\tchromium\nSeccomp:\t${seccomp}\nNoNewPrivs:\t${noNewPrivs}\n`;
const processFixture = (pid, type, seccomp, noNewPrivs) => ({
  pid,
  args: ['/synthetic/chromium', ...(type ? [`--type=${type}`] : [])],
  status: status(seccomp, noNewPrivs),
});

test('CI-03 Linux proof accepts the measured renderer/zygote sandbox states', () => {
  const report = evaluateLinuxSandboxProcesses([
    processFixture(100, null, 0, 0),
    processFixture(101, 'zygote', 0, 1),
    processFixture(102, 'zygote', 2, 1),
    processFixture(103, 'renderer', 2, 1),
    processFixture(104, 'gpu-process', 2, 1),
  ]);
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.method, 'linux-proc');
  assert.deepEqual(report.renderers.map((entry) => entry.pid), [103]);
  assert.deepEqual(report.zygotes.map((entry) => entry.pid), [101, 102]);
  assert.deepEqual(report.failures, []);
});

test('CI-03 Linux proof requires at least one renderer and one zygote', () => {
  for (const processes of [
    [processFixture(101, 'zygote', 0, 1)],
    [processFixture(103, 'renderer', 2, 1)],
    [],
  ]) {
    const report = evaluateLinuxSandboxProcesses(processes);
    assert.equal(report.ok, false);
    assert.ok(report.failures.length > 0);
  }
});

test('CI-03 Linux proof fails closed when any renderer is not seccomp-BPF sandboxed', () => {
  for (const [seccomp, noNewPrivs] of [[0, 1], [2, 0], [0, 0], [1, 1]]) {
    const report = evaluateLinuxSandboxProcesses([
      processFixture(101, 'zygote', 0, 1),
      processFixture(103, 'renderer', 2, 1),
      processFixture(104, 'renderer', seccomp, noNewPrivs),
    ]);
    assert.equal(report.ok, false, `renderer Seccomp=${seccomp} NoNewPrivs=${noNewPrivs}`);
    assert.match(report.failures.join('\n'), /renderer.*104|104.*renderer/i);
  }
});

test('CI-03 Linux proof rejects a zygote without NoNewPrivs and malformed status', () => {
  const noNewPrivs = evaluateLinuxSandboxProcesses([
    processFixture(101, 'zygote', 0, 0),
    processFixture(103, 'renderer', 2, 1),
  ]);
  assert.equal(noNewPrivs.ok, false);
  assert.match(noNewPrivs.failures.join('\n'), /zygote.*101|101.*zygote/i);

  const malformed = evaluateLinuxSandboxProcesses([
    processFixture(101, 'zygote', 0, 1),
    { pid: 103, args: ['/synthetic/chromium', '--type=renderer'], status: 'Seccomp:\t2\nSeccomp:\t0\nNoNewPrivs:\t1\n' },
  ]);
  assert.equal(malformed.ok, false);
  assert.match(malformed.failures.join('\n'), /duplicate|malformed|renderer/i);
});

test('CI-03 process classification uses exact CDP process-type arguments', () => {
  const report = evaluateLinuxSandboxProcesses([
    processFixture(101, 'zygote', 0, 1),
    processFixture(103, 'renderer', 2, 1),
    { pid: 105, args: ['/synthetic/chromium', '--type=renderer-evil'], status: status(0, 0) },
    { pid: 106, args: ['/synthetic/chromium', '--helper=--type=renderer'], status: status(0, 0) },
    { pid: 107, args: ['/synthetic/chromium', '--unrelated', '--type=renderer'], status: status(0, 0) },
  ]);
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.deepEqual(report.renderers.map((entry) => entry.pid), [103]);
});

test('CI-03 chrome sandbox page accepts only an explicit adequate attestation', () => {
  const adequate = evaluateChromeSandboxPage('Sandbox Status\nSeccomp-BPF sandbox\tYes\n\nYou are adequately sandboxed.\n');
  assert.equal(adequate.ok, true, JSON.stringify(adequate));
  assert.equal(adequate.method, 'chrome-sandbox-page');
  for (const text of [
    '',
    'Sandbox Status\nSeccomp-BPF sandbox\tNo\n',
    'You are not adequately sandboxed.',
    'You are adequately sandboxed. But the renderer is not sandboxed.',
    'unexpected diagnostic page',
  ]) {
    assert.equal(evaluateChromeSandboxPage(text).ok, false, text);
  }
});

test('CI-03 Linux process reader walks a bounded synthetic proc tree', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-ci03-proc-tree-' });
  const fixture = async (pid, children, type, seccomp, noNewPrivs) => {
    const directory = path.join(iso.root, String(pid));
    await mkdir(path.join(directory, 'task', String(pid)), { recursive: true });
    await writeFile(path.join(directory, 'task', String(pid), 'children'), children.join(' '));
    await writeFile(path.join(directory, 'cmdline'), Buffer.from(['/synthetic/chromium', ...(type ? [`--type=${type}`] : [])].join('\0') + '\0'));
    await writeFile(path.join(directory, 'status'), status(seccomp, noNewPrivs));
  };
  await fixture(100, [101, 102], null, 0, 0);
  await fixture(101, [], 'zygote', 0, 1);
  await fixture(102, [103], null, 0, 0);
  await fixture(103, [], 'renderer', 2, 1);

  const processes = await readLinuxProcessTree({ rootPid: 100, procRoot: iso.root });
  assert.deepEqual(processes.map((entry) => entry.pid), [100, 101, 102, 103]);
  const report = evaluateLinuxSandboxProcesses(processes);
  assert.equal(report.ok, true, JSON.stringify(report));
  await assert.rejects(
    readLinuxProcessTree({ rootPid: 100, procRoot: iso.root, maxProcesses: 3 }),
    /bound|256|maximum|too many/i,
  );
});

test('CI-03 proof dispatch fails closed on inactive Linux and ambiguous non-Linux evidence', async () => {
  await assert.rejects(
    proveChromeSandbox({
      platform: 'linux',
      processTreeImpl: async () => [processFixture(101, 'zygote', 0, 1), processFixture(103, 'renderer', 0, 1)],
    }),
    (error) => {
      assert.equal(error.code, 'CHROME_SANDBOX_PROOF_FAILED');
      assert.match(error.message, /sandbox|renderer/i);
      return true;
    },
  );
  await assert.rejects(
    proveChromeSandbox({ platform: 'darwin', sandboxPageImpl: async () => 'unexpected' }),
    /sandbox|attestation|adequate/i,
  );
  await assert.rejects(proveChromeSandbox({ platform: 'win32' }), /sandbox|proof|attestation/i);
  await assert.rejects(proveChromeSandbox({ platform: 'plan9' }), /supported|platform|sandbox/i);
});

test('CI-03 proof dispatch returns method-specific evidence on success', async () => {
  const linux = await proveChromeSandbox({
    platform: 'linux',
    processTreeImpl: async () => [processFixture(101, 'zygote', 0, 1), processFixture(103, 'renderer', 2, 1)],
  });
  assert.equal(linux.ok, true);
  assert.equal(linux.method, 'linux-proc');
  const darwin = await proveChromeSandbox({
    platform: 'darwin',
    sandboxPageImpl: async () => 'You are adequately sandboxed.',
  });
  assert.equal(darwin.ok, true);
  assert.equal(darwin.method, 'chrome-sandbox-page');
});

test('CI-03 space-exposed proc cmdline recognizes only the first process-type switch', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-ci03-space-proc-' });
  const procRoot = path.join(iso.root, 'proc');
  const fixture = async (pid, children, cmdline, seccomp, noNewPrivs) => {
    const directory = path.join(procRoot, String(pid));
    await mkdir(path.join(directory, 'task', String(pid)), { recursive: true });
    await writeFile(path.join(directory, 'task', String(pid), 'children'), children.join(' '));
    await writeFile(path.join(directory, 'cmdline'), cmdline);
    await writeFile(path.join(directory, 'status'), status(seccomp, noNewPrivs));
  };
  await fixture(100, [101, 102], '/usr/lib/chromium/chromium --user-data-dir=/tmp/synthetic --type=renderer\0', 0, 0);
  await fixture(101, [], '/usr/lib/chromium/chromium --type=zygote --no-zygote-sandbox\0', 0, 1);
  await fixture(102, [], '/usr/lib/chromium/chromium --type=renderer --extension-process\0', 2, 1);

  const processes = await readLinuxProcessTree({ rootPid: 100, procRoot });
  const report = evaluateLinuxSandboxProcesses(processes);
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.deepEqual(report.renderers.map((entry) => entry.pid), [102], 'a later injected token must not reclassify the browser root');
  assert.deepEqual(report.zygotes.map((entry) => entry.pid), [101]);
});

test('CI-03 sandbox proof retry tolerates transient startup evidence only within its bound', async () => {
  let now = 0;
  let calls = 0;
  const report = await proveChromeSandboxWithRetry({
    platform: 'linux',
    timeoutMs: 1000,
    retryDelayMs: 250,
    now: () => now,
    sleepImpl: async (ms) => { now += ms; },
    processTreeImpl: async () => {
      calls += 1;
      return calls < 3
        ? []
        : [processFixture(101, 'zygote', 0, 1), processFixture(103, 'renderer', 2, 1)];
    },
  });
  assert.equal(report.ok, true);
  assert.equal(calls, 3);
  assert.equal(now, 500);
});

test('CI-03 sandbox proof retry remains fail-closed at the deadline', async () => {
  let now = 0;
  let calls = 0;
  await assert.rejects(
    proveChromeSandboxWithRetry({
      platform: 'linux',
      timeoutMs: 1000,
      retryDelayMs: 250,
      now: () => now,
      sleepImpl: async (ms) => { now += ms; },
      processTreeImpl: async () => { calls += 1; return []; },
    }),
    (error) => {
      assert.equal(error.code, 'CHROME_SANDBOX_PROOF_FAILED');
      return true;
    },
  );
  assert.equal(calls, 4);
  assert.equal(now, 1000);
  await assert.rejects(
    proveChromeSandboxWithRetry({ timeoutMs: 0, processTreeImpl: async () => { calls += 1; return []; } }),
    /timeout|positive/i,
  );
  assert.equal(calls, 4, 'invalid retry configuration must not collect evidence');
});
