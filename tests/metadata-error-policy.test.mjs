import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { ERROR_CODES, toolError, toolErrorResult } from '../src/errors.mjs';
import { registerIsolation } from './test-isolation.mjs';
import { testPosix } from './platform-boundary.mjs';

// PRIV-02 regression fixtures: synthetic canaries in URLs, titles, nested
// tab/window objects, and filesystem/broker errors. No real credentials,
// paths, or page data are used anywhere in this file.
const URL_CANARY = 'canaryurl7f3a9d2c1e8b';
const TITLE_CANARY = 'canarytitle4b8f2a6d9c1e';
const PATH_CANARY = 'payroll-canary-3f9a7d1c';
const SECRET_URL = `https://user:${URL_CANARY}@example.test/login?token=${URL_CANARY}&session=${URL_CANARY}&safe=1`;
const SECRET_TITLE = `Invoice ${TITLE_CANARY} due https://example.test/pay?token=${URL_CANARY}`;
const SECRET_PATH = `/home/ben/private/${PATH_CANARY}.pdf`;
const PAIRING_TOKEN = 'a'.repeat(64);

const policy = () => import('../extension/metadata-policy.mjs');

function assertNoCanaries(value, label) {
  const serialized = JSON.stringify(value);
  assert.ok(!serialized.includes(URL_CANARY), `${label} leaked the URL canary: ${serialized}`);
  assert.ok(!serialized.includes(TITLE_CANARY), `${label} leaked the title canary: ${serialized}`);
  assert.ok(!serialized.includes(PATH_CANARY), `${label} leaked the path canary: ${serialized}`);
  assert.ok(!serialized.includes('/home/ben/private'), `${label} leaked an absolute path: ${serialized}`);
}

function fakeBroker(respond, status = { connected: false, attachedTabs: [] }) {
  return {
    agentTabIds: new Set(),
    calls: [],
    status: () => status,
    request(method, params) {
      this.calls.push({ method, params });
      return Promise.resolve(respond(method, params));
    },
  };
}

async function tempDirs(t) {
  // Delegate to the shared isolation fixture so every test gets a synthetic
  // root plus a sanitized env (no inherited HERMES_BROWSER_*), and tools are
  // disposed before the root is removed. The returned object intentionally
  // exposes root/stateDir/auditDir so existing `dirs.*` references keep working.
  return registerIsolation(t, { prefix: 'hermes-priv02-' });
}

test('PRIV-02 module: redactTabRecord redacts URL and title canaries and preserves shape', async () => {
  const { redactTabRecord } = await policy();
  const tab = {
    id: 7,
    title: SECRET_TITLE,
    url: SECRET_URL,
    pendingUrl: SECRET_URL,
    active: true,
    windowId: 3,
    nested: { keep: 'me' },
  };
  const redacted = redactTabRecord(tab);
  assertNoCanaries(redacted, 'redactTabRecord');
  assert.equal(redacted.id, 7);
  assert.equal(redacted.active, true);
  assert.equal(redacted.windowId, 3);
  assert.deepEqual(redacted.nested, { keep: 'me' });
  assert.match(redacted.url, /REDACTED/);
  assert.ok(redacted.url.length <= 2000, 'url stays bounded');
  assert.ok(redacted.title.length <= 300, 'title stays bounded');
  // The input object is not mutated.
  assert.equal(tab.url, SECRET_URL);
  assert.equal(tab.title, SECRET_TITLE);
});

test('PRIV-02 module: redactTabRecord is an identity no-op for safe records', async () => {
  const { redactTabRecord } = await policy();
  const tab = { id: 1, title: 'Example Domain', url: 'https://example.test/', active: true };
  assert.equal(redactTabRecord(tab), tab, 'safe records keep object identity');
  assert.equal(redactTabRecord({ method: 'browser.tabs', params: undefined }) && true, true);
  const passthrough = { method: 'browser.tabs', params: undefined };
  assert.equal(redactTabRecord(passthrough), passthrough);
});

test('PRIV-02 module: redactWindowRecord redacts nested tab arrays', async () => {
  const { redactWindowRecord } = await policy();
  const win = {
    id: 11,
    focused: true,
    incognito: false,
    tabs: [
      { id: 1, url: SECRET_URL, title: SECRET_TITLE, active: true },
      { id: 2, url: 'https://example.test/', title: 'Safe', active: false },
    ],
  };
  const redacted = redactWindowRecord(win);
  assertNoCanaries(redacted, 'redactWindowRecord');
  assert.equal(redacted.id, 11);
  assert.equal(redacted.focused, true);
  assert.equal(redacted.tabs.length, 2);
  assert.equal(redacted.tabs[1].url, 'https://example.test/');
  assert.equal(redacted.tabs[1].title, 'Safe');
  assert.equal(win.tabs[0].url, SECRET_URL, 'input not mutated');
});

