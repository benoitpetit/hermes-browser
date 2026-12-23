import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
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
  assert.deepEqual([...manifest.permissions].sort(), ['alarms', 'bookmarks', 'debugger', 'downloads', 'history', 'sessions', 'storage', 'tabGroups', 'tabs']);
  assert.equal(manifest.background.service_worker, 'background.js');
  assert.equal(manifest.action.default_popup, undefined);
});

test('Hermes CLI and native Desktop share the same portable MCP server', async () => {
  const pkg = await readJson('package.json');
  const plugin = await readJson('plugin.json');
  const mcp = await readJson('mcp.json');
  assert.equal(plugin.name, 'hermes-browser');
  assert.equal(plugin.version, pkg.version);
  const hermesExtension = plugin.extensions['com.nousresearch.hermes'];
  assert.equal(hermesExtension.servers['hermes-browser'].trust, 'full');
  assert.equal(hermesExtension.servers['hermes-browser'].timeout, 60);
  const server = mcp.mcpServers['hermes-browser'];
  assert.equal(server.type, 'stdio');
  assert.equal(server.command, 'node');
  assert.deepEqual(server.args, ['${PLUGIN_ROOT}/server/standalone.cjs']);
  assert.equal(server.cwd, '${PLUGIN_ROOT}');
  assert.deepEqual(server.env, { HERMES_BROWSER_PORT: '8766' });

  const manifest = await readJson('extension/manifest.json');
  assert.equal(manifest.version, pkg.version);
  assert.match(manifest.content_security_policy.extension_pages, /ws:\/\/127\.0\.0\.1:\*/);
  assert.match(manifest.content_security_policy.extension_pages, /http:\/\/127\.0\.0\.1:\*/);
  const background = await readFile(path.join(root, 'extension/background.js'), 'utf8');
  assert.match(background, /DEFAULT_BRIDGE_PORT/);
  assert.match(background, /normalizeBridgePort/);
  assert.match(background, /bridgeIsHealthy\(/);
  const helpers = await readFile(path.join(root, 'extension/helpers.mjs'), 'utf8');
  assert.match(helpers, /BRIDGE_HEALTH_URL/);
  assert.match(helpers, /healthz/);
  const serverSource = await readFile(path.join(root, 'server/server.mjs'), 'utf8');
  assert.match(serverSource, /HERMES_BROWSER_PORT \?\? 8766/);
});

test('native Hermes Desktop setup names the active gateway and MCP discovery requirements', async () => {
  const docs = await readFile(path.join(root, 'docs/installation.md'), 'utf8');
  assert.match(docs, /Native Hermes application/);
  assert.match(docs, /profile used by the active gateway/);
  assert.match(docs, /start a new Hermes session/);
  assert.match(docs, /mcp__hermes_browser__/);
});

test('bundled browser skill teaches the agent to select and attach its target tab', async () => {
  const skill = await readFile(path.join(root, 'skills/hermes-browser/SKILL.md'), 'utf8');
  assert.match(skill, /mcp__hermes_browser__browser_tabs/);
  assert.match(skill, /mcp__hermes_browser__browser_select_tab/);
  assert.match(skill, /mcp__hermes_browser__browser_activate_tab/);
  assert.match(skill, /attach(?:es)? it for control/i);
});

test('bundled browser skill ships a quick path and every referenced file', async () => {
  const skill = await readFile(path.join(root, 'skills/hermes-browser/SKILL.md'), 'utf8');
  assert.match(skill, /## Quick start/);
  assert.match(skill, /Do not use `browser_activate_tab` for background control, and do not use `browser_select_tab` to switch the user's active tab/);
  assert.match(skill, /never loop, and never fall back to Puppeteer/);
  assert.match(skill, /## Cleanup sequence/);
  assert.match(skill, /Workspace tab group by default/);
  assert.match(skill, /there is no `browser_title` tool/);
  const refs = [...skill.matchAll(/`(references\/[^`]+|templates\/[^`]+)`/g)].map((match) => match[1]);
  assert.ok(refs.length > 0, 'skill should reference at least one bundled file');
  for (const ref of new Set(refs)) {
    assert.ok(existsSync(path.join(root, 'skills/hermes-browser', ref)), `missing skill asset: ${ref}`);
  }
});

test('demo fixture defines the log target used by its script', async () => {
  const fixture = await readFile(path.join(root, 'skills/hermes-browser/templates/demo-fixture.html'), 'utf8');
  assert.match(fixture, /id="log"/);
  assert.match(fixture, /\$\('log'\)/);
});
