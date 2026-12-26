import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { PNG } from 'pngjs';
import { captureCase } from '../src/capture-case.mjs';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_BYTES = (() => {
  const image = new PNG({ width: 1, height: 1 });
  image.data[0] = 255;
  image.data[3] = 255;
  return PNG.sync.write(image);
})();

// Ratified derivation: the bridge response bound is 8,000,000 base64 characters,
// and 4 * ceil(6,000,000 / 3) = 8,000,000, so 6,000,000 decoded bytes is the
// largest screenshot that fits. 6,000,001 bytes needs 8,000,004 characters.
const MAX_SCREENSHOT_BYTES = 6000000;
const MAX_SCREENSHOT_BASE64_CHARS = 8000000;

// A synthetically valid PNG byte stream (signature + padding) of an exact size.
// REL-01 validation checks the binary PNG signature; no real image is needed.
function fakePngOfSize(size) {
  const buffer = Buffer.alloc(size);
  PNG_SIGNATURE.copy(buffer, 0);
  return buffer;
}

const MAP_CONTENT = JSON.stringify({
  version: 3,
  sources: ['app.js'],
  sourcesContent: ['window.appMarker = \'external-bundle\';\n'],
  names: [],
  mappings: '',
});

// Synthetic malicious-page broker. Every fixture is fabricated in-memory; no real
// profiles, credentials, or network access are involved. The broker emulates the
// page-side chunk protocol (install / transfer / cleanup) and tracks how many
// HTML/script characters the capture pulled plus which page-side fetch URLs were
// requested, so tests can prove bounds are enforced DURING capture.
function makeBroker(overrides = {}) {
  const state = {
    html: '<html><body>hello</body></html>',
    htmlChunks: null,
    scripts: [{ src: '', text: 'console.log("inline");' }],
    networkRows: [],
    networkBodies: {},
    screenshot: PNG_BYTES,
    mapContent: MAP_CONTENT,
    mapContentFor: null,
    scriptBody: 'window.appMarker = "external-bundle";',
    fetchCalls: [],
    fetchedScripts: [],
    pulledHtmlChars: 0,
    pulledScriptChars: 0,
    ...overrides,
  };
  return {
    state,
    calls: [],
    async request(method, params = {}) {
      this.calls.push({ method, params });
      if (method === 'browser.tabs') {
        return [{ id: 7, title: 'bounds', url: 'https://example.test/', selected: true, active: true, controllable: true }];
      }
      if (method === 'browser.frames') {
        return [{ id: 'main', parent_id: null, name: '', url: 'https://example.test/', security_origin: 'https://example.test' }];
      }
      if (method === 'browser.snapshot') {
        return { tab_id: params.tab_id, title: 'bounds', url: 'https://example.test/', text: 'hello', elements: [] };
      }
      if (method === 'browser.console') return [];
      if (method === 'browser.network.list') return state.networkRows;
      if (method === 'browser.network.get') {
        const row = state.networkRows.find((entry) => entry.requestId === params.request_id) ?? { requestId: params.request_id };
        const body = state.networkBodies[params.request_id];
        return { ...row, ...(typeof body === 'string' ? { response_body: body } : {}) };
      }
      if (method === 'browser.screenshot') {
        return { mimeType: 'image/png', data: state.screenshot.toString('base64') };
      }
      if (method === 'browser.evaluate') {
        const script = String(params.script);
        if (script.includes('delete window.__hermesCaptureChunks')) {
          state.htmlChunks = null;
          return { tab_id: params.tab_id, result: 'true' };
        }
        if (script.includes('window.__hermesCaptureChunks = []')) {
          // Emulate the page-side serializer against state.html: store at most
          // LIMIT chars in CHUNK-sized chunks and report truncation.
          const limit = Number(/const LIMIT = (\d+)/.exec(script)?.[1] ?? state.html.length);
          const chunkSize = Number(/const CHUNK = (\d+)/.exec(script)?.[1] ?? 60000);
          const storedText = state.html.slice(0, limit);
          state.htmlChunks = [];
          for (let offset = 0; offset < storedText.length; offset += chunkSize) {
            state.htmlChunks.push(storedText.slice(offset, offset + chunkSize));
          }
          return {
            tab_id: params.tab_id,
            result: JSON.stringify({
              chunks: state.htmlChunks.length,
              stored: storedText.length,
              truncated: state.html.length > storedText.length,
            }),
          };
        }
        const htmlChunkMatch = /window\.__hermesCaptureChunks\[(\d+)\]/.exec(script);
        if (htmlChunkMatch) {
          const chunk = state.htmlChunks?.[Number(htmlChunkMatch[1])] ?? '';
          state.pulledHtmlChars += chunk.length;
          return { tab_id: params.tab_id, result: chunk };
        }
        if (script.includes('document.scripts.length')) {
          return { tab_id: params.tab_id, result: String(state.scripts.length) };
        }
        if (script.includes('.text?.slice')) {
          const indexMatch = script.match(/document\.scripts\[(\d+)\]/);
          const sliceMatch = script.match(/slice\((\d+), (\d+)\)/);
          const text = state.scripts[Number(indexMatch?.[1] ?? 0)]?.text ?? '';
          const chunk = text.slice(Number(sliceMatch?.[1] ?? 0), Number(sliceMatch?.[2] ?? text.length));
          state.pulledScriptChars += chunk.length;
          return { tab_id: params.tab_id, result: chunk };
        }
        if (script.includes('textLength')) {
          const indexMatch = script.match(/document\.scripts\[(\d+)\]/);
          const index = Number(indexMatch?.[1] ?? 0);
          const entry = state.scripts[index] ?? { src: '', text: '' };
          return {
            tab_id: params.tab_id,
            result: JSON.stringify({
              index,
              src: entry.src,
              textLength: entry.text.length,
              type: entry.src ? 'text/javascript' : '',
              async: false,
              defer: false,
              crossOrigin: false,
              integrity: '',
              baseUrl: 'https://example.test/',
            }),
          };
        }
        if (script.includes('fetch(')) {
          const urlMatch = script.match(/fetch\("([^"]+)"/);
          const url = urlMatch?.[1] ?? '';
          state.fetchCalls.push(url);
          state.fetchedScripts.push(script);
          if (url.endsWith('.map')) {
            const content = typeof state.mapContentFor === 'function' ? state.mapContentFor(url) : state.mapContent;
            return { tab_id: params.tab_id, result: content };
          }
          return { tab_id: params.tab_id, result: state.scriptBody };
        }
        return { tab_id: params.tab_id, result: null };
      }
      throw new Error(`Unexpected broker method: ${method}`);
    },
  };
}

