import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Every generated CJS artifact that must stay byte-identical to a fresh esbuild
// build. The bundled server resolves both workers as runtime siblings next to
// server/standalone.cjs, so all three are checked, not just the bundle.
// Positional CLI overrides follow this same order:
//   node scripts/check-standalone-bundle.mjs [standalone] [visualWorker] [stateWorker]
export const ARTIFACTS = Object.freeze([
  {
    name: 'standalone.cjs',
    entryPoint: 'server/server.mjs',
    outfile: 'server/standalone.cjs',
  },
  {
    name: 'visual-diff-worker.cjs',
    entryPoint: 'src/visual-diff-worker.mjs',
    outfile: 'server/visual-diff-worker.cjs',
  },
  {
    name: 'state-store-worker.cjs',
    entryPoint: 'src/state-store-worker.mjs',
    outfile: 'server/state-store-worker.cjs',
  },
]);

const commonBuildOptions = Object.freeze({
  absWorkingDir: root,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  write: false,
  logLevel: 'silent',
});

export async function buildFreshArtifacts() {
  return Promise.all(ARTIFACTS.map(async (artifact) => {
    const result = await build({
      ...commonBuildOptions,
      entryPoints: [artifact.entryPoint],
      outfile: artifact.outfile,
    });
    const contents = result.outputFiles[0]?.contents;
    if (!contents) throw new Error(`Fresh build of ${artifact.entryPoint} produced no output.`);
    return { artifact, contents };
  }));
}

async function main() {
  const committedPaths = ARTIFACTS.map((artifact, index) => {
    const override = process.argv[2 + index];
    return override ? path.resolve(override) : path.join(root, artifact.outfile);
  });

  const [committed, fresh] = await Promise.all([
    Promise.all(committedPaths.map((filePath) => readFile(filePath).then(
      (bytes) => ({ bytes }),
      (error) => ({ error }),
    ))),
    buildFreshArtifacts(),
  ]);

  const stale = [];
  for (let index = 0; index < ARTIFACTS.length; index += 1) {
    const name = path.basename(committedPaths[index]);
    const committedResult = committed[index];
    const freshContents = fresh[index].contents;
    if (committedResult.error) {
      const detail = committedResult.error.code === 'ENOENT'
        ? 'file is missing'
        : `unreadable: ${committedResult.error.code ?? committedResult.error.message}`;
      console.error(`${name} is stale (${detail}); run npm run build to regenerate it.`);
      stale.push(name);
      continue;
    }
    if (!committedResult.bytes.equals(freshContents)) {
      console.error(`${name} is stale; run npm run build to regenerate it.`);
      stale.push(name);
    }
  }

  if (stale.length > 0) {
    process.exitCode = 1;
    return;
  }
  console.log(`${ARTIFACTS.map((artifact) => artifact.name).join(', ')} match fresh builds.`);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invokedPath && invokedPath === fileURLToPath(import.meta.url)) {
  await main();
}
