import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants as fsConstants, existsSync } from 'node:fs';
import { chmod, mkdir, open, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import {
  cdpAuthHeaders,
  createCdpBroker,
  fetchCdpBrokerProof,
  generateCdpCredential,
  isCdpCredentialEnvAlias,
  isLoopbackHostname,
} from '../src/cdp-broker.mjs';
import { CDP_BROKER_PROTOCOL } from '../src/cdp-broker-protocol.mjs';

let here = process.cwd();
try {
  if (typeof import.meta !== 'undefined' && typeof import.meta.url === 'string') {
    here = path.dirname(fileURLToPath(import.meta.url));
  }
} catch {
}
export const DEFAULT_EXTENSION = path.resolve(here, '../extension');
export const DEFAULT_EXTENSION_ID = 'fljmlgmegdhccacggimenpjgpghifmoh';
// Kept as a deprecated export for parent integration. Fixed native ports are
// intentionally not a supported launch configuration anymore.
export const DEFAULT_DEBUG_PORT = null;
const DEFAULT_TIMEOUT_MS = 20000;
const MAX_LAUNCH_LOG_BYTES = 64 * 1024;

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

function launchAbortReason(signal, fallback = 'Chrome launch was aborted.') {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error(fallback);
  error.name = 'AbortError';
  return error;
}

function throwIfLaunchAborted(signal) {
  if (signal?.aborted) throw launchAbortReason(signal);
}

function raceWithLaunchSignal(promise, signal) {
  if (!signal) return Promise.resolve(promise);
  if (signal.aborted) return Promise.reject(launchAbortReason(signal));
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      callback(value);
    };
    const onAbort = () => finish(reject, launchAbortReason(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => finish(resolve, value),
      (error) => finish(reject, error),
    );
  });
}

const sleep = (ms, signal = null) => new Promise((resolve, reject) => {
  if (signal?.aborted) {
    reject(launchAbortReason(signal));
    return;
  }
  let timer = null;
  const finish = (callback, value) => {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    callback(value);
  };
  const onAbort = () => finish(reject, launchAbortReason(signal));
  timer = setTimeout(() => finish(resolve), ms);
  signal?.addEventListener('abort', onAbort, { once: true });
});

async function fetchWithLaunchSignal(fetchImpl, url, { signal = null, timeoutMs, ...options }) {
  const controller = new AbortController();
  const timeout = AbortSignal.timeout(timeoutMs);
  const onAbort = () => controller.abort(launchAbortReason(signal));
  const onTimeout = () => controller.abort(timeout.reason);
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  timeout.addEventListener('abort', onTimeout, { once: true });
  try {
    return await fetchImpl(url, { ...options, signal: controller.signal });
  } finally {
    signal?.removeEventListener('abort', onAbort);
    timeout.removeEventListener('abort', onTimeout);
  }
}

function chromeChildExited(child) {
  if (!child) return true;
  return (child.exitCode !== null && child.exitCode !== undefined)
    || (child.signalCode !== null && child.signalCode !== undefined);
}

