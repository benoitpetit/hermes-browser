import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  extensionIdFromManifest,
  parseCandidates,
  probeChrome,
  resolveCandidate,
} from '../scripts/ci-chrome.mjs';
import { DEFAULT_EXTENSION_ID } from '../scripts/chrome-launch.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('ci-chrome derives the extension ID from the manifest key', () => {
  const manifest = JSON.parse(readFileSync(path.join(root, 'extension/manifest.json'), 'utf8'));
  assert.equal(extensionIdFromManifest(manifest), DEFAULT_EXTENSION_ID);
  assert.equal(extensionIdFromManifest({ name: 'no key' }), null);
});

test('ci-chrome parses candidate lists and defaults', () => {
  assert.deepEqual(parseCandidates('', ''), [
    'google-chrome',
    'chromium',
    'google-chrome-stable',
    'chromium-browser',
    'chrome',
  ]);
  assert.deepEqual(parseCandidates('chrome : chromium', ''), ['chrome', 'chromium']);
  assert.deepEqual(parseCandidates('', '/usr/bin/google-chrome'), ['/usr/bin/google-chrome']);
  assert.deepEqual(parseCandidates('chromium', 'chrome'), ['chrome', 'chromium']);
});

test('ci-chrome resolves executable candidates on PATH', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ci-chrome-path-'));
  const fake = path.join(dir, 'fake-chrome');
  writeFileSync(fake, '#!/bin/sh\nexit 0\n');
  chmodSync(fake, 0o755);
  const previous = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${previous}`;
  try {
    assert.equal(resolveCandidate('fake-chrome'), fake);
    assert.equal(resolveCandidate(fake), fake);
    assert.equal(resolveCandidate('no-such-chrome-binary'), null);
  } finally {
    process.env.PATH = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ci-chrome probes report a Chrome that exits before DevTools', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ci-chrome-fake-'));
  const fake = path.join(dir, 'fake-chrome');
  writeFileSync(fake, '#!/bin/sh\nexit 3\n');
  chmodSync(fake, 0o755);
  try {
    const result = await probeChrome({ chromePath: fake, extensionId: DEFAULT_EXTENSION_ID, timeoutMs: 2000 });
    assert.equal(result.ok, false);
    assert.match(result.reason, /exited before DevTools/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ci-chrome passes extra Chrome arguments', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ci-chrome-fake-'));
  const record = path.join(dir, 'args.txt');
  const fake = path.join(dir, 'fake-chrome');
  writeFileSync(
    fake,
    `#!/usr/bin/env node
require('node:fs').writeFileSync(process.env.RECORD_ARGS, process.argv.slice(2).join(' '));
`,
  );
  chmodSync(fake, 0o755);
  const previousRecord = process.env.RECORD_ARGS;
  const previousExtra = process.env.CHROME_EXTRA_ARGS;
  process.env.RECORD_ARGS = record;
  process.env.CHROME_EXTRA_ARGS = '--disable-namespace-sandbox --flag=value';
  try {
    const result = await probeChrome({ chromePath: fake, extensionId: DEFAULT_EXTENSION_ID, timeoutMs: 2000 });
    assert.equal(result.ok, false);
    assert.match(readFileSync(record, 'utf8'), /--disable-namespace-sandbox --flag=value/);
  } finally {
    if (previousRecord === undefined) delete process.env.RECORD_ARGS;
    else process.env.RECORD_ARGS = previousRecord;
    if (previousExtra === undefined) delete process.env.CHROME_EXTRA_ARGS;
    else process.env.CHROME_EXTRA_ARGS = previousExtra;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ci-chrome probes reject a browser that does not load the extension', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ci-chrome-fake-'));
  const fake = path.join(dir, 'fake-chrome');
  writeFileSync(
    fake,
    `#!/usr/bin/env node
const http = require('node:http');
const arg = process.argv.find((entry) => entry.startsWith('--remote-debugging-port='));
const port = Number(arg.split('=')[1]);
http.createServer((req, res) => {
  if (req.url.startsWith('/json/version')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ Browser: 'Fake' }));
  } else if (req.url.startsWith('/json/new')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'fake', url: 'chrome-error://chromewebdata/', webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/browser/fake' }));
  } else {
    res.writeHead(200);
    res.end('{}');
  }
}).listen(port, '127.0.0.1');
setInterval(() => {}, 1000);
`,
  );
  chmodSync(fake, 0o755);
  try {
    const result = await probeChrome({
      chromePath: fake,
      extensionId: DEFAULT_EXTENSION_ID,
      extensionCheckMs: 800,
      timeoutMs: 3000,
    });
    assert.equal(result.ok, false);
    assert.match(result.reason, /extension is not loaded/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});