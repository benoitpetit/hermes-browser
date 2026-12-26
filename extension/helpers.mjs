const SENSITIVE_FIELD = /(?:password|passphrase|secret|token|auth|otp|one[-_ ]?time[-_ ]?code|credit[-_ ]?card|cc[-_ ]?number|card[-_ ]?number|cvv|cvc|security[-_ ]?code|(?:^|[^a-z])pin(?:[-_]?code|[-_]?number)?(?:$|[^a-z]))/i;
const SECRET_PARAMETER = /(?:pass(?:word)?|token|secret|api[-_]?key|authorization|cookie|session|auth|credential|otp|code)/i;
const SENSITIVE_AUTOCOMPLETE = /^(?:current-password|new-password|one-time-code|cc-number|cc-exp|cc-exp-month|cc-exp-year|cc-csc|webauthn)$/i;
const SENSITIVE_HEADER = /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)$/i;
const SENSITIVE_BODY_KEY = /(?:password|passphrase|secret|token|authorization|cookie|session|api[-_]?key|credential|otp|one[-_]?time[-_]?code|client[-_]?secret|credit[-_ ]?card|cc[-_ ]?number|card[-_ ]?number|cvv|cvc|security[-_ ]?code|(?:^|[^a-z])pin(?:[-_]?code|[-_]?number)?(?:$|[^a-z])|(?:^|[^a-z])auth(?:$|[^a-z]))/i;
const KEY_MODIFIERS = new Map([
  ['alt', 'Alt'], ['option', 'Alt'],
  ['control', 'Control'], ['ctrl', 'Control'],
  ['meta', 'Meta'], ['cmd', 'Meta'], ['command', 'Meta'],
  ['shift', 'Shift'],
]);

export function normalizeBrowserUrl(value) {
  const input = String(value ?? '').trim();
  if (input.toLowerCase() === 'about:blank') return 'about:blank';
  const candidate = /^[a-z][a-z\d+.-]*:/i.test(input) ? input : `https://${input}`;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    throw new TypeError('Invalid browser URL.');
  }
  if (!['http:', 'https:', 'file:'].includes(url.protocol)) {
    throw new TypeError('Only http, https, file, or about:blank URLs are allowed.');
  }
  if (url.username || url.password) throw new TypeError('Browser URLs containing credentials are not allowed.');
  if (url.protocol !== 'file:' && !url.hostname) throw new TypeError('Invalid browser URL.');
  return url.toString();
}

export function normalizeHttpUrl(value) {
  const input = String(value ?? '').trim();
  const candidate = /^[a-z][a-z\d+.-]*:/i.test(input) ? input : `https://${input}`;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    throw new TypeError('Invalid URL.');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new TypeError('Only http and https URLs are allowed.');
  }
  if (!url.hostname || url.username || url.password) {
    throw new TypeError('Invalid URL or URL containing credentials.');
  }
  return url.toString();
}

export function mouseButtonBits(button) {
  return ({ left: 1, right: 2, middle: 4 })[button] ?? 1;
}

export async function ensureTabForeground(options) {
  const {
    tabId,
    getTab,
    updateTab,
    updateWindow,
    getWindow,
    wait = () => new Promise((resolve) => setTimeout(resolve, 50)),
  } = options;
  const tab = await getTab(tabId);
  if (!tab) throw new Error(`Chrome tab ${tabId} no longer exists.`);
  if (tab.active === true) {
    if (getWindow && Number.isInteger(tab.windowId)) {
      const window = await getWindow(tab.windowId).catch(() => null);
      if (window && window.focused === false) {
        await updateWindow(tab.windowId, { focused: true });
        await wait();
        return true;
      }
    }
    return false;
  }
  await updateTab(tabId, { active: true });
  if (Number.isInteger(tab.windowId)) await updateWindow(tab.windowId, { focused: true });
  await wait();
  return true;
}

export async function waitForTabUrl(options) {
  const {
    tabId,
    url,
    getTab,
    delay = () => new Promise((resolve) => setTimeout(resolve, 100)),
    timeoutMs = 3000,
  } = options;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let last = null;
  while (Date.now() < deadline) {
    const tab = await getTab(tabId);
    if (!tab) throw new Error(`Chrome tab ${tabId} no longer exists.`);
    last = tab;
    if (tab.url === url) return tab;
    await delay();
  }
  if (last) {
    try {
      normalizeBrowserUrl(last.url);
      return last;
    } catch {
    }
  }
  throw new Error('This Chrome page cannot be controlled. Select a regular website or file tab.');
}