export function parseLaunchArgs(argv, defaults = {}) {
  const options = {
    url: 'about:blank',
    headless: false,
    profile: defaults.profile ?? null,
    extension: defaults.extension ?? DEFAULT_EXTENSION,
    debugPort: defaults.debugPort ?? null,
    timeoutMs: defaults.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    json: false,
    help: false,
    pairTokenFile: defaults.pairTokenFile ?? null,
  };
  if (options.debugPort !== null) {
    throw new Error('Fixed debug ports are disabled; the authenticated broker uses an ephemeral port.');
  }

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
      case '--debug-port':
        throw new Error('Fixed --debug-port is disabled; use the ephemeral authenticated broker endpoint.');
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

/** Parse CHROME_EXTRA_ARGS without invoking a shell. */
export function parseChromeExtraArgs(raw = '') {
  if (raw === null || raw === undefined || raw === '') return [];
  if (typeof raw !== 'string') throw new Error('CHROME_EXTRA_ARGS must be a string.');
  const result = [];
  let current = '';
  let quote = null;
  let escaped = false;
  let started = false;
  for (const character of raw) {
    if (escaped) {
      current += character;
      escaped = false;
      started = true;
      continue;
    }
    if (character === '\\' && quote !== "'") {
      escaped = true;
      started = true;
      continue;
    }
    if (quote) {
      if (character === quote) quote = null;
      else current += character;
      started = true;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      started = true;
      continue;
    }
    if (/\s/.test(character)) {
      if (started) {
        result.push(current);
        current = '';
        started = false;
      }
      continue;
    }
    current += character;
    started = true;
  }
  if (escaped || quote) throw new Error('CHROME_EXTRA_ARGS has an unterminated quote or escape.');
  if (started) result.push(current);
  return result;
}

const ALWAYS_DENIED_EXTRA_FLAGS = new Set([
  'remote-debugging-port',
  'remote-debugging-address',
  'remote-debugging-pipe',
  'remote-allow-origins',
  'url',
  'app',
  'profile-directory',
  'allow-insecure-localhost',
  'unsafely-treat-insecure-origin-as-secure',
  'disable-client-side-phishing-detection',
  'disable-ppapi-sandbox',
  'ignore-certificate-errors-spki-list',
  'safebrowsing-disable-auto-update',
  'safebrowsing-disable-extension-reporting',
  'disable-safebrowsing',
  'disable-safebrowsing-extension-reporting',
  'disable-password-manager-reauthentication',
  'site-per-process',
  'strict-origin-isolation',
  'isolate-origins',
  'disable-site-isolation',
  'disable-strict-origin-isolation',
  'disable-isolate-origins',
  'user-data-dir',
  'load-extension',
  'disable-extensions',
  'disable-extensions-except',
  'headless',
  'no-first-run',
  'no-default-browser-check',
  'disable-dev-shm-usage',
  'hide-scrollbars',
  'no-sandbox',
  'disable-setuid-sandbox',
  'disable-namespace-sandbox',
  'disable-seccomp-filter-sandbox',
  'disable-gpu-sandbox',
  'sandbox',
  'no-zygote',
  'single-process',
  'disable-web-security',
  'allow-running-insecure-content',
  'ignore-certificate-errors',
  'disable-site-isolation-trials',
]);

/**
 * Validate and return extra arguments. All debugging transports and
 * launch-critical overrides are denied, including loopback debugging flags:
 * the only supported native transport is the launcher-owned pipe.
 */
export function validateChromeExtraArgs(raw = '') {
  const args = Array.isArray(raw) ? [...raw] : parseChromeExtraArgs(raw);
  for (const arg of args) {
    if (typeof arg !== 'string' || !arg || arg === '--' || !arg.startsWith('--')) {
      throw new Error('CHROME_EXTRA_ARGS accepts only individual Chrome flags; positional URL overrides are forbidden.');
    }
    const equal = arg.indexOf('=');
    const name = arg.slice(2, equal === -1 ? undefined : equal).toLowerCase();
    const value = equal === -1 ? '' : arg.slice(equal + 1);
    if (!/^[a-z0-9_-]+$/.test(name) || /[\x00-\x1f\x7f]/.test(name) || arg.includes('\0')) {
      throw new Error('CHROME_EXTRA_ARGS contains a malformed Chrome flag.');
    }
    const securityWeakening = name.startsWith('ignore-certificate-errors')
      || (name.includes('safebrowsing') && name.includes('disable'))
      || name.startsWith('disable-site-isolation')
      || name.startsWith('disable-strict-origin-isolation')
      || name.startsWith('disable-isolate-origins');
    if (ALWAYS_DENIED_EXTRA_FLAGS.has(name) || name.startsWith('remote-debugging-') || securityWeakening) {
      const reason = name.includes('sandbox') || name === 'no-sandbox'
        ? 'sandbox-disabling and launch-critical overrides are forbidden'
        : securityWeakening
          ? 'browser security weakenings are forbidden'
          : 'debugging and launch-critical overrides are managed by the ephemeral pipe broker';
      throw new Error(`CHROME_EXTRA_ARGS --${name} is forbidden: ${reason}.`);
    }
    if (name === 'disable-features' || name === 'enable-features') {
      const features = value.split(',').map((feature) => feature.trim().toLowerCase().replace(/[^a-z0-9]/g, ''));
      const deniedFeatures = new Set([
        'siteperprocess',
        'strictoriginisolation',
        'isolateorigins',
        'siteisolation',
        'networkservicesandbox',
        'ppapisandbox',
        'safebrowsing',
        'websecurity',
        'remotedebugging',
      ]);
      if (features.some((feature) => deniedFeatures.has(feature)
        || /sandbox|siteisolation|originisolation|websecurity|remotedebugging|safebrowsing/.test(feature))) {
        throw new Error(`CHROME_EXTRA_ARGS --${name} cannot weaken sandbox, isolation, safebrowsing, or browser security features.`);
      }
    }
  }
  return args;
}

function validateLaunchUrl(url) {
  if (typeof url !== 'string' || !url || url.startsWith('-') || /[\x00-\x1f\x7f]/.test(url)) {
    throw new Error('A valid, non-flag launch URL is required.');
  }
  try { new URL(url); } catch { throw new Error(`Invalid URL: ${url}`); }
  return url;
}

export function buildChromeArgs({
  profile,
  extension,
  debugPort = null,
  headless,
  url = 'about:blank',
  extraArgs = [],
}) {
  if (debugPort !== null && debugPort !== undefined) {
    throw new Error('Fixed debugPort is disabled; use remote-debugging-pipe and an ephemeral authenticated broker.');
  }
  if (typeof profile !== 'string' || !profile || typeof extension !== 'string' || !extension) {
    throw new Error('profile and extension are required to build Chrome args.');
  }
  const safeExtraArgs = validateChromeExtraArgs(extraArgs);
  const safeUrl = validateLaunchUrl(url);
  return [
    `--user-data-dir=${profile}`,
    `--load-extension=${extension}`,
    '--remote-debugging-pipe',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-dev-shm-usage',
    '--hide-scrollbars',
    ...(headless ? ['--headless=new'] : []),
    ...safeExtraArgs,
    safeUrl,
  ];
}

export const CREDENTIAL_FRAGMENT_MIN = 4;
const CDP_REDACTED = '[redacted-cdp-credential]';
const PAIRING_REDACTED = '[redacted-pairing-token]';

function credentialSeedMap(credential) {
  const minimum = Math.min(CREDENTIAL_FRAGMENT_MIN, credential.length);
  const seeds = new Map();
  for (let start = 0; start + minimum <= credential.length; start += 1) {
    const seed = credential.slice(start, start + minimum);
    const starts = seeds.get(seed) ?? [];
    starts.push(start);
    seeds.set(seed, starts);
  }
  return { minimum, seeds };
}

function findCredentialFragment(text, credential, seedInfo = credentialSeedMap(credential)) {
  let best = null;
  for (const [seed, starts] of seedInfo.seeds) {
    let from = 0;
    while (from <= text.length - seed.length) {
      const index = text.indexOf(seed, from);
      if (index < 0) break;
      for (const start of starts) {
        let length = seed.length;
        while (start + length < credential.length && index + length < text.length
          && text[index + length] === credential[start + length]) length += 1;
        if (!best || index < best.index || (index === best.index && length > best.length)) {
          best = { index, length };
        }
      }
      from = index + 1;
    }
  }
  return best;
}

/** Redact complete credentials and substantial contiguous credential fragments. */
export function redactCredentialFragments(value, credential, placeholder = CDP_REDACTED) {
  let text = value instanceof Error ? value.message : String(value);
  if (!credential) return text;
  const seedInfo = credentialSeedMap(credential);
  let rest = text;
  let output = '';
  while (rest.length > 0) {
    const match = findCredentialFragment(rest, credential, seedInfo);
    if (!match) {
      output += rest;
      break;
    }
    output += rest.slice(0, match.index) + placeholder;
    rest = rest.slice(match.index + match.length);
  }
  return output;
}

function longestCredentialSuffix(text, credential, seedInfo) {
  const maximum = Math.min(seedInfo.minimum - 1, text.length, credential.length - 1);
  for (let length = maximum; length > 0; length -= 1) {
    if (credential.includes(text.slice(-length))) return length;
  }
  return 0;
}

function redactLaunchText(value, credential) {
  return redactCredentialFragments(value, credential);
}

function redactPairingText(value, credential, token) {
  const text = redactLaunchText(value, credential);
  return token ? redactCredentialFragments(text, token, PAIRING_REDACTED) : text;
}

function validateLaunchCredential(credential) {
  if (typeof credential !== 'string' || credential.length < 32 || credential.length > 512
    || !/^[\x21-\x7e]+$/.test(credential)) {
    throw new Error('credentialFactory must return a strong, bounded, single-line credential.');
  }
  return credential;
}

/** Write a unique no-follow 0600 credential file inside a launch profile. */
export async function writeCdpCredentialFile(profile, credential, {
  platform = process.platform,
  open: openImpl = open,
  rm: rmImpl = rm,
} = {}) {
  const safeCredential = validateLaunchCredential(credential);
  if (platform === 'win32') {
    // Windows live transport is separately unsupported. Do not create a
    // credential file whose owner/system ACL has not been natively verified.
    throw new Error('CDP credential files are not supported on win32 until owner/system ACL evidence exists.');
  }
  const filename = `.hermes-cdp-${randomBytes(16).toString('hex')}.token`;
  const filePath = path.join(profile, filename);
  let handle;
  let created = false;
  try {
    handle = await openImpl(
      filePath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0),
      0o600,
    );
    created = true;
    await handle.chmod(0o600);
    const privateStat = await handle.stat();
    if ((privateStat.mode & 0o777) !== 0o600) {
      throw new Error('CDP credential file did not retain private 0600 permissions.');
    }
    await handle.writeFile(`${safeCredential}\n`, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    return filePath;
  } catch (error) {
    const wrapped = new Error(error instanceof Error ? error.message : String(error));
    let cleanupError = null;
    if (handle) {
      try { await handle.close(); } catch (cause) { cleanupError ??= cause; }
    }
    // Do not remove a pre-existing file if O_EXCL lost a random-name race.
    if (created) {
      try { await rmImpl(filePath, { force: true }); } catch (cause) { cleanupError ??= cause; }
      // The path can exist even when the writer never returned it. Preserve it
      // non-enumerably so launchChrome can retry removal instead of losing it.
      Object.defineProperty(wrapped, 'credentialFile', { value: filePath, enumerable: false });
    }
    if (cleanupError) {
      Object.defineProperty(wrapped, 'cleanupError', { value: cleanupError, enumerable: false });
    }
    throw wrapped;
  }
}

async function createOptionsTarget({
  endpoint,
  credential,
  extensionId,
  timeoutMs,
  fetchImpl,
  signal = null,
}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'unknown';
  while (Date.now() < deadline) {
    throwIfLaunchAborted(signal);
    try {
      const response = await fetchWithLaunchSignal(
        fetchImpl,
        `${endpoint}/json/new?${encodeURIComponent(`chrome-extension://${extensionId}/options.html`)}`,
        {
          method: 'PUT',
          headers: cdpAuthHeaders(credential),
          signal,
          timeoutMs: Math.min(3000, Math.max(1, timeoutMs)),
        },
      );
      if (response.ok) {
        const target = await raceWithLaunchSignal(Promise.resolve(response.json()), signal);
        if (target?.webSocketDebuggerUrl) return target;
        lastError = 'target without webSocketDebuggerUrl';
      } else {
        lastError = `HTTP ${response.status}`;
      }
    } catch (error) {
      if (signal?.aborted) throw launchAbortReason(signal);
      lastError = redactLaunchText(error, credential);
    }
    await sleep(250, signal);
  }
  throw new Error(`Unable to open the extension options page (${lastError}).`);
}

function normalizePairingEndpoint(value) {
  if (typeof value !== 'string' || !value) throw new Error('Pairing requires a broker endpoint.');
  let parsed;
  try { parsed = new URL(value.replace(/\/+$/, '')); } catch { throw new Error('Pairing received an invalid broker endpoint.'); }
  const hostname = parsed.hostname.startsWith('[') ? parsed.hostname.slice(1, -1) : parsed.hostname;
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || !isLoopbackHostname(hostname) || parsed.username || parsed.password
    || parsed.search || parsed.hash || parsed.pathname !== '/') {
    throw new Error('Pairing endpoint must be a bare loopback broker origin.');
  }
  return `${parsed.protocol}//${parsed.host}`;
}

