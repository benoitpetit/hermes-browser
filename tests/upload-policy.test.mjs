import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, truncate, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

const MiB = 1024 * 1024;

async function fixture(t, { inputRoot = true } = {}) {
  const iso = registerIsolation(t, { prefix: 'hermes-upload-policy-' });
  const home = iso.root;
  const root = path.join(home, 'inputs');
  const outside = path.join(home, 'outside');
  await Promise.all([mkdir(root), mkdir(outside)]);
  const broker = {
    agentTabIds: new Set(),
    calls: [],
    status: () => ({
      connected: true,
      attachedTabs: [{ id: 1, attached: true, selected: true, target_id: 'synthetic-upload-target-1' }],
    }),
    request(method, params) {
      this.calls.push({ method, params });
      if (method === 'browser.tabs') {
        return Promise.resolve([{
          id: 1,
          attached: true,
          selected: true,
          target_id: 'synthetic-upload-target-1',
          url: 'https://example.test/',
          title: 'Synthetic upload tab',
        }]);
      }
      if (method === 'browser.upload') {
        return Promise.resolve({
          tab_id: params.tab_id,
          ref: params.ref,
          uploaded: params.files.length,
          files: params.files.map((file, index) => ({ name: `fixture-${index}.txt`, size: 7 })),
        });
      }
      return Promise.resolve({ method, params });
    },
  };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions(
    inputRoot ? { env: { HERMES_BROWSER_INPUT_ROOT: root } } : {},
  )));
  return { home, root, outside, env: iso.env, broker, tools };
}

test('SEC-01 browser_upload requires confirmation before any broker call', async (t) => {
  const { root, broker, tools } = await fixture(t);
  const file = path.join(root, 'fixture.txt');
  await writeFile(file, 'fixture');

  await assert.rejects(
    tools.get('browser_upload').handler({ tab_id: 1, ref: 'e1', files: [file] }),
    /confirm/i,
  );
  assert.equal(broker.calls.length, 0);
});

test('SEC-01 browser_upload requires an explicit input root', async (t) => {
  const { root, broker, tools } = await fixture(t, { inputRoot: false });
  const file = path.join(root, 'fixture.txt');
  await writeFile(file, 'fixture');

  await assert.rejects(
    tools.get('browser_upload').handler({ tab_id: 1, ref: 'e1', files: [file], confirm: true }),
    /HERMES_BROWSER_INPUT_ROOT/,
  );
  assert.equal(broker.calls.length, 0);
});

test('SEC-01 browser_upload rejects outside roots and enforces file/batch byte limits', async (t) => {
  const { root, outside, broker, tools } = await fixture(t);
  const outsideFile = path.join(outside, 'outside.txt');
  await writeFile(outsideFile, 'outside');
  await assert.rejects(
    tools.get('browser_upload').handler({ tab_id: 1, ref: 'e1', files: [outsideFile], confirm: true }),
    /outside the allowed input roots/i,
  );

  const oversized = path.join(root, 'oversized.txt');
  await writeFile(oversized, 'x');
  await truncate(oversized, 50 * MiB + 1);
  await assert.rejects(
    tools.get('browser_upload').handler({ tab_id: 1, ref: 'e1', files: [oversized], confirm: true }),
    /exceeds the 52428800-byte limit/i,
  );

  const batch = [];
  for (let index = 0; index < 5; index += 1) {
    const file = path.join(root, `batch-${index}.txt`);
    await writeFile(file, 'x');
    await truncate(file, 45 * MiB);
    batch.push(file);
  }
  await assert.rejects(
    tools.get('browser_upload').handler({ tab_id: 1, ref: 'e1', files: batch, confirm: true }),
    /200 MiB|209715200|batch/i,
  );
  assert.equal(broker.calls.length, 0);
});

test('SEC-01 allowed upload forwards canonical roots and omits local paths from results, recordings, and audit', async (t) => {
  const { home, root, broker, tools } = await fixture(t);
  const file = path.join(root, 'fixture.txt');
  await writeFile(file, 'fixture');
  const started = await tools.get('browser_record').handler({ action: 'start', tab_id: 1, name: 'upload-test', confirm: true });

  const result = await tools.get('browser_upload').handler({ tab_id: 1, ref: 'e1', files: [file], confirm: true });
  assert.equal(result.uploaded, 1);
  assert.equal(JSON.stringify(result).includes(root), false);
  const uploadCalls = broker.calls.filter((call) => call.method === 'browser.upload');
  assert.equal(uploadCalls.length, 1);
  assert.equal(uploadCalls[0].params.confirm, true);
  assert.deepEqual(uploadCalls[0].params.input_roots, [root]);
  assert.deepEqual(uploadCalls[0].params.files, [file]);

  const stopped = await tools.get('browser_record').handler({ action: 'stop', recording_id: started.recording_id, confirm: true });
  assert.equal(JSON.stringify(stopped).includes(root), false);
  assert.equal(stopped.steps.some((step) => step.action === 'browser_upload'), false);
  const auditText = await readFile(path.join(home, 'audit', 'audit.jsonl'), 'utf8');
  assert.equal(auditText.includes(root), false);
  assert.equal(auditText.includes(file), false);
});
