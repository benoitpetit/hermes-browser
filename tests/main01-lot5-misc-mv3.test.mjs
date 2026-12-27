import assert from 'node:assert/strict';
import test from 'node:test';
import { createMiscHandler } from '../extension/extension-misc.mjs';
import { EXTENSION_ALLOWLIST } from '../scripts/release-allowlists.mjs';

// Lot 5 slice 5.10 — last inline domain blocks: browser.extension
// (status/open_page/reload) and browser.watch.events_start/stop move into the
// new extension/extension-misc.mjs module (createMiscHandler), composed back
// as thin delegations. chrome.runtime is injected as `runtime`, chrome.tabs as
// `chromeTabs`, and the eventStreamTabs Set by reference. RED before
// extraction: the module does not exist yet (ERR_MODULE_NOT_FOUND).

function directFixture(overrides = {}) {
  const calls = { create: [], reload: 0, resolveRoutedTabId: [] };
  const eventStreamTabs = new Set(overrides.streaming ?? []);
  const deps = {
    runtime: {
      id: overrides.runtimeId ?? 'extid123',
      getManifest: () => overrides.manifest ?? { name: 'Hermes Browser', version: '0.2.15', manifest_version: 3 },
      reload: () => { calls.reload += 1; },
    },
    chromeTabs: {
      create: async (props) => {
        calls.create.push(props);
        return overrides.createdTab ?? { id: 100, url: props.url, active: true };
      },
    },
    resolveRoutedTabId: async (method, params) => {
      calls.resolveRoutedTabId.push({ method, params });
      if (overrides.resolveError) throw new Error(overrides.resolveError);
      return { tabId: overrides.resolveTabId ?? 1, guard: null };
    },
    eventStreamTabs,
  };
  const handler = createMiscHandler(deps);
  return { calls, deps, handler, eventStreamTabs };
}

test('L5S10 misc module is release-allowlisted', () => {
  assert.equal(EXTENSION_ALLOWLIST.includes('extension-misc.mjs'), true);
});

test('L5S10 factory requires every shared dependency', () => {
  assert.throws(() => createMiscHandler({}), TypeError);
  assert.throws(() => createMiscHandler({}), /runtime is required/);
  const f = directFixture();
  for (const name of Object.keys(f.deps)) {
    const rest = { ...f.deps };
    delete rest[name];
    assert.throws(
      () => createMiscHandler(rest),
      (error) => error instanceof TypeError && error.message === `${name} is required.`,
      `omitting ${name} must throw a TypeError naming the dependency`,
    );
  }
});

test('L5S10 extension status reads the manifest and defaults missing fields', async () => {
  const f = directFixture();
  const expected = {
    id: 'extid123',
    name: 'Hermes Browser',
    version: '0.2.15',
    manifest_version: 3,
    reload_available: true,
    manual_reload_required: true,
  };
  assert.deepEqual(await f.handler.extension({ action: 'status' }), expected);
  assert.deepEqual(await f.handler.extension({}), expected, 'the default action is status');

  const sparse = directFixture({ manifest: {} });
  assert.deepEqual(await sparse.handler.extension({ action: 'status' }), {
    id: 'extid123',
    name: '',
    version: '',
    manifest_version: 0,
    reload_available: true,
    manual_reload_required: true,
  });
});

test('L5S10 extension open_page requires confirm and opens the extensions page', async () => {
  const unconfirmed = directFixture();
  await assert.rejects(unconfirmed.handler.extension({ action: 'open_page' }), /open_page requires confirm: true/);
  assert.equal(unconfirmed.calls.create.length, 0);

  const f = directFixture();
  const result = await f.handler.extension({ action: 'open_page', confirm: true });
  assert.deepEqual(f.calls.create, [{ url: 'chrome://extensions/?id=extid123', active: true }]);
  assert.deepEqual(result, {
    opened: true,
    tab_id: 100,
    url: 'chrome://extensions/?id=extid123',
    manual_reload_required: true,
  });

  const noId = directFixture({ createdTab: { url: 'chrome://extensions/?id=extid123' } });
  const noIdResult = await noId.handler.extension({ action: 'open_page', confirm: true });
  assert.equal(noIdResult.tab_id, null, 'a missing tab id maps to null');
});

test('L5S10 extension reload requires confirm and defers the reload', async () => {
  const unconfirmed = directFixture();
  await assert.rejects(unconfirmed.handler.extension({ action: 'reload' }), /reload requires confirm: true/);
  assert.equal(unconfirmed.calls.reload, 0);

  const f = directFixture();
  const result = await f.handler.extension({ action: 'reload', confirm: true });
  assert.deepEqual(result, {
    reloading: true,
    confirm: true,
    note: 'The extension will reload and reconnect; active extension state resets.',
  });
  assert.equal(f.calls.reload, 0, 'the reload is deferred, not synchronous');
  await new Promise((resolve) => setTimeout(resolve, 550));
  assert.equal(f.calls.reload, 1, 'the deferred reload fires after ~500ms');
});

test('L5S10 extension rejects unknown actions with the action list', async () => {
  const f = directFixture();
  await assert.rejects(f.handler.extension({ action: 'explode', confirm: true }), /must be status, open_page, or reload/);
  assert.equal(f.calls.create.length, 0);
  assert.equal(f.calls.reload, 0);
});

test('L5S10 watchStart routes, adds the tab to the stream set, and reports streaming', async () => {
  const f = directFixture();
  const result = await f.handler.watchStart({ tab_id: 1, confirm: true });
  assert.deepEqual(result, { tab_id: 1, mode: 'events', streaming: true });
  assert.deepEqual(f.calls.resolveRoutedTabId, [
    { method: 'browser.watch.events_start', params: { tab_id: 1, confirm: true } },
  ]);
  assert.equal(f.eventStreamTabs.has(1), true);

  const failing = directFixture({ resolveError: 'not attached' });
  await assert.rejects(failing.handler.watchStart({ tab_id: 99, confirm: true }), /not attached/);
  assert.equal(failing.eventStreamTabs.size, 0, 'a failed routing never touches the stream set');
});

test('L5S10 watchStop removes the tab from the stream set and reports not streaming', async () => {
  const f = directFixture({ streaming: [1, 2] });
  const result = await f.handler.watchStop({ tab_id: 1, confirm: true });
  assert.deepEqual(result, { tab_id: 1, mode: 'events', streaming: false });
  assert.deepEqual(f.calls.resolveRoutedTabId, [
    { method: 'browser.watch.events_stop', params: { tab_id: 1, confirm: true } },
  ]);
  assert.equal(f.eventStreamTabs.has(1), false);
  assert.equal(f.eventStreamTabs.has(2), true, 'other streamed tabs are untouched');

  const idle = directFixture();
  const idleResult = await idle.handler.watchStop({ tab_id: 1, confirm: true });
  assert.deepEqual(idleResult, { tab_id: 1, mode: 'events', streaming: false }, 'stopping a non-streaming tab is a no-op');
});
