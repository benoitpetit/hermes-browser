import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, open, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const captureRea = path.join(root, 'scripts/capture-rea.mjs');
const usage = 'Usage: node scripts/capture-rea-run.mjs <capture-dir> [--out-dir <dir>] [--run] [--force] [--json]';

const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  return index === -1 ? null : args[index + 1];
};
const has = (name) => args.includes(name);
const captureArg = args.find((arg) => !arg.startsWith('--'));
const outDirArg = option('--out-dir');
const run = has('--run');
const force = has('--force');
const json = has('--json');

function fail(message, code = 2) {
  console.error(`capture-rea-run: ${message}`);
  console.error(usage);
  process.exit(code);
}

async function exists(file) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

async function isNonEmpty(directory) {
  try {
    return (await readdir(directory)).length > 0;
  } catch {
    return false;
  }
}

async function fileDigest(file) {
  const content = await readFile(file);
  return {
    bytes: content.byteLength,
    sha256: createHash('sha256').update(content).digest('hex'),
  };
}

async function runRea(command, argsList, stdoutPath, stderrPath) {
  const stdout = await open(stdoutPath, 'w');
  const stderr = await open(stderrPath, 'w');
  try {
    const exitCode = await new Promise((resolve, reject) => {
      const child = spawn(command, argsList, { stdio: ['ignore', stdout.fd, stderr.fd] });
      child.once('error', reject);
      child.once('close', resolve);
    });
    return { exitCode };
  } catch (error) {
    return { exitCode: 1, error: error instanceof Error ? error.message : String(error) };
  } finally {
    await stdout.close();
    await stderr.close();
  }
}

if (!captureArg) {
  fail('missing capture directory.');
}

const captureDir = path.resolve(captureArg);
const outDir = outDirArg ? path.resolve(outDirArg) : path.join(captureDir, 'rea');
const indexPath = path.join(outDir, 'index.json');
const appEvidence = path.join(outDir, 'app-evidence.json');
const networkEvidence = path.join(outDir, 'network-evidence.json');
const summaryPath = path.join(outDir, 'summary.json');

if (run && await exists(outDir) && await isNonEmpty(outDir) && !force) {
  fail(`output directory is not empty: ${outDir} (use --force to replace it).`);
}

const reaBase = process.env.REA_CLI ? process.env.REA_CLI.split(/\s+/) : ['npx', '-y', 'rea-agents@6.7.0'];

if (!run) {
  const commands = [];
  if (await exists(path.join(captureDir, 'scripts'))) {
    commands.push({
      name: 'analyze-javascript-application',
      argv: [...reaBase, 'analyze-javascript-application', path.join(captureDir, 'scripts'), '--artifact-format', 'directory', '--format', 'json'],
    });
  }
  if (await exists(path.join(captureDir, 'network.har'))) {
    commands.push({
      name: 'inspect-web-network-capture',
      argv: [...reaBase, 'inspect-web-network-capture', path.join(captureDir, 'network.har'), 'har', '--format', 'json'],
    });
  }
  const plan = { schema: 'hermes-browser-rea-run-plan/1', captureDir, outDir, commands };
  if (json) {
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
  } else {
    console.log(`Capture: ${captureDir}`);
    console.log(`Output:  ${outDir}`);
    for (const command of commands) console.log(`  ${command.name}: ${command.argv.join(' ')}`);
  }
  process.exit(0);
}

await mkdir(outDir, { recursive: true });
try {
  execFileSync(process.execPath, [captureRea, captureDir, '--out', indexPath]);
} catch (error) {
  const stderr = error?.stderr ? String(error.stderr).trim() : '';
  fail(`cannot create REA handoff index: ${stderr || error?.message || String(error)}`);
}

const index = JSON.parse(await readFile(indexPath, 'utf8'));
const commands = [];
const artifacts = {};
const warnings = [];
let failed = false;

if (index.application?.scripts?.length > 0) {
  const command = [...reaBase, 'analyze-javascript-application', path.join(captureDir, index.application.root), '--artifact-format', 'directory', '--format', 'json'];
  const result = await runRea(command[0], command.slice(1), appEvidence, path.join(outDir, 'app-stderr.log'));
  commands.push({ name: 'analyze-javascript-application', argv: command, exitCode: result.exitCode, stdout: appEvidence, stderr: path.join(outDir, 'app-stderr.log') });
  if (result.exitCode !== 0) {
    failed = true;
    warnings.push(`analyze-javascript-application failed with exit code ${result.exitCode}.`);
  }
  const digest = await fileDigest(appEvidence);
  artifacts.appEvidence = { file: 'app-evidence.json', ...digest };
}

if (index.network) {
  const command = [...reaBase, 'inspect-web-network-capture', path.join(captureDir, index.network.file), 'har', '--format', 'json'];
  const result = await runRea(command[0], command.slice(1), networkEvidence, path.join(outDir, 'network-stderr.log'));
  commands.push({ name: 'inspect-web-network-capture', argv: command, exitCode: result.exitCode, stdout: networkEvidence, stderr: path.join(outDir, 'network-stderr.log') });
  if (result.exitCode !== 0) {
    failed = true;
    warnings.push(`inspect-web-network-capture failed with exit code ${result.exitCode}.`);
  }
  const digest = await fileDigest(networkEvidence);
  artifacts.networkEvidence = { file: 'network-evidence.json', ...digest };
}

const indexDigest = await fileDigest(indexPath);
artifacts.handoffIndex = { file: 'index.json', ...indexDigest };
const summary = {
  schema: 'hermes-browser-rea-run/1',
  status: failed ? 'partial' : 'complete',
  capture: { caseId: index.capture?.caseId ?? null, status: index.capture?.status ?? 'unknown' },
  outDir,
  commands,
  artifacts,
  warnings,
};
await writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);

if (json) {
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
} else {
  console.error(`REA run ${summary.status}: ${summaryPath}`);
  for (const command of commands) {
    console.error(`  ${command.name}: exit ${command.exitCode}`);
  }
}
process.exit(failed ? 1 : 0);