export function reconcileSelectedTabId(selectedTabId, attachedTabIds) {
  if (attachedTabIds.has(selectedTabId)) return selectedTabId;
  if (attachedTabIds.size === 1) return attachedTabIds.values().next().value;
  return null;
}

function requireRecord(value, operation) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${operation} entries must be objects.`);
  }
  return value;
}

function requireValue(record, key, type, operation) {
  requireRecord(record, operation);
  if (!Object.hasOwn(record, key)) throw new TypeError(`${key} is required for ${operation}.`);
  const value = record[key];
  const valid = type === 'array' ? Array.isArray(value) : typeof value === type;
  if (!valid) throw new TypeError(`${key} must be ${type === 'array' ? 'an array' : `a ${type}`} for ${operation}.`);
  return value;
}

function requireString(record, key, operation, { minLength = 0, maxLength = Infinity } = {}) {
  const value = requireValue(record, key, 'string', operation);
  if (value.length < minLength || value.length > maxLength) {
    throw new RangeError(`${key} for ${operation} must contain between ${minLength} and ${maxLength} characters.`);
  }
  return value;
}

export function validateStringValues(values, { operation = 'browser select', minLength = 0, maxLength = 100 } = {}) {
  if (!Array.isArray(values)) throw new TypeError(`values is required and must be an array for ${operation}.`);
  if (values.length < minLength || values.length > maxLength) {
    throw new RangeError(`values for ${operation} must contain between ${minLength} and ${maxLength} items.`);
  }
  if (values.some((value) => typeof value !== 'string' || value.length > 500)) {
    throw new TypeError(`values for ${operation} must contain strings of at most 500 characters.`);
  }
  return values;
}

export function validateFormFields(params) {
  const fields = requireValue(params, 'fields', 'array', 'browser_fill_form');
  if (fields.length < 1 || fields.length > 50) {
    throw new RangeError('fields for browser_fill_form must contain between 1 and 50 items.');
  }
  for (const field of fields) {
    requireString(field, 'type', 'browser_fill_form field', { minLength: 1, maxLength: 20 });
    const type = field.type;
    requireString(field, 'ref', 'browser_fill_form field', { minLength: 1, maxLength: 40 });
    if (type === 'text') requireString(field, 'value', 'browser_fill_form text field', { maxLength: 20000 });
    else if (type === 'select') validateStringValues(requireValue(field, 'values', 'array', 'browser_fill_form select field'), { operation: 'browser_fill_form select field' });
    else if (type === 'check') requireValue(field, 'checked', 'boolean', 'browser_fill_form check field');
    else throw new TypeError(`Unsupported form field type: ${type}`);
  }
  return fields;
}

export function validateBatchSteps(params) {
  const steps = requireValue(params, 'steps', 'array', 'browser_batch');
  if (steps.length < 1 || steps.length > 20) {
    throw new RangeError('steps for browser_batch must contain between 1 and 20 items.');
  }
  for (const step of steps) {
    requireRecord(step, 'browser_batch');
    const action = requireString(step, 'action', 'browser_batch step', { minLength: 1, maxLength: 20 });
    if (action === 'navigate') requireString(step, 'url', 'browser_batch navigate step', { minLength: 1, maxLength: 4000 });
    else if (action === 'click' || action === 'scroll_to' || action === 'hover') requireString(step, 'ref', `browser_batch ${action} step`, { minLength: 1, maxLength: 40 });
    else if (action === 'fill') {
      requireString(step, 'ref', 'browser_batch fill step', { minLength: 1, maxLength: 40 });
      requireString(step, 'text', 'browser_batch fill step', { maxLength: 20000 });
      if (Object.hasOwn(step, 'clear') && typeof step.clear !== 'boolean') throw new TypeError('clear must be a boolean for browser_batch fill step.');
    } else if (action === 'press') requireString(step, 'key', 'browser_batch press step', { minLength: 1, maxLength: 32 });
    else if (action === 'scroll') {
      const direction = requireString(step, 'direction', 'browser_batch scroll step', { minLength: 1 });
      if (!['up', 'down'].includes(direction)) throw new TypeError('direction must be up or down for browser_batch scroll step.');
      if (Object.hasOwn(step, 'amount') && (!Number.isInteger(step.amount) || step.amount < 100 || step.amount > 10000)) {
        throw new RangeError('amount for browser_batch scroll step must be between 100 and 10000.');
      }
    } else if (action === 'drag') {
      requireString(step, 'from_ref', 'browser_batch drag step', { minLength: 1, maxLength: 40 });
      requireString(step, 'to_ref', 'browser_batch drag step', { minLength: 1, maxLength: 40 });
    } else if (action === 'select') {
      requireString(step, 'ref', 'browser_batch select step', { minLength: 1, maxLength: 40 });
      validateStringValues(requireValue(step, 'values', 'array', 'browser_batch select step'), { operation: 'browser_batch select step' });
    } else if (action === 'check') {
      requireString(step, 'ref', 'browser_batch check step', { minLength: 1, maxLength: 40 });
      requireValue(step, 'checked', 'boolean', 'browser_batch check step');
    } else if (action === 'downloads_clear') {
      if (step.all !== true) throw new TypeError('browser_batch downloads_clear requires all: true.');
      if (Object.hasOwn(step, 'confirm') && typeof step.confirm !== 'boolean') throw new TypeError('confirm must be a boolean for browser_batch downloads_clear.');
    } else if (!['back', 'forward', 'reload'].includes(action)) throw new TypeError(`Unsupported batch action: ${action}`);
  }
  return steps;
}

export function resolveAttachedTabId(requestedTabId, attachedTabIds, selectedTabId) {
  // Fail closed on a PROVIDED but malformed tab_id (string, float, boolean,
  // negative, zero, NaN). Only undefined/null mean "not provided" and may fall
  // back to the selected attached tab; anything else must not silently resolve
  // to a different tab.
  const provided = requestedTabId !== undefined && requestedTabId !== null;
  if (provided && (!Number.isInteger(requestedTabId) || requestedTabId < 1)) {
    throw new Error('tab_id must be a positive integer from browser_tabs.');
  }
  if (Number.isInteger(requestedTabId)) {
    if (!attachedTabIds.has(requestedTabId)) {
      throw new Error('This tab is not attached. Click the Hermes Browser toolbar icon in Chrome, then try again.');
    }
    return requestedTabId;
  }
  const selected = reconcileSelectedTabId(selectedTabId, attachedTabIds);
  if (selected !== null) return selected;
  if (attachedTabIds.size === 0) {
    throw new Error('No attached tabs. Click the Hermes Browser toolbar icon in Chrome.');
  }
  throw new Error('Multiple tabs are attached and none is selected. Call browser_tabs, then browser_select_tab.');
}

export function isSensitiveField(meta = {}) {
  const type = String(meta.type ?? '').toLowerCase();
  const autocomplete = String(meta.autocomplete ?? '').toLowerCase();
  const identity = [meta.name, meta.id, meta.placeholder, meta.label]
    .filter((value) => typeof value === 'string')
    .join(' ');
  return type === 'password'
    || SENSITIVE_AUTOCOMPLETE.test(autocomplete)
    || SENSITIVE_FIELD.test(identity);
}

const TEXT_INPUT_TYPES = new Set(['', 'text', 'search', 'email', 'url', 'tel', 'number', 'date', 'month', 'week', 'time', 'datetime-local']);

export function isWritableField(meta = {}, { allowSensitive = false } = {}) {
  if (isSensitiveField(meta) && allowSensitive !== true) return false;
  const tag = String(meta.tag ?? '').toLowerCase();
  const type = String(meta.type ?? '').toLowerCase();
  return tag === 'textarea'
    || meta.editable === true
    || String(meta.role ?? '').toLowerCase() === 'textbox'
    || (tag === 'input' && (TEXT_INPUT_TYPES.has(type) || (type === 'password' && allowSensitive === true)));
}

export function redactHeaders(headers) {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return {};
  const entries = Object.entries(headers).map(([name, value]) => ({
    name: String(name).slice(0, 120),
    value,
    sensitive: SENSITIVE_HEADER.test(name) || isSecretParameter(name),
  }));
  const prioritized = [...entries.filter((entry) => entry.sensitive), ...entries.filter((entry) => !entry.sensitive)].slice(0, 12);
  return Object.fromEntries(prioritized.map(({ name, value, sensitive }) => [
    name,
    sensitive ? '[REDACTED]' : String(value ?? '').slice(0, 256),
  ]));
}

function isSecretParameter(key) {
  let decoded = String(key);
  try { decoded = decodeURIComponent(decoded.replaceAll('+', ' ')); } catch { return true; }
  return SECRET_PARAMETER.test(decoded);
}

function looksLikeBareSecret(value) {
  const text = String(value ?? '').trim();
  return text.length >= 16
    && text.length <= 512
    && /^[A-Za-z0-9._~+/%-]+$/.test(text)
    && new Set(text).size >= 8
    && (/\d/.test(text) || !/[-_]/.test(text));
}

function redactBareTokens(value) {
  return String(value).split(/(\s+)/).map((part) => {
    const match = /^([^A-Za-z0-9]*)([A-Za-z0-9._~+/%-]{16,})([^A-Za-z0-9]*)$/.exec(part);
    if (!match || !looksLikeBareSecret(match[2])) return part;
    return `${match[1]}[REDACTED]${match[3]}`;
  }).join('');
}

function redactParameterList(value) {
  return value.split('&').map((part) => {
    const separator = part.indexOf('=');
    if (separator < 0 || !isSecretParameter(part.slice(0, separator))) return part;
    return `${part.slice(0, separator)}=${encodeURIComponent('[REDACTED]')}`;
  }).join('&');
}

export function redactUrl(value) {
  const input = String(value ?? '');
  if (!input) return '';
  try {
    // Validate percent encoding before URL parsing; malformed input must never
    // be returned unchanged under the guise of best-effort redaction.
    decodeURIComponent(input.replaceAll('+', ' '));
    const hasScheme = /^[a-z][a-z\d+.-]*:/i.test(input);
    if (!hasScheme && /[\s\u0000-\u001f]/.test(input)) throw new TypeError('Invalid relative URL.');
    const relative = !hasScheme;
    const url = relative ? new URL(input, 'https://relative.invalid/') : new URL(input);
    for (const [key, child] of url.searchParams) {
      if (isSecretParameter(key) || looksLikeBareSecret(key) || looksLikeBareSecret(child)) {
        url.searchParams.set(key, '[REDACTED]');
      }
    }
    if (url.username) url.username = '[REDACTED]';
    if (url.password) url.password = '[REDACTED]';

    const hash = url.hash.slice(1);
    if (hash) {
      const queryIndex = hash.indexOf('?');
      if (queryIndex >= 0) {
        url.hash = `${hash.slice(0, queryIndex + 1)}${redactParameterList(hash.slice(queryIndex + 1))}`;
      } else if (hash.includes('=')) {
        url.hash = redactParameterList(hash);
      } else if (looksLikeBareSecret(hash)) {
        url.hash = '[REDACTED]';
      }
    }
    let output = url.toString();
    if (relative && input.startsWith('//')) output = `//${url.host}${url.pathname}${url.search}${url.hash}`;
    else if (relative && input.startsWith('/')) output = `${url.pathname}${url.search}${url.hash}`;
    else if (relative) output = `${url.pathname.replace(/^\//, '')}${url.search}${url.hash}`;
    return output.slice(0, 4000);
  } catch {
    return '[UNPARSEABLE URL OMITTED]';
  }
}

