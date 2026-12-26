import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadBackground } from './extension-background-harness.mjs';
import { registerIsolation } from './test-isolation.mjs';

// Extension-side SEC-13 upload evidence uses only this synthetic DOM/CDP
// harness and real files beneath a per-test registerIsolation temp root.
// It is not evidence from real Chrome.
async function createFixture(
  t,
  controlDefinitions = [{ id: 'upload', type: 'file', label: 'Upload' }],
  fileDefinitions = [{ name: 'alpha.txt', contents: 'alpha\n' }],
) {
  const isolation = registerIsolation(t, { prefix: 'sec13-upload-dom-' });
  const inputRoot = path.join(isolation.root, 'inputs');
  await mkdir(inputRoot, { recursive: true });
  const files = [];
  for (const definition of fileDefinitions) {
    const filePath = path.join(inputRoot, definition.name);
    await writeFile(filePath, definition.contents);
    files.push({
      path: filePath,
      name: definition.name,
      size: Buffer.byteLength(definition.contents),
    });
  }

  const env = await loadBackground({
    tabs: [{ id: 1, url: 'https://app.example.test/', title: 'Synthetic upload', active: true }],
    controls: { 1: controlDefinitions },
  });
  await env.request('browser.select', { tab_id: 1, confirm: true });
  assert.equal(env.state.attached.has(1), true, 'the confirmed request must start with an attached synthetic tab');
  const snapshot = await env.request('browser.snapshot', { tab_id: 1 });
  env.commands.length = 0;
  env.evaluateCalls.length = 0;
  return {
    env,
    files,
    inputRoot,
    snapshot,
    controls: env.pageShared(1).controls,
  };
}

function uploadParams(fixture, ref = 'e1') {
  return {
    tab_id: 1,
    ref,
    files: fixture.files.map((file) => file.path),
    input_roots: [fixture.inputRoot],
  };
}

function chromeProbe(env) {
  const calls = [];
  const wrap = (owner, key, label) => {
    const original = owner[key];
    owner[key] = function (...args) {
      calls.push({ label, args });
      return original.apply(this, args);
    };
  };
  for (const key of ['query', 'get', 'update']) wrap(env.chrome.tabs, key, `tabs.${key}`);
  for (const key of ['attach', 'detach', 'sendCommand', 'getTargets']) wrap(env.chrome.debugger, key, `debugger.${key}`);
  for (const key of ['get', 'update']) wrap(env.chrome.windows, key, `windows.${key}`);
  for (const key of ['get', 'set', 'remove']) wrap(env.chrome.storage.local, key, `storage.local.${key}`);
  return calls;
}

function expectedMetadata(files) {
  return files.map(({ name, size }) => ({ name, size }));
}

function assertNoFileDomEffects(fixture) {
  const { env, controls } = fixture;
  assert.equal(env.commands.filter((call) => call.method === 'DOM.setFileInputFiles').length, 0);
  assert.equal(env.state.fileAssignments?.length ?? 0, 0);
  for (const control of controls) {
    assert.deepEqual(control.files, [], `${control.id} must not receive files`);
    assert.deepEqual(control.events, [], `${control.id} must not receive input/change events`);
  }
}