function refetchFixtureBroker() {
  return makeBroker({
    scripts: [
      { src: '', text: 'console.log("inline");//# sourceMappingURL=https://example.test/inline.js.map' },
      { src: 'https://cdn.example/app.js', text: '' },
    ],
    networkRows: [{
      requestId: 'req-2',
      url: 'https://cdn.example/app.js',
      method: 'GET',
      type: 'script',
      startedAt: 2,
      status: 200,
      mimeType: 'text/javascript',
      requestHeaders: {},
      responseHeaders: {},
    }],
    // Deliberately no networkBodies: the external body is not retained.
  });
}

// --- vm-executed page-side fakes -------------------------------------------------
// These brokers run the ACTUAL evaluate scripts the capture sends inside a node:vm
// context against a malicious fake DOM/fetch, so tests prove renderer-side behavior
// (buffer bounds, no outerHTML, fail-closed streaming) rather than node-side only.

function fakeTextNode(text, track) {
  return {
    nodeType: 3,
    length: text.length,
    substringData(offset, count) {
      track.substringCalls.push(count);
      return text.slice(offset, offset + count);
    },
  };
}

function fakeElement(tagName, { attributes = [], children = [], track = null } = {}) {
  return {
    nodeType: 1,
    tagName,
    get outerHTML() {
      throw new Error('outerHTML must not be materialized by the capture serializer');
    },
    attributes: {
      length: attributes.length,
      item: (index) => attributes[index],
    },
    childNodes: {
      length: children.length,
      item: (index) => {
        if (track) track.childReads += 1;
        return children[index];
      },
    },
  };
}

function fakeDocument(rootElement) {
  return { doctype: { name: 'html' }, documentElement: rootElement };
}

// Minimal STRICT parser for the serializer's output subset (doctype, elements
// with double-quoted attributes, escaped text, comments). It throws on anything
// malformed, so a successful reparse proves well-formedness; entity decoding
// proves captured text round-trips instead of turning into markup.
const PARSER_VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

function parseSerializedHtml(html) {
  const decode = (value) => value
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
  const root = { tag: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  let index = 0;
  while (index < html.length) {
    if (html.startsWith('<!DOCTYPE html>', index)) {
      index += '<!DOCTYPE html>'.length;
      continue;
    }
    if (html.startsWith('<!--', index)) {
      const end = html.indexOf('-->', index);
      assert.ok(end > index, 'unterminated comment');
      index = end + 3;
      continue;
    }
    if (html.startsWith('</', index)) {
      const end = html.indexOf('>', index);
      assert.ok(end > index, 'unterminated close tag');
      const name = html.slice(index + 2, end);
      const frame = stack.pop();
      assert.equal(frame.tag, name, `mismatched close tag: expected ${frame.tag}, got ${name}`);
      index = end + 1;
      continue;
    }
    if (html[index] === '<') {
      const end = html.indexOf('>', index);
      assert.ok(end > index, 'unterminated tag');
      const inner = html.slice(index + 1, end);
      const spaceIndex = inner.search(/\s/);
      const name = spaceIndex === -1 ? inner : inner.slice(0, spaceIndex);
      const attrText = spaceIndex === -1 ? '' : inner.slice(spaceIndex);
      assert.match(name, /^[A-Za-z0-9._:-]+$/, `unsafe tag name: ${name}`);
      const attrs = {};
      const attrRegex = /([A-Za-z0-9._:-]+)="([^"]*)"/g;
      let match;
      while ((match = attrRegex.exec(attrText)) !== null) {
        attrs[match[1]] = decode(match[2]);
      }
      const residual = attrText.replace(/([A-Za-z0-9._:-]+)="([^"]*)"/g, '').trim();
      assert.equal(residual, '', `unparsed attribute content: ${residual}`);
      const frame = { tag: name, attrs, children: [], text: '' };
      stack[stack.length - 1].children.push(frame);
      if (!PARSER_VOID.has(name)) stack.push(frame);
      index = end + 1;
      continue;
    }
    const next = html.indexOf('<', index);
    const text = html.slice(index, next === -1 ? html.length : next);
    assert.ok(!text.includes('<'), 'raw < must not appear in text');
    stack[stack.length - 1].text += decode(text);
    index = next === -1 ? html.length : next;
  }
  assert.equal(stack.length, 1, 'unbalanced tags at end of document');
  return root;
}

function collectText(node) {
  return node.text + node.children.map(collectText).join('');
}

function findFirst(node, tag) {
  if (node.tag === tag) return node;
  for (const child of node.children) {
    const found = findFirst(child, tag);
    if (found) return found;
  }
  return null;
}

function makeVmDomBroker(document) {
  const sandbox = { window: {}, document };
  vm.createContext(sandbox);
  return {
    sandbox,
    calls: [],
    transferredHtmlChars: 0,
    rendererBufferPeak: 0,
    rendererChunkPeak: 0,
    stateAtInstall: null,
    async request(method, params = {}) {
      this.calls.push({ method, params });
      if (method === 'browser.tabs') {
        return [{ id: 7, title: 'vm', url: 'https://example.test/', selected: true, active: true, controllable: true }];
      }
      if (method === 'browser.frames') {
        return [{ id: 'main', parent_id: null, name: '', url: 'https://example.test/', security_origin: 'https://example.test' }];
      }
      if (method === 'browser.snapshot') {
        return { tab_id: params.tab_id, title: 'vm', url: 'https://example.test/', text: 'hello', elements: [] };
      }
      if (method === 'browser.console') return [];
      if (method === 'browser.network.list') return [];
      if (method === 'browser.screenshot') return { mimeType: 'image/png', data: PNG_BYTES.toString('base64') };
      if (method === 'browser.evaluate') {
        const script = String(params.script);
        const result = await vm.runInContext(script, sandbox);
        if (sandbox.window.__hermesCaptureState) {
          this.stateAtInstall = { ...sandbox.window.__hermesCaptureState };
        }
        // The page-side chunk buffer only grows during install, so sampling after
        // each script observes the true renderer-side peak.
        const chunks = sandbox.window.__hermesCaptureChunks ?? [];
        const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
        this.rendererBufferPeak = Math.max(this.rendererBufferPeak, total);
        for (const chunk of chunks) this.rendererChunkPeak = Math.max(this.rendererChunkPeak, chunk.length);
        const text = typeof result === 'string' ? result : String(result ?? '');
        if (/window\.__hermesCaptureChunks\[\d+\]/.test(script)) this.transferredHtmlChars += text.length;
        return { tab_id: params.tab_id, result: text };
      }
      throw new Error(`Unexpected broker method: ${method}`);
    },
  };
}

const DOM_ONLY = { includes: { network: false, console: false, frames: false, scripts: false, screenshots: false } };
const SCRIPTS_ONLY = { includes: { network: false, console: false, dom: false, frames: false, screenshots: false } };

