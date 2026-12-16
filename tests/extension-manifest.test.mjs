import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(await readFile(path.join(root, 'extension/manifest.json'), 'utf8'));

test('extension grants the Chrome capabilities needed for agent-driven tab and page control', () => {
  for (const permission of ['tabs', 'tabGroups', 'downloads', 'webNavigation', 'webRequest', 'scripting', 'debugger', 'storage', 'alarms']) {
    assert.ok(manifest.permissions.includes(permission), `missing Chrome permission: ${permission}`);
  }
  assert.ok(manifest.host_permissions.includes('<all_urls>'), 'agent control should not be limited to localhost or the current origin');
  assert.ok(manifest.host_permissions.includes('file:///*'), 'local files should be available when Chrome grants file access');
  assert.equal(manifest.options_ui?.page, 'options.html', 'pairing setup must be available from extension options');
});

test('extension still uses a local-only bridge endpoint', () => {
  assert.match(manifest.content_security_policy.extension_pages, /ws:\/\/127\.0\.0\.1:8766/);
  assert.doesNotMatch(manifest.content_security_policy.extension_pages, /ws:\/\/(?!127\.0\.0\.1)/);
});
