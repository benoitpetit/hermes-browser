import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const usage = 'Usage: node scripts/capture-rea.mjs <capture-dir> [--out <index.json>]';

function fail(message) {
  console.error(`capture-rea: ${message}`);
  console.error(usage);
  process.exit(2);
}

function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

async function readJson(captureDir, relative) {
  return JSON.parse(await readFile(path.join(captureDir, relative), 'utf8'));
}

async function optionalJson(captureDir, relative) {
  try {
    return await readJson(captureDir, relative);
  } catch {
    return null;
  }
}

async function fileEntry(captureDir, relative) {
  const content = await readFile(path.join(captureDir, relative));
  return {
    file: relative,
    bytes: content.byteLength,
    sha256: sha256(content),
  };
}

const args = process.argv.slice(2);
const captureIndex = args.findIndex((arg) => !arg.startsWith('--'));
const captureArg = captureIndex === -1 ? null : args[captureIndex];
const outIndex = args.includes('--out') ? args[args.indexOf('--out') + 1] : null;

if (!captureArg) {
  fail('missing capture directory.');
} else if (outIndex !== undefined && (!outIndex || outIndex.startsWith('--'))) {
  fail('--out requires a file path.');
} else {
  const captureDir = path.resolve(captureArg);
  let manifest;
  try {
    manifest = await readJson(captureDir, 'manifest.json');
  } catch (error) {
    fail(`cannot read manifest.json: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (manifest) {
    const warnings = [];
    if (manifest.status !== 'complete') warnings.push(`Capture status is ${manifest.status ?? 'unknown'}.`);

    const scriptManifest = await optionalJson(captureDir, 'scripts/manifest.json');
    const scripts = [];
    const sourceMaps = new Map();
    if (scriptManifest?.scripts) {
      for (const script of scriptManifest.scripts) {
        if (!script.file) continue;
        try {
          const entry = await fileEntry(captureDir, script.file);
          scripts.push({
            index: script.index ?? null,
            file: script.file,
            bytes: entry.bytes,
            sha256: entry.sha256,
            truncated: script.truncated === true,
            sourceMap: script.sourceMap ?? null,
            sourceMapFile: script.sourceMapFile ?? null,
            sourceMapBytes: null,
            sourceMapSha256: null,
          });
          if (script.sourceMapFile) {
            const sourceMap = await fileEntry(captureDir, script.sourceMapFile);
            const target = scripts[scripts.length - 1];
            target.sourceMapBytes = sourceMap.bytes;
            target.sourceMapSha256 = sourceMap.sha256;
            if (!sourceMaps.has(script.sourceMapFile)) {
              sourceMaps.set(script.sourceMapFile, {
                file: script.sourceMapFile,
                bytes: sourceMap.bytes,
                sha256: sourceMap.sha256,
              });
            }
          }
        } catch (error) {
          fail(`cannot read script ${script.file}: ${error instanceof Error ? error.message : String(error)}`);
          break;
        }
      }
    }

    const network = await optionalJson(captureDir, 'network.har');
    const consoleJson = await optionalJson(captureDir, 'console.json');
    const dom = await optionalJson(captureDir, 'dom/controls.json');
    const networkEntry = network?.log?.entries ? await fileEntry(captureDir, 'network.har') : null;
    const consoleEntry = consoleJson ? await fileEntry(captureDir, 'console.json') : null;
    const domEntry = dom ? await fileEntry(captureDir, 'dom/controls.json') : null;

    const handoff = {
      schema: 'hermes-browser-rea-handoff/1',
      capture: {
        caseId: manifest.caseId ?? null,
        createdAt: manifest.createdAt ?? null,
        status: manifest.status ?? 'unknown',
        manifestBytes: (await readFile(path.join(captureDir, 'manifest.json'))).byteLength,
        manifestSha256: sha256(await readFile(path.join(captureDir, 'manifest.json'))),
      },
      application: {
        root: 'scripts',
        scripts,
        sourceMaps: [...sourceMaps.values()],
      },
      network: networkEntry ? {
        file: 'network.har',
        bytes: networkEntry.bytes,
        sha256: networkEntry.sha256,
        entries: network.log.entries.length,
      } : null,
      console: consoleEntry ? {
        file: 'console.json',
        bytes: consoleEntry.bytes,
        sha256: consoleEntry.sha256,
        entries: Array.isArray(consoleJson.rows) ? consoleJson.rows.length : 0,
      } : null,
      dom: domEntry ? {
        file: 'dom/controls.json',
        bytes: domEntry.bytes,
        sha256: domEntry.sha256,
        elements: Array.isArray(dom.elements) ? dom.elements.length : 0,
      } : null,
      rea: {
        analyzeJavaScriptApplication: scripts.length > 0 ? 'scripts' : null,
        inspectWebNetworkCapture: networkEntry ? 'network.har' : null,
        sourceMaps: sourceMaps.size > 0 ? 'scripts/sourcemaps' : null,
      },
      warnings,
    };

    const json = `${JSON.stringify(handoff, null, 2)}\n`;
    if (outIndex) {
      await mkdir(path.dirname(path.resolve(outIndex)), { recursive: true });
      await writeFile(path.resolve(outIndex), json);
      console.error(`Wrote ${path.resolve(outIndex)} (${scripts.length} scripts, ${sourceMaps.size} source maps).`);
    } else {
      process.stdout.write(json);
    }
  }
}