function validatePairingSocketUrl(endpoint, value, targetId) {
  let expected;
  let parsed;
  try {
    expected = new URL(endpoint);
    parsed = new URL(value);
  } catch {
    throw new Error('Extension pairing received an invalid broker WebSocket URL.');
  }
  const hostname = parsed.hostname.startsWith('[') ? parsed.hostname.slice(1, -1) : parsed.hostname;
  const expectedProtocol = expected.protocol === 'https:' ? 'wss:' : 'ws:';
  const expectedPath = `/devtools/page/${encodeURIComponent(targetId)}`;
  if (parsed.protocol !== expectedProtocol || !isLoopbackHostname(hostname)
    || parsed.host !== expected.host || parsed.username || parsed.password
    || parsed.search || parsed.hash || parsed.pathname !== expectedPath) {
    throw new Error('Extension pairing target/socket identity or pathname mismatch.');
  }
  return parsed.toString();
}

function validatePairingTarget(endpoint, target, extensionId) {
  const targetId = target?.id ?? target?.targetId;
  if (typeof targetId !== 'string' || !targetId || targetId.length > 512 || /[\x00-\x1f\x7f/]/.test(targetId)) {
    throw new Error('Extension pairing target has no stable target ID.');
  }
  if (target.id !== undefined && target.targetId !== undefined && target.id !== target.targetId) {
    throw new Error('Extension pairing target ID mismatch.');
  }
  if (target.type !== undefined && target.type !== 'page') {
    throw new Error('Extension pairing target is not a page.');
  }
  const expectedUrl = `chrome-extension://${extensionId}/options.html`;
  if (typeof target.url === 'string' && target.url !== expectedUrl) {
    throw new Error('Extension pairing target URL mismatch.');
  }
  const socketUrl = validatePairingSocketUrl(endpoint, target.webSocketDebuggerUrl, targetId);
  return { targetId, socketUrl };
}

