import { writeOutputFile } from './path-policy.mjs';

export const PDF_LIMITS = Object.freeze({
  maxInputBytes: 50 * 1024 * 1024,
  maxPages: 500,
  maxAttachments: 100,
  maxOutputBytes: 100 * 1024 * 1024,
});

export function assertPdfPageCount(count, { maxPages = PDF_LIMITS.maxPages } = {}) {
  if (!Number.isInteger(count) || count < 0) throw new TypeError('PDF page count must be a non-negative integer.');
  if (count > maxPages) throw new Error(`PDF page count ${count} exceeds the ${maxPages}-page limit.`);
  return count;
}

export function assertPdfOutputBytes(size, { maxBytes = PDF_LIMITS.maxOutputBytes } = {}) {
  if (!Number.isInteger(size) || size < 0) throw new TypeError('PDF output size must be a non-negative integer.');
  if (size > maxBytes) throw new Error(`PDF output size ${size} bytes exceeds the ${maxBytes}-byte limit.`);
  return size;
}

export async function writePdfOutput(resolved, bytes, {
  maxBytes = PDF_LIMITS.maxOutputBytes,
  roots,
  cwd,
  overwrite = true,
  label = 'PDF output',
} = {}) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  assertPdfOutputBytes(buffer.byteLength, { maxBytes });
  const written = await writeOutputFile(resolved.realPath, buffer, { roots, cwd, overwrite, label });
  return written.bytes;
}