test('PRIV-02 module: redactTitleText covers credential and secret-query canaries and stays bounded', async () => {
  const { redactTitleText } = await policy();
  assertNoCanaries(redactTitleText(SECRET_TITLE), 'redactTitleText');
  // Inline key:value secrets use the canonical redactBodyText coverage
  // (access_token/password/secret/session/api_key); secret query parameters
  // inside embedded URLs are covered by the canonical redactUrl.
  assertNoCanaries(redactTitleText(`access_token=${URL_CANARY}`), 'inline access_token title');
  assertNoCanaries(redactTitleText(`password: ${TITLE_CANARY}`), 'inline password title');
  assertNoCanaries(redactTitleText(`session=${TITLE_CANARY}`), 'inline session title');
  assertNoCanaries(redactTitleText(`see https://example.test/cb?token=${URL_CANARY}&state=1`), 'secret-query URL title');
  assertNoCanaries(redactTitleText(URL_CANARY), 'bare token title');
  assert.equal(redactTitleText('Example Domain'), 'Example Domain', 'safe titles are unchanged');
  assert.ok(redactTitleText('x'.repeat(10000)).length <= 300, 'titles stay bounded');
  assert.equal(redactTitleText(null), '');
  assert.equal(redactTitleText(undefined), '');
});

test('PRIV-02 module: sanitizeErrorText scrubs absolute paths, file URLs, and secret URLs', async () => {
  const { sanitizeErrorText, LOCAL_PATH_PLACEHOLDER } = await policy();
  const fsError = `ENOENT: no such file or directory, open '${SECRET_PATH}'`;
  const sanitized = sanitizeErrorText(fsError);
  assertNoCanaries(sanitized, 'sanitizeErrorText fs error');
  assert.match(sanitized, /ENOENT/);
  assert.ok(sanitized.includes(LOCAL_PATH_PLACEHOLDER), sanitized);

  const urlError = `Navigation failed: ${SECRET_URL}`;
  assertNoCanaries(sanitizeErrorText(urlError), 'sanitizeErrorText url error');

  const fileUrlError = `Could not read file://${SECRET_PATH}`;
  assertNoCanaries(sanitizeErrorText(fileUrlError), 'sanitizeErrorText file url');

  const windowsPath = 'EACCES: permission denied, open \'C:\\Users\\ben\\private\\payroll-canary-3f9a7d1c.pdf\'';
  assertNoCanaries(sanitizeErrorText(windowsPath), 'sanitizeErrorText windows path');

  // Ordinary error text must never be mangled by over-eager secret detection.
  assert.equal(
    sanitizeErrorText('browser_storage dry_run supports clear/set/delete, cache eviction, or SW update/unregister/skip_waiting only.'),
    'browser_storage dry_run supports clear/set/delete, cache eviction, or SW update/unregister/skip_waiting only.',
  );

  assert.ok(sanitizeErrorText(`${SECRET_PATH} ${'x'.repeat(10000)}`).length <= 600, 'error text stays bounded');
});

test('PRIV-02 module: sanitizeErrorText leaves safe messages byte-identical', async () => {
  const { sanitizeErrorText } = await policy();
  const safe = [
    'Tab not found. Call browser_tabs and choose a current tab_id.',
    'browser_downloads_clear requires all: true.',
    'No attached tabs. Click the Hermes Browser toolbar icon in Chrome.',
    'bookmarks import file is outside the allowed output roots. Choose a path under the current directory or the system temp directory, or set HERMES_BROWSER_OUTPUT_ROOT.',
    'browser_trace requires Chrome remote debugging at http://127.0.0.1:9222 (--remote-debugging-port=9222).',
    'Recording not found.',
  ];
  for (const message of safe) {
    assert.equal(sanitizeErrorText(message), message, `safe message changed: ${message}`);
  }
});