export function redactUrlRecord(record = {}) {
  return { ...record, url: record.url ? redactUrl(record.url).slice(0, 4000) : record.url };
}

export function redactHistoryItem(item = {}) {
  return redactUrlRecord(item);
}

export function redactBookmarkItem(item = {}) {
  return redactUrlRecord(item);
}

export function redactCookie(cookie) {
  if (!cookie) return cookie;
  if (cookie.value === undefined) return cookie;
  return { ...cookie, value: '[REDACTED]' };
}

export function summarizeTab(tab = {}, { selectedTabId = null, attached = false, targetId = null } = {}) {
  const url = String(tab.url ?? '');
  let controllable = false;
  try {
    normalizeBrowserUrl(url);
    controllable = true;
  } catch {}
  return {
    id: Number.isInteger(tab.id) ? tab.id : null,
    title: String(tab.title ?? '').slice(0, 300),
    url: redactUrl(url).slice(0, 2000),
    active: tab.active === true,
    window_id: Number.isInteger(tab.windowId) ? tab.windowId : null,
    group_id: Number.isInteger(tab.groupId) && tab.groupId >= 0 ? tab.groupId : null,
    selected: Number.isInteger(tab.id) && tab.id === selectedTabId,
    attached: attached === true,
    controllable,
    // SEC-08: additive stable CDP target id when the extension knows it. Added
    // only when present so existing consumers that ignore unknown fields and
    // the prior field set are unaffected.
    ...(typeof targetId === 'string' && targetId ? { target_id: targetId } : {}),
  };
}

