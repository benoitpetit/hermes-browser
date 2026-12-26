import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { toolExecutable, toolSpawnSync } from '../scripts/tool-executable.mjs';
import { linkDirectory, writeFakeExecutable } from './fake-bin.mjs';
import { registerIsolation } from './test-isolation.mjs';

test('CI-03 fake executables share Node behavior across POSIX and Windows wrappers', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-ci03-fake-bin-' });
  const log = path.join(iso.root, 'calls.jsonl');
  const fixture = await writeFakeExecutable(iso.root, 'synthetic-tool', `
const { appendFileSync } = require('node:fs');
appendFileSync(process.env.FAKE_TOOL_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
process.exit(7);
`);
  const cmd = await readFile(fixture.windows, 'utf8');
  assert.match(cmd, /\r\n/);
  assert.ok(cmd.includes(fixture.script));
  const resolved = toolExecutable('synthetic-tool', 'win32', { env: { PATH: iso.root, FAKE_TOOL_LOG: log } });
  assert.equal(resolved, fixture.windows);

  const executable = process.platform === 'win32' ? 'synthetic-tool' : fixture.posix;
  const result = toolSpawnSync(executable, ['one', 'two'], {
    env: {
      ...process.env,
      PATH: `${iso.root}${path.delimiter}${process.env.PATH ?? ''}`,
      FAKE_TOOL_LOG: log,
    },
    encoding: 'utf8',
  });
  assert.equal(result.status, 7, `${result.stdout}\n${result.stderr}`);
  assert.equal(await readFile(log, 'utf8'), '["one","two"]\n');
});

test('CI-03 dependency directory links use junctions on Windows and dir links elsewhere', async () => {
  const calls = [];
  const symlinkImpl = async (...args) => { calls.push(args); };
  await linkDirectory('/synthetic/target', '/synthetic/link', { platform: 'win32', symlinkImpl });
  await linkDirectory('/synthetic/target', '/synthetic/link', { platform: 'linux', symlinkImpl });
  assert.deepEqual(calls, [
    ['/synthetic/target', '/synthetic/link', 'junction'],
    ['/synthetic/target', '/synthetic/link', 'dir'],
  ]);
});
