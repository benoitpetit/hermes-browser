import { execFile } from 'node:child_process';
import path from 'node:path';
import { sanitizeReaEnv } from './rea-execution-policy.mjs';
import {
  readReaOutputFile,
  resolveReaInputDirectory,
  resolveReaOutputPath,
} from './rea-path-policy.mjs';

// execFile's AbortSignal kills the direct child, but an abort callback can
// arrive before the child's exit/close events. Keep that distinction visible
// instead of claiming that every cancelled subprocess has already stopped.
function execFileAsync(file, args, options, execFileImpl = execFile) {
  return new Promise((resolve, reject) => {
    const signal = options.signal;
    let child = null;
    let processSettled = false;
    let abortSeen = false;
    const onAbort = () => { abortSeen = true; };
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    const callback = (error, stdout, stderr) => {
      cleanup();
      if (error && (abortSeen || signal?.aborted)) {
        error.cancelled = true;
        if (!processSettled && child?.exitCode === null && child?.signalCode === null) {
          error.stillRunning = true;
        }
        if (!error.name || error.name === 'Error') error.name = 'AbortError';
      }
      if (error) reject(error);
      else resolve({ stdout, stderr });
    };
    try {
      child = execFileImpl(file, args, options, callback);
      child.once('exit', () => { processSettled = true; });
      child.once('close', () => {
        processSettled = true;
        cleanup();
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

function normalizedReaError(fields) {
  if (fields?.code === 'REA_NODE_UNSUPPORTED') {
    return {
      code: fields.code,
      message: fields.message,
      nodeVersion: fields.nodeVersion,
      requiredNode: fields.requiredNode,
      reaVersion: fields.reaVersion,
    };
  }
  if (fields?.code === 'REA_DEPENDENCIES_MISSING') {
    return {
      code: fields.code,
      message: fields.message,
      reason: fields.reason,
      packageName: fields.packageName,
      packageVersion: fields.packageVersion,
      reaVersion: fields.reaVersion,
      remediation: fields.remediation,
    };
  }
  return null;
}

function commandError(error, label) {
  const rawStderr = error?.stderr ? String(error.stderr) : '';
  const stderr = rawStderr.trim().slice(-2000);
  const stdout = error?.stdout ? String(error.stdout).trim().slice(-2000) : '';
  const exit = error?.code !== undefined ? ` (exit ${error.code})` : '';
  const wrapped = new Error(`${label} failed${exit}: ${error?.message ?? String(error)}${stderr ? ` | stderr: ${stderr}` : ''}${stdout ? ` | stdout: ${stdout}` : ''}`);
  let structured = null;
  const preserve = (fields) => {
    if (structured) return;
    structured = normalizedReaError(fields);
  };
  if (typeof error?.code === 'string') preserve(error);
  for (const line of rawStderr.split(/\r?\n/)) {
    try {
      const parsed = JSON.parse(line);
      preserve(parsed?.error);
    } catch {
      // Ordinary child stderr is retained in the wrapped message above.
    }
  }
  if (structured) {
    // Structured REA errors use an explicit field allowlist. Do not copy the
    // raw JSON stderr into the public message: extra fields could contain
    // local paths or other sensitive diagnostics.
    wrapped.code = structured.code;
    wrapped.reaError = { ...structured };
    if (structured.code === 'REA_NODE_UNSUPPORTED') {
      wrapped.nodeVersion = structured.nodeVersion;
      wrapped.requiredNode = structured.requiredNode;
      wrapped.reaVersion = structured.reaVersion;
    } else {
      wrapped.reason = structured.reason;
      wrapped.packageName = structured.packageName;
      wrapped.packageVersion = structured.packageVersion;
      wrapped.reaVersion = structured.reaVersion;
      wrapped.remediation = structured.remediation;
    }
    wrapped.message = `${label} failed${exit}: ${structured.message ?? 'Structured REA error.'}`;
  }
  if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR' || error?.cancelled === true) {
    wrapped.name = error.name ?? 'AbortError';
    wrapped.code = error.code ?? 'ABORT_ERR';
    wrapped.cancelled = error.cancelled ?? true;
  }
  if (error?.stillRunning !== undefined) wrapped.stillRunning = error.stillRunning;
  return wrapped;
}

function throwIfReaAborted(signal) {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException('The operation was aborted.', 'AbortError');
  }
}

export function createReaTools({
  root,
  nodePath = process.execPath,
  env = process.env,
  cwd = process.cwd(),
  inputRoots,
  outputRoots,
  scriptRunner = null,
  execFileImpl = execFile,
} = {}) {
  if (!root) throw new TypeError('A repository/plugin root is required for REA tools.');
  const scriptsDir = path.join(root, 'scripts');
  const childEnv = () => {
    const clean = sanitizeReaEnv(env);
    if (inputRoots !== undefined) clean.HERMES_BROWSER_INPUT_ROOT = inputRoots.join(path.delimiter);
    if (outputRoots !== undefined) clean.HERMES_BROWSER_OUTPUT_ROOT = outputRoots.join(path.delimiter);
    return clean;
  };

  async function runScript(script, args, { timeout = 30000, maxBuffer = 20 * 1024 * 1024, signal = null } = {}) {
    const options = {
      timeout,
      maxBuffer,
      encoding: 'utf8',
      env: childEnv(),
      cwd,
      ...(signal ? { signal } : {}),
    };
    try {
      if (scriptRunner) return await scriptRunner(script, args, options);
      return await execFileAsync(nodePath, [path.join(scriptsDir, script), ...args], options, execFileImpl);
    } catch (error) {
      throw commandError(error, script);
    }
  }

  const inputDirectory = (value, label) => resolveReaInputDirectory(value, {
    env,
    cwd,
    roots: inputRoots,
    label,
  });
  const outputPath = (value, kind, label) => resolveReaOutputPath(value, {
    env,
    cwd,
    roots: outputRoots,
    kind,
    label,
  });

  return {
    async index({ capture_dir: captureDirArg, out } = {}, context = {}) {
      const signal = context?.signal ?? null;
      throwIfReaAborted(signal);
      if (!captureDirArg) throw new Error('browser_rea index requires capture_dir.');
      const capture = await inputDirectory(captureDirArg, 'capture directory');
      throwIfReaAborted(signal);
      const index = await outputPath(out ?? path.join(capture.path, 'rea', 'index.json'), 'file', 'REA index output');
      await runScript('capture-rea.mjs', [capture.path, '--out', index.path], { signal });
      throwIfReaAborted(signal);
      const { content } = await readReaOutputFile(index.path, {
        env,
        cwd,
        roots: outputRoots,
        label: 'REA index output',
      });
      return { capture_dir: capture.path, index_file: index.path, ...JSON.parse(content.toString('utf8')) };
    },

    async plan({ capture_dir: captureDirArg, out_dir: outDirArg } = {}, context = {}) {
      const signal = context?.signal ?? null;
      throwIfReaAborted(signal);
      if (!captureDirArg) throw new Error('browser_rea plan requires capture_dir.');
      const capture = await inputDirectory(captureDirArg, 'capture directory');
      throwIfReaAborted(signal);
      const outDir = await outputPath(outDirArg ?? path.join(capture.path, 'rea'), 'directory', 'REA output directory');
      const { stdout } = await runScript('capture-rea-run.mjs', [capture.path, '--json', '--out-dir', outDir.path], { signal });
      throwIfReaAborted(signal);
      return { ...JSON.parse(stdout), capture_dir: capture.path };
    },

    async run({ capture_dir: captureDirArg, out_dir: outDirArg, force = false, confirm = false } = {}, context = {}) {
      const signal = context?.signal ?? null;
      throwIfReaAborted(signal);
      if (!captureDirArg) throw new Error('browser_rea run requires capture_dir.');
      if (confirm !== true) throw new Error('browser_rea run requires explicit confirmation with confirm: true.');
      const capture = await inputDirectory(captureDirArg, 'capture directory');
      throwIfReaAborted(signal);
      const outDir = await outputPath(outDirArg ?? path.join(capture.path, 'rea'), 'directory', 'REA output directory');
      const args = [capture.path, '--run', '--confirm', '--json', '--out-dir', outDir.path];
      if (force) args.push('--force');
      const { stdout } = await runScript('capture-rea-run.mjs', args, { timeout: 180000, signal });
      throwIfReaAborted(signal);
      return { ...JSON.parse(stdout), capture_dir: capture.path };
    },

    async report({ rea_dir: reaDirArg, out } = {}, context = {}) {
      const signal = context?.signal ?? null;
      throwIfReaAborted(signal);
      if (!reaDirArg) throw new Error('browser_rea report requires rea_dir.');
      const reaDir = await inputDirectory(reaDirArg, 'REA input directory');
      throwIfReaAborted(signal);
      const report = await outputPath(out ?? path.join(reaDir.path, 'report.json'), 'file', 'REA report output');
      const args = [reaDir.path, '--json'];
      if (out !== undefined && out !== null) args.push('--out', report.path);
      const { stdout } = await runScript('capture-rea-report.mjs', args, { signal });
      throwIfReaAborted(signal);
      return { ...JSON.parse(stdout), rea_dir: reaDir.path };
    },
  };
}