export async function pairExtension({
  endpoint,
  credential,
  launched,
  debugPort,
  extensionId = DEFAULT_EXTENSION_ID,
  token,
  timeoutMs = 30000,
  fetchImpl = globalThis.fetch,
  WebSocketImpl = WebSocket,
  signal = null,
} = {}) {
  throwIfLaunchAborted(signal);
  endpoint = endpoint ?? launched?.endpoint;
  credential = credential ?? launched?.credential;
  if (debugPort !== null && debugPort !== undefined) {
    throw new Error('Fixed debugPort pairing is disabled; use the ephemeral authenticated broker.');
  }
  if (!endpoint || !credential) {
    throw new Error('pairExtension requires the ephemeral broker endpoint and per-launch CDP credential.');
  }
  if (!/^[a-f0-9]{64}$/.test(token)) {
    throw new Error('Pairing token must be 64 lowercase hexadecimal characters.');
  }
  endpoint = normalizePairingEndpoint(endpoint);
  await raceWithLaunchSignal(fetchCdpBrokerProof(endpoint, {
    fetchImpl,
    timeoutMs: Math.min(timeoutMs, 3000),
  }), signal);
  throwIfLaunchAborted(signal);

  const target = await createOptionsTarget({
    endpoint,
    credential,
    extensionId,
    timeoutMs,
    fetchImpl,
    signal,
  });
  throwIfLaunchAborted(signal);
  const { targetId, socketUrl } = validatePairingTarget(endpoint, target, extensionId);
  const cdp = new WebSocketImpl(socketUrl, CDP_BROKER_PROTOCOL, { headers: cdpAuthHeaders(credential) });
  cdp.on('error', () => {});
  await new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      callback(value);
    };
    const onAbort = () => {
      try { cdp.close(); } catch {}
      finish(reject, launchAbortReason(signal));
    };
    timer = setTimeout(() => {
      try { cdp.close(); } catch {}
      finish(reject, new Error('Extension pairing CDP connect timeout.'));
    }, timeoutMs);
    cdp.once('open', () => finish(resolve));
    cdp.once('error', (error) => {
      try { cdp.close(); } catch {}
      finish(reject, new Error(redactPairingText(error, credential, token)));
    });
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  throwIfLaunchAborted(signal);

  if (cdp.protocol !== CDP_BROKER_PROTOCOL) {
    try { cdp.close(); } catch {}
    throw new Error('Extension pairing broker did not negotiate the required WebSocket subprotocol.');
  }

  let nextId = 0;
  const pending = new Map();
  cdp.on('close', () => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(new Error('Extension pairing CDP socket closed.'));
    }
  });
  cdp.on('message', (raw) => {
    let message;
    try { message = JSON.parse(raw.toString()); } catch { return; }
    if (!message.id || !pending.has(message.id)) return;
    const { resolve, reject, timer } = pending.get(message.id);
    clearTimeout(timer);
    pending.delete(message.id);
    if (message.error) reject(new Error(redactPairingText(message.error.message, credential, token)));
    else resolve(message.result);
  });

  const send = (method, params = {}) => new Promise((resolve, reject) => {
    throwIfLaunchAborted(signal);
    const id = ++nextId;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Extension pairing CDP ${method} timed out.`));
    }, Math.min(timeoutMs, 10000));
    pending.set(id, { resolve, reject, timer });
    try { cdp.send(JSON.stringify({ id, method, params })); } catch (error) {
      clearTimeout(timer);
      pending.delete(id);
      reject(new Error(redactPairingText(error, credential, token)));
    }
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
          lastError = redactPairingText(result.exceptionDetails.text ?? 'CDP evaluation failed', credential, token);
          continue;
        }
        return result?.result?.value;
      } catch (error) {
        if (signal?.aborted) throw launchAbortReason(signal);
        lastError = redactPairingText(error, credential, token);
      }
      await sleep(250, signal);
    }
    throw new Error(`Could not evaluate in the options page: ${lastError}`);
  };

  const readOptionsState = () => evaluate(`(() => ({
    status: document.getElementById('status')?.textContent ?? '',
    bridge: document.getElementById('bridge-status')?.textContent ?? '',
    reconnectDisabled: document.getElementById('reconnect')?.disabled ?? null,
    hidden: document.visibilityState === 'hidden',
  }))()`);

  const clearOptionsInput = (attempts = 1) => evaluate(`(() => {
    const input = document.getElementById('token');
    if (!input) return false;
    input.value = '';
    input.defaultValue = '';
    input.setAttribute('value', '');
    return true;
  })()`, attempts);

  const manualPairingRequired = (reason) => {
    const guidance = `Safe automated pairing input is unavailable: ${reason}. Pair manually at chrome-extension://${extensionId}/options.html by entering the 64-character token in the password field and selecting Save pairing. No Runtime.evaluate token fallback was attempted.`;
    const error = new Error(redactPairingText(guidance, credential, token));
    error.code = 'ERR_HERMES_PAIRING_MANUAL_INPUT_REQUIRED';
    return error;
  };

  const submitPairing = async () => {
    try {
      let focusState;
      try {
        focusState = await evaluate(`(() => {
          const input = document.getElementById('token');
          const form = document.getElementById('pairing-form');
          if (!input || !form) return 'not-ready';
          input.value = '';
          input.defaultValue = '';
          input.setAttribute('value', '');
          input.focus();
          return document.activeElement === input ? 'ready' : 'focus-failed';
        })()`);
      } catch (error) {
        if (signal?.aborted) throw launchAbortReason(signal);
        throw manualPairingRequired(`Safe input focus failed: ${redactPairingText(error, credential, token)}`);
      }
      if (focusState === 'not-ready') return false;
      if (focusState !== 'ready') {
        throw manualPairingRequired('The options token field could not be focused for safe CDP input.');
      }
      try {
        // This local CDP command and the transient password DOM value are the
        // explicitly accepted residual. Never interpolate the token into JS.
        await send('Input.insertText', { text: token });
      } catch (error) {
        if (signal?.aborted) throw launchAbortReason(signal);
        throw manualPairingRequired(`Input.insertText failed: ${redactPairingText(error, credential, token)}`);
      }
      return await evaluate(`(() => {
        const input = document.getElementById('token');
        const form = document.getElementById('pairing-form');
        if (!input || !form) return 'not-ready';
        form.requestSubmit();
        return true;
      })()`);
    } finally {
      // Best-effort static-source clear after submit and every input/error path;
      // the options page independently clears on its own lifecycle events.
      await clearOptionsInput().catch(() => {});
    }
  };

  const closeTarget = async () => {
    try {
      await send('Target.closeTarget', { targetId });
    } catch {
    }
  };

  const onPairAbort = () => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(launchAbortReason(signal));
    }
    try { cdp.close(); } catch {}
  };
  if (signal) {
    if (signal.aborted) onPairAbort();
    else signal.addEventListener('abort', onPairAbort, { once: true });
  }
  const deadline = Date.now() + timeoutMs;
  let lastState = null;
  try {
    while (Date.now() < deadline) {
      throwIfLaunchAborted(signal);
      lastState = await readOptionsState().catch(() => lastState);
      throwIfLaunchAborted(signal);
      if (lastState?.hidden) await clearOptionsInput().catch(() => {});
      throwIfLaunchAborted(signal);
      if (lastState?.bridge && /connected/i.test(lastState.bridge)) {
        await closeTarget();
        throwIfLaunchAborted(signal);
        cdp.close();
        return lastState;
      }
      if (lastState?.hidden) {
        await sleep(500, signal);
        continue;
      }
      try {
        await submitPairing();
      } catch (error) {
        if (error?.code === 'ERR_HERMES_PAIRING_MANUAL_INPUT_REQUIRED') throw error;
        // Preserve the prior retry behavior for transient page/CDP failures.
      }
      throwIfLaunchAborted(signal);
      await sleep(500, signal);
      lastState = await readOptionsState().catch(() => lastState);
      throwIfLaunchAborted(signal);
      if (lastState?.hidden) await clearOptionsInput().catch(() => {});
      throwIfLaunchAborted(signal);
      if (!lastState?.hidden && lastState?.reconnectDisabled === false) {
        await evaluate(`document.getElementById('reconnect').click()`).catch(() => {});
        throwIfLaunchAborted(signal);
        await sleep(1000, signal);
        lastState = await readOptionsState().catch(() => lastState);
      }
    }
    throw new Error(`Extension pairing did not become connected within ${timeoutMs}ms. Options state: ${redactPairingText(JSON.stringify(lastState), credential, token)}.`);
  } finally {
    signal?.removeEventListener('abort', onPairAbort);
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
    try { cdp.close(); } catch {}
  }
}