test('PRIV-02 module: sanitizeToolError preserves structured codes and is a no-op for safe errors', async () => {
  const { sanitizeToolError } = await policy();
  const safe = new Error('Tab not found. Call browser_tabs and choose a current tab_id.');
  assert.equal(sanitizeToolError(safe), safe, 'safe errors keep identity');

  const coded = Object.assign(new Error(`ENOENT: no such file or directory, open '${SECRET_PATH}'`), { code: 'ENOENT' });
  const sanitized = sanitizeToolError(coded);
  assert.notEqual(sanitized, coded);
  assert.equal(sanitized.code, 'ENOENT', 'structured code preserved');
  assertNoCanaries(sanitized.message, 'sanitizeToolError');

  const toolError = Object.assign(new Error(`failed at ${SECRET_PATH}`), { name: 'ToolError', code: 'INTERNAL_ERROR', category: 'tool' });
  const sanitizedTool = sanitizeToolError(toolError);
  assert.equal(sanitizedTool.name, 'ToolError');
  assert.equal(sanitizedTool.code, 'INTERNAL_ERROR');
  assert.equal(sanitizedTool.category, 'tool');
  assertNoCanaries(sanitizedTool.message, 'sanitizeToolError ToolError');
});

test('PRIV-02 sanitized ToolError preserves its MCP structured classification', async () => {
  const { sanitizeToolError } = await policy();
  const original = toolError(ERROR_CODES.CONFIRM_REQUIRED, `Confirm before opening ${SECRET_PATH}`, {
    category: 'confirmation',
    tool: 'browser_synthetic',
    details: `Input was ${SECRET_PATH}`,
  });
  const result = toolErrorResult(sanitizeToolError(original));
  assert.equal(result.structuredContent.code, ERROR_CODES.CONFIRM_REQUIRED);
  assert.equal(result.structuredContent.category, 'confirmation');
  assert.equal(result.structuredContent.tool, 'browser_synthetic');
  assertNoCanaries(result, 'sanitized ToolError MCP result');
});

test('PRIV-02 sanitized ToolError carries top-level code PLUS root cause (causeCode/collection) without leaking paths', async () => {
  const { sanitizeToolError } = await policy();
  // A recoveryRequiredError-pattern ToolError: top-level recovery code with the
  // root cause as additive causeCode, plus a collection. The message carries a
  // path canary that must be scrubbed while the safe metadata survives.
  const original = toolError(ERROR_CODES.STATE_RECOVERY_REQUIRED, `State collection unavailable after STATE_MALFORMED_JSON at ${SECRET_PATH}`, {
    category: 'state',
    recoveryRequired: true,
    causeCode: 'STATE_MALFORMED_JSON',
    collection: 'recordings',
  });
  const sanitized = sanitizeToolError(original);
  assertNoCanaries(sanitized.message, 'sanitizeToolError causeCode ToolError');
  const result = toolErrorResult(sanitized);
  assert.equal(result.structuredContent.code, 'STATE_RECOVERY_REQUIRED', 'top-level code survives sanitize -> toolErrorResult');
  assert.equal(result.structuredContent.causeCode, 'STATE_MALFORMED_JSON', 'root cause causeCode survives sanitize -> toolErrorResult');
  assert.equal(result.structuredContent.collection, 'recordings', 'collection survives sanitize -> toolErrorResult');
  assert.equal(result.structuredContent.recoveryRequired, true);
  assertNoCanaries(result, 'sanitized causeCode ToolError MCP result');
});

test('PRIV-02 module: redaction is idempotent for server-side re-redaction', async () => {
  const { redactTabRecord, redactTitleText, sanitizeErrorText } = await policy();
  const once = redactTabRecord({ id: 1, url: SECRET_URL, title: SECRET_TITLE });
  const twice = redactTabRecord(once);
  assert.deepEqual(twice, once, 're-redaction is stable');
  assert.equal(redactTitleText(redactTitleText(SECRET_TITLE)), redactTitleText(SECRET_TITLE));
  assert.equal(sanitizeErrorText(sanitizeErrorText(`open '${SECRET_PATH}'`)), sanitizeErrorText(`open '${SECRET_PATH}'`));
});

test('PRIV-02 browser_tabs passthrough re-redacts raw tab objects server-side', async (t) => {
  const dirs = await tempDirs(t);
  const broker = fakeBroker(() => ([
    { id: 1, title: SECRET_TITLE, url: SECRET_URL, active: true, window_id: 3, selected: true, attached: true, controllable: true },
    { id: 2, title: 'Safe', url: 'https://example.test/', active: false, window_id: 3, selected: false, attached: false, controllable: true },
  ]));
  const tools = dirs.trackTools(createBrowserTools(broker, dirs.toolOptions({ audit: false })));
  const result = await tools.get('browser_tabs').handler();
  assertNoCanaries(result, 'browser_tabs');
  assert.equal(result.length, 2);
  assert.equal(result[0].id, 1);
  assert.equal(result[0].active, true);
  assert.equal(result[0].window_id, 3);
  assert.equal(result[1].url, 'https://example.test/');
  assert.equal(result[1].title, 'Safe');
});

