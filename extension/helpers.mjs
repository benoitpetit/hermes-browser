const SENSITIVE_FIELD = /(?:password|passphrase|secret|token|auth|otp|one[-_ ]?time[-_ ]?code|credit[-_ ]?card|cc[-_ ]?number|card[-_ ]?number|cvv|cvc|security[-_ ]?code|pin)/i;
const SENSITIVE_AUTOCOMPLETE = /^(?:current-password|new-password|one-time-code|cc-number|cc-exp|cc-exp-month|cc-exp-year|cc-csc|webauthn)$/i;
const SENSITIVE_HEADER = /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)$/i;

export function normalizeHttpUrl(value) {
  const input = String(value ?? '').trim();
  const candidate = /^[a-z][a-z\d+.-]*:/i.test(input) ? input : `https://${input}`;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    throw new TypeError('URL invalide.');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new TypeError('Seules les URL http ou https sont autorisées.');
  }
  if (!url.hostname || url.username || url.password) {
    throw new TypeError('URL invalide ou contenant des identifiants.');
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
      throw new Error('Cet onglet n’est pas attaché. Cliquez sur l’icône Hermes Browser dans Chrome, puis réessayez.');
    }
    return requestedTabId;
  }
  const selected = reconcileSelectedTabId(selectedTabId, attachedTabIds);
  if (selected !== null) return selected;
  if (attachedTabIds.size === 0) {
    throw new Error('Aucun onglet attaché. Cliquez sur l’icône Hermes Browser dans Chrome.');
  }
  throw new Error('Plusieurs onglets sont attachés et aucun n’est sélectionné. Appelez browser_tabs puis browser_select_tab.');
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

export function isWritableField(meta = {}) {
  if (isSensitiveField(meta)) return false;
  const tag = String(meta.tag ?? '').toLowerCase();
  const type = String(meta.type ?? '').toLowerCase();
  return tag === 'textarea'
    || meta.editable === true
    || String(meta.role ?? '').toLowerCase() === 'textbox'
    || (tag === 'input' && TEXT_INPUT_TYPES.has(type));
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

function redactUrl(value) {
  try {
    const url = new URL(String(value));
    for (const [key] of url.searchParams) {
      if (/(?:pass(?:word)?|token|secret|api[-_]?key|authorization|cookie|session|auth|credential|otp|code)/i.test(key)) {
        url.searchParams.set(key, '[REDACTED]');
      }
    }
    if (url.username) url.username = '[REDACTED]';
    if (url.password) url.password = '[REDACTED]';
    return url.toString();
  } catch {
    return String(value ?? '');
  }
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
