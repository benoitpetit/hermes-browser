import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundlePath = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, 'server/standalone.cjs');
const [committedBundle] = await Promise.all([readFile(bundlePath)]);
const result = await build({
  absWorkingDir: root,
  entryPoints: ['server/server.mjs'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  outfile: 'server/standalone.cjs',
  write: false,
  logLevel: 'silent',
});
const freshBundle = result.outputFiles[0]?.contents;
if (!freshBundle) throw new Error('Fresh standalone bundle build produced no output.');
if (!committedBundle.equals(freshBundle)) {
  console.error(`${path.basename(bundlePath)} is stale; run npm run build to regenerate it.`);
  process.exitCode = 1;
} else {
  console.log(`${path.basename(bundlePath)} matches a fresh build of server/server.mjs.`);
}
