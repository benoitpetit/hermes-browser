import { open } from 'node:fs/promises';

export const VISUAL_DIFF_LIMITS = Object.freeze({
  maxPixels: 16_000_000,
  maxDecodedBytes: 64 * 1024 * 1024,
  maxInputBytes: 64 * 1024 * 1024,
});

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_HEADER_BYTES = 33;

export class VisualDiffPolicyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'VisualDiffPolicyError';
    this.code = code;
  }
}

function limitsFor(limits) {
  return { ...VISUAL_DIFF_LIMITS, ...(limits ?? {}) };
}

function invalid(message) {
  return new VisualDiffPolicyError('VISUAL_IMAGE_INVALID', message);
}

function tooLarge(message) {
  return new VisualDiffPolicyError('VISUAL_IMAGE_TOO_LARGE', message);
}

export function assertImageDimensions(width, height, limits = VISUAL_DIFF_LIMITS) {
  const config = limitsFor(limits);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw invalid('PNG dimensions must be positive integers.');
  }
  const pixels = width * height;
  if (!Number.isSafeInteger(pixels) || pixels > config.maxPixels || pixels * 4 > config.maxDecodedBytes) {
    throw tooLarge(`PNG dimensions exceed the ${config.maxPixels}-pixel/${config.maxDecodedBytes}-byte decoded image limit.`);
  }
  return { width, height, pixels, decodedBytes: pixels * 4 };
}

export function inspectPngBytes(bytes, limits = VISUAL_DIFF_LIMITS) {
  const config = limitsFor(limits);
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) throw invalid('PNG input must be a byte buffer.');
  if (bytes.byteLength > config.maxInputBytes) throw tooLarge(`PNG input exceeds the ${config.maxInputBytes}-byte limit.`);
  if (bytes.byteLength < PNG_HEADER_BYTES) throw invalid('PNG input is shorter than its IHDR header.');
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE) || buffer.toString('ascii', 12, 16) !== 'IHDR') {
    throw invalid('PNG signature or IHDR header is invalid.');
  }
  return {
    ...assertImageDimensions(buffer.readUInt32BE(16), buffer.readUInt32BE(20), config),
    byteLength: buffer.byteLength,
  };
}

export function decodePngBase64(data, limits = VISUAL_DIFF_LIMITS) {
  const config = limitsFor(limits);
  if (typeof data !== 'string') throw invalid('PNG base64 input must be a string.');
  const maxBase64Chars = 4 * Math.ceil(config.maxInputBytes / 3);
  if (data.length > maxBase64Chars) throw tooLarge(`PNG base64 input exceeds the ${config.maxInputBytes}-byte limit.`);
  if (data.length === 0 || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) {
    throw invalid('PNG base64 input is malformed.');
  }
  const bytes = Buffer.from(data, 'base64');
  if (bytes.byteLength > config.maxInputBytes) throw tooLarge(`PNG input exceeds the ${config.maxInputBytes}-byte limit.`);
  return { ...inspectPngBytes(bytes, config), bytes };
}

async function openBounded(filePath, limits) {
  const config = limitsFor(limits);
  const handle = await open(filePath, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw invalid('PNG input is not a regular file.');
    if (!Number.isSafeInteger(Number(info.size)) || info.size > config.maxInputBytes) {
      throw tooLarge(`PNG input exceeds the ${config.maxInputBytes}-byte limit.`);
    }
    return { handle, config, size: Number(info.size) };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

export async function readPngHeader(filePath, limits = VISUAL_DIFF_LIMITS) {
  const { handle, config } = await openBounded(filePath, limits);
  try {
    const bytes = Buffer.allocUnsafe(PNG_HEADER_BYTES);
    const { bytesRead } = await handle.read(bytes, 0, PNG_HEADER_BYTES, 0);
    return inspectPngBytes(bytes.subarray(0, bytesRead), config);
  } finally {
    await handle.close();
  }
}

export async function readBoundedFile(filePath, limits = VISUAL_DIFF_LIMITS) {
  const { handle, config, size } = await openBounded(filePath, limits);
  try {
    // One extra byte detects growth after stat without ever allocating beyond
    // the ratified input bound plus one byte.
    const bytes = Buffer.allocUnsafe(size + 1);
    let total = 0;
    while (total < bytes.length) {
      const { bytesRead } = await handle.read(bytes, total, bytes.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > config.maxInputBytes) throw tooLarge(`PNG input exceeds the ${config.maxInputBytes}-byte limit.`);
    if (total !== size) throw new VisualDiffPolicyError('VISUAL_IMAGE_CHANGED', 'PNG input changed while it was being read.');
    return bytes.subarray(0, total);
  } finally {
    await handle.close();
  }
}

export function assertDecodedImage(png, header, limits = VISUAL_DIFF_LIMITS) {
  const dimensions = assertImageDimensions(png?.width, png?.height, limits);
  if (header && (png.width !== header.width || png.height !== header.height)) {
    throw new VisualDiffPolicyError('VISUAL_IMAGE_CHANGED', 'PNG dimensions changed before decoding.');
  }
  if (!png?.data || png.data.byteLength !== dimensions.decodedBytes) {
    throw invalid('Decoded PNG byte length does not match its bounded dimensions.');
  }
  return dimensions;
}
