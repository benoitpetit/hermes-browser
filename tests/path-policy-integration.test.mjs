import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { createWatcherManager } from '../src/watch.mjs';
import { registerIsolation } from './test-isolation.mjs';

const pdfBroker = {
  agentTabIds: new Set([1]),
  status: () => ({ connected: true, attachedTabs: [{ id: 1 }] }),
  request: async (method, params) => {
    if (method === 'browser.tabs') {
      return [{ id: 1, attached: true, selected: true, url: 'https://example.test/', title: 'PDF', target_id: 'TARGET-1' }];
    }
    return { base64: Buffer.from('pdf').toString('base64'), tab_id: params?.tab_id ?? 1 };
  },
};

const emptyBroker = {
  status: () => ({ connected: false, attachedTabs: [] }),
  request: async () => {
    throw new Error('broker should not be called for rejected output paths');
  },
};

test('browser_pdf rejects an output directory outside the allowed roots', async (t) => {
  const iso = registerIsolation(t);
  const tools = iso.trackTools(createBrowserTools(pdfBroker, iso.toolOptions()));
  await assert.rejects(
    tools.get('browser_pdf').handler({ tab_id: 1, output_dir: '/etc/hermes-browser-path-policy', confirm: true }),
    /outside the allowed output roots/,
  );
});

test('browser_pdf writes inside a configured output root', async (t) => {
  const iso = registerIsolation(t);
  const allowed = await mkdtemp(path.join(tmpdir(), 'hermes-pdf-root-'));
  try {
    const tools = iso.trackTools(createBrowserTools(pdfBroker, iso.toolOptions({
      env: { HERMES_BROWSER_OUTPUT_ROOT: allowed },
    })));
    const result = await tools.get('browser_pdf').handler({ tab_id: 1, output_dir: allowed, confirm: true });
    assert.equal(path.dirname(result.path), await realpath(allowed));
    assert.equal((await readFile(result.path, 'utf8')).length, 3);
  } finally {
    await rm(allowed, { recursive: true, force: true });
  }
});

test('browser_capture_case rejects an output directory outside the allowed roots', async (t) => {
  const iso = registerIsolation(t);
  const tools = iso.trackTools(createBrowserTools(emptyBroker, iso.toolOptions()));
  await assert.rejects(
    tools.get('browser_capture_case').handler({ tab_id: 1, output_dir: '/etc/hermes-browser-path-policy', confirm: true }),
    /outside the allowed output roots/,
  );
});

test('watchers reject an output directory outside the allowed roots', async () => {
  const allowed = await mkdtemp(path.join(tmpdir(), 'hermes-watch-root-'));
  const outside = await mkdtemp(path.join(tmpdir(), 'hermes-watch-outside-'));
  try {
    const managers = createWatcherManager({ broker: emptyBroker, allowedRoots: [allowed] });
    await assert.rejects(
      managers.start({ tab_id: 1, output_dir: outside, duration_ms: 100 }),
      /outside the allowed output roots/,
    );
  } finally {
    await rm(allowed, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('history, bookmarks, and cookies default to redaction and forward opt-out', async (t) => {
  const iso = registerIsolation(t);
  const calls = [];
  const broker = {
    status: () => ({ connected: false, attachedTabs: [] }),
    request: async (method, params) => {
      calls.push([method, params]);
      return { history: [], bookmarks: [], cookies: [] };
    },
  };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions()));

  await tools.get('browser_history_list').handler({});
  assert.equal(calls.at(-1)[1].redact, true);
  await tools.get('browser_history_list').handler({ redact: false });
  assert.equal(calls.at(-1)[1].redact, false);

  await tools.get('browser_bookmarks_list').handler({ query: 'docs' });
  assert.equal(calls.at(-1)[1].redact, true);
  assert.equal(calls.at(-1)[1].query, 'docs');
  await tools.get('browser_bookmarks_list').handler({ query: 'docs', redact: false });
  assert.equal(calls.at(-1)[1].redact, false);

  await tools.get('browser_cookies_list').handler({});
  assert.equal(calls.at(-1)[1].redact, true);
  await tools.get('browser_cookies_list').handler({ redact: false });
  assert.equal(calls.at(-1)[1].redact, false);
});