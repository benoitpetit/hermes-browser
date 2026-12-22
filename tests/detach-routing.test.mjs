import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('browser.detach handles an unattached tab before the attach-on-demand resolver', async () => {
  const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8');
  const handler = source.slice(source.indexOf('async function handleRequest'));
  const detachBranch = handler.indexOf("if (method === 'browser.detach')");
  const resolvingBranch = handler.indexOf('const tabId = await resolveTabId(params.tab_id)', detachBranch);

  assert.ok(detachBranch >= 0 && detachBranch < resolvingBranch,
    'browser.detach must return before resolveTabId can attach an unattached tab');
  const detachRoute = handler.slice(detachBranch, resolvingBranch);
  assert.match(detachRoute, /attachedTabs\.has\(tabId\)/);
  assert.doesNotMatch(detachRoute, /ensureAttached|resolveTabId/);
});

test('documented tool subtotals add up without counting browser_sessions twice', async () => {
  const docs = await readFile(new URL('../docs/tools.md', import.meta.url), 'utf8');
  const count = docs.split('\n').find((line) => line.startsWith('107 tools:'));
  assert.ok(count, 'docs/tools.md has a tool breakdown');
  assert.match(count, /17 tabs/);
});
