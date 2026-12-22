export function parseMcpToolResult(result) {
  const text = result?.content?.[0]?.text;
  return text ? JSON.parse(text) : result;
}

export function bridgeHasControl(statusResult, tabsResult) {
  const status = parseMcpToolResult(statusResult);
  const result = parseMcpToolResult(tabsResult);
  const tabs = Array.isArray(result) ? result : Array.isArray(result?.tabs) ? result.tabs : Array.isArray(result?.edges) ? result.edges : [];
  return status?.connected === true && tabs.some((tab) => tab.attached === true || tab.controllable === true);
}

export async function runScrollToWithTimeoutRecovery({ scrollTo, verifyPostcondition }) {
  try {
    return await scrollTo();
  } catch (error) {
    if (!/Timed out waiting for MCP/.test(String(error?.message))) throw error;
    if (!(await verifyPostcondition())) throw error;
    return { recoveredAfterTimeout: true };
  }
}
