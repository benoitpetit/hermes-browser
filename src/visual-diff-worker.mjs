import { parentPort, threadId, workerData } from 'node:worker_threads';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';
import { artifactHandshake, artifactHandshakeMatches } from './artifact-version.mjs';
import {
  assertDecodedImage,
  inspectPngBytes,
  readBoundedFile,
  readPngHeader,
  VisualDiffPolicyError,
} from './visual-diff-policy.mjs';

async function compare() {
  const { baselinePath, currentPath, annotations = false } = workerData ?? {};
  const baselineHeader = await readPngHeader(baselinePath);
  const currentHeader = await readPngHeader(currentPath);
  if (baselineHeader.width !== currentHeader.width || baselineHeader.height !== currentHeader.height) {
    return {
      dimensionsChanged: true,
      baseline: { width: baselineHeader.width, height: baselineHeader.height },
      current: { width: currentHeader.width, height: currentHeader.height },
      annotation: null,
      threadId,
    };
  }

  let baselineBytes = await readBoundedFile(baselinePath);
  const baselineHeaderAgain = inspectPngBytes(baselineBytes);
  const baseline = PNG.sync.read(baselineBytes);
  const dimensions = assertDecodedImage(baseline, baselineHeaderAgain);
  baselineBytes = null;

  let currentBytes = await readBoundedFile(currentPath);
  const currentHeaderAgain = inspectPngBytes(currentBytes);
  const current = PNG.sync.read(currentBytes);
  assertDecodedImage(current, currentHeaderAgain);
  currentBytes = null;

  if (baseline.width !== current.width || baseline.height !== current.height) {
    return {
      dimensionsChanged: true,
      baseline: { width: baseline.width, height: baseline.height },
      current: { width: current.width, height: current.height },
      annotation: null,
      threadId,
    };
  }

  // This is the first diff-sized allocation. Both compressed inputs and both
  // decoded images have already passed the ratified dimension/byte bounds.
  const diff = annotations ? Buffer.alloc(dimensions.decodedBytes) : null;
  const changed = pixelmatch(baseline.data, current.data, diff, baseline.width, baseline.height, {
    threshold: 0.1,
    includeAA: false,
  });
  return {
    dimensionsChanged: false,
    width: baseline.width,
    height: baseline.height,
    changed,
    ratio: dimensions.pixels ? changed / dimensions.pixels : 0,
    annotation: diff ? PNG.sync.write({ width: baseline.width, height: baseline.height, data: diff }) : null,
    threadId,
  };
}

async function main() {
  // P7 follow-up: stamp this worker's own compiled-in artifact identity on
  // EVERY response (success and error) so the parent can validate response
  // identity and refuse legacy/skewed workers that never stamp it — or stamp
  // a different one — even when they return a normal ok:true result. The
  // stamp is two fixed constants, never caller input, paths, or key material.
  const identity = artifactHandshake();
  try {
    // P7: artifact family/version handshake. The parent bundle stamps its
    // compiled-in ARTIFACT_FAMILY/ARTIFACT_VERSION into workerData; this
    // worker refuses before any image is read or compared when they do not
    // match its own compiled-in identity. The refusal carries only a safe
    // structured code and a fixed message — never paths, echoed versions,
    // or key material.
    if (!artifactHandshakeMatches(workerData)) {
      throw new VisualDiffPolicyError(
        'VISUAL_WORKER_VERSION_MISMATCH',
        'Visual worker artifact family/version does not match the calling bundle; comparison refused.',
      );
    }
    const result = await compare();
    parentPort.postMessage({ ok: true, result, ...identity });
  } catch (error) {
    const code = typeof error?.code === 'string' && error.code.startsWith('VISUAL_')
      ? error.code
      : 'VISUAL_IMAGE_INVALID';
    parentPort.postMessage({
      ok: false,
      error: {
        code,
        message: code === 'VISUAL_IMAGE_INVALID' && !error?.code ? 'PNG comparison failed.' : error.message,
      },
      ...identity,
    });
  }
}

void main();