export function chooseDefaultTabId(selectedTabId, tabs) {
  const controllableTabs = (Array.isArray(tabs) ? tabs : []).filter((tab) => (
    Number.isInteger(tab?.id) && summarizeTab(tab).controllable
  ));
  if (controllableTabs.some((tab) => tab.id === selectedTabId)) return selectedTabId;
  const active = controllableTabs.find((tab) => tab.active === true);
  if (active) return active.id;
  return controllableTabs.length === 1 ? controllableTabs[0].id : null;
}

export function normalizeKeyChord(value, explicitModifiers = []) {
  const parts = String(value ?? '').split('+').map((part) => part.trim()).filter(Boolean);
  if (!parts.length) throw new TypeError('A keyboard key is required.');
  const key = parts.pop();
  if (!key || key.length > 32 || /[\u0000-\u001f]/.test(key)) throw new TypeError('Invalid keyboard key.');
  if (parts.length && KEY_MODIFIERS.has(key.toLowerCase())) throw new TypeError('A keyboard key is required after the modifiers.');
  const modifiers = [];
  for (const raw of [...parts, ...(Array.isArray(explicitModifiers) ? explicitModifiers : [])]) {
    const modifier = KEY_MODIFIERS.get(String(raw).toLowerCase());
    if (!modifier) throw new TypeError(`Unsupported modifier: ${raw}`);
    if (!modifiers.includes(modifier)) modifiers.push(modifier);
  }
  return { key, modifiers };
}