function makeVmFetchBroker(fetchImpl, inlineText) {
  const sandbox = { window: {}, fetch: fetchImpl, TextDecoder };
  vm.createContext(sandbox);
  const state = { fetchResults: [], fetchScripts: [] };
  return {
    state,
    calls: [],
    async request(method, params = {}) {
      this.calls.push({ method, params });
      if (method === 'browser.tabs') {
        return [{ id: 7, title: 'vm', url: 'https://example.test/', selected: true, active: true, controllable: true }];
      }
      if (method === 'browser.frames') return [];
      if (method === 'browser.snapshot') return { tab_id: params.tab_id, text: 'hello', elements: [] };
      if (method === 'browser.console') return [];
      if (method === 'browser.network.list') return [];
      if (method === 'browser.screenshot') return { mimeType: 'image/png', data: PNG_BYTES.toString('base64') };
      if (method === 'browser.evaluate') {
        const script = String(params.script);
        if (script.includes('fetch(')) {
          state.fetchScripts.push(script);
          const result = await vm.runInContext(script, sandbox);
          const text = typeof result === 'string' ? result : String(result ?? '');
          state.fetchResults.push(text);
          return { tab_id: params.tab_id, result: text };
        }
        if (script.includes('document.scripts.length')) return { tab_id: params.tab_id, result: '1' };
        if (script.includes('.text?.slice')) {
          const sliceMatch = script.match(/slice\((\d+), (\d+)\)/);
          return { tab_id: params.tab_id, result: inlineText.slice(Number(sliceMatch?.[1] ?? 0), Number(sliceMatch?.[2] ?? inlineText.length)) };
        }
        if (script.includes('textLength')) {
          return {
            tab_id: params.tab_id,
            result: JSON.stringify({
              index: 0,
              src: '',
              textLength: inlineText.length,
              type: '',
              async: false,
              defer: false,
              crossOrigin: false,
              integrity: '',
              baseUrl: 'https://example.test/',
            }),
          };
        }
        return { tab_id: params.tab_id, result: null };
      }
      throw new Error(`Unexpected broker method: ${method}`);
    },
  };
}

// Broker that simulates a stalled page-side fetch and honors the request timeout
// third argument (capped so the test stays fast). Strict about explicitness: a
// fetch request without an explicit timeout is rejected immediately, which proves
// the capture passes the ratified 15,000 ms bridge timeout explicitly.
function makeStallBroker(inlineText) {
  const state = { fetchTimeouts: [] };
  return {
    state,
    calls: [],
    async request(method, params = {}, timeoutMs) {
      this.calls.push({ method, params, timeoutMs });
      if (method === 'browser.tabs') {
        return [{ id: 7, title: 'stall', url: 'https://example.test/', selected: true, active: true, controllable: true }];
      }
      if (method === 'browser.frames') return [];
      if (method === 'browser.snapshot') return { tab_id: params.tab_id, text: 'hello', elements: [] };
      if (method === 'browser.console') return [];
      if (method === 'browser.network.list') return [];
      if (method === 'browser.screenshot') return { mimeType: 'image/png', data: PNG_BYTES.toString('base64') };
      if (method === 'browser.evaluate') {
        const script = String(params.script);
        if (script.includes('fetch(')) {
          state.fetchTimeouts.push(timeoutMs);
          if (!Number.isFinite(timeoutMs)) {
            throw new Error('fetch request missing explicit timeout');
          }
          // Stalled fetch: never resolves on its own; the broker enforces the timeout.
          await new Promise((resolve) => setTimeout(resolve, Math.min(timeoutMs, 25)));
          const error = new Error('Browser command timed out: browser.evaluate');
          error.code = 'BRIDGE_TIMEOUT';
          throw error;
        }
        if (script.includes('document.scripts.length')) return { tab_id: params.tab_id, result: '1' };
        if (script.includes('.text?.slice')) {
          const sliceMatch = script.match(/slice\((\d+), (\d+)\)/);
          return { tab_id: params.tab_id, result: inlineText.slice(Number(sliceMatch?.[1] ?? 0), Number(sliceMatch?.[2] ?? inlineText.length)) };
        }
        if (script.includes('textLength')) {
          return {
            tab_id: params.tab_id,
            result: JSON.stringify({
              index: 0,
              src: '',
              textLength: inlineText.length,
              type: '',
              async: false,
              defer: false,
              crossOrigin: false,
              integrity: '',
              baseUrl: 'https://example.test/',
            }),
          };
        }
        return { tab_id: params.tab_id, result: null };
      }
      throw new Error(`Unexpected broker method: ${method}`);
    },
  };
}

// --- re-fetch policy (retained from the first REL-02 pass) ------------------------

