import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifestPath = path.join(root, 'extension', 'manifest.json');
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
assert.equal(manifest.manifest_version, 3, 'Chrome Manifest V3 requis.');
assert.deepEqual(manifest.host_permissions, ['http://127.0.0.1/*'], 'L’extension ne doit contacter que le pont local.');
assert.deepEqual([...manifest.permissions].sort(), ['activeTab', 'alarms', 'debugger', 'storage'], 'Permissions inattendues dans le manifeste.');
assert.equal(manifest.background?.service_worker, 'background.js', 'Service worker manquant.');
assert.equal(manifest.background?.type, 'module', 'Le service worker doit être un module.');
assert.equal(manifest.action?.default_popup, undefined, 'L’extension ne doit pas nécessiter de popup.');

const digest = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest().subarray(0, 16);
const extensionId = [...digest].map((byte) => String.fromCharCode(97 + (byte >> 4), 97 + (byte & 15))).join('');
assert.equal(extensionId, 'fljmlgmegdhccacggimenpjgpghifmoh', 'ID Chrome différent de celui autorisé par le pont MCP.');

for (const filename of [manifest.background.service_worker, 'helpers.mjs', 'request-log.mjs']) {
  await access(path.join(root, 'extension', filename));
}
const server = JSON.parse(await readFile(path.join(root, 'mcp.json'), 'utf8')).mcpServers['hermes-browser'];
assert.deepEqual(server.args, ['${PLUGIN_ROOT}/server/standalone.cjs'], 'Le MCP doit lancer le serveur autonome intégré.');
await access(path.join(root, 'server', 'standalone.cjs'));
console.log(`Manifeste valide — ID Chrome ${extensionId}; permissions limitées au contrôle local.`);
