import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertReaNodeSupported,
  formatReaError,
  resolveReaExecution,
  sanitizeReaEnv,
} from '../src/rea-execution-policy.mjs';
import {
  ReaPathError,
  readReaCaptureFile,
  resolveReaCapturePath,
  resolveReaInputDirectory,
  resolveReaOutputPath,
  writeReaOutputFile,
} from '../src/rea-path-policy.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const usage = 'Usage: node scripts/capture-rea-report.mjs <rea-dir> [--out <report.json>] [--json]';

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

function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

function parseArgs(argv) {
  const result = { reaDir: null, out: null, json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') return { ...result, help: true };
    if (arg === '--json') result.json = true;
    else if (arg === '--out') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new CliError('--out requires a file path.');
      result.out = value;
      index += 1;
    } else if (arg.startsWith('--')) throw new CliError(`unknown option: ${arg}`);
    else if (result.reaDir !== null) throw new CliError(`unexpected argument: ${arg}`);
    else result.reaDir = arg;
  }
  if (!result.reaDir) throw new CliError('missing REA output directory.');
  return result;
}

async function runView(execution, workflowPath, { env, cwd, signal = null }) {
  throwIfReaAborted(signal);
  try {
    return await new Promise((resolve, reject) => {
      let child = null;
      let settled = false;
      let processSettled = false;
      let abortTimer = null;
      const cleanup = () => {
        if (abortTimer !== null) clearTimeout(abortTimer);
        abortTimer = null;
        signal?.removeEventListener('abort', onAbort);
      };
      const finishResolve = (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const finishReject = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const onAbort = () => {
        abortTimer = setTimeout(() => {
          abortTimer = null;
          if (settled || processSettled) return;
          finishReject(reaAbortError(signal, true));
        }, 0);
      };
      const callback = (error, stdout, stderr) => {
        if (error && signal?.aborted) {
          const abortError = reaAbortError(signal, !processSettled && child?.exitCode === null && child?.signalCode === null);
          abortError.cause = error;
          abortError.stdout = stdout;
          abortError.stderr = stderr;
          finishReject(abortError);
          return;
        }
        if (error) {
          error.stdout = stdout;
          error.stderr = stderr;
          finishReject(error);
        } else {
          finishResolve({ stdout, stderr: stderr ?? '' });
        }
      };
      try {
        child = execFile(execution.command, [
          ...execution.args,
          'inspect-analysis-view',
          workflowPath,
          '--format',
          'json',
        ], {
          cwd,
          env: sanitizeReaEnv(env),
          encoding: 'utf8',
          maxBuffer: 10 * 1024 * 1024,
          stdio: ['ignore', 'pipe', 'pipe'],
          ...(signal ? { signal } : {}),
        }, callback);
        child.once('exit', () => { processSettled = true; });
        child.once('close', () => {
          processSettled = true;
          cleanup();
        });
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) onAbort();
      } catch (error) {
        finishReject(error);
      }
    });
  } catch (error) {
    if (isReaCancellation(error, signal)) throw error;
    return {
      stdout: error?.stdout?.toString() ?? '',
      stderr: error?.stderr?.toString() ?? '',
      error: errorMessage(error),
    };
  }
}

async function optionalEvidence(reaDir, artifact, name, cwd) {
  const relative = artifact?.file ? artifact.file : `${name}-evidence.json`;
  try {
    return await resolveReaCapturePath(reaDir, relative, {
      cwd,
      kind: 'file',
      label: `${name} evidence input`,
    });
  } catch (error) {
    if (error instanceof ReaPathError && error.reason === 'missing') return null;
    throw error;
  }
}

