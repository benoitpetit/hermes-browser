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
});

test('bundled browser skill references only shipped assets', async () => {
  const skill = await readFile(path.join(root, 'skills/hermes-browser/SKILL.md'), 'utf8');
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
