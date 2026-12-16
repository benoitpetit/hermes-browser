import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = async (relativePath) => JSON.parse(await readFile(path.join(root, relativePath), 'utf8'));

function extensionIdFromKey(key) {
  const digest = createHash('sha256').update(Buffer.from(key, 'base64')).digest().subarray(0, 16);
  return [...digest].map((byte) => String.fromCharCode(97 + (byte >> 4), 97 + (byte & 15))).join('');
}

test('Chrome manifest uses a stable extension ID and grants agent-driven browser permissions', async () => {
  const manifest = await readJson('extension/manifest.json');
  assert.equal(manifest.manifest_version, 3);
  assert.equal(extensionIdFromKey(manifest.key), 'fljmlgmegdhccacggimenpjgpghifmoh');
  assert.deepEqual([...manifest.host_permissions].sort(), ['<all_urls>', 'file:///*']);
  assert.deepEqual([...manifest.permissions].sort(), ['activeTab', 'alarms', 'debugger', 'downloads', 'scripting', 'storage', 'tabGroups', 'tabs', 'webNavigation', 'webRequest']);
  assert.equal(manifest.background.service_worker, 'background.js');
  assert.equal(manifest.action.default_popup, undefined);
});

test('Hermes portable plugin launches the bundled MCP server with no account credentials', async () => {
  const plugin = await readJson('plugin.json');
  const mcp = await readJson('mcp.json');
  assert.equal(plugin.name, 'hermes-browser');
  assert.equal(plugin.version, '0.2.0');
  assert.equal(plugin.extensions['com.nousresearch.hermes'].servers['hermes-browser'].trust, 'untrusted');
  const server = mcp.mcpServers['hermes-browser'];
  assert.equal(server.type, 'stdio');
  assert.equal(server.command, 'node');
  assert.deepEqual(server.args, ['${PLUGIN_ROOT}/server/standalone.cjs']);
  assert.equal(server.cwd, '${PLUGIN_ROOT}');
  assert.deepEqual(server.env, { HERMES_BROWSER_PORT: '8766' });

  const manifest = await readJson('extension/manifest.json');
  assert.match(manifest.content_security_policy.extension_pages, /ws:\/\/127\.0\.0\.1:8766/);
  assert.match(manifest.content_security_policy.extension_pages, /http:\/\/127\.0\.0\.1:8766/);
  const background = await readFile(path.join(root, 'extension/background.js'), 'utf8');
  assert.match(background, /const BRIDGE_URL = 'ws:\/\/127\.0\.0\.1:8766'/);
  assert.match(background, /bridgeIsHealthy\(/);
  const helpers = await readFile(path.join(root, 'extension/helpers.mjs'), 'utf8');
  assert.match(helpers, /BRIDGE_HEALTH_URL/);
  assert.match(helpers, /healthz/);
  const serverSource = await readFile(path.join(root, 'server/server.mjs'), 'utf8');
  assert.match(serverSource, /HERMES_BROWSER_PORT \?\? 8766/);
});

test('Oh My Pi project config launches the same bundled MCP server from the repository root', async () => {
  const mcp = await readJson('.omp/mcp.json');
  const server = mcp.mcpServers['hermes-browser'];
  assert.equal(server.type, 'stdio');
  assert.equal(server.command, 'node');
  assert.deepEqual(server.args, ['./server/standalone.cjs']);
  assert.deepEqual(server.env, { HERMES_BROWSER_PORT: '8766' });
  assert.equal(Object.hasOwn(server, 'cwd'), false, 'OMP defaults MCP cwd to the project root');
});

test('bundled browser skill teaches the agent to select and attach its target tab', async () => {
  const skill = await readFile(path.join(root, 'skills/hermes-browser/SKILL.md'), 'utf8');
  assert.match(skill, /mcp_hermes_browser_browser_tabs/);
  assert.match(skill, /mcp_hermes_browser_browser_select_tab/);
  assert.match(skill, /mcp_hermes_browser_browser_activate_tab/);
  assert.match(skill, /attach(?:es)? it for control/i);
});