test('SEC-13 upload denial and dry-run have zero target/debugger/DOM/file side effects', async (t) => {
  const fixture = await createFixture(t);
  const calls = chromeProbe(fixture.env);
  const params = uploadParams(fixture);

  await assert.rejects(
    () => fixture.env.request('browser.upload', params),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  assert.equal(calls.length, 0, 'denial precedes tab resolution, targetMetrics, debugger, and storage');
  assert.equal(fixture.env.commands.length, 0);
  assert.equal(fixture.env.evaluateCalls.length, 0);
  assertNoFileDomEffects(fixture);

  const plan = await fixture.env.request('browser.upload', { ...params, dry_run: true });
  assert.equal(plan.dry_run, true);
  assert.equal(plan.confirm_required, true);
  assert.equal(calls.length, 0, 'dry-run precedes tab resolution, targetMetrics, debugger, and storage');
  assert.equal(fixture.env.commands.length, 0);
  assert.equal(fixture.env.evaluateCalls.length, 0);
  assertNoFileDomEffects(fixture);
});

test('CONFIRMED upload executes through isolated DOM against the exact second file input', async (t) => {
  const fixture = await createFixture(t, [
    { id: 'plain', type: 'text', label: 'Not a file' },
    { id: 'first-file', type: 'file', label: 'First file input' },
    { id: 'intended-file', type: 'file', label: 'Intended file input' },
  ], [
    { name: 'alpha.txt', contents: 'alpha\n' },
    { name: 'beta-β.txt', contents: 'beta-β\n' },
  ]);
  assert.deepEqual(fixture.snapshot.elements.map((element) => element.ref), ['e1', 'e2', 'e3']);

  // e3 is index 2: choosing it proves the implementation does not always use
  // the first input or first file input. Two files prove exact list readback.
  const result = await fixture.env.request('browser.upload', {
    ...uploadParams(fixture, 'e3'),
    confirm: true,
  });
  assert.deepEqual(result, {
    tab_id: 1,
    ref: 'e3',
    uploaded: 2,
    files: expectedMetadata(fixture.files),
  });
  assert.deepEqual(fixture.controls[2].files.map(({ name, size }) => ({ name, size })), expectedMetadata(fixture.files));
  assert.deepEqual(fixture.controls[2].events, ['input', 'change']);
  assert.deepEqual(fixture.controls[0].files, []);
  assert.deepEqual(fixture.controls[1].files, []);
  assert.deepEqual(fixture.controls[1].events, []);

  const resolveCall = fixture.env.evaluateCalls.find((call) => call.returnByValue === false);
  assert.ok(resolveCall, 'the file input must be resolved with Runtime.evaluate returnByValue:false');
  assert.equal(resolveCall.world, 'isolated');
  assert.ok(Number.isInteger(resolveCall.contextId), 'resolution must name the isolated context');
  assert.ok(resolveCall.objectId, 'the synthetic CDP response must issue an objectId');

  const setCalls = fixture.env.commands.filter((call) => call.method === 'DOM.setFileInputFiles');
  assert.equal(setCalls.length, 1);
  assert.equal(setCalls[0].params.objectId, resolveCall.objectId, 'DOM.setFileInputFiles must use the exact resolved objectId');
  assert.deepEqual(setCalls[0].params.files, fixture.files.map((file) => file.path));
  const resolved = fixture.env.state.resolvedObjects.find((entry) => entry.objectId === resolveCall.objectId);
  assert.equal(resolved?.elementId, 'intended-file');

  const dispatchCall = fixture.env.evaluateCalls.find((call) => String(call.expression).includes("dispatchEvent(new Event('input'"));
  const readbackCall = fixture.env.evaluateCalls.find((call) => String(call.expression).includes('Array.from(el.files)'));
  for (const call of [dispatchCall, readbackCall]) {
    assert.ok(call, 'input/change dispatch and file metadata readback must both execute');
    assert.equal(call.world, 'isolated');
    assert.equal(call.contextId, resolveCall.contextId);
  }

  const releaseCalls = fixture.env.commands.filter((call) => call.method === 'Runtime.releaseObject');
  assert.equal(releaseCalls.length, 1, 'success must release the resolved object exactly once');
  assert.equal(releaseCalls[0].params.objectId, resolveCall.objectId);
  assert.ok(fixture.env.state.releasedObjects.includes(resolveCall.objectId));

  const commandIndex = (predicate) => fixture.env.commands.findIndex(predicate);
  const resolveIndex = commandIndex((call) => call.method === 'Runtime.evaluate'
    && call.params.returnByValue === false && call.params.expression === resolveCall.expression);
  const setIndex = commandIndex((call) => call.method === 'DOM.setFileInputFiles');
  const readbackIndex = commandIndex((call) => call.method === 'Runtime.evaluate'
    && String(call.params.expression).includes('Array.from(el.files)'));
  const releaseIndex = commandIndex((call) => call.method === 'Runtime.releaseObject');
  assert.ok(resolveIndex >= 0 && resolveIndex < setIndex, 'resolve precedes DOM.setFileInputFiles');
  assert.ok(setIndex < readbackIndex && readbackIndex < releaseIndex, 'set/readback precede release');
});

test('wrong refs and non-file inputs fail honestly without issuing an object or false success', async (t) => {
  const fixture = await createFixture(t, [
    { id: 'plain', type: 'text', label: 'Not a file' },
    { id: 'upload', type: 'file', label: 'Upload' },
  ]);

  await assert.rejects(
    () => fixture.env.request('browser.upload', { ...uploadParams(fixture, 'e99'), confirm: true }),
    /Reference is missing or expired/,
  );
  await assert.rejects(
    () => fixture.env.request('browser.upload', { ...uploadParams(fixture, 'e1'), confirm: true }),
    /does not identify a file input/,
  );

  assertNoFileDomEffects(fixture);
  assert.equal(fixture.env.evaluateCalls.some((call) => call.returnByValue === false), false);
  assert.equal(fixture.env.state.resolvedObjects?.length ?? 0, 0, 'no objectId exists to release on these pre-resolution failures');
  assert.equal(fixture.env.state.releasedObjects?.length ?? 0, 0);
});

test('DOM.setFileInputFiles failure releases the exact object and never reports success', async (t) => {
  const fixture = await createFixture(t);
  fixture.env.state.commandHook = ({ method }) => {
    if (method === 'DOM.setFileInputFiles') throw new Error('synthetic setFileInputFiles failure');
  };

  await assert.rejects(
    () => fixture.env.request('browser.upload', { ...uploadParams(fixture), confirm: true }),
    /synthetic setFileInputFiles failure/,
  );

  const resolveCall = fixture.env.evaluateCalls.find((call) => call.returnByValue === false);
  assert.ok(resolveCall?.objectId, 'the input resolved before the injected CDP failure');
  const setCalls = fixture.env.commands.filter((call) => call.method === 'DOM.setFileInputFiles');
  assert.equal(setCalls.length, 1);
  assert.equal(setCalls[0].params.objectId, resolveCall.objectId);
  assert.deepEqual(setCalls[0].params.files, fixture.files.map((file) => file.path));
  const releaseCalls = fixture.env.commands.filter((call) => call.method === 'Runtime.releaseObject');
  assert.equal(releaseCalls.length, 1, 'failure after resolution must release exactly once');
  assert.equal(releaseCalls[0].params.objectId, resolveCall.objectId);
  assert.ok(fixture.env.state.releasedObjects.includes(resolveCall.objectId));
  assert.ok(fixture.env.commands.indexOf(setCalls[0]) < fixture.env.commands.indexOf(releaseCalls[0]), 'release follows the failed set attempt');
  assert.equal(fixture.env.evaluateCalls.some((call) => String(call.expression).includes('Array.from(el.files)')), false);
  assertNoFileDomEffectsIgnoringAttempt(fixture);
});

function assertNoFileDomEffectsIgnoringAttempt(fixture) {
  assert.equal(fixture.env.state.fileAssignments?.length ?? 0, 0);
  for (const control of fixture.controls) {
    assert.deepEqual(control.files, []);
    assert.deepEqual(control.events, []);
  }
}