function validateLaunchedBroker(broker) {
  if (!broker?.endpoint || !Number.isInteger(broker.port) || broker.port < 1 || broker.port > 65535) {
    throw new Error('CDP broker did not acquire an ephemeral loopback endpoint.');
  }
  const endpoint = broker.endpoint.replace(/\/+$/, '');
  let parsed;
  try { parsed = new URL(endpoint); } catch { throw new Error('CDP broker returned an invalid endpoint.'); }
  const hostname = parsed.hostname.startsWith('[') ? parsed.hostname.slice(1, -1) : parsed.hostname;
  const effectivePort = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || !isLoopbackHostname(hostname) || effectivePort !== broker.port
    || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
    throw new Error('CDP broker endpoint must be a bare loopback origin on its ephemeral port.');
  }
  return {
    endpoint: `${parsed.protocol}//${parsed.host}`,
    webSocketEndpoint: `${parsed.protocol === 'https:' ? 'wss:' : 'ws'}//${parsed.host}`,
  };
}

export async function launchChrome({
  chromePath = resolveChromePath(),
  profile,
  extension = DEFAULT_EXTENSION,
  debugPort = null,
  headless = false,
  url = 'about:blank',
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  onLog = () => {},
  spawnImpl,
  spawn: spawnOption,
  brokerFactory,
  createBroker,
  killImpl = (...args) => process.kill(...args),
  rmImpl = rm,
  credentialFactory = generateCdpCredential,
  credentialWriterImpl = writeCdpCredentialFile,
  generateCredential,
  fetchImpl = globalThis.fetch,
  platform = process.platform,
  detached = true,
  signal = null,
  onSpawn = null,
  extraArgs: explicitExtraArgs,
} = {}) {
  throwIfLaunchAborted(signal);
  if (!profile) throw new Error('profile is required');
  if (debugPort !== null && debugPort !== undefined) {
    throw new Error('Fixed debugPort is disabled; the broker endpoint is ephemeral.');
  }
  if (platform === 'win32') {
    throw new Error('remote-debugging-pipe is not supported on win32; refusing to open an unauthenticated CDP TCP fallback.');
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new Error('timeoutMs must be a positive integer.');
  const safeEnv = env ?? {};
  // Validation is deliberately before mkdir, credential creation, and spawn.
  const environmentArgs = validateChromeExtraArgs(safeEnv.CHROME_EXTRA_ARGS ?? '');
  const additionalArgs = explicitExtraArgs === undefined ? [] : validateChromeExtraArgs(explicitExtraArgs);
  const extraArgs = [...environmentArgs, ...additionalArgs];
  const args = buildChromeArgs({ profile, extension, headless, url, extraArgs });
  const profileExisted = existsSync(profile);
  throwIfLaunchAborted(signal);
  await mkdir(profile, { recursive: true, mode: 0o700 });
  if (!profileExisted) await chmod(profile, 0o700);
  throwIfLaunchAborted(signal);

  const makeCredential = generateCredential ?? credentialFactory;
  const generatedCredential = await raceWithLaunchSignal(
    Promise.resolve().then(() => makeCredential()),
    signal,
  );
  const credential = validateLaunchCredential(generatedCredential);
  throwIfLaunchAborted(signal);
  let tokenFile = null;
  let child = null;
  let broker = null;
  let log = '';
  let logBuffer = '';
  const logSeedInfo = credentialSeedMap(credential);
  let childSpawnError = null;
  let childIoError = null;
  let stopPromise = null;
  let stopPromiseChild = null;
  let stopPromiseBroker = null;
  let stopPromiseTokenFile = null;
  let endpoint;
  let webSocketEndpoint;
  const appendSafeLog = (text) => {
    if (!text) return;
    log = `${log}${text}`.slice(-MAX_LAUNCH_LOG_BYTES);
    try { onLog(text); } catch {}
  };
  const appendLog = (chunk) => {
    logBuffer += String(chunk);
    let output = '';
    while (logBuffer.length > 0) {
      const match = findCredentialFragment(logBuffer, credential, logSeedInfo);
      if (match) {
        output += logBuffer.slice(0, match.index) + CDP_REDACTED;
        logBuffer = logBuffer.slice(match.index + match.length);
        continue;
      }
      // Retain only a suffix which could grow into a substantial fragment.
      // Everything before it is safe to emit, including across chunk boundaries.
      const keep = longestCredentialSuffix(logBuffer, credential, logSeedInfo);
      const emitLength = logBuffer.length - keep;
      if (emitLength <= 0) break;
      output += logBuffer.slice(0, emitLength);
      logBuffer = logBuffer.slice(emitLength);
      break;
    }
    appendSafeLog(output);
  };
  const flushLog = () => {
    if (!logBuffer) return;
    const remainder = logBuffer;
    logBuffer = '';
    appendSafeLog(redactCredentialFragments(remainder, credential));
  };
  // Pending bytes are deliberately excluded: they may be a credential prefix.
  const currentLog = () => log.slice(-MAX_LAUNCH_LOG_BYTES);

  let lastTermSignal = null;
  let onLaunchAbort = null;
  const terminate = (name) => {
    if (chromeChildExited(child)) return false;
    if (name === 'SIGTERM' && lastTermSignal === 'SIGTERM') return true;
    try {
      if (detached && child?.pid) killImpl(-child.pid, name);
      else if (typeof child?.kill === 'function') child.kill(name);
      else return false;
      lastTermSignal = name;
      return true;
    } catch {
      try {
        child?.kill?.(name);
        lastTermSignal = name;
        return true;
      } catch {
        return false;
      }
    }
  };
  const stop = ({ signalChild = true, waitForExit = true } = {}) => {
    const resourcesChanged = stopPromise && (
      stopPromiseChild !== child
      || stopPromiseBroker !== broker
      || stopPromiseTokenFile !== tokenFile
    );
    if (stopPromise && !resourcesChanged) return stopPromise;
    const previous = stopPromise;
    const promise = (async () => {
      // A late credential/broker/child gets a new cleanup generation. Chain
      // behind the earlier stop rather than memoizing its resource-free success.
      if (previous) {
        try { await previous; } catch {}
      }
      // Signal before awaiting broker close so a stuck broker cannot postpone
      // termination of an already registered child.
      if (signalChild) terminate('SIGTERM');
      if (waitForExit && !chromeChildExited(child) && typeof child?.once === 'function') {
        await new Promise((resolve) => {
          const done = () => {
            child.off('exit', done);
            resolve();
          };
          child.once('exit', done);
          if (chromeChildExited(child)) done();
        });
      }
      let clean = true;
      if (broker) {
        try { await broker.close(); } catch { clean = false; }
      }
      if (tokenFile) {
        try { await rmImpl(tokenFile, { force: true }); } catch { clean = false; }
      }
      flushLog();
      if (onLaunchAbort) signal?.removeEventListener('abort', onLaunchAbort);
      if (!clean) throw new Error('Chrome broker or credential cleanup failed.');
    })();
    stopPromise = promise;
    stopPromiseChild = child;
    stopPromiseBroker = broker;
    stopPromiseTokenFile = tokenFile;
    // Failure is honest and retryable; never memoize it as a false-clean stop.
    promise.catch(() => {
      if (stopPromise === promise) {
        stopPromise = null;
        stopPromiseChild = null;
        stopPromiseBroker = null;
        stopPromiseTokenFile = null;
      }
    });
    return promise;
  };
  onLaunchAbort = () => { void stop({ waitForExit: true }).catch(() => {}); };

  try {
    if (signal) {
      if (signal.aborted) onLaunchAbort();
      else signal.addEventListener('abort', onLaunchAbort, { once: true });
    }
    throwIfLaunchAborted(signal);
    tokenFile = await credentialWriterImpl(profile, credential, { platform });
    throwIfLaunchAborted(signal);
    const childEnv = { ...safeEnv };
    // Never pass any recognized credential alias through the child environment.
    for (const key of Object.keys(childEnv)) {
      if (isCdpCredentialEnvAlias(key)) delete childEnv[key];
    }
    const spawnFunction = spawnOption ?? spawnImpl ?? spawn;
    throwIfLaunchAborted(signal);
    child = spawnFunction(chromePath, args, {
      cwd: path.dirname(profile),
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
      detached,
    });
    if (!child || typeof child.once !== 'function') throw new Error('spawn did not return a ChildProcess.');
    throwIfLaunchAborted(signal);
    child.once('error', (error) => { childSpawnError = error; });
    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', appendLog);
      child.stdout.on('end', flushLog);
      // Pipe resets can arrive after an early Chrome exit. Contain them as a
      // readiness failure instead of an uncaught EventEmitter exception.
      child.stdout.on('error', (error) => { childIoError ??= error; });
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', appendLog);
      child.stderr.on('end', flushLog);
      child.stderr.on('error', (error) => { childIoError ??= error; });
    }
    if (typeof onSpawn === 'function') {
      // Execute the callback in this same turn, before any broker or readiness
      // await. Async registration is bounded by the same launch AbortSignal.
      const callbackResult = onSpawn(child, {
        detached,
        signal,
        stop,
        terminate,
        profile,
        tokenFile,
      });
      throwIfLaunchAborted(signal);
      await raceWithLaunchSignal(Promise.resolve(callbackResult), signal);
      throwIfLaunchAborted(signal);
    }
    const makeBroker = brokerFactory ?? createBroker ?? createCdpBroker;
    broker = await makeBroker({ child, credential, profile });
    throwIfLaunchAborted(signal);
    if (broker && !broker.endpoint && typeof broker.listen === 'function') await broker.listen();
    throwIfLaunchAborted(signal);
    ({ endpoint, webSocketEndpoint } = validateLaunchedBroker(broker));
  } catch (error) {
    let cleanupError = null;
    const recordCleanupError = (cause) => {
      if (!cleanupError) cleanupError = cause instanceof Error ? cause : new Error(String(cause));
    };
    if (error?.cleanupError) recordCleanupError(error.cleanupError);
    const candidateFile = error?.credentialFile;
    const candidateName = typeof candidateFile === 'string' ? path.basename(candidateFile) : null;
    if (!tokenFile && candidateName
      && /^\.hermes-cdp-[a-f0-9]{32}\.token$/.test(candidateName)
      && candidateFile === path.join(profile, candidateName)) {
      // Accept only the writer's exact raw path. Lexical path.resolve() equality
      // is insufficient: symlink/.. aliases could otherwise escape the profile.
      tokenFile = candidateFile;
    }
    const cleanupPromise = stop({ waitForExit: true });
    if (chromeChildExited(child)) {
      try { await cleanupPromise; } catch (cause) { recordCleanupError(cause); }
      // Repeat idempotent cleanup for resources assigned by an operation which
      // raced with abort. A live child instead keeps all state until its exit.
      terminate('SIGTERM');
      if (broker) {
        try { await broker.close(); } catch (cause) { recordCleanupError(cause); }
      }
      if (tokenFile) {
        try { await rmImpl(tokenFile, { force: true }); } catch (cause) { recordCleanupError(cause); }
      }
    } else {
      // Return the live handle now; BrowserLauncher owns bounded escalation.
      void cleanupPromise.catch(recordCleanupError);
    }
    if (onLaunchAbort) signal?.removeEventListener('abort', onLaunchAbort);
    const message = redactLaunchText(error, credential);
    const wrapped = new Error(cleanupError
      ? `${message}\nChrome cleanup was incomplete; temporary state may remain.`
      : message);
    const childLive = child
      && (child.exitCode === null || child.exitCode === undefined)
      && (child.signalCode === null || child.signalCode === undefined);
    if (childLive || tokenFile || broker) {
      // Preserve every resource-owning handle, including credential-only
      // failures with no child. Non-enumerable properties keep credentials,
      // endpoints, broker objects, and tokens out of error serialization.
      const abandoned = {
        profile,
        endpoint,
        webSocketEndpoint,
        debugPort: broker?.port ?? null,
        port: broker?.port ?? null,
        tokenFile,
        transport: 'remote-debugging-pipe',
        nativeEndpoint: null,
        stop,
      };
      Object.defineProperties(abandoned, {
        child: { value: child, enumerable: false },
        broker: { value: broker, enumerable: false },
        terminate: { value: terminate, enumerable: false },
        credential: { value: credential, enumerable: false },
        cdpCredential: { value: credential, enumerable: false },
        token: { value: credential, enumerable: false },
        credentialFile: { value: tokenFile, enumerable: false },
      });
      Object.defineProperty(wrapped, 'launched', { value: abandoned, enumerable: false });
    }
    throw wrapped;
  }

  const waitForDevTools = async () => {
    throwIfLaunchAborted(signal);
    const deadline = Date.now() + timeoutMs;
    let lastError = 'unknown';
    try {
      // Identify the loopback broker before presenting the per-launch
      // credential. Pairing/WebSocket callers run only after this gate passes.
      await raceWithLaunchSignal(fetchCdpBrokerProof(endpoint, {
        fetchImpl,
        timeoutMs: Math.min(2000, Math.max(1, deadline - Date.now())),
      }), signal);
    } catch (error) {
      if (signal?.aborted) throw launchAbortReason(signal);
      throw new Error(`Chrome DevTools broker proof validation failed: ${redactLaunchText(error, credential)}. No authenticated discovery or WebSocket pairing was attempted.`);
    }
    while (Date.now() < deadline) {
      throwIfLaunchAborted(signal);
      if (childSpawnError) throw new Error(`Chrome could not be spawned (${redactLaunchText(childSpawnError, credential)}).`);
      if (childIoError) throw new Error(`Chrome stdio failed before DevTools was ready (${redactLaunchText(childIoError, credential)}).`);
      if (chromeChildExited(child)) {
        throw new Error(`Chrome exited before DevTools was ready (${child.exitCode ?? child.signalCode}).\n${currentLog().slice(-4000)}`);
      }
      try {
        const response = await fetchWithLaunchSignal(fetchImpl, `${endpoint}/json/version`, {
          headers: cdpAuthHeaders(credential),
          signal,
          timeoutMs: Math.min(2000, Math.max(1, timeoutMs)),
        });
        if (response.ok) return await raceWithLaunchSignal(Promise.resolve(response.json()), signal);
        lastError = `HTTP ${response.status}`;
      } catch (error) {
        if (signal?.aborted) throw launchAbortReason(signal);
        lastError = redactLaunchText(error, credential);
      }
      await sleep(250, signal);
    }
    throw new Error(`Chrome DevTools pipe did not start through the authenticated broker (${lastError}). No unauthenticated TCP fallback was opened.\n${currentLog().slice(-4000)}`);
  };

  const result = {
    profile,
    endpoint,
    webSocketEndpoint,
    debugPort: broker.port,
    port: broker.port,
    tokenFile,
    transport: 'remote-debugging-pipe',
    nativeEndpoint: null,
    getLog: () => currentLog(),
    waitForDevTools,
    stop,
  };
  // Direct property access is available to trusted parent integration, but
  // accidental JSON/status logging does not serialize internal objects or the
  // credential. Aliases are non-enumerable as well.
  Object.defineProperties(result, {
    child: { value: child, enumerable: false },
    broker: { value: broker, enumerable: false },
    terminate: { value: terminate, enumerable: false },
    credential: { value: credential, enumerable: false },
    cdpCredential: { value: credential, enumerable: false },
    token: { value: credential, enumerable: false },
    credentialFile: { value: tokenFile, enumerable: false },
  });
  return result;
}
