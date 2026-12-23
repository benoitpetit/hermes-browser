import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { redactBodyText, redactUrl } from '../extension/helpers.mjs';

const DEFAULT_MAX_BODY = 20000;
const DEFAULT_MAX_SOURCE_MAP = 200000;
const MAX_TOTAL_BYTES = 100 * 1024 * 1024;

function boundedInt(value, fallback, minimum, maximum) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(parsed)));
}

function exists(file) {
  return stat(file).then(() => true, () => false);
}

async function writePrivate(file, content) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, content, { mode: 0o600 });
}

async function writeJson(file, value) {
  await writePrivate(file, `${JSON.stringify(value, null, 2)}\n`);
}

async function sha256(file) {
  const content = await readFile(file);
  return createHash('sha256').update(content).digest('hex');
}

async function inventory(root) {
  const rows = [];
  async function walk(directory, relative = '') {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relativePath = relative ? `${relative}/${entry.name}` : entry.name;
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, relativePath);
      } else if (entry.isFile()) {
        const info = await stat(fullPath);
        rows.push({ path: relativePath, size: info.size, sha256: await sha256(fullPath) });
      }
    }
  }
  await walk(root);
  return rows.sort((a, b) => a.path.localeCompare(b.path));
}

function buildHar(rows) {
  const entries = rows.map((row) => {
    const started = Number.isFinite(row.startedAt) ? new Date(row.startedAt).toISOString() : new Date().toISOString();
    const headers = (headersObject) => Object.entries(headersObject ?? {}).map(([name, value]) => ({ name, value: String(value) }));
    const body = typeof row.response_body === 'string' ? row.response_body : undefined;
    const timings = { send: 0, wait: 0, receive: 0 };
    return {
      startedDateTime: started,
      time: timings.send + timings.wait + timings.receive,
      request: {
        method: String(row.method ?? 'GET'),
        url: redactUrl(row.url),
        httpVersion: 'HTTP/1.1',
        headers: headers(row.requestHeaders),
        queryString: [],
        cookies: [],
        headersSize: -1,
        bodySize: -1,
      },
      response: {
        status: Number.isFinite(row.status) ? row.status : 0,
        statusText: '',
        httpVersion: 'HTTP/1.1',
        headers: headers(row.responseHeaders),
        cookies: [],
        headersSize: -1,
        bodySize: -1,
        content: body === undefined
          ? { size: 0, mimeType: String(row.mimeType ?? ''), text: '' }
          : { size: Buffer.byteLength(body), mimeType: String(row.mimeType ?? ''), text: body, encoding: 'text' },
        redirectURL: '',
        httpVersionOptional: 'HTTP/1.1',
      },
      cache: {},
      timings,
      _hermes: {
        requestId: row.requestId,
        type: row.type,
        failure: row.failure,
        responseBodyTruncated: row.response_body_truncated === true,
        requestBodyTruncated: row.request_body_truncated === true,
      },
    };
  });
  return {
    log: {
      version: '1.2',
      creator: { name: 'hermes-browser-capture', version: '0.1.0' },
      entries,
    },
  };
}

function redactText(value, mimeType, maxChars) {
  return redactBodyText(value, mimeType, maxChars);
}

function resolveSourceMap(value, base) {
  try {
    return redactUrl(new URL(value, base).href);
  } catch {
    return redactUrl(value);
  }
}

const MAX_EVALUATE_CHARS = 60000;

async function evaluateString(broker, tabId, script) {
  const result = await broker.request('browser.evaluate', { tab_id: tabId, script });
  return typeof result?.result === 'string' ? result.result : '';
}

async function evaluateHtml(broker, tabId) {
  await evaluateString(broker, tabId, 'window.__hermesCaptureHtml = document.documentElement.outerHTML; true');
  const total = Number(await evaluateString(broker, tabId, 'window.__hermesCaptureHtml?.length ?? 0'));
  if (!Number.isFinite(total) || total <= 0) return '';
  let html = '';
  for (let offset = 0; offset < total; offset += MAX_EVALUATE_CHARS) {
    const chunk = await evaluateString(
      broker,
      tabId,
      `window.__hermesCaptureHtml.slice(${offset}, ${Math.min(offset + MAX_EVALUATE_CHARS, total)})`,
    );
    if (!chunk) break;
    html += chunk;
  }
  await evaluateString(broker, tabId, 'delete window.__hermesCaptureHtml');
  return html;
}