export function redactInlineSecrets(value) {
  const input = String(value);
  if (looksLikeBareSecret(input)) return '[REDACTED]';
  return redactBareTokens(input
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:ghp_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g, '[REDACTED]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED]')
    .replace(/\b((?:credit[-_ ]?card(?:[-_ ]?number)?|cc[-_ ]?number|card[-_ ]?number)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\d+(?:[ \t-]+\d+)+|[^\s&;,}]+)/gi, '$1[REDACTED]')
    .replace(/\b((?:access[-_]?token|refresh[-_]?token|id[-_]?token|api[-_]?key|client[-_]?secret|password|passphrase|secret|authorization|auth|cookie|set[-_]?cookie|session(?:[-_]?id)?|credential|otp|one[-_]?time[-_]?code|cvv|cvc|security[-_ ]?code|pin)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&;,}]+)/gi, '$1[REDACTED]'));
}

export function redactBodyText(body, mimeType = '', maxChars = 20000) {
  const limit = Math.min(20000, Math.max(100, Number.isInteger(maxChars) ? maxChars : 20000));
  let value = String(body ?? '');
  if (/json/i.test(String(mimeType))) {
    if (value.length > limit * 10) return '[JSON body omitted because it exceeds the safe redaction limit.]';
    try {
      const redact = (item) => {
        if (typeof item === 'string') return redactInlineSecrets(item);
        if (Array.isArray(item)) return item.map(redact);
        if (!item || typeof item !== 'object') return item;
        return Object.fromEntries(Object.entries(item).map(([key, child]) => [key, SENSITIVE_BODY_KEY.test(key) ? '[REDACTED]' : redact(child)]));
      };
      value = JSON.stringify(redact(JSON.parse(value)));
    } catch {
      return '[JSON body omitted because it could not be safely redacted.]';
    }
  } else {
    value = redactInlineSecrets(value);
  }
  return value.slice(0, limit);
}

const TEXT_APPLICATION_MIME = /^application\/(?:json|[a-z0-9.+-]+\+json|xml|[a-z0-9.+-]+\+xml|javascript|x-javascript|ecmascript|x-ecmascript|x-www-form-urlencoded|graphql|ndjson|x-ndjson|yaml|x-yaml|toml|sql)$/i;

export function isBinaryResponseMimeType(mimeType = '') {
  const normalized = String(mimeType ?? '').split(';', 1)[0].trim();
  return !/^text\//i.test(normalized) && !TEXT_APPLICATION_MIME.test(normalized);
}

export function decodeBase64Preview(encoded, maxChars = 20000, mimeType = '') {
  const limit = Math.min(20000, Math.max(1, Number.isInteger(maxChars) ? maxChars : 20000));
  if (isBinaryResponseMimeType(mimeType)) return '[Binary or unsupported MIME response body omitted.]';
  return decodeBase64PreviewDetails(encoded, limit).preview;
}

