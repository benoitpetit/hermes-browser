import { z } from 'zod';
import {
  DOWNLOAD_LIMITS,
  DownloadPolicyError,
  abortableSleep,
  hashDownloadFile,
  isAbortError,
  sanitizeDownloadError,
  throwIfAborted,
} from './download-policy.mjs';

/**
 * MAIN-01 4B slice 2: browser_downloads / browser_downloads_wait /
 * browser_downloads_pause / browser_downloads_resume (registry indices
 * 54-57), extracted verbatim from the giant inline array in
 * browser-tools.mjs. readOnly/browserAction are module-level consts and
 * broker is the createBrowserTools parameter (rebound to the signal
 * facade at the top of the function, so the composition site passes that
 * same facade); the downloads_wait helpers are imported from
 * ./download-policy.mjs exactly as browser-tools.mjs imports them. The
 * outermost SEC-13 wrapper and the broker signal facade stay in
 * browser-tools.mjs and keep wrapping the composed definitions.
 * Distinct from src/download-tools.mjs (downloads_cancel/show/clear,
 * extracted in an earlier lot).
 */
export function createDownloadsQueryToolDefinitions({ readOnly, browserAction, broker } = {}) {
  if (!readOnly || typeof readOnly !== 'object') throw new TypeError('readOnly is required.');
  if (!browserAction || typeof browserAction !== 'object') throw new TypeError('browserAction is required.');
  if (!broker || typeof broker !== 'object') throw new TypeError('broker is required.');
  if (typeof broker.request !== 'function') throw new TypeError('broker.request is required.');

  return [
    ['browser_downloads', {
      description: 'Lists recent Chrome downloads by metadata. It does not expose local file contents or paths.',
      annotations: readOnly,
      inputSchema: { limit: z.number().int().min(1).max(100).optional().default(20) },
      handler: async ({ limit = 20 } = {}) => broker.request('browser.downloads', { limit }),
    }],
    ['browser_downloads_wait', {
      description: 'Waits for a Chrome download to reach a terminal state (completed, interrupted, or canceled) by polling metadata. Optionally verifies the received byte count and/or the SHA-256 of the completed local file; hashing streams the file server-side in bounded chunks under a 100 MiB per-file cap (lowerable per call with max_bytes) and never exposes file content or local paths. Honors MCP cancellation during polling and hashing. Times out with the last state and elapsed_ms; a terminal download that does not match the expectation is reported as failed.',
      annotations: readOnly,
      inputSchema: { download_id: z.string().min(1).max(255), timeout_ms: z.number().int().min(1000).max(600000).optional().default(30000), interval_ms: z.number().int().min(100).max(10000).optional().default(250), expect_bytes: z.number().int().min(0).optional(), expect_state: z.enum(['completed', 'interrupted', 'canceled']).optional(), expect_sha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(), max_bytes: z.number().int().min(1).max(DOWNLOAD_LIMITS.maxBytes).optional() },
      handler: async ({ download_id, timeout_ms = 30000, interval_ms = 250, expect_bytes, expect_state, expect_sha256, max_bytes }, context) => {
        const signal = context?.signal ?? null;
        const deadline = Date.now() + timeout_ms;
        let waited = 0;
        let last = null;
        while (true) {
          throwIfAborted(signal);
          const rows = await broker.request('browser.downloads', { limit: 100 });
          last = (Array.isArray(rows) ? rows : []).find((row) => String(row?.id) === String(download_id)) ?? null;
          const state = last?.state === 'complete' ? 'completed' : last?.state;
          if (last && ['completed', 'interrupted', 'canceled'].includes(state)) {
            const sizeOk = expect_bytes === undefined || last.received_bytes === expect_bytes;
            const totalOk = last.total_bytes === null || last.total_bytes === undefined || last.received_bytes === last.total_bytes;
            const stateOk = expect_state === undefined || state === expect_state;
            let sha256 = null;
            let hashOk = true;
            let hashError = null;
            let hashErrorCode = null;
            if (expect_sha256 !== undefined) {
              try {
                throwIfAborted(signal);
                const fileInfo = await broker.request('browser.downloads.file', { download_id });
                if (typeof fileInfo?.filename !== 'string' || fileInfo.filename.length === 0) {
                  throw new DownloadPolicyError('DOWNLOAD_FILE_LOOKUP_FAILED', 'Downloaded file location is unavailable.');
                }
                const hashed = await hashDownloadFile(fileInfo.filename, { maxBytes: max_bytes, signal });
                sha256 = hashed.sha256;
                hashOk = sha256 === String(expect_sha256).toLowerCase();
              } catch (error) {
                if (isAbortError(error)) throw error;
                hashOk = false;
                const sanitized = sanitizeDownloadError(error);
                hashError = sanitized.message;
                hashErrorCode = sanitized.code;
              }
            }
            const verified = sizeOk && totalOk && stateOk && hashOk;
            return { download_id, found: true, state, elapsed_ms: waited, received_bytes: last.received_bytes, total_bytes: last.total_bytes, paused: last.paused === true, danger: last.danger ?? null, interrupt_reason: last.interrupt_reason ?? null, size_ok: sizeOk, total_ok: totalOk, state_ok: stateOk, ...(expect_sha256 !== undefined ? { sha256, hash_ok: hashOk, ...(hashError ? { hash_error: hashError, hash_error_code: hashErrorCode } : {}) } : {}), verified, outcome: state === 'completed' && verified ? 'completed' : 'failed' };
          }
          if (Date.now() >= deadline) {
            return { download_id, found: Boolean(last), timed_out: true, elapsed_ms: waited, state: last?.state ?? null, received_bytes: last?.received_bytes ?? null, total_bytes: last?.total_bytes ?? null };
          }
          await abortableSleep(interval_ms, signal);
          waited += interval_ms;
        }
      },
    }],
    ['browser_downloads_pause', {
      description: 'Requests pausing a Chrome download by id. Returns the observed paused/state metadata; if Chrome refuses the pause, returns paused:false with an error string without throwing. This is a browser action.',
      annotations: browserAction,
      inputSchema: { download_id: z.string().min(1).max(255) },
      handler: async ({ download_id }) => broker.request('browser.downloads_pause', { download_id }),
    }],
    ['browser_downloads_resume', {
      description: 'Resumes a paused Chrome download by id. Returns the observed paused/state metadata; if Chrome refuses the resume, returns paused:true/false with an error string without throwing. This is a browser action.',
      annotations: browserAction,
      inputSchema: { download_id: z.string().min(1).max(255) },
      handler: async ({ download_id }) => broker.request('browser.downloads_resume', { download_id }),
    }],
  ];
}
