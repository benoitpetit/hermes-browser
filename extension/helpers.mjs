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

export function reconcileSelectedTabId(selectedTabId, attachedTabIds) {
  if (attachedTabIds.has(selectedTabId)) return selectedTabId;
  if (attachedTabIds.size === 1) return attachedTabIds.values().next().value;
  return null;
}

export function resolveAttachedTabId(requestedTabId, attachedTabIds, selectedTabId) {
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

function redactHeaders(headers) {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return {};
  const entries = Object.entries(headers).map(([name, value]) => ({
    name: String(name).slice(0, 120),
    value,
    sensitive: SENSITIVE_HEADER.test(name) || /(?:token|secret|password|api[-_]?key|auth)/i.test(name),
  }));
  const prioritized = [...entries.filter((entry) => entry.sensitive), ...entries.filter((entry) => !entry.sensitive)].slice(0, 12);
  return Object.fromEntries(prioritized.map(({ name, value, sensitive }) => [
    name,
    sensitive ? '[REDACTED]' : String(value ?? '').slice(0, 256),
  ]));
}

function isSecretParameter(key) {
  let decoded = key;
  try { decoded = decodeURIComponent(key.replaceAll('+', ' ')); } catch {}
  return SECRET_PARAMETER.test(decoded);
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
  try {
    const url = new URL(input);
    for (const [key] of url.searchParams) {
      if (isSecretParameter(key)) url.searchParams.set(key, '[REDACTED]');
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
      }
    }
    return url.toString();
  } catch {
    return input;
  }
}

export function summarizeTab(tab = {}, { selectedTabId = null, attached = false } = {}) {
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

function redactInlineSecrets(value) {
  return String(value)
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\b((?:credit[-_ ]?card(?:[-_ ]?number)?|cc[-_ ]?number|card[-_ ]?number)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\d+(?:[ \t-]+\d+)+|[^\s&;,}]+)/gi, '$1[REDACTED]')
    .replace(/\b((?:access[-_]?token|refresh[-_]?token|id[-_]?token|api[-_]?key|client[-_]?secret|password|passphrase|secret|authorization|auth|cookie|set[-_]?cookie|session(?:[-_]?id)?|credential|otp|one[-_]?time[-_]?code|cvv|cvc|security[-_ ]?code|pin)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&;,}]+)/gi, '$1[REDACTED]');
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
