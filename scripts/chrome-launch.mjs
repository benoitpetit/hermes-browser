import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

let here = process.cwd();
try {
  if (typeof import.meta !== 'undefined' && typeof import.meta.url === 'string') {
    here = path.dirname(fileURLToPath(import.meta.url));
  }
} catch {
  // Bundled CJS callers do not have import.meta.url; they pass an explicit extension directory.
}
export const DEFAULT_EXTENSION = path.resolve(here, '../extension');
export const DEFAULT_EXTENSION_ID = 'fljmlgmegdhccacggimenpjgpghifmoh';
export const DEFAULT_DEBUG_PORT = 9222;
const DEFAULT_TIMEOUT_MS = 20000;

export function resolveChromePath({
  env = process.env,
  platform = process.platform,
  exists = existsSync,
} = {}) {
  if (env.CHROME_PATH) return env.CHROME_PATH;
  if (platform === 'darwin') {
    const candidates = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
    ];
    return candidates.find((candidate) => exists(candidate)) ?? 'Google Chrome';
  }
  if (platform === 'win32') {
    const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean);
    const candidates = roots.flatMap((root) => [
      path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(root, 'Chromium', 'Application', 'chrome.exe'),
    ]);
    return candidates.find((candidate) => exists(candidate)) ?? 'chrome.exe';
  }
  const candidates = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'];
  return candidates.find((candidate) => exists(candidate)) ?? 'chromium';
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function parseLaunchArgs(argv, defaults = {}) {
  const options = {
    url: 'about:blank',
    headless: false,
    profile: defaults.profile ?? null,
    extension: defaults.extension ?? DEFAULT_EXTENSION,
    debugPort: defaults.debugPort ?? DEFAULT_DEBUG_PORT,
    timeoutMs: defaults.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    json: false,
    help: false,
    pairTokenFile: defaults.pairTokenFile ?? null,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case '--headless':
        options.headless = true;
        break;
      case '--url': {
        const value = argv[index + 1];
        if (!value) throw new Error('--url requires a value');
        options.url = value;
        index += 1;
        break;
      }
      case '--profile': {
        const value = argv[index + 1];
        if (!value) throw new Error('--profile requires a value');
        options.profile = value;
        index += 1;
        break;
      }
      case '--extension': {
        const value = argv[index + 1];
        if (!value) throw new Error('--extension requires a value');
        options.extension = value;
        index += 1;
        break;
      }
      case '--debug-port': {
        const value = argv[index + 1];
        if (!value) throw new Error('--debug-port requires a value');
        const port = Number(value);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new Error('--debug-port must be an integer between 1 and 65535');
        }
        options.debugPort = port;
        index += 1;
        break;
      }
      case '--timeout': {
        const value = argv[index + 1];
        if (!value) throw new Error('--timeout requires a value');
        const timeout = Number(value);
        if (!Number.isInteger(timeout) || timeout <= 0) {
          throw new Error('--timeout must be a positive integer');
        }
        options.timeoutMs = timeout;
        index += 1;
        break;
      }
      case '--json':
        options.json = true;
        break;
      case '--pair-token-file': {
        const value = argv[index + 1];
        if (!value) throw new Error('--pair-token-file requires a value');
        options.pairTokenFile = value;
        index += 1;
        break;
      }
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  try {
    new URL(options.url);
  } catch {
    throw new Error(`Invalid URL: ${options.url}`);
  }

  return options;
}

export function buildChromeArgs({ profile, extension, debugPort, headless, url }) {
  return [
    `--user-data-dir=${profile}`,
    `--load-extension=${extension}`,
    `--remote-debugging-port=${debugPort}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-dev-shm-usage',
    ...(headless ? ['--headless=new'] : []),
    url,
  ];
}

async function createOptionsTarget(debugPort, extensionId) {
  const deadline = Date.now() + 20000;
  let lastError = 'unknown';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(
        `http://127.0.0.1:${debugPort}/json/new?chrome-extension://${extensionId}/options.html`,
        { method: 'PUT' },
      );
      if (response.ok) {
        const target = await response.json();
        if (target?.webSocketDebuggerUrl) return target;
        lastError = 'target without webSocketDebuggerUrl';
      } else {
        lastError = `HTTP ${response.status}`;
      }
    } catch (error) {
      lastError = error.message;
    }
    await sleep(250);
  }
  throw new Error(`Unable to open the extension options page (${lastError}).`);
}

