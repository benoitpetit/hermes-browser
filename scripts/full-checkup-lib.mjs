export const ISOLATED_BRIDGE_PORT = 0;

export function renderIsolatedHermesConfig(config, port = ISOLATED_BRIDGE_PORT) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('The isolated bridge port must be an integer between 0 and 65535 (0 binds an ephemeral port).');
  }
  const pattern = /(^\s*HERMES_BROWSER_PORT:\s*['"]?)(\d+)(['"]?\s*$)/m;
  if (!pattern.test(config)) {
    throw new Error('Hermes config has no HERMES_BROWSER_PORT entry to isolate.');
  }
  return config.replace(pattern, `$1${port}$3`);
}

export function buildDefaultAgentPrompt({ url }) {
  if (typeof url !== 'string' || !/^https?:\/\//.test(url)) {
    throw new Error('The full checkup needs an HTTP fixture URL.');
  }
  return `Use the mcp__hermes_browser__browser_tabs_open tool to open exactly ${url}, read the exact page title, then use mcp__hermes_browser__browser_tabs_close to close only the newly opened tab using its returned tab_id. Answer with only the exact title, without translation or rephrasing.`;
}
