import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { captureCase } from '../src/capture-case.mjs';
import { linkDirectory } from './fake-bin.mjs';

const PNG_BYTES = (() => {
  const image = new PNG({ width: 1, height: 1 });
  image.data[0] = 255;
  image.data[3] = 255;
  return PNG.sync.write(image);
})();

function fakeBroker({ failConsole = false } = {}) {
  return {
    calls: [],
    async request(method, params = {}) {
      this.calls.push({ method, params });
      if (method === 'browser.tabs') {
        return [{ id: 7, title: 'Capture test', url: 'https://example.test/', selected: true, active: true, controllable: true }];
      }
      if (method === 'browser.frames') {
        return [
          { id: 'main', parent_id: null, name: '', url: 'https://example.test/', security_origin: 'https://example.test' },
          { id: 'child', parent_id: 'main', name: 'child', url: 'https://frame.example/', security_origin: 'https://frame.example' },
        ];
      }
      if (method === 'browser.snapshot') {
        return {
          tab_id: params.tab_id,
          title: 'Capture test',
          url: 'https://example.test/',
          text: 'password=supersecret',
          elements: [{ ref: 'e1', label: 'Name', tag: 'input' }],
        };
      }
      if (method === 'browser.evaluate') {
        const script = String(params.script);
        const html = '<html><body>password=supersecret</body></html>';
        if (script.includes('delete window.__hermesCaptureChunks')) {
          this.htmlChunks = null;
          return { tab_id: params.tab_id, result: 'true' };
        }
        if (script.includes('window.__hermesCaptureChunks = []')) {
          const limit = Number(/const LIMIT = (\d+)/.exec(script)?.[1] ?? html.length);
          const chunkSize = Number(/const CHUNK = (\d+)/.exec(script)?.[1] ?? 60000);
          const storedText = html.slice(0, limit);
          this.htmlChunks = [];
          for (let offset = 0; offset < storedText.length; offset += chunkSize) {
            this.htmlChunks.push(storedText.slice(offset, offset + chunkSize));
          }
          return {
            tab_id: params.tab_id,
            result: JSON.stringify({
              chunks: this.htmlChunks.length,
              stored: storedText.length,
              truncated: html.length > storedText.length,
            }),
          };
        }
        const htmlChunkMatch = /window\.__hermesCaptureChunks\[(\d+)\]/.exec(script);
        if (htmlChunkMatch) {
          return { tab_id: params.tab_id, result: this.htmlChunks?.[Number(htmlChunkMatch[1])] ?? '' };
        }
        if (script.includes('document.scripts.length')) return { tab_id: params.tab_id, result: '2' };
        if (script.includes('textLength')) {
          if (script.includes('[0]')) {
            return {
              tab_id: params.tab_id,
              result: JSON.stringify({
                index: 0,
                src: '',
                textLength: 'console.log("inline password=supersecret")'.length,
                type: '',
                async: false,
                defer: false,
                crossOrigin: false,
                integrity: '',
                baseUrl: 'https://example.test/',
              }),
            };
          }
          return {
            tab_id: params.tab_id,
            result: JSON.stringify({
              index: 1,
              src: 'https://cdn.example/app.js',
              textLength: 0,
              type: 'text/javascript',
              async: false,
              defer: false,
              crossOrigin: false,
              integrity: '',
              baseUrl: 'https://example.test/',
            }),
          };
        }
        if (script.includes('document.scripts[0]') && script.includes('.text?.slice')) {
          return { tab_id: params.tab_id, result: 'console.log("inline password=supersecret")' };
        }
          if (String(params.script).includes('fetch(')) {
          return {
            tab_id: params.tab_id,
            result: '{"version":3,"sources":["app.js"],"sourcesContent":["window.appMarker = \'external-bundle\';\\n"],"names":[]}',
          };
        }
        return { tab_id: params.tab_id, result: null };
      }
      if (method === 'browser.network.list') {
        return [
          {
            requestId: 'req-1',
            url: 'https://example.test/api/echo',
            method: 'POST',
            type: 'fetch',
            startedAt: 1,
            status: 200,
            mimeType: 'application/json',
            requestHeaders: { authorization: 'Bearer secret' },
            responseHeaders: { 'content-type': 'application/json' },
          },
          {
            requestId: 'req-2',
            url: 'https://cdn.example/app.js',
            method: 'GET',
            type: 'script',
            startedAt: 2,
            status: 200,
            mimeType: 'text/javascript',
            requestHeaders: {},
            responseHeaders: { 'content-type': 'text/javascript' },
          },
        ];
      }
      if (method === 'browser.network.get') {
        const row = this.calls.findLast((call) => call.method === 'browser.network.list')?.params;
        void row;
        return {
          requestId: params.request_id,
          url: params.request_id === 'req-1' ? 'https://example.test/api/echo' : 'https://cdn.example/app.js',
          method: params.request_id === 'req-1' ? 'POST' : 'GET',
          type: params.request_id === 'req-1' ? 'fetch' : 'script',
          startedAt: params.request_id === 'req-1' ? 1 : 2,
          status: 200,
          mimeType: params.request_id === 'req-1' ? 'application/json' : 'text/javascript',
          requestHeaders: {},
          responseHeaders: {},
          response_body: params.request_id === 'req-1' ? '{"password":"supersecret","ok":true}' : 'window.appMarker="password=supersecret";//# sourceMappingURL=https://cdn.example/app.js.map',
          request_body: params.request_id === 'req-1' ? '{"password":"supersecret"}' : undefined,
          response_body_truncated: false,
          request_body_truncated: false,
        };
      }
      if (method === 'browser.console') {
        if (failConsole) throw new Error('console unavailable');
        return [{ timestamp: 1, level: 'error', text: 'password=supersecret' }];
      }
      if (method === 'browser.screenshot') {
        return { mimeType: 'image/png', data: PNG_BYTES.toString('base64') };
      }
      throw new Error(`Unexpected broker method: ${method}`);
    },
  };
}

