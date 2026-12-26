import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ReaPathError,
  readReaCaptureFile,
  resolveReaInputDirectory,
  writeReaOutputFile,
} from '../src/rea-path-policy.mjs';

const usage = 'Usage: node scripts/capture-rea.mjs <capture-dir> [--out <index.json>]';

class CliError extends Error {
  constructor(message, exitCode = 2) {
    super(message);
    this.exitCode = exitCode;
  }
}

function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function throwIfReaAborted(signal) {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException('The operation was aborted.', 'AbortError');
  }
}

async function readJson(captureDir, relative, options) {
  const { content } = await readReaCaptureFile(captureDir, relative, options);
  return JSON.parse(content.toString('utf8'));
}

async function optionalJson(captureDir, relative, options) {
  try {
    return await readJson(captureDir, relative, options);
  } catch (error) {
    if (error instanceof ReaPathError && error.reason === 'missing') return null;
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

async function fileEntry(captureDir, relative, options) {
  const { content } = await readReaCaptureFile(captureDir, relative, options);
  return {
    file: relative,
    bytes: content.byteLength,
    sha256: sha256(content),
  };
}

export async function createHandoffIndex({
  captureDir: captureArg,
  out: outArg = null,
  env = process.env,
  cwd = process.cwd(),
  inputRoots,
  outputRoots,
  signal = null,
} = {}) {
  throwIfReaAborted(signal);
  const capture = await resolveReaInputDirectory(captureArg, {
    roots: inputRoots,
    env,
    cwd,
    label: 'capture directory',
  });
  throwIfReaAborted(signal);
  const readOptions = { cwd, label: 'capture input' };
  let manifestRead;
  let manifest;
  try {
    manifestRead = await readReaCaptureFile(capture.path, 'manifest.json', {
      ...readOptions,
      label: 'capture manifest',
    });
    manifest = JSON.parse(manifestRead.content.toString('utf8'));
  } catch (error) {
    throwIfReaAborted(signal);
    throw new Error(`cannot read manifest.json: ${errorMessage(error)}`, { cause: error });
  }
  throwIfReaAborted(signal);

  const warnings = [];
  if (manifest.status !== 'complete') warnings.push(`Capture status is ${manifest.status ?? 'unknown'}.`);

  const scriptManifest = await optionalJson(capture.path, 'scripts/manifest.json', readOptions);
  const scripts = [];
  const sourceMaps = new Map();
  if (Array.isArray(scriptManifest?.scripts)) {
    for (const script of scriptManifest.scripts) {
      throwIfReaAborted(signal);
      if (!script?.file) continue;
      try {
        const entry = await fileEntry(capture.path, script.file, readOptions);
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
          const sourceMap = await fileEntry(capture.path, script.sourceMapFile, readOptions);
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
        throw new Error(`cannot read script ${script.file}: ${errorMessage(error)}`, { cause: error });
      }
    }
  }

  const network = await optionalJson(capture.path, 'network.har', readOptions);
  const consoleJson = await optionalJson(capture.path, 'console.json', readOptions);
  const dom = await optionalJson(capture.path, 'dom/controls.json', readOptions);
  const networkEntry = network?.log?.entries ? await fileEntry(capture.path, 'network.har', readOptions) : null;
  const consoleEntry = consoleJson ? await fileEntry(capture.path, 'console.json', readOptions) : null;
  const domEntry = dom ? await fileEntry(capture.path, 'dom/controls.json', readOptions) : null;

  const handoff = {
    schema: 'hermes-browser-rea-handoff/1',
    capture: {
      caseId: manifest.caseId ?? null,
      createdAt: manifest.createdAt ?? null,
      status: manifest.status ?? 'unknown',
      manifestBytes: manifestRead.content.byteLength,
      manifestSha256: sha256(manifestRead.content),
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
  throwIfReaAborted(signal);
  const output = outArg === null || outArg === undefined
    ? null
    : await writeReaOutputFile(outArg, json, {
      roots: outputRoots,
      env,
      cwd,
      label: 'REA index output',
    });
  throwIfReaAborted(signal);
  return { handoff, json, output };
}

function parseArgs(argv) {
  let captureDir = null;
  let out = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--out') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new CliError('--out requires a file path.');
      out = value;
      index += 1;
      continue;
    }
    if (arg.startsWith('--')) throw new CliError(`unknown option: ${arg}`);
    if (captureDir !== null) throw new CliError(`unexpected argument: ${arg}`);
    captureDir = arg;
  }
  if (!captureDir) throw new CliError('missing capture directory.');
  return { captureDir, out, help: false };
}

export async function main(argv = process.argv.slice(2), options = {}) {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  try {
    const args = parseArgs(argv);
    if (args.help) {
      stdout.write(`${usage}\n`);
      return 0;
    }
    const result = await createHandoffIndex({
      captureDir: args.captureDir,
      out: args.out,
      env: options.env ?? process.env,
      cwd: options.cwd ?? process.cwd(),
      inputRoots: options.inputRoots,
      outputRoots: options.outputRoots,
      signal: options.signal ?? null,
    });
    if (result.output) {
      stderr.write(`Wrote ${result.output.path} (${result.handoff.application.scripts.length} scripts, ${result.handoff.application.sourceMaps.length} source maps).\n`);
    } else {
      stdout.write(result.json);
    }
    return 0;
  } catch (error) {
    stderr.write(`capture-rea: ${errorMessage(error)}\n${usage}\n`);
    return error?.exitCode ?? 2;
  }
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invoked === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
