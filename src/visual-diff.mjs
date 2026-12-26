import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { artifactHandshake, artifactHandshakeMatches } from './artifact-version.mjs';
import {
  VisualDiffPolicyError,
  readPngHeader,
} from './visual-diff-policy.mjs';

function defaultWorkerPath() {
  if (typeof import.meta.url === 'string' && import.meta.url.startsWith('file:')) {
    return fileURLToPath(new URL('./visual-diff-worker.mjs', import.meta.url));
  }
  // esbuild's CJS output has no import.meta.url. The build emits this sibling
  // worker next to server/standalone.cjs.
  return path.join(path.dirname(path.resolve(process.argv[1])), 'visual-diff-worker.cjs');
}

export async function comparePngFiles({
  baselinePath,
  currentPath,
  annotations = false,
  workerPath = defaultWorkerPath(),
  signal,
} = {}) {
  const baselineHeader = await readPngHeader(baselinePath);
  const currentHeader = await readPngHeader(currentPath);
  if (baselineHeader.width !== currentHeader.width || baselineHeader.height !== currentHeader.height) {
    return {
      dimensionsChanged: true,
      baseline: { width: baselineHeader.width, height: baselineHeader.height },
      current: { width: currentHeader.width, height: currentHeader.height },
      annotation: null,
      threadId: null,
    };
  }
  if (signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');

  const worker = new Worker(workerPath, {
    // P7: stamp the artifact family+version handshake so the worker refuses
    // to compare under a version-skewed bundle/worker pair. A refusal
    // surfaces below as VisualDiffPolicyError(VISUAL_WORKER_VERSION_MISMATCH).
    workerData: {
      baselinePath,
      currentPath,
      annotations: annotations === true,
      ...artifactHandshake(),
    },
  });
  try {
    const message = await new Promise((resolve, reject) => {
      const onAbort = () => reject(new DOMException('The operation was aborted.', 'AbortError'));
      signal?.addEventListener('abort', onAbort, { once: true });
      worker.once('message', (value) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(value);
      });
      worker.once('error', (error) => {
        signal?.removeEventListener('abort', onAbort);
        reject(new VisualDiffPolicyError('VISUAL_IMAGE_INVALID', `PNG worker failed: ${error.message}`));
      });
      worker.once('exit', (code) => {
        signal?.removeEventListener('abort', onAbort);
        if (code !== 0) reject(new VisualDiffPolicyError('VISUAL_IMAGE_INVALID', `PNG worker exited with code ${code}.`));
      });
    });
    // P7 follow-up: parent-side response identity validation. A legacy worker
    // that never stamps an artifact identity — or a skewed worker stamping a
    // different one — is refused BEFORE any result is used, even when it
    // returned a normal ok:true success (the replace-only-standalone skew
    // case). Only after the identity matches is the worker's specific refusal
    // code honored.
    if (!artifactHandshakeMatches(message)) {
      throw new VisualDiffPolicyError(
        'VISUAL_WORKER_VERSION_MISMATCH',
        'Visual worker response artifact family/version does not match this bundle; comparison result refused.',
      );
    }
    if (!message?.ok) {
      throw new VisualDiffPolicyError(message?.error?.code ?? 'VISUAL_IMAGE_INVALID', message?.error?.message ?? 'PNG comparison failed.');
    }
    return {
      ...message.result,
      annotation: message.result.annotation ? Buffer.from(message.result.annotation) : null,
    };
  } finally {
    await worker.terminate();
  }
}
