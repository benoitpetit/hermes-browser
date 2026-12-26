import { z } from 'zod';

/**
 * MAIN-01 audit_log tool definition, composed into browser-tools.mjs at the
 * original registry position (index 106). The audit local is created near
 * the top of createBrowserTools (createAuditLog with the configured audit
 * dir), well before this factory runs, so it is passed directly.
 */
export function createAuditLogToolDefinitions({ audit, browserAction } = {}) {
  if (!audit || typeof audit !== 'object') throw new TypeError('audit is required.');
  for (const method of ['status', 'list', 'verify', 'rotate', 'export', 'stream']) {
    if (typeof audit[method] !== 'function') throw new TypeError(`audit.${method} is required.`);
  }
  if (!browserAction || typeof browserAction !== 'object') throw new TypeError('browserAction is required.');

  return [
    ['browser_audit_log', {
      description: 'Reads, exports, or verifies the append-only audit hash-chain: status, recent entries (newest first), JSONL export/stream, rotation, and integrity. status/list/verify/export/stream inspection is read-only and ungated; rotate requires confirm:true and supports dry_run. Automatic retention/archive pruning needs no per-file confirmation. Entries store redacted params/results; secrets and sensitive values are replaced and full page content is not retained by default. Rotate archives the current file and continues the chain. This tool is not audited itself.',
      annotations: browserAction,
      inputSchema: {
        action: z.enum(['status', 'list', 'export', 'stream', 'rotate', 'verify']).optional().default('status'),
        limit: z.number().int().min(1).max(1000).optional().default(100),
        offset: z.number().int().min(0).optional().default(0),
      },
      handler: async ({ action = 'status', limit = 100, offset = 0 } = {}) => {
        if (action === 'status') return audit.status();
        if (action === 'verify') return audit.verify();
        if (action === 'rotate') return audit.rotate();
        if (action === 'export') return audit.export({ limit });
        if (action === 'stream') return audit.stream({ limit, offset });
        return audit.list({ limit, offset });
      },
    }],
  ];
}
