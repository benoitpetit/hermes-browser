import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const execFileAsync = promisify(execFile);

function commandError(error, label) {
  const stderr = error?.stderr ? String(error.stderr).trim().slice(-2000) : '';
  const stdout = error?.stdout ? String(error.stdout).trim().slice(-2000) : '';
  return new Error(`${label} failed${error?.code !== undefined ? ` (exit ${error.code})` : ''}: ${error?.message ?? String(error)}${stderr ? ` | stderr: ${stderr}` : ''}${stdout ? ` | stdout: ${stdout}` : ''}`);
}

export function createReaTools({ root, nodePath = process.execPath } = {}) {
  if (!root) throw new TypeError('A repository/plugin root is required for REA tools.');
  const scriptsDir = path.join(root, 'scripts');

  async function runScript(script, args, { timeout = 30000, maxBuffer = 20 * 1024 * 1024 } = {}) {
    try {
      return await execFileAsync(nodePath, [path.join(scriptsDir, script), ...args], { timeout, maxBuffer, encoding: 'utf8' });
    } catch (error) {
      throw commandError(error, script);
    }
  }

  return {
    async index({ capture_dir: captureDirArg, out } = {}) {
      if (!captureDirArg) throw new Error('browser_rea index requires capture_dir.');
      const captureDir = path.resolve(captureDirArg);
      const indexFile = out ? path.resolve(out) : path.join(captureDir, 'rea', 'index.json');
      await mkdir(path.dirname(indexFile), { recursive: true });
      await runScript('capture-rea.mjs', [captureDir, '--out', indexFile]);
      const index = JSON.parse(await readFile(indexFile, 'utf8'));
      return { capture_dir: captureDir, index_file: indexFile, ...index };
    },

    async plan({ capture_dir: captureDirArg, out_dir: outDirArg } = {}) {
      if (!captureDirArg) throw new Error('browser_rea plan requires capture_dir.');
      const captureDir = path.resolve(captureDirArg);
      const args = [captureDir, '--json'];
      if (outDirArg) args.push('--out-dir', path.resolve(outDirArg));
      const { stdout } = await runScript('capture-rea-run.mjs', args);
      return { ...JSON.parse(stdout), capture_dir: captureDir };
    },

    async run({ capture_dir: captureDirArg, out_dir: outDirArg, force = false } = {}) {
      if (!captureDirArg) throw new Error('browser_rea run requires capture_dir.');
      const captureDir = path.resolve(captureDirArg);
      const args = [captureDir, '--run', '--json'];
      if (outDirArg) args.push('--out-dir', path.resolve(outDirArg));
      if (force) args.push('--force');
      const { stdout } = await runScript('capture-rea-run.mjs', args, { timeout: 180000 });
      return { ...JSON.parse(stdout), capture_dir: captureDir };
    },

    async report({ rea_dir: reaDirArg, out } = {}) {
      if (!reaDirArg) throw new Error('browser_rea report requires rea_dir.');
      const reaDir = path.resolve(reaDirArg);
      const args = [reaDir, '--json'];
      if (out) args.push('--out', path.resolve(out));
      const { stdout } = await runScript('capture-rea-report.mjs', args);
      return { ...JSON.parse(stdout), rea_dir: reaDir };
    },
  };
}
