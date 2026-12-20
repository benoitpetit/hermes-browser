import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(await readFile(path.join(root, 'extension/manifest.json'), 'utf8'));

test('extension grants the Chrome capabilities needed for agent-driven tab and page control', () => {
  for (const permission of ['tabs', 'tabGroups', 'downloads', 'debugger', 'storage', 'alarms', 'bookmarks', 'history', 'sessions']) {
    assert.ok(manifest.permissions.includes(permission), `missing Chrome permission: ${permission}`);
  }
  for (const permission of ['activeTab', 'scripting', 'webNavigation', 'webRequest']) {
    assert.ok(!manifest.permissions.includes(permission), `unused privilege should be pruned: ${permission}`);
  }
  assert.ok(manifest.host_permissions.includes('<all_urls>'), 'agent control should not be limited to localhost or the current origin');
  assert.ok(manifest.host_permissions.includes('file:///*'), 'local files should be available when Chrome grants file access');
  assert.equal(manifest.options_ui?.page, 'options.html', 'pairing setup must be available from extension options');
});

test('extension still uses a local-only bridge endpoint', () => {
  assert.match(manifest.content_security_policy.extension_pages, /ws:\/\/127\.0\.0\.1:\*/);
  assert.match(manifest.content_security_policy.extension_pages, /http:\/\/127\.0\.0\.1:\*/);
  assert.doesNotMatch(manifest.content_security_policy.extension_pages, /connect-src[^;]*(0\.0\.0\.0|localhost|wss:\/\/)/);
  assert.doesNotMatch(manifest.content_security_policy.extension_pages, /ws:\/\/(?!127\.0\.0\.1)/);
});

test('extension ships the Hermes logo icons for every toolbar size', async () => {
  assert.ok(manifest.icons, 'manifest must declare icons');
  for (const [size, relative] of Object.entries(manifest.icons)) {
    const bytes = await readFile(path.join(root, 'extension', relative));
    assert.ok(bytes.length > 100, `icon ${size} should not be empty`);
    assert.deepEqual([...bytes.subarray(1, 4)], [0x50, 0x4e, 0x47], `icon ${size} should be a PNG`);
  }
  assert.deepEqual(manifest.action.default_icon, {
    16: 'icons/icon16.png',
    32: 'icons/icon32.png',
  });
});