test('captureCase writes a redacted manifest, HAR, DOM, scripts, and screenshots', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-capture-'));
  const output = path.join(root, 'case');
  try {
    const broker = fakeBroker();
    const result = await captureCase({
      broker,
      outputDir: output,
      options: {
        includeBodies: true,
        includeRequestBody: true,
        includeResponseBody: true,
        includeSourceMaps: true,
        // REL-02: page-side re-fetch is an explicit opt-in; this test asserts the
        // re-fetched source map is retained, so it opts in deliberately.
        allow_refetch: true,
        maxSourceMaps: 10,
        maxSourceMapChars: 10000,
        maxBodies: 10,
        maxDomChars: 10000,
      },
    });
    assert.equal(result.status, 'complete');
    assert.equal(result.counts.network, 2);
    assert.equal(result.counts.scripts, 2);

    const manifest = JSON.parse(await readFile(path.join(output, 'manifest.json'), 'utf8'));
    assert.equal(manifest.status, 'complete');
    assert.ok(manifest.files.some((file) => file.path === 'network.har'));
    assert.ok(manifest.files.some((file) => file.path === 'screenshots/full-page.png'));

    const har = JSON.parse(await readFile(path.join(output, 'network.har'), 'utf8'));
    assert.equal(har.log.entries.length, 2);
    assert.equal(har.log.entries[0]._hermes.requestId, 'req-1');
    assert.equal(typeof har.log.entries[0].time, 'number');
    assert.ok(har.log.entries[0].cache && typeof har.log.entries[0].cache === 'object');
    assert.ok(!JSON.stringify(har).includes('supersecret'));

    const network = JSON.parse(await readFile(path.join(output, 'network.json'), 'utf8'));
    assert.ok(!JSON.stringify(network).includes('supersecret'));

    const consoleJson = JSON.parse(await readFile(path.join(output, 'console.json'), 'utf8'));
    assert.ok(!JSON.stringify(consoleJson).includes('supersecret'));

    const dom = await readFile(path.join(output, 'dom/document.html'), 'utf8');
    assert.ok(!dom.includes('supersecret'));
    const scriptsManifest = JSON.parse(await readFile(path.join(output, 'scripts/manifest.json'), 'utf8'));
    assert.ok(!JSON.stringify(scriptsManifest).includes('supersecret'));
    const scriptFiles = await readdir(path.join(output, 'scripts'));
    assert.ok(scriptFiles.some((file) => file.endsWith('.js')));
    const scriptContent = await readFile(path.join(output, 'scripts', scriptFiles.find((file) => file.startsWith('external-'))), 'utf8');
    assert.ok(!scriptContent.includes('supersecret'));
    const externalScript = scriptsManifest.scripts.find((script) => String(script.file ?? '').startsWith('scripts/external-'));
    assert.ok(externalScript, 'Capture scripts manifest missed the external script.');
    assert.equal(result.counts.sourceMaps, 1);
    assert.ok(externalScript.sourceMapFile?.startsWith('scripts/sourcemaps/'), 'Capture did not retain the source map.');
    const sourceMap = JSON.parse(await readFile(path.join(output, externalScript.sourceMapFile), 'utf8'));
    assert.match(String(sourceMap.sourcesContent?.[0] ?? ''), /external-bundle/, 'Capture source map did not retain the expected source.');

    const screenshot = await readFile(path.join(output, 'screenshots/full-page.png'));
    assert.deepEqual(screenshot.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    assert.deepEqual(PNG.sync.read(screenshot).data, PNG.sync.read(PNG_BYTES).data);
    assert.deepEqual(screenshot, PNG_BYTES);

    await assert.rejects(captureCase({ broker, outputDir: output }), /already exists/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('REL-01 captureCase rejects invalid screenshot bytes instead of writing text artifacts', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-capture-invalid-png-'));
  const output = path.join(root, 'case');
  try {
    const broker = fakeBroker();
    const request = broker.request.bind(broker);
    broker.request = async (method, params = {}) => {
      if (method === 'browser.screenshot') {
        return { mimeType: 'image/png', data: Buffer.from('not-a-png').toString('base64') };
      }
      return request(method, params);
    };
    const result = await captureCase({ broker, outputDir: output });
    assert.equal(result.status, 'partial');
    assert.ok(result.errors.some((error) => error.startsWith('screenshots:') && /valid PNG/.test(error)));
    await assert.rejects(stat(path.join(output, 'screenshots', 'viewport.png')), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('captureCase chunks large DOM and inline scripts instead of exceeding the result limit', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-capture-large-'));
  const output = path.join(root, 'case');
  const html = `<html><body>${'x'.repeat(150000)}</body></html>`;
  const inline = `window.inline = '${'y'.repeat(150000)}';`;
  const externalBody = 'window.external = 1;';
  let htmlChunks = null;
  const broker = {
    async request(method, params = {}) {
      if (method === 'browser.tabs') {
        return [{ id: 7, title: 'Large capture', url: 'https://large.test/', selected: true, active: true, controllable: true }];
      }
      if (method === 'browser.frames') {
        return [{ id: 'main', parent_id: null, name: '', url: 'https://large.test/', security_origin: 'https://large.test' }];
      }
      if (method === 'browser.snapshot') {
        return { tab_id: params.tab_id, title: 'Large capture', url: 'https://large.test/', text: 'large', elements: [] };
      }
      if (method === 'browser.evaluate') {
        const script = String(params.script);
        if (script.includes('delete window.__hermesCaptureChunks')) {
          htmlChunks = null;
          return { tab_id: params.tab_id, result: 'true' };
        }
        if (script.includes('window.__hermesCaptureChunks = []')) {
          const limit = Number(/const LIMIT = (\d+)/.exec(script)?.[1] ?? html.length);
          const chunkSize = Number(/const CHUNK = (\d+)/.exec(script)?.[1] ?? 60000);
          const storedText = html.slice(0, limit);
          htmlChunks = [];
          for (let offset = 0; offset < storedText.length; offset += chunkSize) {
            htmlChunks.push(storedText.slice(offset, offset + chunkSize));
          }
          return {
            tab_id: params.tab_id,
            result: JSON.stringify({
              chunks: htmlChunks.length,
              stored: storedText.length,
              truncated: html.length > storedText.length,
            }),
          };
        }
        const htmlChunkMatch = /window\.__hermesCaptureChunks\[(\d+)\]/.exec(script);
        if (htmlChunkMatch) {
          return { tab_id: params.tab_id, result: htmlChunks?.[Number(htmlChunkMatch[1])] ?? '' };
        }
        if (script.includes('document.scripts.length')) return { tab_id: params.tab_id, result: '2' };
        if (script.includes('textLength')) {
          if (script.includes('[0]')) {
            return {
              tab_id: params.tab_id,
              result: JSON.stringify({
                index: 0,
                src: '',
                textLength: inline.length,
                type: '',
                async: false,
                defer: false,
                crossOrigin: false,
                integrity: '',
                baseUrl: 'https://large.test/',
              }),
            };
          }
          return {
            tab_id: params.tab_id,
            result: JSON.stringify({
              index: 1,
              src: 'https://cdn.example/app.js',
              textLength: 0,
              type: 'text/javascript',
              async: false,
              defer: false,
              crossOrigin: false,
              integrity: '',
              baseUrl: 'https://large.test/',
            }),
          };
        }
        if (script.includes('document.scripts[0]') && script.includes('.text?.slice')) {
          const match = script.match(/slice\((\d+), (\d+)\)/);
          return { tab_id: params.tab_id, result: inline.slice(Number(match?.[1] ?? 0), Number(match?.[2] ?? inline.length)) };
        }
        return { tab_id: params.tab_id, result: null };
      }
      if (method === 'browser.network.list') {
        return [{
          requestId: 'req-2',
          url: 'https://cdn.example/app.js',
          method: 'GET',
          type: 'script',
          startedAt: 2,
          status: 200,
          mimeType: 'text/javascript',
          requestHeaders: {},
          responseHeaders: {},
        }];
      }
      if (method === 'browser.network.get') {
        return {
          requestId: 'req-2',
          url: 'https://cdn.example/app.js',
          method: 'GET',
          type: 'script',
          startedAt: 2,
          status: 200,
          mimeType: 'text/javascript',
          requestHeaders: {},
          responseHeaders: {},
          response_body: externalBody,
          response_body_truncated: false,
        };
      }
      if (method === 'browser.console') return [];
      if (method === 'browser.screenshot') return { mimeType: 'image/png', data: 'iVBORw0KGgo=' };
      throw new Error(`Unexpected broker method: ${method}`);
    },
  };

  try {
    const result = await captureCase({
      broker,
      outputDir: output,
      options: { includeBodies: true, includeSourceMaps: false, maxDomChars: 100000, maxBodies: 10 },
    });
    assert.equal(result.status, 'complete', JSON.stringify(result.errors));
    assert.equal(result.counts.scripts, 2);
    const manifest = JSON.parse(await readFile(path.join(output, 'manifest.json'), 'utf8'));
    assert.equal(manifest.status, 'complete');
    assert.equal(manifest.errors.length, 0);
    const dom = await readFile(path.join(output, 'dom/document.html'), 'utf8');
    assert.ok(dom.length <= 100000);
    assert.ok(dom.includes('x'.repeat(1000)), 'Large DOM was not chunked into the capture.');
    const scriptsManifest = JSON.parse(await readFile(path.join(output, 'scripts/manifest.json'), 'utf8'));
    assert.equal(scriptsManifest.count, 2);
    const inline = scriptsManifest.scripts.find((script) => script.file?.startsWith('scripts/inline-'));
    assert.ok(inline, 'Large inline script was not captured.');
    assert.equal(inline.truncated, true);
    const inlineContent = await readFile(path.join(output, inline.file), 'utf8');
    assert.ok(inlineContent.includes('y'.repeat(1000)), 'Large inline script content was not chunked.');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('captureCase marks partial captures when a section fails', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-capture-'));
  const output = path.join(root, 'case');
  try {
    const broker = fakeBroker({ failConsole: true });
    const result = await captureCase({ broker, outputDir: output, options: { maxBodies: 0 } });
    assert.equal(result.status, 'partial');
    const manifest = JSON.parse(await readFile(path.join(output, 'manifest.json'), 'utf8'));
    assert.equal(manifest.status, 'partial');
    assert.ok(manifest.errors.some((error) => error.startsWith('console:')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('SEC-05 captureCase rejects output writes outside the allowed roots', async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'hermes-capture-roots-'));
  const root = path.join(base, 'root');
  const outside = path.join(base, 'outside');
  await mkdir(root);
  await mkdir(outside);
  try {
    await assert.rejects(
      captureCase({ broker: fakeBroker(), outputDir: path.join(outside, 'case'), roots: [root] }),
      /outside the allowed output roots/,
    );
    assert.deepEqual(await readdir(outside), [], 'capture left files outside the allowed roots');
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('SEC-05 captureCase refuses to write through a symlinked parent that escapes the allowed roots', async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), 'hermes-capture-link-'));
  const root = path.join(base, 'root');
  const outside = path.join(base, 'outside');
  await mkdir(root);
  await mkdir(outside);
  await linkDirectory(outside, path.join(root, 'link'));
  try {
    await assert.rejects(
      captureCase({ broker: fakeBroker(), outputDir: path.join(root, 'link', 'case'), roots: [root] }),
      /outside the allowed output roots/,
    );
    assert.deepEqual(await readdir(outside), [], 'capture wrote through the symlinked parent');
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('SEC-05 captureCase blocks a mid-capture swap of an output subdirectory to a symlink', async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), 'hermes-capture-swap-'));
  const root = path.join(base, 'root');
  const outside = path.join(base, 'outside');
  await mkdir(root);
  await mkdir(outside);
  const outputDir = path.join(root, 'case');
  const broker = fakeBroker();
  const request = broker.request.bind(broker);
  let swapped = false;
  broker.request = async (method, params = {}) => {
    const result = await request(method, params);
    if (!swapped && method === 'browser.console') {
      const temp = (await readdir(root)).find((name) => name.startsWith('case.tmp-'));
      if (temp) {
        await linkDirectory(outside, path.join(root, temp, 'dom'));
        swapped = true;
      }
    }
    return result;
  };
  try {
    const result = await captureCase({ broker, outputDir, roots: [root], options: { maxBodies: 0 } });
    assert.equal(swapped, true, 'test did not perform the mid-capture swap');
    assert.equal(result.status, 'partial');
    assert.ok(
      result.errors.some((error) => error.startsWith('dom:')),
      'dom section should record the blocked write',
    );
    assert.deepEqual(await readdir(outside), [], 'capture wrote through the swapped symlink');
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
