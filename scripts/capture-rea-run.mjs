import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHandoffIndex } from './capture-rea.mjs';
import {
  assertReaNodeSupported,
  formatReaError,
  resolveReaExecution,
  sanitizeReaEnv,
} from '../src/rea-execution-policy.mjs';
import {
  ReaPathError,
  assertReaCaptureDirectoryTree,
  ensureReaOutputDirectory,
  openReaOutputFile,
  readReaOutputFile,
  resolveReaCapturePath,
  resolveReaInputDirectory,
  resolveReaOutputPath,
  writeReaOutputFile,
} from '../src/rea-path-policy.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const usage = 'Usage: node scripts/capture-rea-run.mjs <capture-dir> [--out-dir <dir>] [--run] [--confirm] [--force] [--json]';

class CliError extends Error {
  constructor(message, exitCode = 2) {
    super(message);
    this.exitCode = exitCode;
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function reaAbortError(signal, stillRunning = false) {
  const error = signal?.reason instanceof Error
    ? signal.reason
    : new DOMException('The operation was aborted.', 'AbortError');
  error.cancelled = true;
  if (stillRunning) error.stillRunning = true;
  error.exitCode ??= 2;
  return error;
}

function throwIfReaAborted(signal) {
  if (signal?.aborted) throw reaAbortError(signal);
}

function isReaCancellation(error, signal) {
  return error?.name === 'AbortError'
    || error?.code === 'ABORT_ERR'
    || error?.cancelled === true
    || (signal?.aborted === true && error?.stillRunning === true);
}

function parseArgs(argv) {
  const result = {
    captureDir: null,
    outDir: null,
    run: false,
    confirm: false,
    force: false,
    json: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') return { ...result, help: true };
    if (arg === '--run') result.run = true;
    else if (arg === '--confirm') result.confirm = true;
    else if (arg === '--force') result.force = true;
    else if (arg === '--json') result.json = true;
    else if (arg === '--out-dir') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new CliError('--out-dir requires a directory path.');
      result.outDir = value;
      index += 1;
    } else if (arg.startsWith('--')) throw new CliError(`unknown option: ${arg}`);
    else if (result.captureDir !== null) throw new CliError(`unexpected argument: ${arg}`);
    else result.captureDir = arg;
  }
  if (!result.captureDir) throw new CliError('missing capture directory.');
  return result;
}

async function optionalCapturePath(captureDir, relative, options) {
  try {
    return await resolveReaCapturePath(captureDir, relative, options);
  } catch (error) {
    if (error instanceof ReaPathError && error.reason === 'missing') return null;
    throw error;
  }
}

async function isNonEmpty(directory) {
  try {
    return (await readdir(directory)).length > 0;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

async function fileDigest(file, policy) {
  const { content } = await readReaOutputFile(file, {
    ...policy,
    label: 'REA output artifact',
  });
  return {
    bytes: content.byteLength,
    sha256: createHash('sha256').update(content).digest('hex'),
  };
}

async function openPair(stdoutPath, stderrPath, policy) {
  const stdout = await openReaOutputFile(stdoutPath, { ...policy, label: 'REA evidence output' });
  let stderr;
  try {
    stderr = await openReaOutputFile(stderrPath, { ...policy, label: 'REA error output' });
  } catch (error) {
    await stdout.handle.close().catch(() => {});
    throw error;
  }
  return { stdout, stderr };
}

async function runRea(execution, argsList, opened, { env, cwd, signal = null }) {
  throwIfReaAborted(signal);
  try {
    const exitCode = await new Promise((resolve, reject) => {
      let child = null;
      let settled = false;
      let closed = false;
      let abortTimer = null;
      const cleanup = () => {
        if (abortTimer !== null) clearTimeout(abortTimer);
        abortTimer = null;
        signal?.removeEventListener('abort', onAbort);
      };
      const finishResolve = (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(code);
      };
      const finishReject = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const onAbort = () => {
        // spawn's own AbortSignal errors normally win this race. If the
        // transport cannot settle, report the child as still running rather
        // than pretending the local abort proved process termination.
        abortTimer = setTimeout(() => {
          abortTimer = null;
          if (settled || closed) return;
          finishReject(reaAbortError(signal, true));
        }, 0);
      };
      try {
        child = spawn(execution.command, [...execution.args, ...argsList], {
          cwd,
          env: sanitizeReaEnv(env),
          stdio: ['ignore', opened.stdout.handle.fd, opened.stderr.handle.fd],
          ...(signal ? { signal } : {}),
        });
        child.once('error', (error) => {
          if (signal?.aborted) {
            const abortError = reaAbortError(signal, !closed && child.exitCode === null && child.signalCode === null);
            abortError.cause = error;
            finishReject(abortError);
          } else {
            finishReject(error);
          }
        });
        child.once('close', (code) => {
          closed = true;
          finishResolve(code ?? 1);
        });
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) onAbort();
      } catch (error) {
        finishReject(error);
      }
    });
    return { exitCode };
  } catch (error) {
    if (isReaCancellation(error, signal)) throw error;
    return { exitCode: 1, error: errorMessage(error) };
  } finally {
    await opened.stdout.handle.close().catch(() => {});
    await opened.stderr.handle.close().catch(() => {});
  }
}

async function execute(args, options) {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const signal = options.signal ?? null;
  throwIfReaAborted(signal);
  const outputPolicy = { env, cwd, roots: options.outputRoots };
  const capture = await resolveReaInputDirectory(args.captureDir, {
    env,
    cwd,
    roots: options.inputRoots,
    label: 'capture directory',
  });
  throwIfReaAborted(signal);
  let scripts = await optionalCapturePath(capture.path, 'scripts', {
    cwd,
    kind: 'directory',
    label: 'capture scripts directory',
  });
  if (scripts) {
    scripts = await assertReaCaptureDirectoryTree(capture.path, 'scripts', {
      cwd,
      label: 'capture scripts directory',
    });
  }
  const network = await optionalCapturePath(capture.path, 'network.har', {
    cwd,
    kind: 'file',
    label: 'capture network HAR',
  });
  throwIfReaAborted(signal);
  const out = await resolveReaOutputPath(args.outDir ?? path.join(capture.path, 'rea'), {
    ...outputPolicy,
    kind: 'directory',
    label: 'REA output directory',
  });
  throwIfReaAborted(signal);
  const execution = await resolveReaExecution({
    root: options.root ?? root,
    nodePath: options.nodePath ?? process.execPath,
    nodeVersion: options.nodeVersion ?? process.version,
    reaCli: options.reaCli,
  });
  if (args.run) assertReaNodeSupported(execution);
  throwIfReaAborted(signal);

  if (!args.run) {
    const commands = [];
    if (scripts) {
      commands.push({
        name: 'analyze-javascript-application',
        argv: [...execution.argv, 'analyze-javascript-application', scripts.path, '--artifact-format', 'directory', '--format', 'json'],
      });
    }
    if (network) {
      commands.push({
        name: 'inspect-web-network-capture',
        argv: [...execution.argv, 'inspect-web-network-capture', network.path, 'har', '--format', 'json'],
      });
    }
    const plan = { schema: 'hermes-browser-rea-run-plan/1', captureDir: capture.path, outDir: out.path, commands };
    return { exitCode: 0, plan };
  }

  throwIfReaAborted(signal);
  if (out.exists && await isNonEmpty(out.realPath) && !args.force) {
    throw new CliError(`output directory is not empty: ${out.path} (use --force to replace it).`);
  }
  const ensuredOut = await ensureReaOutputDirectory(out.path, {
    ...outputPolicy,
    label: 'REA output directory',
  });
  const outDir = ensuredOut.path;
  const indexPath = path.join(outDir, 'index.json');
  const appEvidence = path.join(outDir, 'app-evidence.json');
  const networkEvidence = path.join(outDir, 'network-evidence.json');
  const summaryPath = path.join(outDir, 'summary.json');
  const { handoff: index } = await createHandoffIndex({
    captureDir: capture.path,
    out: indexPath,
    env,
    cwd,
    inputRoots: options.inputRoots,
    outputRoots: options.outputRoots,
    signal,
  });
  throwIfReaAborted(signal);

  const commands = [];
  const artifacts = {};
  const warnings = [];
  let failed = false;

  if (index.application?.scripts?.length > 0) {
    const appRoot = index.application.root === 'scripts' && scripts
      ? scripts
      : await assertReaCaptureDirectoryTree(capture.path, index.application.root ?? 'scripts', {
        cwd,
        label: 'REA application input',
      });
    const argsList = ['analyze-javascript-application', appRoot.path, '--artifact-format', 'directory', '--format', 'json'];
    const stderrPath = path.join(outDir, 'app-stderr.log');
    const opened = await openPair(appEvidence, stderrPath, outputPolicy);
    const result = await runRea(execution, argsList, opened, { env, cwd, signal });
    throwIfReaAborted(signal);
    const argv = [...execution.argv, ...argsList];
    commands.push({ name: 'analyze-javascript-application', argv, exitCode: result.exitCode, stdout: appEvidence, stderr: stderrPath });
    if (result.exitCode !== 0) {
      failed = true;
      warnings.push(`analyze-javascript-application failed with exit code ${result.exitCode}${result.error ? `: ${result.error}` : ''}.`);
    }
    artifacts.appEvidence = { file: 'app-evidence.json', ...await fileDigest(appEvidence, outputPolicy) };
  }

  if (index.network) {
    const network = await resolveReaCapturePath(capture.path, index.network.file, {
      cwd,
      kind: 'file',
      label: 'REA network input',
    });
    const argsList = ['inspect-web-network-capture', network.path, 'har', '--format', 'json'];
    const stderrPath = path.join(outDir, 'network-stderr.log');
    const opened = await openPair(networkEvidence, stderrPath, outputPolicy);
    const result = await runRea(execution, argsList, opened, { env, cwd, signal });
    throwIfReaAborted(signal);
    const argv = [...execution.argv, ...argsList];
    commands.push({ name: 'inspect-web-network-capture', argv, exitCode: result.exitCode, stdout: networkEvidence, stderr: stderrPath });
    if (result.exitCode !== 0) {
      failed = true;
      warnings.push(`inspect-web-network-capture failed with exit code ${result.exitCode}${result.error ? `: ${result.error}` : ''}.`);
    }
    artifacts.networkEvidence = { file: 'network-evidence.json', ...await fileDigest(networkEvidence, outputPolicy) };
  }

  artifacts.handoffIndex = { file: 'index.json', ...await fileDigest(indexPath, outputPolicy) };
  const summary = {
    schema: 'hermes-browser-rea-run/1',
    status: failed ? 'partial' : 'complete',
    capture: { caseId: index.capture?.caseId ?? null, status: index.capture?.status ?? 'unknown' },
    outDir,
    commands,
    artifacts,
    warnings,
  };
  const json = `${JSON.stringify(summary, null, 2)}\n`;
  throwIfReaAborted(signal);
  await writeReaOutputFile(summaryPath, json, { ...outputPolicy, label: 'REA run summary output' });
  throwIfReaAborted(signal);
  return { exitCode: failed ? 1 : 0, summary, summaryPath };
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
    if (args.run && !args.confirm) {
      throw new CliError('REA run requires explicit confirmation with --confirm (confirm: true).');
    }
    const result = await execute(args, options);
    if (result.plan) {
      if (args.json) stdout.write(`${JSON.stringify(result.plan, null, 2)}\n`);
      else {
        stdout.write(`Capture: ${result.plan.captureDir}\nOutput:  ${result.plan.outDir}\n`);
        for (const command of result.plan.commands) stdout.write(`  ${command.name}: ${command.argv.join(' ')}\n`);
      }
    } else {
      if (args.json) stdout.write(`${JSON.stringify(result.summary, null, 2)}\n`);
      else {
        stderr.write(`REA run ${result.summary.status}: ${result.summaryPath}\n`);
        for (const command of result.summary.commands) stderr.write(`  ${command.name}: exit ${command.exitCode}\n`);
      }
    }
    return result.exitCode;
  } catch (error) {
    const structured = formatReaError(error);
    if (structured) stderr.write(structured);
    else stderr.write(`capture-rea-run: ${errorMessage(error)}${error?.stillRunning === true ? ' (stillRunning: true)' : ''}\n${usage}\n`);
    return error?.exitCode ?? 2;
  }
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invoked === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