function decodeBase64PreviewDetails(encoded, limit) {
  const input = String(encoded ?? '');
  const encodedLimit = Math.ceil(limit / 3) * 4;
  const prefix = input.slice(0, encodedLimit);
  try {
    const bytes = Uint8Array.from(atob(prefix), (character) => character.charCodeAt(0));
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const decoded = decoder.decode(bytes, { stream: input.length > prefix.length });
    return {
      preview: decoded.slice(0, limit),
      truncated: input.length > prefix.length || decoded.length > limit,
    };
  } catch {
    return {
      preview: '[Binary or malformed UTF-8 response body omitted.]',
      truncated: input.length > prefix.length,
    };
  }
}

export function isResponseBodyPreviewTruncated(body, mimeType = '', maxChars = 20000) {
  const limit = Math.min(20000, Math.max(100, Number.isInteger(maxChars) ? maxChars : 20000));
  if (isBinaryResponseMimeType(mimeType)) return false;
  const rawBody = String(body?.body ?? '');
  if (body?.base64Encoded === true) return decodeBase64PreviewDetails(rawBody, limit).truncated;
  return rawBody.length > limit;
}

export function previewResponseBody(body, mimeType = '', maxChars = 20000) {
  const limit = Math.min(20000, Math.max(100, Number.isInteger(maxChars) ? maxChars : 20000));
  if (isBinaryResponseMimeType(mimeType)) return '[Binary or unsupported MIME response body omitted.]';
  const rawBody = String(body?.body ?? '');
  return body?.base64Encoded === true
    ? decodeBase64Preview(rawBody, limit, mimeType)
    : rawBody.slice(0, limit * 10 + 1);
}

export function redactRequestRecord(record = {}) {
  return {
    requestId: String(record.requestId ?? '').slice(0, 120),
    url: redactUrl(record.url).slice(0, 4000),
    method: String(record.method ?? 'GET').slice(0, 16),
    type: String(record.type ?? 'other').slice(0, 40),
    startedAt: Number.isFinite(record.startedAt) ? record.startedAt : null,
    status: Number.isFinite(record.status) ? record.status : null,
    mimeType: String(record.mimeType ?? '').slice(0, 160),
    failure: String(record.failure ?? '').slice(0, 300),
    requestHeaders: redactHeaders(record.requestHeaders),
    responseHeaders: redactHeaders(record.responseHeaders),
  };
}

export function sanitizeRequestRecord(record = {}) {
  Object.assign(record, redactRequestRecord(record));
  return record;
}

export const DEFAULT_BRIDGE_PORT = 8766;

export function normalizeBridgePort(value) {
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : DEFAULT_BRIDGE_PORT;
}

export function bridgeWebSocketUrl(port = DEFAULT_BRIDGE_PORT) {
  return `ws://127.0.0.1:${normalizeBridgePort(port)}`;
}

export function bridgeHealthUrl(port = DEFAULT_BRIDGE_PORT) {
  return `http://127.0.0.1:${normalizeBridgePort(port)}/healthz`;
}

export function bridgeOfflineMessage(url = bridgeWebSocketUrl()) {
  return `Hermes bridge offline at ${url}. Start Hermes or the hermes-browser MCP server; the extension retries automatically.`;
}

export function bridgeOfflineTitle(url = bridgeWebSocketUrl()) {
  return `Hermes bridge offline — start Hermes or the hermes-browser MCP server (${url})`;
}

export function bridgeStatusLabel({ online = false, paired = false } = {}) {
  if (!paired) return 'Not paired — paste a bridge token in extension options.';
  if (online) return 'Bridge connected.';
  return 'Bridge offline — start Hermes or the hermes-browser MCP server; the extension retries automatically.';
}

export const BRIDGE_HEALTH_URL = 'http://127.0.0.1:8766/healthz';
export const BRIDGE_HEALTH_TIMEOUT_MS = 750;

export async function bridgeIsHealthy({
  fetchImpl = fetch,
  url = BRIDGE_HEALTH_URL,
  timeoutMs = BRIDGE_HEALTH_TIMEOUT_MS,
} = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { cache: 'no-store', signal: controller.signal });
    if (!response.ok) return false;
    const payload = await response.json();
    return payload?.ok === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
