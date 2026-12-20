export class ToolError extends Error {
  constructor(code, message, { category = 'tool', tool, details } = {}) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
    this.category = category;
    if (tool) this.tool = tool;
    if (details !== undefined) this.details = details;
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
  STATE_STORE_ERROR: 'STATE_STORE_ERROR',
  TIMEOUT: 'TIMEOUT',
  INTERNAL: 'INTERNAL_ERROR',
});

export function toolError(code, message, options) {
  return new ToolError(code, message, options);
}

export function toolErrorResult(error) {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof ToolError) {
    return {
      isError: true,
      content: [{ type: 'text', text: message }],
      structuredContent: {
        code: error.code,
        category: error.category,
        message,
        ...(error.tool ? { tool: error.tool } : {}),
        ...(error.details !== undefined ? { details: error.details } : {}),
      },
    };
  }
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
    structuredContent: {
      code: ERROR_CODES.INTERNAL,
      category: 'tool',
      message,
    },
  };
}