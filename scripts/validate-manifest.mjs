import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifestPath = path.join(root, 'extension', 'manifest.json');
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
assert.equal(manifest.manifest_version, 3, 'Chrome Manifest V3 is required.');
assert.deepEqual([...manifest.host_permissions].sort(), ['<all_urls>', 'file:///*'], 'The extension must have broad page access for user-requested browser control.');
assert.deepEqual([...manifest.permissions].sort(), ['activeTab', 'alarms', 'debugger', 'downloads', 'scripting', 'storage', 'tabGroups', 'tabs', 'webNavigation', 'webRequest'], 'Browser-control permissions are incomplete or unexpected.');
assert.equal(manifest.background?.service_worker, 'background.js', 'Service worker is missing.');
assert.equal(manifest.background?.type, 'module', 'The service worker must be a module.');
assert.equal(manifest.action?.default_popup, undefined, 'The extension must not require a popup.');

const digest = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest().subarray(0, 16);
const extensionId = [...digest].map((byte) => String.fromCharCode(97 + (byte >> 4), 97 + (byte & 15))).join('');
assert.equal(extensionId, 'fljmlgmegdhccacggimenpjgpghifmoh', 'Chrome extension ID does not match the MCP bridge allowlist.');

for (const filename of [manifest.background.service_worker, 'helpers.mjs', 'request-log.mjs', 'frame-targets.mjs', 'page-controls.mjs', manifest.options_ui?.page, 'options.js']) {
  assert.ok(filename, 'Extension pairing options page must be declared.');
  await access(path.join(root, 'extension', filename));
}
const server = JSON.parse(await readFile(path.join(root, 'mcp.json'), 'utf8')).mcpServers['hermes-browser'];
assert.deepEqual(server.args, ['${PLUGIN_ROOT}/server/standalone.cjs'], 'MCP must launch the bundled standalone server.');
await access(path.join(root, 'server', 'standalone.cjs'));
const ompServer = JSON.parse(await readFile(path.join(root, '.omp', 'mcp.json'), 'utf8')).mcpServers['hermes-browser'];
assert.equal(ompServer.type, 'stdio', 'OMP must use an stdio MCP server.');
assert.equal(ompServer.command, 'node', 'OMP must launch the bundled server with Node.js.');
assert.deepEqual(ompServer.args, ['./server/standalone.cjs'], 'OMP must launch the standalone server from the project root.');
console.log(`Manifest valid — Chrome extension ID ${extensionId}; broad site access is declared and Chrome user grants are required.`);
