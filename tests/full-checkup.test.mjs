import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ISOLATED_BRIDGE_PORT, buildDefaultAgentPrompt, renderIsolatedHermesConfig } from '../scripts/full-checkup-lib.mjs';
import { selectFullCheckupChromeMode, spawnHermes, spawnHermesSync } from '../scripts/full-checkup.mjs';
import { registerIsolation } from './test-isolation.mjs';

test('full checkup config isolates discovery on an OS-assigned port without touching 8766', () => {
  const config = 'mcp_servers:\n  hermes-browser:\n    env:\n      HERMES_BROWSER_PORT: \'8766\'\n    enabled: true\n';
  assert.equal(ISOLATED_BRIDGE_PORT, 0);
  const isolated = renderIsolatedHermesConfig(config);
  assert.match(isolated, /HERMES_BROWSER_PORT: '0'/);
  assert.doesNotMatch(isolated, /HERMES_BROWSER_PORT: '8766'/);
  assert.throws(() => renderIsolatedHermesConfig('mcp_servers: {}\n'), /HERMES_BROWSER_PORT/);
  assert.throws(() => renderIsolatedHermesConfig(config, -1), /between 0 and 65535/);
  assert.throws(() => renderIsolatedHermesConfig(config, 65536), /between 0 and 65535/);
});

test('default agent prompt asks for the exact page title without leaking it', () => {
  const prompt = buildDefaultAgentPrompt({ url: 'http://127.0.0.1:43123/full-checkup' });
  assert.match(prompt, /browser_tabs_open/);
  assert.match(prompt, /browser_tabs_close/);
  assert.match(prompt, /close only the newly opened tab/i);
  assert.match(prompt, /http:\/\/127\.0\.0\.1:43123\/full-checkup/);
  assert.match(prompt, /exact page title/i);
  assert.match(prompt, /without translation/i);
  assert.doesNotMatch(prompt, /Hermes Browser Full Checkup/);
});

test('full checkup selects active mode before any temporary Chrome fallback', () => {
  assert.equal(selectFullCheckupChromeMode({ connected: true }, true), 'active', 'an active extension must never be replaced by a temporary browser');
  assert.equal(selectFullCheckupChromeMode({ connected: true }, false), 'active');
  assert.equal(selectFullCheckupChromeMode({ connected: false }, true), 'temp');
  assert.equal(selectFullCheckupChromeMode({ connected: false }, false), 'blocked');
});

test('CI-03 full checkup resolves hermes at the actual sync and async spawn seams', async (t) => {
  const iso = registerIsolation(t, { prefix: 'ci03-full-checkup-executable-' });
  await writeFile(path.join(iso.root, 'hermes.cmd'), 'synthetic');
  const env = { PATH: iso.root };
  const hermesCmd = path.join(iso.root, 'hermes.cmd');
  const syncCalls = [];
  const syncResult = spawnHermesSync(['plugins', 'validate', '.', '--json'], {
    platform: 'win32',
    env,
    cwd: '/synthetic/checkup',
    encoding: 'utf8',
    spawnSyncImpl: (file, args, options) => {
      syncCalls.push({ file, args, options });
      return { status: 0 };
    },
  });
  assert.equal(syncResult.status, 0);
  assert.deepEqual(syncCalls, [{
    file: 'cmd.exe',
    args: ['/d', '/v:off', '/s', '/c', `""${hermesCmd}" "plugins" "validate" "." "--json""`],
    options: {
      cwd: '/synthetic/checkup', encoding: 'utf8', env,
      shell: false, windowsVerbatimArguments: true,
    },
  }]);

  const asyncCalls = [];
  const sentinel = { synthetic: true };
  const child = spawnHermes(['chat', '-q', 'synthetic'], {
    platform: 'win32',
    env,
    cwd: '/synthetic/checkup',
    stdio: ['ignore', 'pipe', 'pipe'],
    spawnImpl: (file, args, options) => {
      asyncCalls.push({ file, args, options });
      return sentinel;
    },
  });
  assert.equal(child, sentinel);
  assert.deepEqual(asyncCalls, [{
    file: 'cmd.exe',
    args: ['/d', '/v:off', '/s', '/c', `""${hermesCmd}" "chat" "-q" "synthetic""`],
    options: {
      cwd: '/synthetic/checkup', stdio: ['ignore', 'pipe', 'pipe'], env,
      shell: false, windowsVerbatimArguments: true,
    },
  }]);
});
