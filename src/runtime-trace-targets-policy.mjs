// REL-12 stable target selection for runtime tracing.
//
// Targets are selected ONLY by an exact stable CDP targetId. URL/title
// selection is removed: URLs and titles are page-controlled, duplicated, and
// mutable, so they can silently select the wrong target. Missing, stale, and
// ambiguous targetIds all fail closed with a structured error code.
//
// This module is dependency-free so the extension can import it later for dedup.

export class RuntimeTraceTargetError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RuntimeTraceTargetError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new RuntimeTraceTargetError(code, message);
}

/**
 * Select exactly one page target by stable targetId.
 *
 * Fails closed:
 *   TARGET_ID_REQUIRED  - no usable targetId was provided (URL/title ignored)
 *   TARGET_STALE        - no target carries that id (stale or missing)
 *   TARGET_AMBIGUOUS    - more than one target carries that id
 *   TARGET_NOT_PAGE     - the target is not a page
 *   TARGET_NO_SOCKET    - the target exposes no WebSocket debugger URL
 */
export function selectPageTarget(targets, options = {}) {
  const targetId = options?.targetId;
  if (typeof targetId !== 'string' || targetId.length === 0) {
    fail('TARGET_ID_REQUIRED', 'An exact stable targetId is required to select a page target. URL/title selection was removed because duplicate URLs and titles can select the wrong target.');
  }
  const list = Array.isArray(targets) ? targets : [];
  const matches = list.filter((target) => target && typeof target === 'object' && target.id === targetId);
  if (matches.length === 0) {
    fail('TARGET_STALE', 'No page target matches the supplied targetId. The tab may have been closed or navigated; refresh the tab list and retry with a current targetId.');
  }
  if (matches.length > 1) {
    fail('TARGET_AMBIGUOUS', 'More than one target carries the supplied targetId. Refusing to guess; refresh the tab list and retry.');
  }
  const target = matches[0];
  if (target.type !== 'page') {
    fail('TARGET_NOT_PAGE', 'The supplied targetId does not identify a page target.');
  }
  if (typeof target.webSocketDebuggerUrl !== 'string' || target.webSocketDebuggerUrl.length === 0) {
    fail('TARGET_NO_SOCKET', 'The matched page target exposes no WebSocket debugger URL.');
  }
  return target;
}