async function evaluateScriptMetadata(broker, tabId, index) {
  const result = await broker.request('browser.evaluate', {
    tab_id: tabId,
    script: `(() => {
      const script = document.scripts[${index}];
      if (!script) return null;
      return JSON.stringify({
        index: ${index},
        src: script.src ?? '',
        textLength: script.text?.length ?? 0,
        type: script.type || '',
        async: script.async === true,
        defer: script.defer === true,
        crossOrigin: script.crossOrigin === true,
        integrity: script.integrity ?? '',
        baseUrl: document.baseURI,
      });
    })()`,
  });
  const text = typeof result?.result === 'string' ? result.result : '';
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function evaluateScriptText(broker, tabId, index, length) {
  let text = '';
  for (let offset = 0; offset < length; offset += MAX_EVALUATE_CHARS) {
    const chunk = await evaluateString(
      broker,
      tabId,
      `document.scripts[${index}]?.text?.slice(${offset}, ${Math.min(offset + MAX_EVALUATE_CHARS, length)}) ?? ''`,
    );
    if (!chunk) break;
    text += chunk;
  }
  return text;
}

export async function captureCase({ broker, tabId, outputDir, options = {} }) {
  if (!broker || typeof broker.request !== 'function') throw new TypeError('A broker with request() is required.');
  const includes = {
    network: true,
    console: true,
    dom: true,
    frames: true,
    scripts: true,
    screenshots: true,
    ...(options.includes ?? {}),
  };
  const includeBodies = options.includeBodies === true;
  const includeRequestBody = options.includeRequestBody === true;
  const includeResponseBody = options.includeResponseBody === true;
  const includeSourceMaps = options.includeSourceMaps === true;
  const maxSourceMaps = boundedInt(options.maxSourceMaps, 20, 0, 100);
  const maxSourceMapChars = boundedInt(options.maxSourceMapChars, DEFAULT_MAX_SOURCE_MAP, 1000, 1000000);
  const maxBodyChars = boundedInt(options.maxBodyChars, DEFAULT_MAX_BODY, 100, 20000);
  const maxBodies = boundedInt(options.maxBodies, 20, 0, 100);
  const networkLimit = boundedInt(options.networkLimit, 200, 1, 500);
  const consoleLimit = boundedInt(options.consoleLimit, 200, 1, 500);
  const maxDomChars = boundedInt(options.maxDomChars, 30000, 1000, 100000);
  const caseId = options.caseId ?? new Date().toISOString().replace(/[:.]/g, '-');
  const finalDir = path.resolve(outputDir ?? path.resolve(process.cwd(), 'captures', caseId));
  if (await exists(finalDir)) throw new Error(`Output directory already exists: ${finalDir}`);
  const tempDir = `${finalDir}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  await mkdir(path.dirname(finalDir), { recursive: true, mode: 0o700 });
  await mkdir(tempDir, { recursive: true, mode: 0o700 });

  const warnings = [];
  const errors = [];
  const sections = {};
  let scriptCount = 0;
  const write = (relative, content) => writePrivate(path.join(tempDir, relative), content);
  const writeJsonFile = (relative, value) => writeJson(path.join(tempDir, relative), value);

  try {
    let targetTabId = Number.isInteger(tabId) ? tabId : null;
    if (targetTabId === null) {
      const tabs = await broker.request('browser.tabs') ?? [];
      const selected = tabs.find((tab) => tab.selected === true)
        ?? tabs.find((tab) => tab.active === true)
        ?? tabs.find((tab) => tab.controllable !== false);
      if (!selected || !Number.isInteger(selected.id)) throw new Error('No controllable tab is available for capture.');
      targetTabId = selected.id;
    }

    if (includes.frames) {
      try {
        const frames = await broker.request('browser.frames', { tab_id: targetTabId }) ?? [];
        sections.frames = frames;
        await writeJsonFile('frames.json', frames);
        const frameSnapshots = [];
        for (const frame of frames) {
          if (frame.parent_id === null) continue;
          try {
            const snapshot = await broker.request('browser.snapshot', {
              tab_id: targetTabId,
              frame_id: frame.id,
              full: true,
              max_chars: maxDomChars,
            });
            frameSnapshots.push({ frame_id: frame.id, snapshot });
          } catch (error) {
            frameSnapshots.push({ frame_id: frame.id, error: error instanceof Error ? error.message : String(error) });
            warnings.push(`Frame ${frame.id} could not be snapshotted: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        await writeJsonFile('frames/controls.json', frameSnapshots);
      } catch (error) {
        errors.push(`frames: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    let networkRows = [];
    if (includes.network) {
      try {
        networkRows = await broker.request('browser.network.list', { tab_id: targetTabId, limit: networkLimit }) ?? [];
        if (includeBodies && maxBodies > 0) {
          let bodies = 0;
          for (const index of networkRows.keys()) {
            if (bodies >= maxBodies) {
              warnings.push(`Body capture stopped at ${maxBodies} requests.`);
              break;
            }
            try {
              const enriched = await broker.request('browser.network.get', {
                tab_id: targetTabId,
                request_id: networkRows[index].requestId,
                include_body: includeResponseBody,
                include_request_body: includeRequestBody,
                max_body_chars: maxBodyChars,
              });
              const merged = { ...networkRows[index], ...enriched };
              if (typeof merged.response_body === 'string') {
                merged.response_body = redactBodyText(merged.response_body, networkRows[index].mimeType ?? '', maxBodyChars);
              }
              if (typeof merged.request_body === 'string') {
                merged.request_body = redactBodyText(merged.request_body, networkRows[index].requestMimeType ?? networkRows[index].mimeType ?? '', maxBodyChars);
              }
              networkRows[index] = merged;
              bodies += 1;
            } catch (error) {
              warnings.push(`Body capture skipped ${networkRows[index].requestId}: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
        }
        await writeJsonFile('network.json', { tab_id: targetTabId, count: networkRows.length, rows: networkRows });
        await writeJsonFile('network.har', buildHar(networkRows));
      } catch (error) {
        errors.push(`network: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    if (includes.console) {
      try {
        const rows = (await broker.request('browser.console', { tab_id: targetTabId, level: 'debug', limit: consoleLimit }) ?? [])
          .map((row) => ({ ...row, text: redactBodyText(row.text ?? '', 'text/plain', 4000) }));
        sections.console = rows;
        await writeJsonFile('console.json', { tab_id: targetTabId, count: rows.length, rows });
      } catch (error) {
        errors.push(`console: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    if (includes.dom) {
      try {
        const snapshot = await broker.request('browser.snapshot', {
          tab_id: targetTabId,
          full: true,
          max_chars: maxDomChars,
        });
        sections.dom = snapshot;
        await writeJsonFile('dom/controls.json', snapshot);
        const html = await evaluateHtml(broker, targetTabId);
        await write('dom/document.html', redactText(html, 'text/html', maxDomChars));
        await write('dom/text.txt', redactText(snapshot?.text ?? '', 'text/plain', maxDomChars));
      } catch (error) {
        errors.push(`dom: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    if (includes.scripts) {
      try {
        const countResult = await broker.request('browser.evaluate', {
          tab_id: targetTabId,
          script: 'document.scripts.length',
        });
        const scriptCountValue = Number(typeof countResult?.result === 'string' ? countResult.result : countResult?.result ?? 0);
        const totalScripts = Number.isFinite(scriptCountValue) ? scriptCountValue : 0;
        const manifest = { tab_id: targetTabId, count: totalScripts, scripts: [] };
        for (let index = 0; index < totalScripts; index += 1) {
          const script = await evaluateScriptMetadata(broker, targetTabId, index);
          if (!script) continue;
          const network = script.src
            ? networkRows.find((row) => row.url === script.src || redactUrl(row.url) === redactUrl(script.src))
            : null;
          let body = script.src && includeBodies ? network?.response_body : null;
          if (script.src && includeBodies && typeof body !== 'string') {
            try {
              const fetched = await broker.request('browser.evaluate', {
                tab_id: targetTabId,
                script: `fetch(${JSON.stringify(script.src)}, { cache: 'no-store' }).then((response) => response.ok ? response.text() : Promise.reject(new Error('HTTP ' + response.status))).catch((error) => Promise.reject(new Error(String(error))))`,
              });
              const fetchedBody = typeof fetched?.result === 'string' ? fetched.result : '';
              if (fetchedBody) body = fetchedBody;
            } catch {
              // Keep the missing-body note; the capture still records the script entry.
            }
          }
          const text = script.src ? '' : await evaluateScriptText(broker, targetTabId, index, script.textLength);
          const sourceText = typeof body === 'string' ? body : text;
          const entry = {
            index: script.index,
            src: redactUrl(script.src),
            type: script.type,
            async: script.async,
            defer: script.defer,
            crossOrigin: script.crossOrigin,
            integrity: script.integrity,
            sourceMap: null,
            file: null,
            truncated: false,
          };
          if (script.src) {
            if (typeof body === 'string') {
              const digest = createHash('sha256').update(body).digest('hex').slice(0, 16);
              const relative = `scripts/external-${digest}.js`;
              await write(relative, redactText(body, script.type || 'text/javascript', maxDomChars));
              entry.file = relative;
              entry.truncated = Boolean(network?.response_body_truncated) || body.length > maxDomChars;
            } else {
              entry.note = includeBodies ? 'External body was not retained or body capture was limited.' : 'Set include_bodies to retain external script bodies.';
            }
          } else {
            const relative = `scripts/inline-${String(index).padStart(3, '0')}.js`;
            const redactedText = redactText(text, 'text/javascript', maxDomChars);
            await write(relative, redactedText);
            entry.file = relative;
            entry.truncated = script.textLength > redactedText.length;
          }
          const sourceMap = /sourceMappingURL=([^\s'"]+)/.exec(sourceText.slice(-4000));
          if (sourceMap) entry.sourceMap = resolveSourceMap(sourceMap[1], script.src || script.baseUrl || 'about:blank');
          manifest.scripts.push(entry);
          scriptCount += 1;
        }
        manifest.count = manifest.scripts.length;
        if (includeSourceMaps) {
          const pending = manifest.scripts.filter((entry) => entry.sourceMap && !entry.sourceMapFile);
          let fetched = 0;
          for (const entry of pending) {
            if (fetched >= maxSourceMaps) {
              warnings.push(`Source map fetch stopped at ${maxSourceMaps} maps.`);
              break;
            }
            if (!/^https?:/i.test(entry.sourceMap)) {
              entry.sourceMapError = 'Only HTTP(S) source maps are supported.';
              warnings.push(`Source map ${entry.sourceMap} is not HTTP(S) and was not fetched.`);
              continue;
            }
            try {
              const result = await broker.request('browser.evaluate', {
                tab_id: targetTabId,
                script: `fetch(${JSON.stringify(entry.sourceMap)}, { cache: 'no-store' }).then((response) => response.ok ? response.text() : Promise.reject(new Error('HTTP ' + response.status))).catch((error) => Promise.reject(new Error(String(error))))`,
              });
              const content = typeof result?.result === 'string' ? result.result : '';
              if (!content) throw new Error('Source map response was empty.');
              if (content.length > maxSourceMapChars) throw new Error(`Source map exceeds ${maxSourceMapChars} characters.`);
              JSON.parse(content);
              const digest = createHash('sha256').update(content).digest('hex').slice(0, 16);
              const relative = `scripts/sourcemaps/${digest}.map`;
              await write(relative, content);
              entry.sourceMapFile = relative;
              entry.sourceMapBytes = Buffer.byteLength(content);
              fetched += 1;
            } catch (error) {
              entry.sourceMapError = error instanceof Error ? error.message : String(error);
              warnings.push(`Source map ${entry.sourceMap} was not fetched: ${entry.sourceMapError}`);
            }
          }
        }
        sections.scripts = manifest;
        await writeJsonFile('scripts/manifest.json', manifest);
      } catch (error) {
        errors.push(`scripts: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    if (includes.screenshots) {
      try {
        for (const [relative, fullPage] of [['viewport.png', false], ['full-page.png', true]]) {
          const shot = await broker.request('browser.screenshot', {
            tab_id: targetTabId,
            full_page: fullPage,
            format: 'png',
          });
          if (typeof shot?.data !== 'string') throw new Error('Screenshot response did not include base64 data.');
          await write(`screenshots/${relative}`, shot.data);
        }
      } catch (error) {
        errors.push(`screenshots: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    const files = await inventory(tempDir);
    const totalBytes = files.reduce((total, file) => total + file.size, 0);
    if (totalBytes > MAX_TOTAL_BYTES) throw new Error(`Capture exceeds the ${MAX_TOTAL_BYTES}-byte limit.`);
    const status = errors.length === 0 ? 'complete' : 'partial';
    const manifest = {
      schema: 'hermes-browser-capture/1',
      caseId,
      createdAt: new Date().toISOString(),
      status,
      tabId: targetTabId,
      options: {
        includes,
        includeBodies,
        includeRequestBody,
        includeResponseBody,
        includeSourceMaps,
        maxSourceMaps,
        maxSourceMapChars,
        maxBodyChars,
        maxBodies,
        networkLimit,
        consoleLimit,
        maxDomChars,
      },
      sections: Object.fromEntries(Object.entries(sections).map(([name, value]) => [
        name,
        Array.isArray(value) ? { count: value.length } : { count: 1 },
      ])),
      files,
      warnings,
      errors,
      limitations: [
        'Point-in-time capture of retained browser data; network and console logs are bounded and may be incomplete.',
        'Screenshots are not redacted and may contain visible sensitive data; treat the bundle as sensitive.',
        'External script bodies are included only when body capture is enabled and the response is retained.',
        'Source maps are opt-in, may contain original source, and are not redacted; fetch failures remain warnings.',
      ],
      redaction: {
        policy: 'standard',
        note: 'URLs, headers, network metadata, console text, DOM text, and script text are redacted where supported; source maps and screenshots are not redacted.',
      },
    };
    await writeJsonFile('manifest.json', manifest);
    await rename(tempDir, finalDir);
    return {
      caseId,
      caseDir: finalDir,
      status,
      tabId: targetTabId,
      counts: {
        network: networkRows.length,
        console: sections.console?.length ?? 0,
        frames: sections.frames?.length ?? 0,
        scripts: scriptCount,
        sourceMaps: (sections.scripts?.scripts ?? []).filter((entry) => entry.sourceMapFile).length,
        files: files.length,
      },
      warnings,
      errors,
      manifest,
    };
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}