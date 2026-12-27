import assert from 'node:assert/strict';
import test from 'node:test';
import { loadBackground } from './extension-background-harness.mjs';

// Lot 5 slice 5.10 — dispatch characterization for the last inline domain
// blocks: browser.extension (status/open_page/reload) and
// browser.watch.events_start/stop. They move into extension/extension-misc.mjs
// as miscTools.extension/watchStart/watchStop, composed back as thin
// delegations. browser.trace stays a thin delegation to runtimeTraceAlias;
// the ephemeral-watcher rejection, dry_run validation, SEC-13 gate, batch
// preflight, and detach remain kernel plumbing in handleRequest (the
// ephemeral rejection is characterized here to lock it in place).
// These tests deliberately do NOT import extension/extension-misc.mjs: they
// must stay GREEN before the extraction (inline baseline) and after it.
// Module-level tests live in tests/main01-lot5-misc-mv3.test.mjs (RED before
// extraction).
//
// SEC-13 mapping exercised below: browser.extension status is read-only;
// open_page/reload (and unknown actions) are managed; browser.watch.events_*
// are managed (browser_watch_start/stop).
//
// NOTE: loadBackground reinstalls the global `chrome` on every call, so each
// test owns exactly one environment and never interleaves two.

test('L5S10 dispatch characterization: extension status is read-only and defaults to status', async () => {
  const env = await loadBackground({ tabs: [{ id: 1, url: 'https://a.test/', title: 'Alpha', active: true }] });
  const expected = {
    id: 'harnessextensionid00000000000000',
    name: 'Hermes Browser',
    version: '0.2.15',
    manifest_version: 3,
    reload_available: true,
    manual_reload_required: true,
  };
  assert.deepEqual(await env.request('browser.extension', { action: 'status' }), expected);
  assert.deepEqual(await env.request('browser.extension', {}), expected, 'the default action is status');
});

test('L5S10 dispatch characterization: extension open_page and reload are confirm-gated', async () => {
  const env = await loadBackground({ tabs: [{ id: 1, url: 'https://a.test/', title: 'Alpha', active: true }] });
  await assert.rejects(
    env.request('browser.extension', { action: 'open_page' }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  await assert.rejects(
    env.request('browser.extension', { action: 'reload' }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  await assert.rejects(
    env.request('browser.extension', { action: 'explode' }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
    'unknown actions fail closed at the gate',
  );
  await assert.rejects(
    env.request('browser.extension', { action: 'explode', confirm: true }),
    /must be status, open_page, or reload/,
  );

  const opened = await env.request('browser.extension', { action: 'open_page', confirm: true });
  assert.deepEqual(opened, {
    opened: true,
    tab_id: 100,
    url: 'chrome://extensions/?id=harnessextensionid00000000000000',
    manual_reload_required: true,
  });
  assert.equal(env.state.tabs.get(100).url, 'chrome://extensions/?id=harnessextensionid00000000000000');

  const reloading = await env.request('browser.extension', { action: 'reload', confirm: true });
  assert.deepEqual(reloading, {
    reloading: true,
    confirm: true,
    note: 'The extension will reload and reconnect; active extension state resets.',
  });
});

test('L5S10 dispatch characterization: watch events start/stop are confirm-gated and attach-enforced', async () => {
  const env = await loadBackground({ tabs: [{ id: 1, url: 'https://a.test/', title: 'Alpha', active: true }] });
  await assert.rejects(
    env.request('browser.watch.events_start', { tab_id: 1 }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  await assert.rejects(
    env.request('browser.watch.events_stop', { tab_id: 1 }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  await assert.rejects(env.request('browser.watch.events_start', { tab_id: 1, confirm: true }), /not attached/i);

  await env.request('browser.select', { tab_id: 1, confirm: true });
  const started = await env.request('browser.watch.events_start', { tab_id: 1, confirm: true });
  assert.deepEqual(started, { tab_id: 1, mode: 'events', streaming: true });
  const stopped = await env.request('browser.watch.events_stop', { tab_id: 1, confirm: true });
  assert.deepEqual(stopped, { tab_id: 1, mode: 'events', streaming: false });
});

test('L5S10 dispatch characterization: the ephemeral-watcher rejection stays in the kernel', async () => {
  const env = await loadBackground({ tabs: [{ id: 1, url: 'https://a.test/', title: 'Alpha', active: true }] });
  await assert.rejects(
    env.request('browser.watch.events_start', { tab_id: 1, persist: false, output_dir: '/tmp/x', confirm: true }),
    (error) => error?.code === 'EPHEMERAL_OUTPUT_DIR_FORBIDDEN'
      && /persist:false watchers are memory-only/.test(error.message),
    'the earliest-boundary rejection precedes confirmation and every Chrome API',
  );
});
