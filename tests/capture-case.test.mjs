import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { captureCase } from '../src/capture-case.mjs';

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
        if (script.includes('window.__hermesCaptureHtml =')) return { tab_id: params.tab_id, result: 'true' };
        if (script.includes('window.__hermesCaptureHtml?.length')) {
          const html = '<html><body>password=supersecret</body></html>';
          return { tab_id: params.tab_id, result: String(html.length) };
        }
        if (script.includes('window.__hermesCaptureHtml.slice')) {
          const html = '<html><body>password=supersecret</body></html>';
          const match = script.match(/slice\((\d+), (\d+)\)/);
          return { tab_id: params.tab_id, result: html.slice(Number(match?.[1] ?? 0), Number(match?.[2] ?? html.length)) };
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
        return { mimeType: 'image/png', data: 'iVBORw0KGgo=' };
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

    const screenshot = await readFile(path.join(output, 'screenshots/full-page.png'), 'utf8');
    assert.equal(screenshot, 'iVBORw0KGgo=');

    await assert.rejects(captureCase({ broker, outputDir: output }), /already exists/i);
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
        if (script.includes('window.__hermesCaptureHtml =')) return { tab_id: params.tab_id, result: 'true' };
        if (script.includes('window.__hermesCaptureHtml?.length')) return { tab_id: params.tab_id, result: String(html.length) };
        if (script.includes('window.__hermesCaptureHtml.slice')) {
          const match = script.match(/slice\((\d+), (\d+)\)/);
          return { tab_id: params.tab_id, result: html.slice(Number(match?.[1] ?? 0), Number(match?.[2] ?? html.length)) };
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