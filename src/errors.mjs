export class ToolError extends Error {
  constructor(code, message, { category = 'tool', tool, details, recoveryRequired, transient, causeCode, collection } = {}) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
    this.category = category;
    if (tool) this.tool = tool;
    if (details !== undefined) this.details = details;
    // Additive safe metadata, hoisted to top-level structured output. Booleans
    // (recoveryRequired/transient) are inherently safe; causeCode/collection are
    // validated against the safe identifier shape at the toolErrorResult gate.
    if (typeof recoveryRequired === 'boolean') this.recoveryRequired = recoveryRequired;
    if (typeof transient === 'boolean') this.transient = transient;
    if (causeCode !== undefined) this.causeCode = causeCode;
    if (collection !== undefined) this.collection = collection;
  }
}

export const ERROR_CODES = Object.freeze({
  VALIDATION: 'VALIDATION_ERROR',
  NOT_FOUND: 'NOT_FOUND',
  CONFIRM_REQUIRED: 'CONFIRM_REQUIRED',
  BRIDGE_UNAVAILABLE: 'BRIDGE_UNAVAILABLE',
  BRIDGE_TIMEOUT: 'BRIDGE_TIMEOUT',
  BRIDGE_DISCONNECTED: 'BRIDGE_DISCONNECTED',
  BROWSER_COMMAND_FAILED: 'BROWSER_COMMAND_FAILED',
  OUTPUT_DENIED: 'OUTPUT_PATH_DENIED',
  AUDIT_UNAVAILABLE: 'AUDIT_UNAVAILABLE',
  STATE_STORE_ERROR: 'STATE_STORE_ERROR',
  STATE_READ_FAILED: 'STATE_READ_FAILED',
  STATE_RECOVERY_REQUIRED: 'STATE_RECOVERY_REQUIRED',
  TIMEOUT: 'TIMEOUT',
  INTERNAL: 'INTERNAL_ERROR',
});

export function toolError(code, message, options) {
  return new ToolError(code, message, options);
}

// Machine-readable structured fields are only honored when they match a strict
// identifier shape. This keeps path-like or free-text `code`/`collection`/
// `causeCode` values from being echoed into structured MCP results: anything
// that is not a bounded SCREAMING_SNAKE_CASE code (or lowercase identifier for
// category/collection) is treated as unsafe and dropped.
const SAFE_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;
const SAFE_CATEGORY_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;
const SAFE_COLLECTION_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;

function safeCode(value) {
  return typeof value === 'string' && SAFE_CODE_PATTERN.test(value) ? value : null;
}

// Exported so tool-layer preflight code (browser-tools.mjs) can validate a
// manager-reported code (e.g. health.restore_error.code) against the same safe
// shape before echoing it into a thrown error / structured result.
export function safeErrorCode(value) {
  return safeCode(value);
}

function safeCategory(value) {
  return typeof value === 'string' && SAFE_CATEGORY_PATTERN.test(value) ? value : null;
}

function safeCollection(value) {
  return typeof value === 'string' && SAFE_COLLECTION_PATTERN.test(value) ? value : null;
}

export function toolErrorResult(error) {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof ToolError) {
    const structuredContent = {
      code: error.code,
      category: error.category,
      message,
      ...(error.tool ? { tool: error.tool } : {}),
      ...(error.details !== undefined ? { details: error.details } : {}),
      ...(typeof error.recoveryRequired === 'boolean' ? { recoveryRequired: error.recoveryRequired } : {}),
      ...(typeof error.transient === 'boolean' ? { transient: error.transient } : {}),
    };
    // Carry safe causeCode/collection additively in the ToolError branch too
    // (top-level code PLUS root cause); unsafe values are dropped at this gate.
    const toolCauseCode = safeCode(error.causeCode);
    if (toolCauseCode) structuredContent.causeCode = toolCauseCode;
    const toolCollection = safeCollection(error.collection);
    if (toolCollection) structuredContent.collection = toolCollection;
    return {
      isError: true,
      content: [{ type: 'text', text: message }],
      structuredContent,
    };
  }
  // Honor safe machine-readable code/category on plain coded errors
  // (StateStoreError and recorder/scheduler/watcher manager errors) instead of
  // flattening them to INTERNAL_ERROR. Unsafe code formats still fall back to
  // INTERNAL_ERROR. Safe collection/causeCode/recoveryRequired/transient are
  // preserved additively; path-like or free-text values are never echoed.
  const structuredContent = {
    code: safeCode(error?.code) ?? ERROR_CODES.INTERNAL,
    category: safeCategory(error?.category) ?? 'tool',
    message,
  };
  const collection = safeCollection(error?.collection);
  if (collection) structuredContent.collection = collection;
  const causeCode = safeCode(error?.causeCode);
  if (causeCode) structuredContent.causeCode = causeCode;
  if (typeof error?.recoveryRequired === 'boolean') structuredContent.recoveryRequired = error.recoveryRequired;
  if (typeof error?.transient === 'boolean') structuredContent.transient = error.transient;
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
    structuredContent,
  };
}