import test from 'node:test';
import assert from 'node:assert/strict';
import {
  lstat as fsLstat,
  mkdir,
  readFile,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import {
  appendOutputFile,
  ensurePrivateDirectory,
  writeOutputFile,
} from '../src/path-policy.mjs';
import { registerIsolation } from './test-isolation.mjs';
import { testPosix } from './platform-boundary.mjs';

const OWNER = 'DOMAIN\\alice';
const SYSTEM = 'NT AUTHORITY\\SYSTEM';

async function loadWindowsAcl() {
  return import('../src/windows-acl.mjs');
}

async function fixture(t) {
  const iso = registerIsolation(t, { prefix: 'hermes-priv04-windows-acl-' });
  const root = path.join(iso.realRoot, 'output');
  await mkdir(root);
  return { iso, root };
}

function directoryInfo(overrides = {}) {
  return {
    dev: 1,
    ino: 1,
    isDirectory: () => true,
    isFile: () => false,
    isSymbolicLink: () => false,
    ...overrides,
  };
}

function fileInfo(overrides = {}) {
  return {
    dev: 1,
    ino: 2,
    size: 0,
    isDirectory: () => false,
    isFile: () => true,
    isSymbolicLink: () => false,
    ...overrides,
  };
}

function aclOutput(target, {
  owner = OWNER,
  kind = 'directory',
  extra = '',
  inherited = false,
  includeSystem = true,
  includeOwner = true,
  inheritanceState = null,
} = {}) {
  const flags = `${inherited ? '(I)' : ''}${kind === 'directory' ? '(OI)(CI)' : ''}(F)`;
  const entries = [];
  if (includeSystem) entries.push(`${SYSTEM}:${flags}`);
  if (includeOwner) entries.push(`${owner}:${flags}`);
  if (extra) entries.push(extra);
  const lines = entries.map((entry, index) => `${index === 0 ? `${target} ` : '  '}${entry}`);
  if (inheritanceState) lines.push(`Inheritance: ${inheritanceState}`);
  lines.push('Successfully processed 1 files; Failed processing 0 files');
  return `${lines.join('\r\n')}\r\n`;
}

// Keep the fixture independent of the implementation's command grouping. A
// query has only the target argument; all other calls are modification calls.
function execFixture({ output, error = null, onCall = null } = {}) {
  const calls = [];
  const execFile = async (file, args, options) => {
    const call = { file, args: [...args], options: { ...options } };
    calls.push(call);
    if (onCall) await onCall(call);
    if (error) throw error;
    if (args.length > 1) return { stdout: '', stderr: '' };
    return {
      stdout: typeof output === 'function' ? output(args[0]) : output,
      stderr: '',
    };
  };
  return { calls, execFile };
}

function validExecFixture(kind = 'directory', options = {}) {
  return execFixture({
    ...options,
    output: (target) => aclOutput(target, { kind, ...options }),
  });
}

test('PRIV-04 Windows ACL primitive uses argv-only icacls and verifies owner plus SYSTEM', async () => {
  const { applyWindowsAcl } = await loadWindowsAcl();
  const target = 'C:\\synthetic\\private & not-a-command';
  const fixtureExec = validExecFixture('directory');
  const result = await applyWindowsAcl(target, {
    platform: 'win32',
    kind: 'directory',
    owner: OWNER,
    execFile: fixtureExec.execFile,
    execFileOptions: { shell: true, windowsVerbatimArguments: true, timeout: 0 },
    lstat: async () => directoryInfo(),
  });

  assert.equal(result.verified, true);
  assert.equal(result.inheritanceDisabled, true);
  assert.equal(result.inheritanceState, 'disabled-by-successful-icacls-command');
  assert.ok(fixtureExec.calls.length >= 2, 'modification and verification queries are required');
  for (const call of fixtureExec.calls) {
    assert.equal(call.file, 'icacls.exe');
    assert.ok(Array.isArray(call.args));
    assert.equal(call.options.shell, false);
    assert.equal(call.options.windowsHide, true);
    assert.equal(call.options.windowsVerbatimArguments, false);
    assert.equal(call.options.timeout, 10000);
  }
  assert.ok(fixtureExec.calls.some((call) => call.args.includes('/inheritancelevel:r')));
  assert.ok(fixtureExec.calls.some((call) => call.args.includes('/inheritancelevel:d')));
  assert.ok(fixtureExec.calls.some((call) => call.args.some((arg) => arg.startsWith(`${OWNER}:`))));
  assert.ok(fixtureExec.calls.some((call) => call.args.some((arg) => arg.startsWith('*S-1-5-18:'))));
  assert.ok(fixtureExec.calls.some((call) => call.args.length === 1), 'the resulting ACL is read back');
});

test('PRIV-04 Windows ACL primitive fails closed when icacls is missing', async () => {
  const { applyWindowsAcl } = await loadWindowsAcl();
  const missing = Object.assign(new Error('synthetic missing icacls'), { code: 'ENOENT' });
  const fixtureExec = execFixture({ error: missing });
  await assert.rejects(
    applyWindowsAcl('C:\\synthetic\\private', {
      platform: 'win32',
      kind: 'file',
      owner: OWNER,
      execFile: fixtureExec.execFile,
      lstat: async () => fileInfo(),
    }),
    (error) => {
      assert.match(error.message, /icacls/i);
      assert.equal(error.code, 'WINDOWS_ACL_ICACLS_MISSING');
      return true;
    },
  );
});

test('PRIV-04 Windows ACL verification rejects unexpected identities', async () => {
  const { applyWindowsAcl } = await loadWindowsAcl();
  const fixtureExec = validExecFixture('file', { extra: 'Everyone:(F)' });
  await assert.rejects(
    applyWindowsAcl('C:\\synthetic\\private.txt', {
      platform: 'win32',
      kind: 'file',
      owner: OWNER,
      execFile: fixtureExec.execFile,
      lstat: async () => fileInfo(),
    }),
    /unexpected|identity|Everyone/i,
  );
});

test('PRIV-04 Windows ACL verification rejects inherited access', async (t) => {
  if (process.platform === 'darwin') {
    t.skip('synthetic Windows ACL fixture is covered on Windows and Linux injected fixtures; macOS cannot execute icacls');
    return;
  }
  const { applyWindowsAcl } = await loadWindowsAcl();
  const fixtureExec = validExecFixture('directory', { inherited: true });
  await assert.rejects(
    applyWindowsAcl('C:\\synthetic\\private', {
      platform: 'win32',
      kind: 'directory',
      owner: OWNER,
      execFile: fixtureExec.execFile,
      lstat: async () => directoryInfo(),
    }),
    /inherit/i,
  );
});

test('PRIV-04 Windows ACL verification rejects missing SYSTEM and malformed output', async () => {
  const { applyWindowsAcl } = await loadWindowsAcl();
  for (const output of [
    (target) => aclOutput(target, { kind: 'file', includeSystem: false }),
    'this is not an icacls ACL',
  ]) {
    const fixtureExec = execFixture({ output });
    await assert.rejects(
      applyWindowsAcl('C:\\synthetic\\private.txt', {
        platform: 'win32',
        kind: 'file',
        owner: OWNER,
        execFile: fixtureExec.execFile,
        lstat: async () => fileInfo(),
      }),
      /SYSTEM|ACL|icacls|parse|identity/i,
    );
  }
});

test('PRIV-04 Windows ACL primitive refuses a symlink before executing icacls', async () => {
  const { applyWindowsAcl } = await loadWindowsAcl();
  const fixtureExec = validExecFixture('file');
  await assert.rejects(
    applyWindowsAcl('C:\\synthetic\\link', {
      platform: 'win32',
      kind: 'file',
      owner: OWNER,
      execFile: fixtureExec.execFile,
      lstat: async () => fileInfo({ isSymbolicLink: () => true, isFile: () => false }),
    }),
    /symlink|symbolic/i,
  );
  assert.equal(fixtureExec.calls.length, 0);
});

test('PRIV-04 ensurePrivateDirectory applies and verifies Windows ACLs with injected fixtures', async (t) => {
  const { root } = await fixture(t);
  const target = path.join(root, 'new-parent', 'capture');
  const fixtureExec = validExecFixture('directory');
  const result = await ensurePrivateDirectory(target, {
    roots: [root],
    platform: 'win32',
    owner: OWNER,
    execFile: fixtureExec.execFile,
    lstat: fsLstat,
    chmod: async () => { throw new Error('POSIX chmod must not be used for win32'); },
    label: 'synthetic Windows capture',
  });
  assert.equal(result.realPath, target);
  assert.equal((await stat(target)).isDirectory(), true);
  assert.ok(fixtureExec.calls.some((call) => call.args[0] === target));
  assert.ok(fixtureExec.calls.every((call) => call.options.shell === false));
});

test('PRIV-04 private create and overwrite writers apply Windows ACLs before and after writing', async (t) => {
  const { root } = await fixture(t);
  const target = path.join(root, 'export.json');
  const fixtureExec = validExecFixture('file');
  const options = {
    roots: [root],
    platform: 'win32',
    owner: OWNER,
    execFile: fixtureExec.execFile,
    lstat: fsLstat,
  };
  await writeOutputFile(target, 'first', options);
  await writeOutputFile(target, 'second', options);
  assert.equal(await readFile(target, 'utf8'), 'second');
  const targetCalls = fixtureExec.calls.filter((call) => call.args[0] === target);
  assert.ok(targetCalls.some((call) => call.args.includes('/inheritancelevel:r')));
  assert.ok(targetCalls.filter((call) => call.args.length === 1).length >= 2);
  const modifications = targetCalls.filter((call) => call.args.length > 1);
  assert.equal(modifications.length, 8, 'only the two pre-write apply sequences may mutate ACLs');
  assert.equal(modifications.filter((call) => call.args.some((arg) => arg.startsWith('/inheritancelevel:'))).length, 4);
});

test('PRIV-04 failed Windows ACL setup cleans up a newly created file', async (t) => {
  const { root } = await fixture(t);
  const target = path.join(root, 'partial.json');
  const fixtureExec = validExecFixture('file', { extra: 'Everyone:(F)' });
  await assert.rejects(writeOutputFile(target, 'sensitive', {
    roots: [root],
    platform: 'win32',
    owner: OWNER,
    execFile: fixtureExec.execFile,
    lstat: fsLstat,
  }), /unexpected|identity|Everyone/i);
  await assert.rejects(stat(target), { code: 'ENOENT' });
});

test('PRIV-04 failed Windows ACL setup cleans up only newly created directories', async (t) => {
  const { root } = await fixture(t);
  const parent = path.join(root, 'partial-parent');
  const target = path.join(parent, 'capture');
  const missing = Object.assign(new Error('synthetic missing icacls'), { code: 'ENOENT' });
  const fixtureExec = execFixture({ error: missing });
  await assert.rejects(ensurePrivateDirectory(target, {
    roots: [root],
    platform: 'win32',
    owner: OWNER,
    execFile: fixtureExec.execFile,
    lstat: fsLstat,
  }), /icacls/i);
  await assert.rejects(stat(target), { code: 'ENOENT' });
  await assert.rejects(stat(parent), { code: 'ENOENT' });
  assert.equal((await stat(root)).isDirectory(), true);
});

test('PRIV-04 Windows writer refuses injected final symlink evidence without touching its target', async (t) => {
  const { root, iso } = await fixture(t);
  const outside = path.join(iso.root, 'outside.txt');
  const target = path.join(root, 'link.json');
  await writeFile(outside, 'outside-original');
  const fixtureExec = validExecFixture('file');
  let targetInspected = false;
  await assert.rejects(writeOutputFile(target, 'attacker', {
    roots: [root, iso.root],
    platform: 'win32',
    owner: OWNER,
    execFile: fixtureExec.execFile,
    lstat: async (current) => {
      if (current !== target) return fsLstat(current);
      targetInspected = true;
      return fileInfo({ isSymbolicLink: () => true, isFile: () => false });
    },
  }), /symlink|symbolic|private|ACL/i);
  assert.equal(targetInspected, true);
  assert.equal(await readFile(outside, 'utf8'), 'outside-original');
  assert.equal(fixtureExec.calls.length, 0);
});

testPosix('PRIV-04 POSIX create and overwrite retain 0600 under restrictive umask without icacls', async (t) => {
  const { root } = await fixture(t);
  const target = path.join(root, 'posix.json');
  const previous = process.umask(0o777);
  t.after(() => process.umask(previous));
  let execCalls = 0;
  const execFile = async () => { execCalls += 1; throw new Error('must not execute'); };
  await writeOutputFile(target, 'one', { roots: [root], platform: 'linux', execFile });
  await writeOutputFile(target, 'two', { roots: [root], platform: 'linux', execFile });
  await appendOutputFile(target, 'three', { roots: [root], platform: 'linux', execFile });
  assert.equal(await readFile(target, 'utf8'), 'twothree');
  assert.equal((await stat(target)).mode & 0o777, 0o600);
  assert.equal(execCalls, 0);
});

test('PRIV-04 explicit inheritance-enabled metadata fails closed without inherited flags', async () => {
  const { applyWindowsAcl } = await loadWindowsAcl();
  const fixtureExec = validExecFixture('file', { inheritanceState: 'enabled' });
  await assert.rejects(
    applyWindowsAcl('C:\\synthetic\\private.txt', {
      platform: 'win32',
      kind: 'file',
      owner: OWNER,
      execFile: fixtureExec.execFile,
      lstat: async () => fileInfo(),
    }),
    /inherit/i,
  );
});

test('PRIV-04 administratively required identity is allowed only when it is the approved owner', async () => {
  const { applyWindowsAcl } = await loadWindowsAcl();
  const administrator = 'BUILTIN\\Administrators';
  const allowed = validExecFixture('file', { owner: administrator });
  await applyWindowsAcl('C:\\synthetic\\admin-owner.txt', {
    platform: 'win32',
    kind: 'file',
    owner: administrator,
    execFile: allowed.execFile,
    lstat: async () => fileInfo(),
  });
  await applyWindowsAcl('C:\\synthetic\\admin-sid-owner.txt', {
    platform: 'win32',
    kind: 'file',
    owner: 'S-1-5-32-544',
    execFile: allowed.execFile,
    lstat: async () => fileInfo(),
  });

  const foreign = validExecFixture('file', { extra: `${administrator}:(F)` });
  await assert.rejects(
    applyWindowsAcl('C:\\synthetic\\user-owner.txt', {
      platform: 'win32',
      kind: 'file',
      owner: OWNER,
      execFile: foreign.execFile,
      lstat: async () => fileInfo(),
    }),
    /unexpected|identity|Administrators/i,
  );
});

test('PRIV-04 failed overwrite ACL setup preserves the previous file bytes', async (t) => {
  const { root } = await fixture(t);
  const target = path.join(root, 'existing.json');
  let fail = false;
  const fixtureExec = validExecFixture('file', {
    onCall: () => {
      if (fail) throw new Error('synthetic ACL verification failure');
    },
  });
  const options = {
    roots: [root],
    platform: 'win32',
    owner: OWNER,
    execFile: fixtureExec.execFile,
    lstat: fsLstat,
  };
  await writeOutputFile(target, 'original', options);
  fail = true;
  await assert.rejects(writeOutputFile(target, 'replacement', options), /ACL|verification|private/i);
  assert.equal(await readFile(target, 'utf8'), 'original');
});

test('PRIV-04 Windows append verifies ACLs and rolls back a partial append on verification failure', async (t) => {
  const { root } = await fixture(t);
  const target = path.join(root, 'watch.jsonl');
  let queries = 0;
  const fixtureExec = validExecFixture('file', {
    onCall: (call) => {
      if (call.args.length !== 1) return;
      queries += 1;
      if (queries === 4) throw new Error('synthetic post-append ACL failure');
    },
  });
  const options = {
    roots: [root],
    platform: 'win32',
    owner: OWNER,
    execFile: fixtureExec.execFile,
    lstat: fsLstat,
  };
  await appendOutputFile(target, 'one\n', options);
  await assert.rejects(appendOutputFile(target, 'two\n', options), /ACL|verification|private/i);
  assert.equal(await readFile(target, 'utf8'), 'one\n');
});

test('PRIV-04 async inheritance evidence follows the same inode across atomic publication only', async () => {
  const { applyWindowsAcl, verifyWindowsAcl } = await loadWindowsAcl();
  const fixtureExec = validExecFixture('file');
  const options = {
    platform: 'win32',
    kind: 'file',
    owner: OWNER,
    execFile: fixtureExec.execFile,
  };
  const info = fileInfo({ dev: 41, ino: 42 });
  const applied = await applyWindowsAcl('C:\\synthetic\\temporary.txt', {
    ...options,
    lstat: async () => info,
  });
  const verified = await verifyWindowsAcl('C:\\synthetic\\published.txt', {
    ...options,
    lstat: async () => info,
    inheritanceEvidence: applied.inheritanceEvidence,
  });
  assert.equal(verified.verified, true);
  await assert.rejects(
    verifyWindowsAcl('C:\\synthetic\\replaced.txt', {
      ...options,
      lstat: async () => fileInfo({ dev: 41, ino: 43 }),
      inheritanceEvidence: applied.inheritanceEvidence,
    }),
    (error) => {
      assert.equal(error.code, 'WINDOWS_ACL_INHERITANCE_UNKNOWN');
      return true;
    },
  );
});

test('PRIV-04 sync inheritance evidence follows the same inode across atomic publication only', async () => {
  const { applyWindowsAclSync, verifyWindowsAclSync } = await loadWindowsAcl();
  const spawnSync = (file, args) => ({
    status: 0,
    stdout: args.length === 1 ? aclOutput(args[0], { kind: 'file' }) : '',
    stderr: '',
  });
  const options = {
    platform: 'win32',
    kind: 'file',
    owner: OWNER,
    spawnSync,
  };
  const info = fileInfo({ dev: 51, ino: 52 });
  const applied = applyWindowsAclSync('C:\\synthetic\\sync-temporary.txt', {
    ...options,
    lstat: () => info,
  });
  const verified = verifyWindowsAclSync('C:\\synthetic\\sync-published.txt', {
    ...options,
    lstat: () => info,
    inheritanceEvidence: applied.inheritanceEvidence,
  });
  assert.equal(verified.verified, true);
  assert.throws(
    () => verifyWindowsAclSync('C:\\synthetic\\sync-replaced.txt', {
      ...options,
      lstat: () => fileInfo({ dev: 51, ino: 53 }),
      inheritanceEvidence: applied.inheritanceEvidence,
    }),
    (error) => {
      assert.equal(error.code, 'WINDOWS_ACL_INHERITANCE_UNKNOWN');
      return true;
    },
  );
});

test('PRIV-04 sync ACL primitives share command policy and verified inheritance evidence', async () => {
  const {
    ICACLS_EXECUTABLE,
    SYSTEM_IDENTITY,
    applyWindowsAclSync,
    verifyWindowsAclSync,
  } = await loadWindowsAcl();
  assert.equal(typeof applyWindowsAclSync, 'function');
  assert.equal(typeof verifyWindowsAclSync, 'function');
  const calls = [];
  const spawnSync = (file, args, options) => {
    calls.push({ file, args: [...args], options: { ...options } });
    return {
      status: 0,
      stdout: args.length === 1 ? aclOutput(args[0], { kind: 'file' }) : '',
      stderr: '',
    };
  };
  const target = 'C:\\synthetic\\sync-acl.txt';
  const options = {
    platform: 'win32',
    kind: 'file',
    owner: OWNER,
    spawnSync,
    lstat: () => fileInfo(),
  };
  const applied = applyWindowsAclSync(target, options);
  assert.equal(applied.verified, true);
  assert.deepEqual(calls.map((call) => call.args), [
    [target, '/inheritancelevel:r'],
    [target, '/inheritancelevel:d'],
    [target, '/grant:r', `${OWNER}:F`],
    [target, '/grant:r', `${SYSTEM_IDENTITY}:F`],
    [target],
  ]);
  for (const call of calls) {
    assert.equal(call.file, ICACLS_EXECUTABLE);
    assert.equal(call.options.shell, false);
    assert.equal(call.options.windowsVerbatimArguments, false);
    assert.equal(call.options.windowsHide, true);
  }
  const verified = verifyWindowsAclSync(target, {
    ...options,
    inheritanceEvidence: applied.inheritanceEvidence,
  });
  assert.equal(verified.verified, true);
  assert.equal(verified.inheritanceDisabled, true);
});

test('PRIV-04 sync ACL primitive fails closed when icacls is missing', async () => {
  const { applyWindowsAclSync } = await loadWindowsAcl();
  const missing = Object.assign(new Error('synthetic missing icacls'), { code: 'ENOENT' });
  assert.throws(
    () => applyWindowsAclSync('C:\\synthetic\\missing-sync.txt', {
      platform: 'win32',
      kind: 'file',
      owner: OWNER,
      spawnSync: () => ({ error: missing, status: null, stdout: '', stderr: '' }),
      lstat: () => fileInfo(),
    }),
    (error) => {
      assert.equal(error.code, 'WINDOWS_ACL_ICACLS_MISSING');
      return true;
    },
  );
});

test('PRIV-04 remains explicitly open pending real Windows CI evidence', async () => {
  const { PRIV04_STATUS, WINDOWS_CI_REQUIREMENTS } = await loadWindowsAcl();
  assert.equal(PRIV04_STATUS.id, 'PRIV-04');
  assert.equal(PRIV04_STATUS.state, 'open');
  assert.match(PRIV04_STATUS.reason, /Linux|Windows|CI/i);
  assert.ok(WINDOWS_CI_REQUIREMENTS.some((requirement) => /real Windows runner/i.test(requirement)));
  assert.ok(WINDOWS_CI_REQUIREMENTS.some((requirement) => /without execFile or lstat mocks/i.test(requirement)));
});

test('PRIV-04 injectable lstat fixtures may use boolean stat flags', async () => {
  const { applyWindowsAcl } = await loadWindowsAcl();
  const fixtureExec = validExecFixture('file');
  const result = await applyWindowsAcl('C:\\synthetic\\boolean-stat.txt', {
    platform: 'win32',
    kind: 'file',
    owner: OWNER,
    execFile: fixtureExec.execFile,
    lstat: async () => ({ dev: 1, ino: 2, isSymbolicLink: false, isFile: true, isDirectory: false }),
  });
  assert.equal(result.verified, true);
});

test('PRIV-04 missing file identity fails closed even with successful command evidence', async () => {
  const { applyWindowsAcl } = await loadWindowsAcl();
  const fixtureExec = validExecFixture('file');
  await assert.rejects(applyWindowsAcl('C:\\\\synthetic\\\\identity-less.txt', {
    platform: 'win32',
    kind: 'file',
    owner: OWNER,
    execFile: fixtureExec.execFile,
    lstat: async () => ({ isSymbolicLink: false, isFile: true, isDirectory: false }),
  }), (error) => {
    assert.equal(error.code, 'WINDOWS_ACL_TARGET_CHANGED');
    return true;
  });
});

test('PRIV-04 unknown inheritance evidence fails closed while explicit disabled evidence is accepted', async () => {
  const { assertPrivateWindowsAcl } = await loadWindowsAcl();
  const target = 'C:\\synthetic\\inheritance-evidence.txt';
  const options = { target, kind: 'file', owner: OWNER };
  assert.throws(
    () => assertPrivateWindowsAcl(aclOutput(target, { kind: 'file' }), options),
    (error) => {
      assert.equal(error.code, 'WINDOWS_ACL_INHERITANCE_UNKNOWN');
      return true;
    },
  );
  const verified = assertPrivateWindowsAcl(
    aclOutput(target, { kind: 'file', inheritanceState: 'disabled' }),
    options,
  );
  assert.equal(verified.inheritanceDisabled, true);
  assert.equal(verified.inheritanceState, 'disabled');
});

test('PRIV-04 option-like ACL targets are rejected before execFile', async () => {
  const { applyWindowsAcl } = await loadWindowsAcl();
  const fixtureExec = validExecFixture('file');
  await assert.rejects(
    applyWindowsAcl('/inheritancelevel:r', {
      platform: 'win32',
      kind: 'file',
      owner: OWNER,
      execFile: fixtureExec.execFile,
      lstat: async () => fileInfo(),
    }),
    (error) => {
      assert.equal(error.code, 'WINDOWS_ACL_INVALID_TARGET');
      return true;
    },
  );
  assert.equal(fixtureExec.calls.length, 0);
});