export async function pairExtension({
  debugPort,
  extensionId = DEFAULT_EXTENSION_ID,
  token,
  timeoutMs = 30000,
}) {
  if (!/^[a-f0-9]{64}$/.test(token)) {
    throw new Error('Pairing token must be 64 lowercase hexadecimal characters.');
  }

  const target = await createOptionsTarget(debugPort, extensionId);
  const cdp = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    cdp.once('open', resolve);
    cdp.once('error', reject);
  });

  let nextId = 0;
  const pending = new Map();
  cdp.on('message', (raw) => {
    const message = JSON.parse(raw.toString());
    if (!message.id || !pending.has(message.id)) return;
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(message.error.message));
    else resolve(message.result);
  });

  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    cdp.send(JSON.stringify({ id, method, params }));
  });

  const evaluate = async (expression, attempts = 20) => {
    let lastError = 'unknown';
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        const result = await send('Runtime.evaluate', {
          expression,
          awaitPromise: true,
          returnByValue: true,
        });
        if (result?.exceptionDetails) {
          lastError = result.exceptionDetails.text ?? 'CDP evaluation failed';
          continue;
        }
        return result?.result?.value;
      } catch (error) {
        lastError = error.message;
      }
      await sleep(250);
    }
    throw new Error(`Could not evaluate in the options page: ${lastError}`);
  };

  const readOptionsState = () => evaluate(`(() => ({
    status: document.getElementById('status')?.textContent ?? '',
    bridge: document.getElementById('bridge-status')?.textContent ?? '',
    reconnectDisabled: document.getElementById('reconnect')?.disabled ?? null,
  }))()`);

  const submitPairing = () => evaluate(`(() => {
    const input = document.getElementById('token');
    const form = document.getElementById('pairing-form');
    if (!input || !form) return 'not-ready';
    input.value = ${JSON.stringify(token)};
    form.requestSubmit();
    return true;
  })()`);

  const closeTarget = async () => {
    try {
      await send('Target.closeTarget', { targetId: target.id });
    } catch {
      // The target may already be gone.
    }
  };

  const deadline = Date.now() + timeoutMs;
  let lastState = null;
  while (Date.now() < deadline) {
    lastState = await readOptionsState().catch(() => lastState);
    if (lastState?.bridge && /connected/i.test(lastState.bridge)) {
      await closeTarget();
      cdp.close();
      return lastState;
    }
    await submitPairing().catch(() => {});
    await sleep(500);
    lastState = await readOptionsState().catch(() => lastState);
    if (lastState?.reconnectDisabled === false) {
      await evaluate(`document.getElementById('reconnect').click()`).catch(() => {});
      await sleep(1000);
      lastState = await readOptionsState().catch(() => lastState);
    }
  }

  await closeTarget();
  cdp.close();
  throw new Error(`Extension pairing did not become connected within ${timeoutMs}ms. Options state: ${JSON.stringify(lastState)}.`);
}

export async function launchChrome({
  chromePath = resolveChromePath(),
  profile,
  extension = DEFAULT_EXTENSION,
  debugPort = DEFAULT_DEBUG_PORT,
  headless = false,
  url = 'about:blank',
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  onLog = () => {},
} = {}) {
  if (!profile) throw new Error('profile is required');

  await mkdir(profile, { recursive: true });
  const child = spawn(chromePath, buildChromeArgs({ profile, extension, debugPort, headless, url }), {
    cwd: path.dirname(profile),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });

  let log = '';
  const appendLog = (chunk) => {
    log += chunk;
    onLog(chunk);
  };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', appendLog);
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', appendLog);

  const waitForDevTools = async () => {
    const deadline = Date.now() + timeoutMs;
    let lastError = 'unknown';
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`Chrome exited before DevTools was ready (${child.exitCode}).\n${log.slice(-4000)}`);
      }
      try {
        const response = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
        if (response.ok) return;
        lastError = `HTTP ${response.status}`;
      } catch (error) {
        lastError = error.message;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`Chrome DevTools did not start (${lastError}).\n${log.slice(-4000)}`);
  };

  const stop = async () => {
    if (child.exitCode !== null) return;
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      try {
        child.kill('SIGTERM');
      } catch {
        // The process may already be gone.
      }
    }
  };

  return { child, getLog: () => log, waitForDevTools, stop };
}