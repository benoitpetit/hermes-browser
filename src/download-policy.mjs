import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';

// Ratified PRIV-03 bound: every downloaded file is verified with a default
// and maximum cap of 100 MiB. Callers may lower the cap per call with
// max_bytes (1..100 MiB) but can never raise it above the ratified maximum.
export const DOWNLOAD_LIMITS = Object.freeze({
  maxBytes: 100 * 1024 * 1024,
  chunkBytes: 1024 * 1024,
});

export class DownloadPolicyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DownloadPolicyError';
    this.code = code;
  }
}

export function abortError() {
  return new DOMException('The operation was aborted.', 'AbortError');
}

export function isAbortError(error) {
  return error?.name === 'AbortError';
}

export function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError();
}

export function resolveMaxBytes(maxBytes) {
  const cap = maxBytes === undefined ? DOWNLOAD_LIMITS.maxBytes : maxBytes;
  if (!Number.isInteger(cap) || cap < 1 || cap > DOWNLOAD_LIMITS.maxBytes) {
    throw new DownloadPolicyError(
      'DOWNLOAD_LIMIT_INVALID',
      `max_bytes must be an integer between 1 and ${DOWNLOAD_LIMITS.maxBytes}.`,
    );
  }
  return cap;
}

// Filesystem and broker errors routinely embed absolute local paths in their
// messages (ENOENT/EACCES include the opened path). Map every failure to a
// structured code and a fixed message so neither metadata nor hash_error can
// disclose the local filename or directory layout.
export function sanitizeDownloadError(error) {
  if (error instanceof DownloadPolicyError) return error;
  if (isAbortError(error)) return error;
  switch (error?.code) {
    case 'ENOENT':
      return new DownloadPolicyError('DOWNLOAD_NOT_FOUND', 'Downloaded file is not available.');
    case 'EACCES':
    case 'EPERM':
      return new DownloadPolicyError('DOWNLOAD_UNREADABLE', 'Downloaded file cannot be read.');
    case 'EISDIR':
      return new DownloadPolicyError('DOWNLOAD_NOT_REGULAR', 'Downloaded path is not a regular file.');
    default:
      return new DownloadPolicyError('DOWNLOAD_READ_FAILED', 'Downloaded file could not be read for verification.');
  }
}

// Sleep that propagates the MCP context signal: an abort rejects with an
// honest AbortError instead of sleeping on, and the abort listener is always
// removed so repeated polls never accumulate listeners on the signal.
export function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// Streams the file through createHash in bounded chunks. The whole file is
// never buffered: a pre-stat rejects oversized files before the stream opens,
// the running byte count aborts the hash the moment it exceeds the cap, and a
// post-stat detects files that changed while being read. The context signal
// destroys the stream mid-hash and surfaces an honest AbortError.
export async function hashDownloadFile(filePath, { maxBytes, signal, openStream } = {}) {
  const cap = resolveMaxBytes(maxBytes);
  throwIfAborted(signal);

  let before;
  try {
    before = await stat(filePath);
  } catch (error) {
    throw sanitizeDownloadError(error);
  }
  if (!before.isFile()) {
    throw new DownloadPolicyError('DOWNLOAD_NOT_REGULAR', 'Downloaded path is not a regular file.');
  }
  if (before.size > cap) {
    throw new DownloadPolicyError('DOWNLOAD_TOO_LARGE', `Downloaded file exceeds the ${cap}-byte verification limit.`);
  }
  throwIfAborted(signal);

  const open = openStream ?? ((target, options) => createReadStream(target, options));
  const streamOptions = { highWaterMark: DOWNLOAD_LIMITS.chunkBytes };
  if (signal) streamOptions.signal = signal;
  const stream = open(filePath, streamOptions);
  const onAbort = () => {
    stream.destroy(abortError());
  };
  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  }

  const hash = createHash('sha256');
  let total = 0;
  try {
    for await (const chunk of stream) {
      total += chunk.length;
      if (total > cap) {
        stream.destroy();
        throw new DownloadPolicyError('DOWNLOAD_TOO_LARGE', `Downloaded file exceeds the ${cap}-byte verification limit.`);
      }
      hash.update(chunk);
    }
  } catch (error) {
    if (isAbortError(error) || signal?.aborted) throw abortError();
    if (error instanceof DownloadPolicyError) throw error;
    throw sanitizeDownloadError(error);
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    stream.destroy();
  }

  let after;
  try {
    after = await stat(filePath);
  } catch (error) {
    throw sanitizeDownloadError(error);
  }
  if (after.size !== before.size || total !== before.size) {
    throw new DownloadPolicyError('DOWNLOAD_CHANGED', 'Downloaded file changed while it was being verified.');
  }
  return { sha256: hash.digest('hex'), bytes: total };
}