test('PRIV-02 browser_tabs passthrough keeps already-redacted extension output stable', async (t) => {
  const dirs = await tempDirs(t);
  const { redactUrl } = await import('../extension/helpers.mjs');
  const preRedacted = [
    { id: 1, title: 'Example', url: redactUrl(SECRET_URL).slice(0, 2000), active: true, selected: true },
  ];
  const broker = fakeBroker(() => preRedacted);
  const tools = dirs.trackTools(createBrowserTools(broker, dirs.toolOptions({ audit: false })));
  const result = await tools.get('browser_tabs').handler();
  assertNoCanaries(result, 'browser_tabs pre-redacted');
  assert.deepEqual(result, preRedacted, 'server re-redaction does not alter extension-redacted rows');
});

test('PRIV-02 browser_emulate passthrough redacts returned tab url and title', async (t) => {
  const dirs = await tempDirs(t);
  const broker = fakeBroker(() => ({
    tab_id: 7,
    target_id: 'target-1',
    emulated: { width: 390, height: 844 },
    warnings: [],
    url: SECRET_URL,
    title: SECRET_TITLE,
  }));
  const tools = dirs.trackTools(createBrowserTools(broker, dirs.toolOptions({ audit: false })));
  const result = await tools.get('browser_emulate').handler({ tab_id: 7, width: 390, height: 844 });
  assertNoCanaries(result, 'browser_emulate');
  assert.equal(result.tab_id, 7);
  assert.equal(result.target_id, 'target-1');
  assert.deepEqual(result.emulated, { width: 390, height: 844 });
});

test('PRIV-02 browser_windows_open passthrough redacts nested window tab objects', async (t) => {
  const dirs = await tempDirs(t);
  const broker = fakeBroker(() => ({
    window_id: 11,
    window: {
      id: 11,
      focused: true,
      incognito: false,
      state: 'normal',
      tabs: [{ id: 21, url: SECRET_URL, title: SECRET_TITLE, active: true, index: 0 }],
    },
  }));
  const tools = dirs.trackTools(createBrowserTools(broker, dirs.toolOptions({ audit: false })));
  const result = await tools.get('browser_windows_open').handler({ url: 'https://example.test/' });
  assertNoCanaries(result, 'browser_windows_open');
  assert.equal(result.window_id, 11);
  assert.equal(result.window.id, 11);
  assert.equal(result.window.focused, true);
  assert.equal(result.window.tabs.length, 1);
  assert.equal(result.window.tabs[0].id, 21);
});

test('PRIV-02 browser_downloads passthrough redacts URLs and preserves download metadata', async (t) => {
  const dirs = await tempDirs(t);
  const broker = fakeBroker(() => ([
    { id: 5, state: 'complete', mime: 'application/pdf', total_bytes: 100, received_bytes: 100, paused: false, danger: 'safe', interrupt_reason: null, url: SECRET_URL },
  ]));
  const tools = dirs.trackTools(createBrowserTools(broker, dirs.toolOptions({ audit: false })));
  const result = await tools.get('browser_downloads').handler({ limit: 20 });
  assertNoCanaries(result, 'browser_downloads');
  assert.equal(result[0].id, 5);
  assert.equal(result[0].state, 'complete');
  assert.equal(result[0].received_bytes, 100);
  assert.equal(result[0].mime, 'application/pdf');
});

test('PRIV-02 browser_status redacts attached tab titles and URLs', async (t) => {
  const dirs = await tempDirs(t);
  const status = {
    connected: true,
    attachedTabs: [{ id: 4, title: SECRET_TITLE, url: SECRET_URL, selected: true }],
  };
  const broker = fakeBroker(() => ({}), status);
  const tools = dirs.trackTools(createBrowserTools(broker, dirs.toolOptions({ audit: false })));
  const result = await tools.get('browser_status').handler();
  assertNoCanaries(result, 'browser_status');
  assert.equal(result.connected, true);
  assert.equal(result.attachedTabs.length, 1);
  assert.equal(result.attachedTabs[0].id, 4);
  assert.equal(result.attachedTabs[0].selected, true);
});

