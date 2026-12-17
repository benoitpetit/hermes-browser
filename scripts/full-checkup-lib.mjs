export const ISOLATED_BRIDGE_PORT = 8786;

export function renderIsolatedHermesConfig(config, port = ISOLATED_BRIDGE_PORT) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('The isolated bridge port must be an integer between 1 and 65535.');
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
  return `Utilise l'outil mcp__hermes_browser__browser_tabs_open pour ouvrir exactement ${url}, lis le titre exact de la page et réponds uniquement le titre exact, sans traduction ni reformulation.`;
}
