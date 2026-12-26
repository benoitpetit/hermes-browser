import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { runSetupWizard } from '../src/setup-wizard.mjs';
import { registerIsolation } from './test-isolation.mjs';

const CANARY = 'ab'.repeat(32);

function harness(t, overrides = {}) {
  const iso = registerIsolation(t, { prefix: 'sec13-wizard-' });
  const logs = [];
  const copied = [];
  const prompts = [];
  const answers = [...(overrides.answers ?? [])];
  const options = {
    pluginRoot: iso.root,
    extensionDir: path.join(iso.root, 'extension'),
    env: iso.spawnEnv({ HERMES_BROWSER_TOKEN: CANARY }),
    homeDirectory: iso.homeDirectory,
    detectBrowser: () => ({ installed: true, name: 'Google Chrome', executable: '/usr/bin/google-chrome' }),
    detectExtension: () => ({
      detected: true,
      profiles: [{ profile: 'synthetic-profile', path: iso.root }],
      rootsScanned: 1,
    }),
    bridgeCheck: async () => true,
    loadToken: async () => CANARY,
    openUrl: async () => true,
    openOptions: false,
    copyText: async ({ text }) => { copied.push(text); return true; },
    ask: async (question) => {
      prompts.push(question);
      if (!answers.length) return '';
      return answers.shift();
    },
    log: (line) => logs.push(String(line)),
    ...overrides.options,
  };
  delete options.answers;
  return { iso, options, logs, copied, prompts };
}

const assertCanaryAbsent = (values, canary = CANARY) => {
  assert.equal(values.join('\n').includes(canary), false, values.join('\n'));
};

test('SEC-13 wizard defaults to no token clipboard copy, no token log, and no retained result token', async (t) => {
  const h = harness(t);
  const result = await runSetupWizard(h.options);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(h.copied, []);
  assertCanaryAbsent(h.logs);
  assert.equal(result.token, null);
  assert.equal(h.prompts.filter((question) => /copy.*clipboard/i.test(question)).length, 1);
  assert.match(h.logs.join('\n'), /--show-token/);
});

test('SEC-13 wizard copies only after an explicit default-no user gesture and still does not log the token', async (t) => {
  const h = harness(t, { answers: ['yes'] });
  const result = await runSetupWizard(h.options);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(h.copied, [CANARY]);
  assert.equal(h.prompts.filter((question) => /copy.*clipboard/i.test(question)).length, 1);
  assertCanaryAbsent(h.logs);
  assert.equal(result.token, null);
  assert.match(h.logs.join('\n'), /clear the clipboard/i);
});

test('SEC-13 explicit administrative copyToken opts in without a prompt', async (t) => {
  const h = harness(t, { options: { copyToken: true } });
  const result = await runSetupWizard(h.options);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(h.copied, [CANARY]);
  assert.equal(h.prompts.length, 0);
  assertCanaryAbsent(h.logs);
  assert.equal(result.token, null);
});

test('SEC-13 non-boolean copyToken cannot bypass the default-no prompt', async (t) => {
  const h = harness(t, { options: { copyToken: 'true' } });
  const result = await runSetupWizard(h.options);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(h.copied, []);
  assert.equal(h.prompts.filter((question) => /copy.*clipboard/i.test(question)).length, 1);
  assertCanaryAbsent(h.logs);
  assert.equal(result.token, null);
});

test('SEC-13 explicit showToken remains usable but is not retained in the wizard result', async (t) => {
  const h = harness(t, { options: { showToken: true, copyText: null } });
  const result = await runSetupWizard(h.options);
  assert.equal(result.exitCode, 0);
  assert.ok(h.logs.includes(CANARY), 'explicit showToken must remain visible');
  assert.equal(result.token, null);
  assert.deepEqual(h.copied, []);
});

test('SEC-13 wizard errors redact and clear transient token material', async (t) => {
  const h = harness(t, {
    options: {
      openOptions: true,
      openUrl: async () => { throw new Error(`synthetic open failure ${CANARY}`); },
    },
  });
  await assert.rejects(
    runSetupWizard(h.options),
    (error) => {
      assert.equal(error.message.includes(CANARY), false, error.message);
      assert.match(error.message, /cleared/i);
      return true;
    },
  );
  assertCanaryAbsent(h.logs);
  assert.deepEqual(h.copied, []);
});

test('SEC-13 an error after approved clipboard copy makes a best-effort blanking pass', async (t) => {
  const h = harness(t, {
    answers: ['yes'],
    options: {
      openOptions: true,
      openUrl: async () => { throw new Error(`synthetic post-copy failure ${CANARY}`); },
    },
  });
  await assert.rejects(
    runSetupWizard(h.options),
    (error) => {
      assert.equal(error.message.includes(CANARY), false, error.message);
      assert.match(error.message, /clipboard was cleared/i);
      return true;
    },
  );
  assert.deepEqual(h.copied, [CANARY, ' ']);
  assertCanaryAbsent(h.logs);
});

test('SEC-13 extension folder path is not copied automatically during onboarding', async (t) => {
  const h = harness(t, { answers: ['y', '', ''] });
  let calls = 0;
  h.options.detectExtension = () => ({
    detected: ++calls > 1,
    profiles: calls > 1 ? [{ profile: 'synthetic-profile', path: h.iso.root }] : [],
    rootsScanned: 1,
  });
  const result = await runSetupWizard(h.options);
  assert.equal(result.exitCode, 0);
  assert.equal(h.copied.includes(h.options.extensionDir), false);
  assert.equal(h.copied.includes(CANARY), false);
  assertCanaryAbsent(h.logs);
  assert.equal(result.token, null);
});