test('PRIV-02 browser_sessions redacts titles and URLs including nested window tabs', async (t) => {
  const dirs = await tempDirs(t);
  const broker = fakeBroker(() => ({
    sessions: [
      { kind: 'tab', session_id: 's1', title: SECRET_TITLE, url: SECRET_URL, window_id: 3 },
      { kind: 'window', session_id: 's2', tabs: [{ title: SECRET_TITLE, url: SECRET_URL }] },
    ],
  }));
  const tools = dirs.trackTools(createBrowserTools(broker, dirs.toolOptions({ audit: false })));
  const result = await tools.get('browser_sessions').handler({ action: 'list' });
  assertNoCanaries(result, 'browser_sessions');
  assert.equal(result.sessions.length, 2);
  assert.equal(result.sessions[0].session_id, 's1');
  assert.equal(result.sessions[1].tabs.length, 1);
});

test('PRIV-02 browser_tabs_search, browser_tabs_open, and browser_tabs_duplicate redact tab objects', async (t) => {
  const dirs = await tempDirs(t);
  const broker = fakeBroker((method) => {
    if (method === 'browser.tabs.search') return { tabs: [{ id: 1, title: SECRET_TITLE, url: SECRET_URL, selected: true, attached: true }] };
    if (method === 'browser.tabs.open') return { id: 9, title: SECRET_TITLE, url: SECRET_URL, active: true, selected: true, attached: true };
    if (method === 'browser.tabs.duplicate') return { tab_id: 1, new_tab_id: 10, tab: { id: 10, title: SECRET_TITLE, url: SECRET_URL } };
    return {};
  });
  const tools = dirs.trackTools(createBrowserTools(broker, dirs.toolOptions({ audit: false })));

  const search = await tools.get('browser_tabs_search').handler({ query: 'x' });
  assertNoCanaries(search, 'browser_tabs_search');
  assert.equal(search.tabs[0].id, 1);

  const opened = await tools.get('browser_tabs_open').handler({ url: 'https://example.test/', confirm: true });
  assertNoCanaries(opened, 'browser_tabs_open');
  assert.equal(opened.id, 9);
  assert.ok(broker.agentTabIds.has(9), 'agent tab tracking still works');

  const duplicated = await tools.get('browser_tabs_duplicate').handler({ tab_id: 1, confirm: true });
  assertNoCanaries(duplicated, 'browser_tabs_duplicate');
  assert.equal(duplicated.new_tab_id, 10);
  assert.equal(duplicated.tab.id, 10);
});

test('PRIV-02 browser_downloads_pause and resume sanitize embedded error strings', async (t) => {
  const dirs = await tempDirs(t);
  const broker = fakeBroker(() => ({
    download_id: '5',
    paused: false,
    state: 'in_progress',
    error: `Failed to pause download '${SECRET_PATH}': disk error at ${SECRET_URL}`,
  }));
  const tools = dirs.trackTools(createBrowserTools(broker, dirs.toolOptions({ audit: false })));
  for (const name of ['browser_downloads_pause', 'browser_downloads_resume']) {
    const result = await tools.get(name).handler({ download_id: '5', confirm: true });
    assertNoCanaries(result, name);
    assert.equal(result.download_id, '5');
    assert.equal(result.paused, false);
    assert.equal(typeof result.error, 'string');
  }
});

test('PRIV-02 browser_tab_groups redacts returned tab URLs', async (t) => {
  const dirs = await tempDirs(t);
  const broker = fakeBroker(() => ({ saved_id: 'group_1', tab_urls: [SECRET_URL, 'https://example.test/'] }));
  const tools = dirs.trackTools(createBrowserTools(broker, dirs.toolOptions({ audit: false })));
  const result = await tools.get('browser_tab_groups').handler({ action: 'reorder', saved_id: 'group_1', tab_order: [SECRET_URL], confirm: true });
  assertNoCanaries(result, 'browser_tab_groups');
  assert.equal(result.saved_id, 'group_1');
  assert.equal(result.tab_urls.length, 2);
  assert.equal(result.tab_urls[1], 'https://example.test/');
});

