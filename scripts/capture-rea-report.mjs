import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const usage = 'Usage: node scripts/capture-rea-report.mjs <rea-dir> [--out <report.json>] [--json]';

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log(usage);
  process.exit(0);
}
const reaDirArg = args.find((arg) => !arg.startsWith('--'));
const outArg = args.includes('--out') ? args[args.indexOf('--out') + 1] : null;
const json = args.includes('--json');

function fail(message, code = 2) {
  console.error(`capture-rea-report: ${message}`);
  console.error(usage);
  process.exit(code);
}

function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

async function exists(file) {
  try {
    await readFile(file);
    return true;
  } catch {
    return false;
  }
}

function runView(reaBase, workflowPath) {
  try {
    const stdout = execFileSync(reaBase[0], [...reaBase.slice(1), 'inspect-analysis-view', workflowPath, '--format', 'json'], {
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { stdout, stderr: '' };
  } catch (error) {
    return {
      stdout: error?.stdout?.toString() ?? '',
      stderr: error?.stderr?.toString() ?? '',
      error: error?.message ?? String(error),
    };
  }
}

if (!reaDirArg) {
  fail('missing REA output directory.');
}
if (outArg !== null && (!outArg || outArg.startsWith('--'))) {
  fail('--out requires a file path.');
}

const reaDir = path.resolve(reaDirArg);
const reportPath = outArg ? path.resolve(outArg) : path.join(reaDir, 'report.json');
const summaryPath = path.join(reaDir, 'summary.json');
let runnerSummary;
try {
  runnerSummary = JSON.parse(await readFile(summaryPath, 'utf8'));
} catch (error) {
  fail(`cannot read ${summaryPath}: ${error instanceof Error ? error.message : String(error)}`);
}

const reaBase = process.env.REA_CLI ? process.env.REA_CLI.split(/\s+/) : ['npx', '-y', 'rea-agents@6.7.0'];
const tmpDir = await mkdtemp(path.join(tmpdir(), 'hermes-rea-report-'));
const analyses = {};
const warnings = [];
let failed = false;

try {
  for (const name of ['app', 'network']) {
    const artifact = runnerSummary.artifacts?.[`${name}Evidence`];
    const evidenceFile = artifact?.file ? path.join(reaDir, artifact.file) : path.join(reaDir, `${name}-evidence.json`);
    if (!(await exists(evidenceFile))) {
      analyses[name] = null;
      continue;
    }
    const evidenceText = await readFile(evidenceFile, 'utf8');
    let evidence;
    try {
      evidence = JSON.parse(evidenceText);
    } catch (error) {
      failed = true;
      warnings.push(`${name} evidence is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
      analyses[name] = { evidenceFile, error: 'invalid JSON' };
      continue;
    }
    const workflowPath = path.join(tmpDir, `${name}-view.json`);
    await writeFile(workflowPath, `${JSON.stringify({ source: { kind: 'inline', evidence }, view: { kind: 'summary' } }, null, 2)}\n`);
    const result = runView(reaBase, workflowPath);
    if (result.error || !result.stdout.trim()) {
      failed = true;
      warnings.push(`${name} analysis view failed${result.error ? `: ${result.error}` : ' without output'}.`);
      analyses[name] = {
        evidenceFile,
        evidenceSha256: sha256(evidenceText),
        error: result.error ?? 'empty output',
        stderr: result.stderr.slice(-2000),
      };
      continue;
    }
    let summaryView;
    try {
      summaryView = JSON.parse(result.stdout);
    } catch (error) {
      failed = true;
      warnings.push(`${name} analysis view returned invalid JSON.`);
      analyses[name] = { evidenceFile, evidenceSha256: sha256(evidenceText), error: 'invalid JSON' };
      continue;
    }
    const retainedSummary = path.join(reaDir, `${name}-summary.json`);
    await writeFile(retainedSummary, `${result.stdout}\n`);
    analyses[name] = {
      evidenceFile,
      evidenceSha256: sha256(evidenceText),
      evidenceId: evidence.evidence_id ?? null,
      summaryFile: path.relative(reaDir, retainedSummary),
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
    source: { reaDir, runnerSummary: 'summary.json' },
    analyses,
    warnings,
  };
  await mkdir(path.dirname(reportPath), { recursive: true });
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    console.error(`Wrote ${reportPath} (${report.status}).`);
  }
  process.exit(failed ? 1 : 0);
} finally {
  await rm(tmpDir, { recursive: true, force: true });
}