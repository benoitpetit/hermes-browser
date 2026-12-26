import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toolExecFileSync } from './tool-executable.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const VERIFY_STEPS = Object.freeze([
  { name: 'bundle freshness before any build', args: ['run', 'check:bundle'] },
  { name: 'static checks, versions, links, bundle and capabilities', args: ['run', 'check'] },
  { name: 'extension manifest validation', args: ['run', 'validate:manifest'] },
  { name: 'dependency audit', args: ['audit', '--audit-level=high'] },
  { name: 'build, bundle, capabilities, coverage, docs, links, schemas and unit tests', args: ['run', 'test'] },
  { name: 'live E2E headless', args: ['run', 'test:live:headless'] },
].map((step) => Object.freeze({ ...step, args: Object.freeze([...step.args]) })));

/** Run every blocking gate in order, stopping before any later step on failure. */
export function runVerify({
  runImpl = execFileSync,
  platform = process.platform,
  env = process.env,
  npm = 'npm',
  logger = console,
} = {}) {
  for (const step of VERIFY_STEPS) {
    logger.log(`\n== ${step.name} ==`);
    try {
      toolExecFileSync(npm, [...step.args], {
        execFileImpl: runImpl,
        platform,
        env,
        cwd: root,
        stdio: 'inherit',
      });
    } catch (error) {
      logger.error(`\nVERIFY FAILED at: ${step.name}`);
      return Number.isInteger(error?.status) && error.status > 0 ? error.status : 1;
    }
  }
  logger.log('\nVERIFY PASS: freshness, static checks, manifest, audit, unit tests, docs/schemas/links, and live E2E are green.');
  return 0;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invokedPath && invokedPath === fileURLToPath(import.meta.url)) {
  process.exitCode = runVerify();
}