test('PRIV-02 browser_performance redacts resource URLs in json metrics', async (t) => {
  const dirs = await tempDirs(t);
  const broker = fakeBroker((method) => {
    if (method === 'browser.tabs') return [{
      id: 1,
      selected: true,
      attached: true,
      target_id: 'synthetic-performance-target-1',
      url: 'https://example.test/',
      title: 'Safe',
    }];
    if (method === 'browser.evaluate') {
      return {
        result: {
          duration_ms: 5,
          resources: [{ name: SECRET_URL, initiatorType: 'fetch', duration: 1, transferSize: 10, startTime: 0 }],
          long_tasks: [],
          vitals: { lcp: null, cls: 0, inp: null },
          memory: null,
        },
      };
    }
    return {};
  });
  const tools = dirs.trackTools(createBrowserTools(broker, dirs.toolOptions({ audit: false })));
  const result = await tools.get('browser_performance').handler({ tab_id: 1, action: 'metrics', format: 'json', duration_ms: 100 });
  assertNoCanaries(result, 'browser_performance');
  assert.equal(result.resources.length, 1);
  assert.equal(result.resources[0].initiatorType, 'fetch');
  assert.equal(result.tab_id, 1);
});

test('PRIV-02 browser_pair returns the token but never the local tokenPath', async (t) => {
  const dirs = await tempDirs(t);
  const { LOCAL_TOKEN_PATH_PLACEHOLDER } = await policy();
  const tools = dirs.trackTools(createBrowserTools(fakeBroker(() => ({})), dirs.toolOptions({
    audit: false,
    loadToken: () => PAIRING_TOKEN,
    tokenPath: '/tmp/hermes-browser/bridge-token',
    tokenConfigured: true,
    detectExtension: () => ({ detected: false, profiles: [], rootsScanned: 0, note: 'none' }),
  })));

  const pair = await tools.get('browser_pair').handler({ confirm: true });
  assert.equal(pair.token, PAIRING_TOKEN, 'the pairing token itself is still returned for the user');
  assert.equal(pair.tokenPath, LOCAL_TOKEN_PATH_PLACEHOLDER);
  assert.ok(!JSON.stringify(pair).includes('/tmp/hermes-browser'), 'no local token path leaks');
  assert.match(pair.instructions, /Never share/i);

  const setup = await tools.get('browser_setup').handler();
  assert.equal(setup.tokenPath, LOCAL_TOKEN_PATH_PLACEHOLDER);
  assert.equal(setup.pairing.tokenPath, LOCAL_TOKEN_PATH_PLACEHOLDER);
  assert.ok(!JSON.stringify(setup).includes('/tmp/hermes-browser'), 'setup leaks no local token path');
  assert.equal('token' in setup, false, 'setup still never returns the token');
});

testPosix('PRIV-02 browser_rotate_token reports rotation without the local tokenPath', async (t) => {
  const dirs = await tempDirs(t);
  const { LOCAL_TOKEN_PATH_PLACEHOLDER } = await policy();
  // Synthetic token file directly under the isolation root (parent exists);
  // the sanitized env carries no inherited HERMES_BROWSER_TOKEN.
  const tokenFile = path.join(dirs.root, 'bridge-token');
  const tools = dirs.trackTools(createBrowserTools(fakeBroker(() => ({})), dirs.toolOptions({
    audit: false,
    tokenConfigured: false,
    env: { HERMES_BROWSER_TOKEN_FILE: tokenFile },
  })));

  const first = await tools.get('browser_pair').handler({ confirm: true });
  assert.match(first.token, /^[0-9a-f]{64}$/);
  assert.equal(first.tokenPath, LOCAL_TOKEN_PATH_PLACEHOLDER);

  const rotated = await tools.get('browser_rotate_token').handler({ confirm: true });
  assert.equal(rotated.rotated, true);
  assert.equal('token' in rotated, false);
  assert.equal(rotated.tokenPath, LOCAL_TOKEN_PATH_PLACEHOLDER);
  assert.ok(!JSON.stringify(rotated).includes(dirs.root), 'rotation result leaks no local path');

  const second = await tools.get('browser_pair').handler({ confirm: true });
  assert.notEqual(second.token, first.token);
  // The token file itself keeps its private permissions (verified via the
  // configured location, not via a leaked result path).
  assert.equal((await stat(tokenFile)).mode & 0o077, 0);
});