async function execute(args, options) {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const signal = options.signal ?? null;
  throwIfReaAborted(signal);
  const outputPolicy = { env, cwd, roots: options.outputRoots };
  const rea = await resolveReaInputDirectory(args.reaDir, {
    env,
    cwd,
    roots: options.inputRoots,
    label: 'REA input directory',
  });
  throwIfReaAborted(signal);
  const reportPath = args.out ?? path.join(rea.path, 'report.json');
  const reportOutput = await resolveReaOutputPath(reportPath, {
    ...outputPolicy,
    kind: 'file',
    label: 'REA report output',
  });
  const summaryPath = path.join(rea.path, 'summary.json');
  let runnerSummary;
  try {
    const { content } = await readReaCaptureFile(rea.path, 'summary.json', {
      cwd,
      label: 'REA runner summary input',
    });
    runnerSummary = JSON.parse(content.toString('utf8'));
  } catch (error) {
    throw new CliError(`cannot read ${summaryPath}: ${errorMessage(error)}`);
  }

  throwIfReaAborted(signal);
  const execution = await resolveReaExecution({
    root: options.root ?? root,
    nodePath: options.nodePath ?? process.execPath,
    nodeVersion: options.nodeVersion ?? process.version,
    reaCli: options.reaCli,
  });
  assertReaNodeSupported(execution);
  throwIfReaAborted(signal);
  const tmpDir = await mkdtemp(path.join(tmpdir(), 'hermes-rea-report-'));
  const analyses = {};
  const warnings = [];
  let failed = false;

  try {
    for (const name of ['app', 'network']) {
      throwIfReaAborted(signal);
      const artifact = runnerSummary.artifacts?.[`${name}Evidence`];
      const evidence = await optionalEvidence(rea.path, artifact, name, cwd);
      if (!evidence) {
        analyses[name] = null;
        continue;
      }
      const { content } = await readReaCaptureFile(rea.path, artifact?.file ? artifact.file : `${name}-evidence.json`, {
        cwd,
        label: `${name} evidence input`,
      });
      const evidenceText = content.toString('utf8');
      let evidenceJson;
      try {
        evidenceJson = JSON.parse(evidenceText);
      } catch (error) {
        failed = true;
        warnings.push(`${name} evidence is not valid JSON: ${errorMessage(error)}`);
        analyses[name] = { evidenceFile: evidence.path, error: 'invalid JSON' };
        continue;
      }
      const workflowPath = path.join(tmpDir, `${name}-view.json`);
      await writeFile(workflowPath, `${JSON.stringify({ source: { kind: 'inline', evidence: evidenceJson }, view: { kind: 'summary' } }, null, 2)}\n`);
      const result = await runView(execution, workflowPath, { env, cwd, signal });
      throwIfReaAborted(signal);
      if (result.error || !result.stdout.trim()) {
        failed = true;
        warnings.push(`${name} analysis view failed${result.error ? `: ${result.error}` : ' without output'}.`);
        analyses[name] = {
          evidenceFile: evidence.path,
          evidenceSha256: sha256(evidenceText),
          error: result.error ?? 'empty output',
          stderr: result.stderr.slice(-2000),
        };
        continue;
      }
      let summaryView;
      try {
        summaryView = JSON.parse(result.stdout);
      } catch {
        failed = true;
        warnings.push(`${name} analysis view returned invalid JSON.`);
        analyses[name] = { evidenceFile: evidence.path, evidenceSha256: sha256(evidenceText), error: 'invalid JSON' };
        continue;
      }
      const retainedSummary = path.join(rea.path, `${name}-summary.json`);
      await writeReaOutputFile(retainedSummary, `${result.stdout}\n`, {
        ...outputPolicy,
        label: `${name} summary output`,
      });
      analyses[name] = {
        evidenceFile: evidence.path,
        evidenceSha256: sha256(evidenceText),
        evidenceId: evidenceJson.evidence_id ?? null,
        summaryFile: path.relative(rea.path, retainedSummary),
        summarySha256: sha256(result.stdout),
        summary: summaryView,
      };
    }

    const report = {
      schema: 'hermes-browser-rea-report/1',
      status: failed ? 'partial' : 'complete',
      generatedAt: new Date().toISOString(),
      capture: runnerSummary.capture ?? null,
      runnerStatus: runnerSummary.status ?? 'unknown',
      source: { reaDir: rea.path, runnerSummary: 'summary.json' },
      analyses,
      warnings,
    };
    const json = `${JSON.stringify(report, null, 2)}\n`;
    throwIfReaAborted(signal);
    await writeReaOutputFile(reportOutput.path, json, {
      ...outputPolicy,
      label: 'REA report output',
    });
    throwIfReaAborted(signal);
    return { exitCode: failed ? 1 : 0, report, reportPath: reportOutput.path };
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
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
    const result = await execute(args, options);
    if (args.json) stdout.write(`${JSON.stringify(result.report, null, 2)}\n`);
    else stderr.write(`Wrote ${result.reportPath} (${result.report.status}).\n`);
    return result.exitCode;
  } catch (error) {
    const structured = formatReaError(error);
    if (structured) stderr.write(structured);
    else stderr.write(`capture-rea-report: ${errorMessage(error)}${error?.stillRunning === true ? ' (stillRunning: true)' : ''}\n${usage}\n`);
    return error?.exitCode ?? 2;
  }
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invoked === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