test('REL-02 default capture makes no page-side re-fetch for script bodies or source maps', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-capture-norefetch-'));
  try {
    for (const [name, extra] of [['case-default', {}], ['case-explicit-false', { allow_refetch: false }]]) {
      const output = path.join(root, name);
      const broker = refetchFixtureBroker();
      const result = await captureCase({
        broker,
        outputDir: output,
        options: { includeBodies: true, includeSourceMaps: true, ...extra },
      });
      assert.equal(result.status, 'complete', JSON.stringify(result.errors));
      assert.deepEqual(broker.state.fetchCalls, [], `${name}: default capture must not re-fetch page-side`);

      const scriptsManifest = JSON.parse(await readFile(path.join(output, 'scripts', 'manifest.json'), 'utf8'));
      const external = scriptsManifest.scripts.find((entry) => entry.src === 'https://cdn.example/app.js');
      assert.ok(external, `${name}: external script entry missing`);
      assert.equal(external.file, null, `${name}: external body must not be retained without re-fetch`);
      assert.match(String(external.note ?? ''), /allow_refetch|re-fetch/i);

      const inline = scriptsManifest.scripts.find((entry) => entry.index === 0);
      assert.equal(inline.sourceMap, 'https://example.test/inline.js.map');
      assert.equal(inline.sourceMapFile, undefined, `${name}: source map must not be fetched by default`);
      assert.match(String(inline.sourceMapError ?? ''), /allow_refetch|re-fetch|not retained/i);

      assert.equal(result.counts.sourceMaps, 0);
      assert.ok(
        result.warnings.some((warning) => /re-fetch|allow_refetch/i.test(warning)),
        `${name}: expected a re-fetch policy warning`,
      );
      const caseManifest = JSON.parse(await readFile(path.join(output, 'manifest.json'), 'utf8'));
      assert.equal(caseManifest.options.allowRefetch, false);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('REL-02 allow_refetch opt-in re-fetches page-side with a clear credential warning', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-capture-refetch-'));
  const output = path.join(root, 'case');
  try {
    const broker = refetchFixtureBroker();
    const result = await captureCase({
      broker,
      outputDir: output,
      options: { includeBodies: true, includeSourceMaps: true, allow_refetch: true, maxSourceMapChars: 10000 },
    });
    assert.equal(result.status, 'complete', JSON.stringify(result.errors));
    assert.deepEqual(
      [...broker.state.fetchCalls].sort(),
      ['https://cdn.example/app.js', 'https://example.test/inline.js.map'],
      'opt-in re-fetch should fetch the missing script body and the discovered source map',
    );
    assert.ok(
      result.warnings.some((warning) => /re-fetch/i.test(warning) && /credential|side effect|trusted/i.test(warning)),
      'expected an explicit re-fetch risk warning',
    );
    for (const script of broker.state.fetchedScripts) {
      assert.match(script, /getReader/, 'page-side re-fetch must use a bounded reader, not an unbounded response.text()');
      assert.ok(!/response\.text\(/.test(script), 'page-side re-fetch must not contain an unbounded response.text() fallback');
    }

    const scriptsManifest = JSON.parse(await readFile(path.join(output, 'scripts', 'manifest.json'), 'utf8'));
    const external = scriptsManifest.scripts.find((entry) => entry.src === 'https://cdn.example/app.js');
    assert.ok(external.file?.startsWith('scripts/external-'), 're-fetched external body was not retained');
    const externalContent = await readFile(path.join(output, external.file), 'utf8');
    assert.match(externalContent, /external-bundle/);

    const inline = scriptsManifest.scripts.find((entry) => entry.index === 0);
    assert.ok(inline.sourceMapFile?.startsWith('scripts/sourcemaps/'), 're-fetched source map was not retained');
    const map = JSON.parse(await readFile(path.join(output, inline.sourceMapFile), 'utf8'));
    assert.match(String(map.sourcesContent?.[0] ?? ''), /external-bundle/);
    assert.equal(result.counts.sourceMaps, 1);

    const caseManifest = JSON.parse(await readFile(path.join(output, 'manifest.json'), 'utf8'));
    assert.equal(caseManifest.options.allowRefetch, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('REL-02 retains source maps from captured network bodies without any page-side re-fetch', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-capture-mapnet-'));
  const output = path.join(root, 'case');
  const mapUrl = 'https://cdn.example/app.js.map';
  try {
    const broker = makeBroker({
      scripts: [
        { src: '', text: 'console.log(1);' },
        { src: 'https://cdn.example/app.js', text: '' },
      ],
      networkRows: [
        {
          requestId: 'req-2',
          url: 'https://cdn.example/app.js',
          method: 'GET',
          type: 'script',
          startedAt: 2,
          status: 200,
          mimeType: 'text/javascript',
          requestHeaders: {},
          responseHeaders: {},
        },
        {
          requestId: 'req-3',
          url: mapUrl,
          method: 'GET',
          type: 'other',
          startedAt: 3,
          status: 200,
          mimeType: 'application/json',
          requestHeaders: {},
          responseHeaders: {},
        },
      ],
      networkBodies: {
        'req-2': 'window.appMarker = "external-bundle";//# sourceMappingURL=https://cdn.example/app.js.map',
        'req-3': MAP_CONTENT,
      },
    });
    const result = await captureCase({
      broker,
      outputDir: output,
      options: { includeBodies: true, includeResponseBody: true, includeSourceMaps: true },
    });
    assert.equal(result.status, 'complete', JSON.stringify(result.errors));
    assert.deepEqual(broker.state.fetchCalls, [], 'network-retained maps must not trigger page-side re-fetch');
    assert.equal(result.counts.sourceMaps, 1);
    const scriptsManifest = JSON.parse(await readFile(path.join(output, 'scripts', 'manifest.json'), 'utf8'));
    const external = scriptsManifest.scripts.find((entry) => entry.src === 'https://cdn.example/app.js');
    assert.ok(external.sourceMapFile?.startsWith('scripts/sourcemaps/'), 'network-retained source map was not written');
    const map = JSON.parse(await readFile(path.join(output, external.sourceMapFile), 'utf8'));
    assert.match(String(map.sourcesContent?.[0] ?? ''), /external-bundle/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// --- count and per-item budgets (retained) ----------------------------------------

test('REL-02 capture accepts exactly 500 scripts and aborts cleanly at 501', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-capture-scriptcap-'));
  try {
    const atLimit = makeBroker({
      scripts: Array.from({ length: 500 }, (_, index) => ({ src: '', text: `console.log(${index});` })),
    });
    const okOutput = path.join(root, 'case-500');
    const okResult = await captureCase({ broker: atLimit, outputDir: okOutput, options: SCRIPTS_ONLY });
    assert.equal(okResult.status, 'complete', JSON.stringify(okResult.errors));
    assert.equal(okResult.counts.scripts, 500);
    const okManifest = JSON.parse(await readFile(path.join(okOutput, 'scripts', 'manifest.json'), 'utf8'));
    assert.equal(okManifest.count, 500);

    const overLimit = makeBroker({
      scripts: Array.from({ length: 501 }, (_, index) => ({ src: '', text: `console.log(${index});` })),
    });
    const overOutput = path.join(root, 'case-501');
    await assert.rejects(
      captureCase({ broker: overLimit, outputDir: overOutput, options: SCRIPTS_ONLY }),
      (error) => {
        assert.equal(error.code, 'CAPTURE_BUDGET_EXCEEDED');
        assert.match(error.message, /501/);
        assert.match(error.message, /500/);
        return true;
      },
      'a page with 501 scripts must abort the capture',
    );
    await assert.rejects(stat(overOutput), { code: 'ENOENT' }, 'final output directory must not exist after a budget abort');
    assert.deepEqual(
      (await readdir(root)).sort(),
      ['case-500'],
      'temporary capture data must be removed after a budget abort',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('REL-02 bounds DOM HTML pulling during capture for a huge malicious DOM', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-capture-hugedom-'));
  const output = path.join(root, 'case');
  try {
    const broker = makeBroker({ html: `<html><body>${'x'.repeat(5000000)}</body></html>` });
    const result = await captureCase({
      broker,
      outputDir: output,
      options: { maxDomChars: 1000, ...DOM_ONLY },
    });
    assert.equal(result.status, 'complete', JSON.stringify(result.errors));
    assert.ok(
      broker.state.pulledHtmlChars <= 1000,
      `pulled ${broker.state.pulledHtmlChars} HTML chars from the page; expected at most 1000 (max_dom_chars)`,
    );
    const dom = await readFile(path.join(output, 'dom', 'document.html'), 'utf8');
    assert.ok(dom.length <= 1000, `written dom/document.html has ${dom.length} chars; expected at most 1000`);
    assert.ok(
      result.warnings.some((warning) => /truncat/i.test(warning) && /DOM|HTML/i.test(warning)),
      'expected a DOM truncation warning',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('REL-02 bounds per-script pulling during capture for a huge malicious inline script', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-capture-hugescript-'));
  const output = path.join(root, 'case');
  try {
    const broker = makeBroker({ scripts: [{ src: '', text: `window.big = '${'y'.repeat(2000000)}';` }] });
    const result = await captureCase({
      broker,
      outputDir: output,
      options: { maxDomChars: 1000, ...SCRIPTS_ONLY },
    });
    assert.equal(result.status, 'complete', JSON.stringify(result.errors));
    assert.ok(
      broker.state.pulledScriptChars <= 1000,
      `pulled ${broker.state.pulledScriptChars} script chars from the page; expected at most 1000`,
    );
    const scriptsManifest = JSON.parse(await readFile(path.join(output, 'scripts', 'manifest.json'), 'utf8'));
    assert.equal(scriptsManifest.count, 1);
    const entry = scriptsManifest.scripts[0];
    assert.equal(entry.truncated, true);
    const content = await readFile(path.join(output, entry.file), 'utf8');
    assert.ok(content.length <= 1000, `written script file has ${content.length} chars; expected at most 1000`);
    assert.ok(content.includes('y'.repeat(100)), 'truncated script content should still be retained');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('REL-02 bounds source-map re-fetch size and skips maps over max_source_map_chars', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-capture-bigmap-'));
  const output = path.join(root, 'case');
  try {
    const bigMap = JSON.stringify({ version: 3, sources: [`${'a'.repeat(5000)}.js`], names: [], mappings: '' });
    const broker = makeBroker({
      scripts: [{ src: '', text: 'console.log(1);//# sourceMappingURL=https://example.test/big.js.map' }],
      mapContent: bigMap,
    });
    const result = await captureCase({
      broker,
      outputDir: output,
      options: { includeSourceMaps: true, allow_refetch: true, maxSourceMapChars: 1000, ...SCRIPTS_ONLY },
    });
    assert.equal(result.status, 'complete', JSON.stringify(result.errors));
    assert.equal(broker.state.fetchCalls.length, 1);
    assert.match(broker.state.fetchedScripts[0], /getReader/, 'source-map re-fetch must use a bounded page-side reader');
    assert.ok(
      broker.state.fetchedScripts[0].includes('1000'),
      'source-map re-fetch must embed the configured character bound in the page-side script',
    );
    const scriptsManifest = JSON.parse(await readFile(path.join(output, 'scripts', 'manifest.json'), 'utf8'));
    const entry = scriptsManifest.scripts[0];
    assert.equal(entry.sourceMapFile, undefined, 'oversized source map must not be written');
    assert.match(String(entry.sourceMapError ?? ''), /exceeds|1000/i);
    await assert.rejects(stat(path.join(output, 'scripts', 'sourcemaps')), { code: 'ENOENT' });
    assert.ok(result.warnings.some((warning) => /source map/i.test(warning)), 'expected a source-map warning');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// --- item 2: vm-executed page-side serializer (renderer-side bounds) --------------

test('REL-02 serializer never materializes outerHTML and bounds the renderer buffer for a huge text node', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-capture-vmtext-'));
  const output = path.join(root, 'case');
  const limit = 100000;
  const track = { substringCalls: [], childReads: 0 };
  try {
    // Malicious DOM: a single 5,000,000-char text node. outerHTML is booby-trapped
    // on every element: any serializer that reads it fails the capture.
    const document = fakeDocument(fakeElement('html', {
      children: [fakeElement('body', { children: [fakeTextNode('x'.repeat(5000000), track)] })],
    }));
    const broker = makeVmDomBroker(document);
    const result = await captureCase({ broker, outputDir: output, options: { maxDomChars: limit, ...DOM_ONLY } });
    assert.equal(result.status, 'complete', JSON.stringify(result.errors));
    assert.ok(!result.errors.some((error) => /outerHTML/.test(error)), 'serializer must never read outerHTML');

    assert.ok(
      broker.rendererBufferPeak <= limit,
      `renderer-side capture buffer peaked at ${broker.rendererBufferPeak} chars; expected at most ${limit}`,
    );
    assert.ok(
      broker.rendererChunkPeak <= Math.min(60000, limit),
      `renderer-side chunk peaked at ${broker.rendererChunkPeak} chars; expected bounded chunks`,
    );
    assert.ok(
      broker.transferredHtmlChars <= limit,
      `transferred ${broker.transferredHtmlChars} HTML chars; expected at most ${limit}`,
    );
    assert.ok(track.substringCalls.length > 0, 'expected bounded substringData reads of the huge text node');
    assert.ok(
      track.substringCalls.every((count) => count <= Math.min(60000, limit)),
      `substringData reads must be bounded, got ${Math.max(...track.substringCalls)}`,
    );
    assert.ok(
      result.warnings.some((warning) => /truncat/i.test(warning) && /DOM|HTML/i.test(warning)),
      'expected a DOM truncation warning',
    );
    const dom = await readFile(path.join(output, 'dom', 'document.html'), 'utf8');
    assert.ok(dom.length <= limit, `written dom/document.html has ${dom.length} chars; expected at most ${limit}`);
    assert.ok(dom.includes('x'.repeat(1000)), 'retained DOM content should include the text prefix');

    assert.equal(broker.sandbox.window.__hermesCaptureChunks, undefined, 'temporary chunk global must be cleaned');
    assert.equal(broker.sandbox.window.__hermesCaptureState, undefined, 'temporary state global must be cleaned');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('REL-02 serializer bounds the renderer buffer for a huge attribute value', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-capture-vmattr-'));
  const output = path.join(root, 'case');
  const limit = 100000;
  const track = { substringCalls: [], childReads: 0 };
  try {
    const document = fakeDocument(fakeElement('html', {
      children: [fakeElement('body', {
        children: [fakeElement('div', { attributes: [{ name: 'data-pad', value: 'y'.repeat(2000000) }] })],
      })],
    }));
    const broker = makeVmDomBroker(document);
    const result = await captureCase({ broker, outputDir: output, options: { maxDomChars: limit, ...DOM_ONLY } });
    assert.equal(result.status, 'complete', JSON.stringify(result.errors));
    assert.ok(broker.rendererBufferPeak <= limit, `renderer buffer peaked at ${broker.rendererBufferPeak}; expected at most ${limit}`);
    assert.ok(broker.transferredHtmlChars <= limit, `transferred ${broker.transferredHtmlChars}; expected at most ${limit}`);
    assert.ok(
      result.warnings.some((warning) => /truncat/i.test(warning) && /DOM|HTML/i.test(warning)),
      'expected a DOM truncation warning',
    );
    assert.equal(broker.sandbox.window.__hermesCaptureChunks, undefined, 'temporary chunk global must be cleaned');
    assert.equal(broker.sandbox.window.__hermesCaptureState, undefined, 'temporary state global must be cleaned');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('REL-02 serializer truncates a deep chain because the character budget is reached, with bounded renderer memory', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-capture-vmdeep-'));
  const output = path.join(root, 'case');
  const limit = 100000;
  const track = { substringCalls: [], childReads: 0 };
  try {
    let chain = fakeTextNode('deep', track);
    for (let index = 0; index < 10000; index += 1) {
      chain = fakeElement('div', { children: [chain], track });
    }
    const document = fakeDocument(fakeElement('html', { children: [fakeElement('body', { children: [chain], track })] }));
    const broker = makeVmDomBroker(document);
    const result = await captureCase({ broker, outputDir: output, options: { maxDomChars: limit, ...DOM_ONLY } });
    assert.equal(result.status, 'complete', JSON.stringify(result.errors));
    assert.ok(broker.stateAtInstall, 'serializer state must be reported');
    assert.equal(broker.stateAtInstall.truncated, true);
    // Truncation must be budget-driven: the whole maxDomChars budget is consumed
    // (a separate numeric depth/visit cap would stop far below the budget).
    assert.equal(
      broker.stateAtInstall.used,
      limit,
      `expected the full character budget to be consumed (used=${broker.stateAtInstall.used}), not a separate numeric cap`,
    );
    assert.ok(
      track.childReads > 5000,
      `budget should allow far more than 4096 levels of depth (childReads=${track.childReads})`,
    );
    assert.ok(
      track.childReads <= limit + 100,
      `frame pushes must be bounded by the budget itself (childReads=${track.childReads})`,
    );
    assert.ok(broker.rendererBufferPeak <= limit, `renderer buffer peaked at ${broker.rendererBufferPeak}; expected at most ${limit}`);
    assert.ok(broker.transferredHtmlChars <= limit, `transferred ${broker.transferredHtmlChars}; expected at most ${limit}`);
    assert.ok(
      result.warnings.some((warning) => /truncat/i.test(warning) && /DOM|HTML/i.test(warning)),
      'expected a DOM truncation warning',
    );
    assert.equal(broker.sandbox.window.__hermesCaptureChunks, undefined, 'temporary chunk global must be cleaned');
    assert.equal(broker.sandbox.window.__hermesCaptureState, undefined, 'temporary state global must be cleaned');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('REL-02 serializer bounds stack growth for a wide malicious DOM by charging every frame against the budget', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-capture-vmwide-'));
  const output = path.join(root, 'case');
  const limit = 100000;
  const track = { substringCalls: [], childReads: 0 };
  try {
    // 200,000 empty children: without a per-frame budget charge, visiting the
    // parent would push all 200,000 frames onto the stack at once.
    const children = Array.from({ length: 200000 }, () => fakeElement('span', { track }));
    const document = fakeDocument(fakeElement('html', {
      children: [fakeElement('body', { children: [fakeElement('div', { children, track })], track })],
    }));
    const broker = makeVmDomBroker(document);
    const result = await captureCase({ broker, outputDir: output, options: { maxDomChars: limit, ...DOM_ONLY } });
    assert.equal(result.status, 'complete', JSON.stringify(result.errors));
    assert.ok(broker.stateAtInstall, 'serializer state must be reported');
    assert.equal(broker.stateAtInstall.truncated, true);
    assert.equal(broker.stateAtInstall.used, limit, `expected the full budget to be consumed (used=${broker.stateAtInstall.used})`);
    assert.ok(
      track.childReads <= limit + 100,
      `stack pushes must be bounded by the budget (childReads=${track.childReads}, children=200000)`,
    );
    assert.ok(broker.rendererBufferPeak <= limit, `renderer buffer peaked at ${broker.rendererBufferPeak}; expected at most ${limit}`);
    assert.ok(
      result.warnings.some((warning) => /truncat/i.test(warning) && /DOM|HTML/i.test(warning)),
      'expected a DOM truncation warning',
    );
    assert.equal(broker.sandbox.window.__hermesCaptureChunks, undefined, 'temporary chunk global must be cleaned');
    assert.equal(broker.sandbox.window.__hermesCaptureState, undefined, 'temporary state global must be cleaned');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('REL-02 serializer escapes text and attributes so captured content cannot become markup and document.html reparses', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-capture-vmescape-'));
  const output = path.join(root, 'case');
  const limit = 100000;
  const track = { substringCalls: [], childReads: 0 };
  const maliciousText = 'hello <script>alert(1)</script> & "quotes" <b>not-markup</b>';
  const maliciousAttr = 'a"b<c>&d';
  try {
    const document = fakeDocument(fakeElement('html', {
      children: [fakeElement('body', {
        children: [fakeElement('div', {
          attributes: [{ name: 'data-x', value: maliciousAttr }],
          children: [fakeTextNode(maliciousText, track)],
        })],
      })],
    }));
    const broker = makeVmDomBroker(document);
    const result = await captureCase({ broker, outputDir: output, options: { maxDomChars: limit, ...DOM_ONLY } });
    assert.equal(result.status, 'complete', JSON.stringify(result.errors));
    assert.equal(broker.stateAtInstall?.truncated, false, 'small fixture must not truncate');

    const html = await readFile(path.join(output, 'dom', 'document.html'), 'utf8');
    assert.ok(html.startsWith('<!DOCTYPE html>'), 'expected a valid simplified doctype');
    assert.ok(!html.includes('<script>alert(1)</script>'), 'captured text must not appear as raw markup');
    assert.ok(!html.includes('<b>not-markup</b>'), 'captured text must not appear as raw markup');
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'text must be entity-escaped');
    assert.ok(html.includes('&amp;'), 'ampersands must be escaped');
    assert.ok(html.includes('data-x="a&quot;b&lt;c&gt;&amp;d"'), 'attribute values must be escaped');

    // Reparse the artifact with a strict parser: well-formed, round-trips the
    // original text/attribute, and contains no injected script/b elements.
    const tree = parseSerializedHtml(html);
    const htmlFrame = findFirst(tree, 'html');
    assert.ok(htmlFrame, 'reparse must find the html element');
    const div = findFirst(tree, 'div');
    assert.ok(div, 'reparse must find the div element');
    assert.equal(div.attrs['data-x'], maliciousAttr, 'attribute value must round-trip through escaping');
    assert.equal(collectText(div), maliciousText, 'text content must round-trip through escaping');
    assert.equal(findFirst(tree, 'script'), null, 'captured text must not become a script element');
    assert.equal(findFirst(tree, 'b'), null, 'captured text must not become markup elements');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// --- item 3: vm-executed bounded re-fetch ------------------------------------------

test('REL-02 bounded re-fetch uses a fixed-size reusable BYOB buffer and never exceeds the budget', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-capture-vmfetch-'));
  const output = path.join(root, 'case');
  const limit = 100000;
  const track = { modes: [], readSizes: [], buffers: new Set(), cancelled: false, textCalls: 0, bodyCancelled: false };
  try {
    // 200,000-byte source: multiple fixed-size reads are required.
    const source = new TextEncoder().encode('a'.repeat(200000));
    let offset = 0;
    const byobReader = {
      async read(view) {
        track.readSizes.push(view.byteLength);
        track.buffers.add(view.buffer);
        if (offset >= source.length) return { done: true, value: undefined };
        const count = Math.min(view.byteLength, source.length - offset);
        new Uint8Array(view.buffer, view.byteOffset, count).set(source.subarray(offset, offset + count));
        offset += count;
        return { done: false, value: new Uint8Array(view.buffer, view.byteOffset, count) };
      },
      async cancel() {
        track.cancelled = true;
      },
    };
    const response = {
      ok: true,
      status: 200,
      body: {
        getReader: (options) => {
          track.modes.push(options?.mode ?? null);
          if (options?.mode !== 'byob') throw new Error('default reader must not be used');
          return byobReader;
        },
        cancel: async () => {
          track.bodyCancelled = true;
        },
      },
      text: () => {
        track.textCalls += 1;
        throw new Error('response.text() must not be called');
      },
    };
    const broker = makeVmFetchBroker(async () => response, 'console.log(1);//# sourceMappingURL=https://example.test/big.js.map');
    const result = await captureCase({
      broker,
      outputDir: output,
      options: { includeSourceMaps: true, allow_refetch: true, maxSourceMapChars: limit, ...SCRIPTS_ONLY },
    });
    assert.equal(result.status, 'complete', JSON.stringify(result.errors));
    assert.deepEqual(track.modes, ['byob'], 're-fetch must request a BYOB reader explicitly');
    assert.ok(track.readSizes.length >= 2, 'expected multiple fixed-size reads of the large source');
    assert.ok(
      track.readSizes.every((size) => size <= 60000),
      `every read view must be bounded by the 60,000 chunk constant, got ${Math.max(...track.readSizes)}`,
    );
    assert.equal(track.buffers.size, 1, 'the bounded ArrayBuffer must be reused across reads');
    assert.ok([...track.buffers][0].byteLength <= 60000, 'the reusable buffer must be bounded');

    assert.equal(broker.state.fetchResults.length, 1);
    const envelope = JSON.parse(broker.state.fetchResults[0]);
    assert.equal(envelope.__hermesBoundedFetch, 1);
    assert.ok(
      envelope.text.length <= limit,
      `page-side text accumulated ${envelope.text.length} chars; expected at most ${limit}`,
    );
    assert.equal(envelope.truncated, true);
    assert.equal(track.cancelled, true, 'reader must be cancelled when the budget is reached');
    assert.equal(track.textCalls, 0, 'response.text() must never be called');
    const fetchScript = broker.state.fetchScripts[0];
    assert.match(fetchScript, /getReader\(\{ mode: 'byob' \}\)/, 'fetch script must request BYOB mode');
    assert.ok(!/response\.text\(/.test(fetchScript), 'fetch script must not contain an unbounded response.text() fallback');

    const scriptsManifest = JSON.parse(await readFile(path.join(output, 'scripts', 'manifest.json'), 'utf8'));
    assert.match(String(scriptsManifest.scripts[0].sourceMapError ?? ''), /exceeds|100000/i);
    await assert.rejects(stat(path.join(output, 'scripts', 'sourcemaps')), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('REL-02 bounded re-fetch fails closed when BYOB streaming is unavailable', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-capture-vmnostream-'));
  const output = path.join(root, 'case');
  const track = { modes: [], textCalls: 0, bodyCancelled: false };
  try {
    const response = {
      ok: true,
      status: 200,
      body: {
        getReader: (options) => {
          track.modes.push(options?.mode ?? null);
          throw new TypeError('BYOB unavailable');
        },
        cancel: async () => {
          track.bodyCancelled = true;
        },
      },
      text: () => {
        track.textCalls += 1;
        return 'x'.repeat(5000);
      },
    };
    const broker = makeVmFetchBroker(async () => response, 'console.log(1);//# sourceMappingURL=https://example.test/big.js.map');
    const result = await captureCase({
      broker,
      outputDir: output,
      options: { includeSourceMaps: true, allow_refetch: true, maxSourceMapChars: 1000, ...SCRIPTS_ONLY },
    });
    assert.equal(result.status, 'complete', JSON.stringify(result.errors));
    assert.deepEqual(track.modes, ['byob'], 'BYOB must be attempted explicitly before failing closed');
    assert.equal(track.textCalls, 0, 'response.text() must never be called, even as a fallback');
    assert.equal(track.bodyCancelled, true, 'the response body must be cancelled when BYOB is unavailable');
    const scriptsManifest = JSON.parse(await readFile(path.join(output, 'scripts', 'manifest.json'), 'utf8'));
    assert.match(
      String(scriptsManifest.scripts[0].sourceMapError ?? ''),
      /byob|unavailable|unbounded/i,
      'expected a fail-closed BYOB error',
    );
    await assert.rejects(stat(path.join(output, 'scripts', 'sourcemaps')), { code: 'ENOENT' });
    assert.ok(result.warnings.some((warning) => /source map/i.test(warning)), 'expected a source-map warning');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('REL-02 stalled opt-in fetch honors the ratified 15,000 ms bridge timeout, warns, and leaves no temporary data', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-capture-stall-'));
  const output = path.join(root, 'case');
  try {
    const broker = makeStallBroker('console.log(1);//# sourceMappingURL=https://example.test/stall.js.map');
    const result = await captureCase({
      broker,
      outputDir: output,
      options: { includeSourceMaps: true, allow_refetch: true, maxSourceMapChars: 1000, ...SCRIPTS_ONLY },
    });
    // The capture returned instead of hanging on the stalled fetch.
    assert.equal(result.status, 'complete', JSON.stringify(result.errors));
    assert.deepEqual(
      broker.state.fetchTimeouts,
      [15000],
      'fetchTextBounded must pass the ratified 15,000 ms bridge timeout explicitly as the third request argument',
    );
    assert.ok(result.warnings.some((warning) => /timed out/i.test(warning)), 'expected a timeout warning');
    const scriptsManifest = JSON.parse(await readFile(path.join(output, 'scripts', 'manifest.json'), 'utf8'));
    assert.match(String(scriptsManifest.scripts[0].sourceMapError ?? ''), /timed out/i);
    await assert.rejects(stat(path.join(output, 'scripts', 'sourcemaps')), { code: 'ENOENT' });
    // No temporary data remains: only the finalized bundle directory exists.
    const entries = await readdir(root);
    assert.deepEqual(entries.sort(), ['case'], `temporary data must be removed, found: ${entries.join(', ')}`);
    assert.ok(!entries.some((name) => name.includes('.tmp-')), 'no .tmp- directory may remain');
    const caseManifest = JSON.parse(await readFile(path.join(output, 'manifest.json'), 'utf8'));
    assert.ok(
      caseManifest.limitations.some((line) => /15,000 ms bridge command timeout/.test(line)),
      'manifest limitations must document the 15,000 ms re-fetch bound',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// --- item 1: derived screenshot budget + retained 100 MiB total --------------------

test('REL-02 screenshot at exactly the derived 6,000,000-byte budget passes (base64 exactly 8,000,000 chars)', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-capture-shotmax-'));
  const output = path.join(root, 'case');
  try {
    const screenshot = fakePngOfSize(MAX_SCREENSHOT_BYTES);
    assert.equal(screenshot.toString('base64').length, MAX_SCREENSHOT_BASE64_CHARS, 'fixture must sit exactly on the bridge bound');
    const broker = makeBroker({ screenshot });
    const result = await captureCase({
      broker,
      outputDir: output,
      options: { includes: { network: false, console: false, dom: false, frames: false, scripts: false } },
    });
    assert.equal(result.status, 'complete', JSON.stringify(result.errors));
    const viewport = await readFile(path.join(output, 'screenshots', 'viewport.png'));
    assert.equal(viewport.length, MAX_SCREENSHOT_BYTES);
    assert.deepEqual(viewport, screenshot);
    const fullPage = await readFile(path.join(output, 'screenshots', 'full-page.png'));
    assert.equal(fullPage.length, MAX_SCREENSHOT_BYTES);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('REL-02 screenshot one byte over the derived budget (6,000,001) aborts cleanly', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-capture-shotover-'));
  const output = path.join(root, 'case');
  try {
    const screenshot = fakePngOfSize(MAX_SCREENSHOT_BYTES + 1);
    assert.equal(screenshot.toString('base64').length, MAX_SCREENSHOT_BASE64_CHARS + 4, 'fixture must exceed the bridge bound');
    const broker = makeBroker({ screenshot });
    await assert.rejects(
      captureCase({
        broker,
        outputDir: output,
        options: { includes: { network: false, console: false, dom: false, frames: false, scripts: false } },
      }),
      (error) => {
        assert.equal(error.code, 'CAPTURE_BUDGET_EXCEEDED');
        assert.match(error.message, /screenshot/i);
        return true;
      },
      'a screenshot one byte over the derived budget must abort the capture',
    );
    await assert.rejects(stat(output), { code: 'ENOENT' }, 'final output directory must not exist after a budget abort');
    assert.deepEqual(await readdir(root), [], 'temporary capture data must be removed after a budget abort');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('REL-02 total bundle budget (100 MiB) aborts incrementally at the crossing write and cleans up', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-capture-totalcap-'));
  const output = path.join(root, 'case');
  try {
    const mapChars = 1000000;
    const buildMap = (index) => {
      const header = `{"version":3,"sources":["app${index}.js"],"names":[],"mappings":"","pad":"`;
      const footer = '"}';
      const map = header + 'a'.repeat(mapChars - header.length - footer.length) + footer;
      assert.equal(map.length, mapChars);
      JSON.parse(map); // fixture must be valid JSON
      return map;
    };
    const scriptCount = 100;
    const broker = makeBroker({
      scripts: Array.from({ length: scriptCount }, (_, index) => ({
        src: '',
        text: `console.log(${index});//# sourceMappingURL=https://example.test/map${index}.js.map`,
      })),
      mapContentFor: (url) => buildMap(Number(/map(\d+)\.js\.map/.exec(url)?.[1] ?? 0)),
      screenshot: fakePngOfSize(MAX_SCREENSHOT_BYTES),
    });
    await assert.rejects(
      captureCase({
        broker,
        outputDir: output,
        options: {
          includeSourceMaps: true,
          allow_refetch: true,
          maxSourceMaps: 100,
          maxSourceMapChars: mapChars,
          includes: { network: false, console: false, dom: false, frames: false },
        },
      }),
      (error) => {
        assert.equal(error.code, 'CAPTURE_BUDGET_EXCEEDED');
        assert.match(error.message, /total budget/i);
        return true;
      },
      '100 MiB of maps plus a 6 MiB screenshot must cross the 100 MiB total budget',
    );
    // 100 maps x 1,000,000 chars (~100 MB) were captured first; the 6,000,000-byte
    // viewport screenshot then crossed 100 MiB, so the abort happened at that write
    // and the full-page screenshot was never requested.
    assert.equal(broker.state.fetchCalls.length, scriptCount);
    const screenshotCalls = broker.calls.filter((call) => call.method === 'browser.screenshot');
    assert.equal(screenshotCalls.length, 1, 'abort must happen at the crossing write, before later capture work');
    await assert.rejects(stat(output), { code: 'ENOENT' }, 'final output directory must not exist after a budget abort');
    assert.deepEqual(await readdir(root), [], 'temporary capture data must be removed after a budget abort');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('REL-02 capture output enforces POSIX modes or real Windows ACL readback', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-capture-umask-'));
  const output = path.join(root, 'case');
  const windows = process.platform === 'win32';
  const previous = windows ? null : process.umask(0o777);
  try {
    // Parent tests cover ensurePrivateDirectory itself under umask 0777; this
    // proves the capture path actually uses it for output and nested dirs.
    const result = await captureCase({ broker: makeBroker(), outputDir: output });
    assert.equal(result.status, 'complete', JSON.stringify(result.errors));
    const directories = ['case', 'case/dom', 'case/scripts', 'case/screenshots', 'case/frames'];
    const files = ['case/manifest.json', 'case/dom/document.html', 'case/scripts/manifest.json'];
    if (windows) {
      // A complete Windows capture is reachable only after path-policy applied
      // icacls and read back each new directory/file ACL. Never substitute
      // Node's POSIX mode-bit emulation for that native evidence.
      for (const directory of directories) {
        assert.equal((await stat(path.join(root, directory))).isDirectory(), true, directory);
      }
      for (const file of files) {
        assert.equal((await stat(path.join(root, file))).isFile(), true, file);
      }
    } else {
      for (const directory of directories) {
        assert.equal(
          (await stat(path.join(root, directory))).mode & 0o777,
          0o700,
          `${directory} must be mode 0700 regardless of umask`,
        );
      }
      for (const file of files) {
        assert.equal(
          (await stat(path.join(root, file))).mode & 0o777,
          0o600,
          `${file} must be mode 0600 regardless of umask`,
        );
      }
    }
  } finally {
    if (previous !== null) process.umask(previous);
    await rm(root, { recursive: true, force: true });
  }
});