test('PRIV-02 filesystem errors do not leak absolute paths through tool handlers', async (t) => {
  const dirs = await tempDirs(t);
  const broker = fakeBroker(() => {
    throw Object.assign(new Error(`ENOENT: no such file or directory, open '${SECRET_PATH}'`), { code: 'ENOENT' });
  });
  const tools = dirs.trackTools(createBrowserTools(broker, dirs.toolOptions({ audit: false })));

  await assert.rejects(
    tools.get('browser_bookmarks_export').handler({ output: path.join(dirs.root, 'bookmarks.json'), confirm: true }),
    (error) => {
      assertNoCanaries(error.message, 'browser_bookmarks_export error');
      assert.match(error.message, /ENOENT/);
      assert.equal(error.code, 'ENOENT', 'structured code preserved');
      return true;
    },
  );

  // The path-policy rejection keeps its safe guidance but drops the absolute path.
  await assert.rejects(
    tools.get('browser_bookmarks_import').handler({ input: '/etc/hermes-browser-import.json', dry_run: true }),
    (error) => {
      assert.match(error.message, /allowed output roots/);
      assert.ok(!error.message.includes('/etc/'), error.message);
      return true;
    },
  );
});

test('PRIV-02 broker errors do not leak secret URLs through tool handlers', async (t) => {
  const dirs = await tempDirs(t);
  const broker = fakeBroker(() => {
    throw new Error(`Navigation failed: ${SECRET_URL}`);
  });
  const tools = dirs.trackTools(createBrowserTools(broker, dirs.toolOptions({ audit: false })));
  await assert.rejects(
    tools.get('browser_evaluate').handler({ tab_id: 1, script: '1+1' }),
    (error) => {
      assertNoCanaries(error.message, 'browser_evaluate error');
      assert.match(error.message, /REDACTED/);
      return true;
    },
  );
});

test('PRIV-02 audit error results exclude path and URL canaries', async (t) => {
  const dirs = await tempDirs(t);
  const broker = fakeBroker(() => {
    throw new Error(`ENOENT: no such file or directory, open '${SECRET_PATH}' at ${SECRET_URL}`);
  });
  const tools = dirs.trackTools(createBrowserTools(broker, dirs.toolOptions()));

  await assert.rejects(tools.get('browser_tabs').handler());
  const listing = await tools.get('browser_audit_log').handler({ action: 'list', limit: 20 });
  const entry = listing.entries.find((candidate) => candidate.tool === 'browser_tabs');
  assert.ok(entry, 'audit log recorded the failed call');
  assertNoCanaries(entry, 'audit error entry');
  assert.equal(entry.result.ok, false);
  assert.equal(typeof entry.result.error, 'string');
});

test('PRIV-02 bookmark and history import failure entries sanitize broker error text', async (t) => {
  const dirs = await tempDirs(t);
  const importFile = path.join(dirs.root, 'import.json');
  await writeFile(importFile, JSON.stringify({
    bookmarks: [{ title: 'Imported', url: 'https://example.test/new' }],
    history: [{ title: 'Imported visit', url: 'https://example.test/visit' }],
  }));
  const broker = fakeBroker(() => {
    throw new Error(`Could not store entry at '${SECRET_PATH}' via ${SECRET_URL}`);
  });
  const tools = dirs.trackTools(createBrowserTools(broker, dirs.toolOptions({ audit: false })));

  const bookmarks = await tools.get('browser_bookmarks_import').handler({ input: importFile, confirm: true });
  assertNoCanaries(bookmarks, 'browser_bookmarks_import');
  assert.equal(bookmarks.imported, 0);
  assert.equal(bookmarks.failed.length, 1);
  assert.equal(typeof bookmarks.failed[0].error, 'string');

  const history = await tools.get('browser_history_import').handler({ input: importFile, confirm: true });
  assertNoCanaries(history, 'browser_history_import');
  assert.equal(history.imported, 0);
  assert.equal(history.failed.length, 1);
});

