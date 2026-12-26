import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { linkDirectory, writeFakeExecutable } from './fake-bin.mjs';
import { registerIsolation } from './test-isolation.mjs';
import { SEC13_VERSION } from './sec13-synthetic.mjs';
import * as syncModule from '../scripts/sync-installed-plugin.mjs';

const { assertSyncInstallerRoots, validateSyncRootPaths } = syncModule;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourcePath = path.join(root, 'scripts/sync-installed-plugin.mjs');

test('SEC-13 sync lexical roots are disjoint and retain the intended plugin identity', (t) => {
  const iso = registerIsolation(t, { prefix: 'sec13-sync-lexical-' });
  const repoRoot = path.join(iso.root, 'repo');
  const pluginRoot = path.join(iso.homeDirectory, '.hermes/plugins/hermes-browser');
  const backupDir = path.join(iso.root, 'backups');
  const base = { repoRoot, pluginRoot, backupDir, homeDir: iso.homeDirectory };
  assert.doesNotThrow(() => validateSyncRootPaths(base));
  assert.throws(() => validateSyncRootPaths({ ...base, pluginRoot: repoRoot }), /disjoint|deletion root/);
  assert.throws(() => validateSyncRootPaths({ ...base, backupDir: path.join(pluginRoot, 'backups') }), /disjoint/);
  assert.throws(() => validateSyncRootPaths({ ...base, pluginRoot: iso.homeDirectory }), /intended|deletion root/);
});

test('SEC-13 sync rejects package-identity and backup-root mismatches before syncing', async (t) => {
  const iso = registerIsolation(t, { prefix: 'sec13-sync-identity-' });
  const repoRoot = path.join(iso.root, 'repo');
  const pluginRoot = path.join(iso.homeDirectory, '.hermes/plugins/hermes-browser');
  const backupDir = path.join(iso.root, 'backups');
  await mkdir(pluginRoot, { recursive: true });
  await writeFile(path.join(pluginRoot, 'package.json'), '{"name":"different-plugin","version":"0.2.15"}\n');
  await assert.rejects(
    assertSyncInstallerRoots({ repoRoot, pluginRoot, backupDir, homeDir: iso.homeDirectory }),
    /package identity/,
  );

  await writeFile(path.join(pluginRoot, 'package.json'), '{"name":"hermes-browser","version":"0.2.15"}\n');
  const actualBackup = path.join(iso.root, 'actual-backups');
  await mkdir(actualBackup);
  await linkDirectory(actualBackup, backupDir);
  await assert.rejects(
    assertSyncInstallerRoots({ repoRoot, pluginRoot, backupDir, homeDir: iso.homeDirectory }),
    /backup root|symlink/,
  );
});

test('SEC-13 sync rejects a symlink deletion root before verification or process discovery', async (t) => {
  const iso = registerIsolation(t, { prefix: 'sec13-sync-root-' });
  const repo = path.join(iso.root, 'repo');
  await mkdir(path.join(repo, 'scripts'), { recursive: true });
  await cp(sourcePath, path.join(repo, 'scripts/sync-installed-plugin.mjs'));
  await cp(path.join(root, 'scripts/expected-tools.mjs'), path.join(repo, 'scripts/expected-tools.mjs'));
  await cp(path.join(root, 'scripts/path-identity.mjs'), path.join(repo, 'scripts/path-identity.mjs'));
  await cp(path.join(root, 'scripts/tool-executable.mjs'), path.join(repo, 'scripts/tool-executable.mjs'));
  await writeFile(path.join(repo, 'package.json'), `${JSON.stringify({ name: 'hermes-browser', version: SEC13_VERSION })}\n`);
  await linkDirectory(path.join(root, 'node_modules'), path.join(repo, 'node_modules'));

  const actualPlugin = path.join(iso.root, 'actual-plugin');
  await mkdir(path.join(actualPlugin, 'server'), { recursive: true });
  await writeFile(path.join(actualPlugin, 'package.json'), `${JSON.stringify({ name: 'hermes-browser', version: SEC13_VERSION })}\n`);
  await writeFile(path.join(actualPlugin, 'server/standalone.cjs'), '// synthetic\n');
  const linkedPlugin = path.join(iso.homeDirectory, '.hermes/plugins/hermes-browser');
  await mkdir(path.dirname(linkedPlugin), { recursive: true });
  await linkDirectory(actualPlugin, linkedPlugin);

  const bin = path.join(iso.root, 'bin');
  await mkdir(bin, { recursive: true });
  const processLog = path.join(iso.root, 'process.log');
  for (const name of ['pgrep', 'ps', 'hermes']) {
    await writeFakeExecutable(bin, name, `
require('node:fs').appendFileSync(process.env.SEC13_PROCESS_LOG, '${name}\\n');
process.exit(1);
`);
  }
  const wrapper = path.join(iso.root, 'wrapper.mjs');
  const modulePath = path.join(repo, 'scripts/sync-installed-plugin.mjs');
  await writeFile(wrapper, `
    globalThis.fetch = async () => { throw new Error('synthetic network disabled'); };
    const args = process.argv.slice(2);
    process.argv = [process.execPath, process.env.SEC13_WRAPPER, ...args];
    try {
      const module = await import(process.env.SEC13_MODULE);
      if (typeof module.main === 'function') {
        const code = await module.main();
        if (code) process.exitCode = code;
      }
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  `);
  const result = spawnSync(process.execPath, [wrapper,
    '--plugin-root', linkedPlugin,
    '--backup-dir', path.join(iso.root, 'backups'),
    '--verify-only',
  ], {
    cwd: repo,
    env: iso.spawnEnv({
      PATH: bin,
      SEC13_PROCESS_LOG: processLog,
      SEC13_WRAPPER: wrapper,
      SEC13_MODULE: pathToFileURL(modulePath).href,
    }),
    encoding: 'utf8',
    timeout: 20000,
  });
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  assert.equal(result.status ?? 1, 1, output);
  assert.match(output, /plugin root|deletion root|symlink/i);
  assert.equal(existsSync(processLog), false, `process discovery ran before root validation: ${existsSync(processLog) ? await readFile(processLog, 'utf8') : ''}`);
  assert.equal(await readFile(path.join(actualPlugin, 'server/standalone.cjs'), 'utf8'), '// synthetic\n');
});

