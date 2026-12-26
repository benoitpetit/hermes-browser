import assert from 'node:assert/strict';
import test from 'node:test';
import { createHistoryHandler } from '../extension/history.mjs';
import { redactHistoryItem, redactUrl } from '../extension/helpers.mjs';
import { redactTitleText } from '../extension/metadata-policy.mjs';
import { assertHttpOnlyUrl } from '../extension/url-policy.mjs';
import { EXTENSION_ALLOWLIST } from '../scripts/release-allowlists.mjs';
import { loadBackground } from './extension-background-harness.mjs';

const rawUrl = 'https://app.example.test/article?token=secret-token-1234&safe=1';
const rawTitle = 'Synthetic history title secret-token-1234';

function directFixture() {
  const calls = [];
  let items = [];
  const history = {
    async search(params) {
      calls.push({ method: 'search', params });
      return items;
    },
    async addUrl(params) {
      calls.push({ method: 'addUrl', params });
    },
    async deleteUrl(params) {
      calls.push({ method: 'deleteUrl', params });
    },
    async deleteRange(params) {
      calls.push({ method: 'deleteRange', params });
    },
  };
  return {
    handler: createHistoryHandler({ history }),
    calls,
    setItems(value) { items = value; },
  };
}

function mappedHistoryItem(item) {
  return {
    id: item.id,
    url: item.url,
    title: item.title ?? '',
    visit_count: item.visitCount ?? 0,
    last_visit_time: item.lastVisitTime ?? 0,
  };
}

function redactedHistoryItem(item) {
  const mapped = mappedHistoryItem(item);
  return { ...redactHistoryItem(mapped), title: redactTitleText(String(mapped.title ?? ''), 300) };
}

test('MAIN-01 history MV3 list preserves search normalization, bounds, and redaction opt-out', async () => {
  const f = directFixture();
  const item = { id: 'h1', url: rawUrl, title: rawTitle, visitCount: 3, lastVisitTime: 123 };
  f.setItems([item]);
  const result = await f.handler.list({ query: 'docs', startTime: '100', endTime: '200', maxResults: 2000 });
  assert.deepEqual(f.calls[0], {
    method: 'search',
    params: { text: 'docs', startTime: 100, endTime: 200, maxResults: 1000 },
  });
  assert.deepEqual(result, { history: [redactedHistoryItem(item)] });

  const exact = await f.handler.list({ redact: false });
  assert.deepEqual(exact, { history: [mappedHistoryItem(item)] });
  assert.deepEqual(f.calls[1].params, { maxResults: 100 });

  await f.handler.list({ query: '', startTime: 0, endTime: 0, maxResults: 0 });
  assert.deepEqual(f.calls[2].params, { startTime: 0, endTime: 0, maxResults: 1 });
  assert.equal('text' in f.calls[2].params, false);
});

test('MAIN-01 history MV3 add/delete preserve URL policy, API branches, and result shapes', async () => {
  const f = directFixture();
  const url = 'https://example.com/article';
  const added = await f.handler.add({ url });
  const normalized = assertHttpOnlyUrl(url, { surface: 'browser.history_add' });
  assert.deepEqual(f.calls[0], { method: 'addUrl', params: { url: normalized } });
  assert.deepEqual(added, { url: redactUrl(normalized), added: true });

  for (const bad of ['file:///etc/passwd', 'javascript:alert(1)']) {
    await assert.rejects(f.handler.add({ url: bad }), /http and https/i);
  }
  assert.equal(f.calls.length, 1, 'invalid add URLs never reach chrome.history');

  const deleted = await f.handler.delete({ url });
  assert.deepEqual(f.calls[1], { method: 'deleteUrl', params: { url: normalized } });
  assert.deepEqual(deleted, { deleted: true, url: normalized, range: null });

  const range = await f.handler.delete({ startTime: '10', endTime: '20' });
  assert.deepEqual(f.calls[2], { method: 'deleteRange', params: { startTime: 10, endTime: 20 } });
  assert.deepEqual(range, { deleted: true, url: null, range: { startTime: 10, endTime: 20 } });

  await assert.rejects(f.handler.delete({ url: 'javascript:alert(1)' }), /http and https/i);
  assert.equal(f.calls.length, 3, 'invalid delete URLs never reach chrome.history');
});

test('MAIN-01 real extension dispatch preserves history list/add/delete and release input', async () => {
  assert.equal(EXTENSION_ALLOWLIST.includes('history.mjs'), true);
  const item = { id: 'h1', url: rawUrl, title: rawTitle, visitCount: 2, lastVisitTime: 123 };
  const env = await loadBackground({ history: [item] });

  const listed = await env.request('browser.history_list', { maxResults: 500 });
  assert.deepEqual(listed, { history: [redactedHistoryItem(item)] });
  const exact = await env.request('browser.history_list', { redact: false });
  assert.deepEqual(exact, { history: [mappedHistoryItem(item)] });

  const deleteUrl = 'https://app.example.test/article?token=secret-token-1234&safe=1';
  await assert.rejects(
    env.request('browser.history_delete', { url: deleteUrl }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  assert.equal(env.state.history.length, 1);
  const plan = await env.request('browser.history_delete', { url: deleteUrl, dry_run: true });
  assert.equal(plan.dry_run, true);
  assert.equal(plan.confirm_required, true);
  assert.equal(env.state.history.length, 1);

  const added = await env.request('browser.history_add', { url: 'https://example.com/new', confirm: true });
  assert.equal(added.added, true);
  assert.equal(env.state.history.length, 2);
  await assert.rejects(
    env.request('browser.history_add', { url: 'file:///etc/passwd', confirm: true }),
    /http and https/i,
  );
  assert.equal(env.state.history.length, 2);

  const deleted = await env.request('browser.history_delete', { url: deleteUrl, confirm: true });
  assert.equal(deleted.deleted, true);
  assert.equal(deleted.url, deleteUrl);
  assert.equal(env.state.history.some((entry) => entry.url === deleteUrl), false);

  const range = await env.request('browser.history_delete', { startTime: 10, endTime: 20, confirm: true });
  assert.deepEqual(range, { deleted: true, url: null, range: { startTime: 10, endTime: 20 } });
});

test('MAIN-01 history production adapter preserves Chrome API receivers', async () => {
  const env = await loadBackground({ history: [] });
  const calls = [];
  for (const method of ['search', 'addUrl', 'deleteUrl', 'deleteRange']) {
    const original = env.chrome.history[method];
    env.chrome.history[method] = function (...args) {
      calls.push({ method, receiver: this, args });
      return original.apply(this, args);
    };
  }

  await env.request('browser.history_list', {});
  await env.request('browser.history_add', { url: 'https://example.com/new', confirm: true });
  await env.request('browser.history_delete', { url: 'https://example.com/new', confirm: true });
  await env.request('browser.history_delete', { startTime: 10, endTime: 20, confirm: true });

  assert.deepEqual(calls.map((call) => call.method), ['search', 'addUrl', 'deleteUrl', 'deleteRange']);
  for (const call of calls) {
    assert.equal(call.receiver, env.chrome.history, `${call.method} must retain the chrome.history receiver`);
  }
});