test('PRIV-02 allowed-operation controls: legitimate artifact paths, payloads, and opt-outs still work', async (t) => {
  const dirs = await tempDirs(t);
  const { redactUrl } = await import('../extension/helpers.mjs');
  const screenshotBase64 = Buffer.from('fake-png-bytes').toString('base64');
  const broker = fakeBroker((method, params) => {
    if (method === 'browser.bookmarks_list') {
      return { bookmarks: [{ id: 'b1', title: 'Example', url: params.redact === false ? SECRET_URL : redactUrl(SECRET_URL), parent_id: '0', type: 'bookmark' }] };
    }
    if (method === 'browser.history_list') {
      return { history: [{ id: 'h1', url: params.redact === false ? SECRET_URL : redactUrl(SECRET_URL), title: 'Example', visit_count: 1, last_visit_time: 1 }] };
    }
    if (method === 'browser.screenshot') return { data: screenshotBase64, mimeType: 'image/png' };
    return {};
  });
  const tools = dirs.trackTools(createBrowserTools(broker, dirs.toolOptions({ audit: false })));

  // Bookmark export still returns the real artifact path and writes the file.
  const output = path.join(dirs.root, 'bookmarks.json');
  const exported = await tools.get('browser_bookmarks_export').handler({ output, confirm: true });
  assert.equal(exported.path, output, 'successful export still returns the artifact path');
  assert.equal(exported.bookmarks, 1);
  const payload = JSON.parse(await readFile(output, 'utf8'));
  assert.equal(payload.kind, 'hermes-browser-bookmarks/1');

  // Screenshot base64 payloads pass through untouched (no blanket transform).
  const shot = await tools.get('browser_screenshot').handler({ tab_id: 1 });
  assert.equal(shot.data, screenshotBase64, 'screenshot base64 is not corrupted');
  assert.equal(shot.mimeType, 'image/png');

  // The documented redact:false opt-out still returns exact URLs for the
  // history-delete-by-URL workflow; the default still redacts server-side.
  const exact = await tools.get('browser_history_list').handler({ redact: false });
  assert.equal(exact.history[0].url, SECRET_URL, 'explicit opt-out keeps exact URLs');
  const exactBookmarks = await tools.get('browser_bookmarks_list').handler({ redact: false });
  assert.equal(exactBookmarks.bookmarks[0].url, SECRET_URL, 'explicit opt-out keeps exact bookmark URLs');

  const defaulted = await tools.get('browser_history_list').handler({});
  assertNoCanaries(defaulted, 'browser_history_list default');
});

test('PRIV-02 bounded output: oversized tab titles and URLs stay bounded', async (t) => {
  const dirs = await tempDirs(t);
  const broker = fakeBroker(() => ([
    {
      id: 1,
      title: `${TITLE_CANARY}${'x'.repeat(10000)}`,
      url: `https://example.test/${'y'.repeat(10000)}?token=${URL_CANARY}`,
      active: true,
    },
  ]));
  const tools = dirs.trackTools(createBrowserTools(broker, dirs.toolOptions({ audit: false })));
  const result = await tools.get('browser_tabs').handler();
  assertNoCanaries(result, 'bounded browser_tabs');
  assert.ok(result[0].title.length <= 300, `title bounded: ${result[0].title.length}`);
  assert.ok(result[0].url.length <= 2000, `url bounded: ${result[0].url.length}`);
});

test('PRIV-02 canary fuzz: zero disclosures across metadata results and error text', async () => {
  const { redactToolResult, redactTabRecord, redactWindowRecord, sanitizeErrorText } = await policy();
  let seed = 0x9102;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const token = () => Array.from({ length: 20 }, () => 'abcdefghijklmnopqrstuvwxyz0123456789'[Math.floor(rand() * 36)]).join('');
  const secretKeys = ['token', 'session', 'auth', 'code', 'api_key', 'password', 'secret'];
  for (let i = 0; i < 200; i += 1) {
    const canary = token();
    const key = secretKeys[Math.floor(rand() * secretKeys.length)];
    const url = `https://user:${canary}@example.test/p?${key}=${canary}&safe=1#${key}=${canary}`;
    const title = `Page ${canary} https://example.test/x?${key}=${canary}`;
    const path = `/home/ben/private/${canary}.pdf`;

    // Direct record redaction.
    const tab = redactTabRecord({ id: 1, url, title, active: true });
    const win = redactWindowRecord({ id: 2, tabs: [{ id: 3, url, title }] });
    // Passthrough tool-result re-redaction.
    const toolResult = redactToolResult('browser_tabs', [{ id: 1, url, title }]);
    const statusResult = redactToolResult('browser_status', { connected: true, attachedTabs: [{ id: 1, url, title }] });
    const sessionsResult = redactToolResult('browser_sessions', { sessions: [{ kind: 'tab', url, title }] });
    // Error text.
    const errorText = sanitizeErrorText(`ENOENT: open '${path}' at ${url}`);

    for (const [label, value] of [['tab', tab], ['window', win], ['toolResult', toolResult], ['status', statusResult], ['sessions', sessionsResult], ['error', errorText]]) {
      const serialized = JSON.stringify(value);
      assert.ok(!serialized.includes(canary), `${label} disclosed canary ${canary}: ${serialized}`);
    }
    assert.ok(JSON.stringify(tab).length <= 4000, 'tab output stays bounded');
    assert.ok(errorText.length <= 600, 'error output stays bounded');
  }
});
