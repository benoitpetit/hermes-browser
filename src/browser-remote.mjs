import { WebSocket } from 'ws';

const DEFAULT_ENDPOINT = process.env.HERMES_BROWSER_REMOTE_DEBUG_URL ?? 'http://127.0.0.1:9222';

export async function callBrowserCdp(method, params = {}, { timeoutMs = 10000 } = {}) {
  const endpoint = DEFAULT_ENDPOINT.replace(/\/+$/, '');
  let url;
  try {
    const response = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(3000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    if (typeof payload.webSocketDebuggerUrl !== 'string') throw new Error('missing webSocketDebuggerUrl');
    url = payload.webSocketDebuggerUrl;
  } catch (error) {
    throw new Error(`browser-level CDP is unavailable; start Chrome with --remote-debugging-port=9222 (the e2e/real-site launchers do). ${error instanceof Error ? error.message : String(error)}`);
  }

  const socket = new WebSocket(url);
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('browser-level CDP connect timeout')), timeoutMs);
      socket.once('open', () => { clearTimeout(timer); resolve(); });
      socket.once('error', (error) => { clearTimeout(timer); reject(new Error(`browser-level CDP connect failed: ${error.message}`)); });
    });

    const id = 1;
    const response = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('browser-level CDP response timeout')), timeoutMs);
      const onMessage = (raw) => {
        const message = JSON.parse(raw.toString());
        if (message.id !== id) return;
        clearTimeout(timer);
        socket.off('message', onMessage);
        if (message.error) reject(new Error(`${method} failed: ${message.error.message}`));
        else resolve(message.result ?? {});
      };
      socket.on('message', onMessage);
      socket.send(JSON.stringify({ id, method, params }));
    });
    return response;
  } finally {
    socket.close();
  }
}