test('SEC-13 sync projects only ok, connected, and extension.version from healthz', () => {
  assert.equal(typeof syncModule.selectSyncHealth, 'function');
  const canary = 'cd'.repeat(32);
  const projected = syncModule.selectSyncHealth({
    ok: true,
    connected: true,
    extension: { version: SEC13_VERSION, name: canary },
    lastSeenAt: 12345,
    disconnectReason: canary,
    counters: { messages: 99 },
    token: canary,
  });
  assert.deepEqual(projected, {
    ok: true,
    connected: true,
    extension: { version: SEC13_VERSION },
  });
  assert.equal(JSON.stringify(projected).includes(canary), false);
});

test('SEC-13 sync yolo is absent by default and requires the explicit administrative gate', () => {
  assert.equal(typeof syncModule.verificationChatArgs, 'function');
  const normal = syncModule.verificationChatArgs();
  assert.equal(normal.includes('--yolo'), false);
  assert.equal(syncModule.verificationChatArgs({ allowYolo: 'true' }).includes('--yolo'), false);
  assert.equal(normal.at(-1), '3');
  const gated = syncModule.verificationChatArgs({ allowYolo: true });
  assert.equal(gated.includes('--yolo'), true);
  assert.equal(gated.at(-1), '3');
});

test('CI-03 sync parses POSIX ps start times without GNU date', () => {
  const expected = new Date(2025, 0, 2, 3, 4, 5).getTime();
  assert.equal(syncModule.parsePosixStartMs('Thu Jan  2 03:04:05 2025'), expected);
  assert.equal(syncModule.parsePosixStartMs('Jan  2 03:04:05 2025'), expected);
  assert.equal(syncModule.parsePosixStartMs('not a timestamp'), 0);
  assert.equal(syncModule.parsePosixStartMs('Feb  30 03:04:05 2025'), 0);
});

test('CI-03 sync Windows process discovery fails closed instead of silently missing pgrep', () => {
  assert.throws(
    () => syncModule.assertSyncProcessDiscoverySupported('win32'),
    (error) => error?.code === 'SYNC_PROCESS_DISCOVERY_UNSUPPORTED' && /Windows/.test(error.message),
  );
  assert.doesNotThrow(() => syncModule.assertSyncProcessDiscoverySupported('linux'));
  assert.doesNotThrow(() => syncModule.assertSyncProcessDiscoverySupported('darwin'));
});

test('CI-03 sync tree rejects links and special entries instead of silently skipping them', async (t) => {
  const iso = registerIsolation(t, { prefix: 'ci03-sync-tree-' });
  const tree = path.join(iso.root, 'tree');
  const actual = path.join(iso.root, 'actual');
  await mkdir(tree, { recursive: true });
  await mkdir(actual, { recursive: true });
  await writeFile(path.join(tree, 'regular.txt'), 'synthetic\n');
  assert.deepEqual(await syncModule.walkFiles(tree), ['regular.txt']);
  await linkDirectory(actual, path.join(tree, 'linked'));
  await assert.rejects(syncModule.walkFiles(tree), /non-regular|symbolic link|special file/i);
});
