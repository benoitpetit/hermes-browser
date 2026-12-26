export const PAGE_RESULT_MAX_CHARS = 100000;

export function boundResult(value, maxChars = PAGE_RESULT_MAX_CHARS) {
  const serialized = JSON.stringify(value ?? null);
  if (serialized.length > maxChars) throw new Error(`Page result exceeds the ${maxChars}-character limit.`);
  return value ?? null;
}
