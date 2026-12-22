import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDefaultAgentPrompt, renderIsolatedHermesConfig } from '../scripts/full-checkup-lib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('full checkup config isolates the bridge port without touching 8766', () => {
  const config = 'mcp_servers:\n  hermes-browser:\n    env:\n      HERMES_BROWSER_PORT: \'8766\'\n    enabled: true\n';
  const isolated = renderIsolatedHermesConfig(config, 8786);
  assert.match(isolated, /HERMES_BROWSER_PORT: '8786'/);
  assert.doesNotMatch(isolated, /HERMES_BROWSER_PORT: '8766'/);
  assert.throws(() => renderIsolatedHermesConfig('mcp_servers: {}\n', 8786), /HERMES_BROWSER_PORT/);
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

test('full checkup never kills the active 8766 bridge and can pair a temporary Chrome', () => {
  const source = readFileSync(path.join(root, 'scripts/full-checkup.mjs'), 'utf8');
  assert.doesNotMatch(source, /process\.kill\([^\n]*8766|line\.includes\('127\.0\.0\.1:8766'\)/);
  assert.match(source, /--pair-token-file/);
  assert.match(source, /launch-chrome\.mjs/);
});
