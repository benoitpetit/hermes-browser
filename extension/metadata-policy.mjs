import { redactBodyText, redactUrl } from './helpers.mjs';

// PRIV-02 targeted metadata/error redaction policy.
//
// This module is shared by the Chrome extension (extension/background.js) and
// the MCP server (src/browser-tools.mjs, src/runtime-trace.mjs) so both sides
// apply the same canonical redaction. It builds only on the PRIV-01 helpers in
// ./helpers.mjs (redactUrl, redactBodyText, redactInlineSecrets); it never
// returns unparseable sensitive input unchanged.
//
// Design rules:
// - Selective, shape-preserving wrappers: records are shallow-copied only when
//   a value actually changes, and safe inputs keep object identity. Screenshot
//   base64, PDF bytes, buffers, and legitimate result shapes are never
//   transformed because only known metadata fields (url/title/error text) are
//   ever touched.
// - Titles and page error text are untrusted: they go through the canonical
//   body-text redaction plus URL redaction for embedded links.
// - Filesystem/broker error text is scrubbed for absolute paths, file URLs,
//   secret-bearing URLs, and inline secrets, with safe structured placeholders.

export const LOCAL_PATH_PLACEHOLDER = '[LOCAL_PATH]';
export const LOCAL_TOKEN_PATH_PLACEHOLDER = '[LOCAL_TOKEN_PATH]';

const TITLE_MAX_CHARS = 300;
const URL_MAX_CHARS = 2000;
const ERROR_TEXT_MAX_CHARS = 600;

// URL-like tokens embedded in free text (titles, error messages).
const TEXT_URL_TOKEN = /\b(?:https?|file):\/\/[^\s<>"'`)]+/gi;
const HTTP_URL_TOKEN = /\bhttps?:\/\/[^\s<>"'`)]+/gi;
const FILE_URL_TOKEN = /\bfile:\/\/[^\s<>"'`)]+/gi;

// Absolute local paths: POSIX (/...), home-relative (~/...), and Windows
// drive paths (C:\... or C:/...). The token must start after a delimiter so
// URL path segments (which follow a hostname character) are never matched.
// A trailing sentence period is left in place.
const ABSOLUTE_PATH_TOKEN = /(^|[\s'"`(=+])((?:\/|~\/|[A-Za-z]:[\\/])[^\s'"`),;]*[^\s'"`),;.])/g;

// Bare sensitive filenames that must not be echoed even without a full path.
const SENSITIVE_FILENAME_TOKEN = /(^|[\s'"`(=+])(\.env|\.netrc|\.npmrc|\.pypirc|id_rsa|id_dsa|id_ecdsa|id_ed25519)(?=$|[\s'"`),;.])/g;

function redactTextUrlToken(token) {
  const redacted = redactUrl(token);
  // Only substitute when redaction actually removed something; pure URL
  // normalization (for example a trailing slash) must not rewrite safe text.
  return /REDACTED|UNPARSEABLE/.test(redacted) ? redacted : token;
}

// Titles are page-controlled, untrusted text. Embedded URLs are redacted with
// the canonical redactUrl (credentials and secret query parameters), then the
// whole string goes through the canonical body-text redaction (inline
// key:value secrets, bearer tokens, bare high-entropy tokens, emails).
// The text is redacted at full length first (so a secret straddling the
// eventual cut is already covered), then the bounded prefix is scrubbed again
// so a secret fused into an over-long single token — which the canonical
// bare-token detection skips above 512 characters — cannot survive in the
// returned prefix.
export function redactTitleText(value, maxChars = TITLE_MAX_CHARS) {
  const limit = Math.min(TITLE_MAX_CHARS, Math.max(1, Number.isInteger(maxChars) ? maxChars : TITLE_MAX_CHARS));
  const input = String(value ?? '');
  if (!input) return '';
  const scrub = (text, charLimit) => redactBodyText(
    text.replace(TEXT_URL_TOKEN, (token) => redactTextUrlToken(token)),
    'text/plain',
    charLimit,
  );
  const first = scrub(input, 20000);
  return scrub(first.slice(0, limit), Math.max(limit, 100)).slice(0, limit);
}

function redactUrlField(record, field, ensureCopy) {
  const value = record[field];
  if (typeof value !== 'string' || !value) return;
  const redacted = redactUrl(value).slice(0, URL_MAX_CHARS);
  if (redacted !== value) ensureCopy()[field] = redacted;
}

// Tab-like records (chrome tabs, summarizeTab rows, session entries, bookmark
// and history rows): redact URL fields and the title in place on a shallow
// copy. Returns the original object when nothing changes.
export function redactTabRecord(tab) {
  if (!tab || typeof tab !== 'object' || Array.isArray(tab)) return tab;
  let copy = null;
  const ensureCopy = () => {
    copy ??= { ...tab };
    return copy;
  };
  redactUrlField(tab, 'url', ensureCopy);
  redactUrlField(tab, 'pendingUrl', ensureCopy);
  redactUrlField(tab, 'favIconUrl', ensureCopy);
  if (typeof tab.title === 'string' && tab.title) {
    const redacted = redactTitleText(tab.title, TITLE_MAX_CHARS);
    if (redacted !== tab.title) ensureCopy().title = redacted;
  }
  return copy ?? tab;
}

// Window-like records: same field redaction plus nested tab arrays (chrome
// windows carry tabs with raw url/title). Also used for session entries.
export function redactWindowRecord(win) {
  if (!win || typeof win !== 'object' || Array.isArray(win)) return win;
  const base = redactTabRecord(win);
  if (!Array.isArray(win.tabs)) return base;
  const tabs = win.tabs.map((tab) => redactTabRecord(tab));
  if (tabs.every((tab, index) => tab === win.tabs[index])) return base;
  return { ...(base === win ? win : base), tabs };
}

// Download rows: redact the URL and sanitize embedded error text (Chrome
// download errors routinely include absolute local paths).
export function redactDownloadRecord(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
  let copy = null;
  const ensureCopy = () => {
    copy ??= { ...row };
    return copy;
  };
  redactUrlField(row, 'url', ensureCopy);
  if (typeof row.error === 'string' && row.error) {
    const sanitized = sanitizeErrorText(row.error, 300);
    if (sanitized !== row.error) ensureCopy().error = sanitized;
  }
  return copy ?? row;
}

// Scrub free error text so absolute paths, sensitive filenames, file URLs,
// and secret-bearing URLs (credentials, secret query parameters) are never
// disclosed. Safe messages are returned byte-identical; modified messages are
// bounded. Inline key:value secret redaction is deliberately NOT applied here:
// the canonical bare-token detection false-positives on ordinary error text
// (for example "clear/set/delete"), and thrown-error scope is URLs plus
// paths/filenames. Recorded audit errors still get the canonical body-text
// redaction via redactValue in the audit log.
export function sanitizeErrorText(value, maxChars = ERROR_TEXT_MAX_CHARS) {
  const input = String(value ?? '');
  if (!input) return input;
  let text = input;
  // file:// URLs always denote local paths.
  text = text.replace(FILE_URL_TOKEN, LOCAL_PATH_PLACEHOLDER);
  // http(s) URLs keep their shape but lose credentials and secret parameters.
  text = text.replace(HTTP_URL_TOKEN, (token) => redactTextUrlToken(token));
  // Absolute local paths and sensitive bare filenames become placeholders.
  text = text.replace(ABSOLUTE_PATH_TOKEN, (match, lead) => `${lead}${LOCAL_PATH_PLACEHOLDER}`);
  text = text.replace(SENSITIVE_FILENAME_TOKEN, (match, lead) => `${lead}${LOCAL_PATH_PLACEHOLDER}`);
  if (text === input) return input;
  const limit = Math.min(20000, Math.max(1, Number.isInteger(maxChars) ? maxChars : ERROR_TEXT_MAX_CHARS));
  return text.slice(0, limit);
}

// Sanitize a thrown error while preserving its structured identity (name,
// code, category, tool, details). Safe errors keep object identity so existing
// behavior is unchanged when there is nothing sensitive to scrub.
export function sanitizeToolError(error) {
  if (error === null || error === undefined) return error;
  if (typeof error !== 'object') {
    const text = String(error);
    const sanitized = sanitizeErrorText(text);
    return sanitized === text ? error : new Error(sanitized);
  }
  const message = typeof error.message === 'string' ? error.message : String(error);
  const sanitized = sanitizeErrorText(message);
  if (sanitized === message) return error;
  const copy = new Error(sanitized);
  // Preserve custom error prototypes (ToolError, StateStoreError, ...)
  // without importing server classes into the Chrome extension bundle.
  const prototype = Object.getPrototypeOf(error);
  if (prototype) Object.setPrototypeOf(copy, prototype);
  copy.name = typeof error.name === 'string' ? error.name : 'Error';
  // Retain the machine-readable structured fields so a sanitized error keeps
  // its classification through to toolErrorResult. These are bounded
  // identifiers/codes/booleans, not free text; `collection` is the one
  // string field that could carry a path if malformed, so it is scrubbed.
  for (const key of ['code', 'category', 'tool', 'recoveryRequired', 'causeCode', 'transient']) {
    if (error[key] !== undefined) copy[key] = error[key];
  }
  if (error.collection !== undefined) {
    copy.collection = typeof error.collection === 'string' ? sanitizeErrorText(error.collection, 80) : error.collection;
  }
  if (typeof error.details === 'string') copy.details = sanitizeErrorText(error.details);
  else if (error.details !== undefined) copy.details = error.details;
  return copy;
}

function mapRecords(list, redact) {
  const mapped = list.map(redact);
  return mapped.every((entry, index) => entry === list[index]) ? list : mapped;
}

function redactArrayField(result, field, redact) {
  if (!result || typeof result !== 'object' || !Array.isArray(result[field])) return result;
  const mapped = mapRecords(result[field], redact);
  return mapped === result[field] ? result : { ...result, [field]: mapped };
}

function redactObjectField(result, field, redact) {
  if (!result || typeof result !== 'object' || !result[field] || typeof result[field] !== 'object') return result;
  const mapped = redact(result[field]);
  return mapped === result[field] ? result : { ...result, [field]: mapped };
}

function redactStatusResult(result) {
  return redactArrayField(result, 'attachedTabs', redactTabRecord);
}

function redactTabGroupsResult(result) {
  if (!result || typeof result !== 'object' || !Array.isArray(result.tab_urls)) return result;
  const urls = result.tab_urls.map((url) => (typeof url === 'string' ? redactUrl(url).slice(0, 4000) : url));
  return urls.every((url, index) => url === result.tab_urls[index]) ? result : { ...result, tab_urls: urls };
}

function redactTopFunctions(result) {
  if (!result || typeof result !== 'object' || !Array.isArray(result.top_functions)) return result;
  const functions = result.top_functions.map((entry) => {
    if (!entry || typeof entry !== 'object' || typeof entry.url !== 'string' || !entry.url) return entry;
    const url = redactUrl(entry.url).slice(0, 500);
    return url === entry.url ? entry : { ...entry, url };
  });
  return functions.every((entry, index) => entry === result.top_functions[index])
    ? result
    : { ...result, top_functions: functions };
}

function redactPerformanceResult(result) {
  let next = redactTopFunctions(result);
  if (next && typeof next === 'object' && Array.isArray(next.resources)) {
    const resources = next.resources.map((entry) => {
      if (!entry || typeof entry !== 'object' || typeof entry.name !== 'string' || !entry.name) return entry;
      const name = redactUrl(entry.name).slice(0, 500);
      return name === entry.name ? entry : { ...entry, name };
    });
    if (resources.some((entry, index) => entry !== next.resources[index])) {
      next = { ...next, resources };
    }
  }
  return next;
}

// Tools whose results can carry tab/window/download/trace metadata. Only these
// handlers are wrapped server-side; byte-returning tools (screenshots, PDFs,
// captures) are deliberately excluded so payloads are never transformed.
export const METADATA_REDACTION_TOOLS = new Set([
  'browser_status',
  'browser_tabs',
  'browser_tabs_search',
  'browser_tabs_open',
  'browser_tabs_duplicate',
  'browser_select_tab',
  'browser_emulate',
  'browser_windows_open',
  'browser_windows_set_bounds',
  'browser_windows_list',
  'browser_sessions',
  'browser_downloads',
  'browser_downloads_wait',
  'browser_downloads_pause',
  'browser_downloads_resume',
  'browser_tab_groups',
  'browser_trace',
  'browser_performance',
  'browser_bookmarks_list',
  'browser_history_list',
]);

// Selective server-side re-redaction of tool results. Passthrough results are
// re-redacted even when the extension already redacted them (the canonical
// helpers are idempotent, so double redaction is stable). The documented
// redact:false opt-out for bookmark/history lists is respected: exact URLs are
// required there for the delete-by-URL workflow.
export function redactToolResult(name, result, args = {}) {
  switch (name) {
    case 'browser_status':
      return redactStatusResult(result);
    case 'browser_tabs':
      return Array.isArray(result) ? mapRecords(result, redactTabRecord) : result;
    case 'browser_tabs_search':
      return redactArrayField(result, 'tabs', redactTabRecord);
    case 'browser_tabs_open':
    case 'browser_select_tab':
    case 'browser_emulate':
      return redactTabRecord(result);
    case 'browser_tabs_duplicate':
      return redactObjectField(result, 'tab', redactTabRecord);
    case 'browser_windows_open':
    case 'browser_windows_set_bounds':
      return redactObjectField(result, 'window', redactWindowRecord);
    case 'browser_windows_list':
      return redactArrayField(result, 'windows', redactWindowRecord);
    case 'browser_sessions':
      return redactArrayField(result, 'sessions', redactWindowRecord);
    case 'browser_downloads':
      return Array.isArray(result) ? mapRecords(result, redactDownloadRecord) : result;
    case 'browser_downloads_wait':
    case 'browser_downloads_pause':
    case 'browser_downloads_resume':
      return redactDownloadRecord(result);
    case 'browser_tab_groups':
      return redactTabGroupsResult(result);
    case 'browser_trace':
      return redactTopFunctions(result);
    case 'browser_performance':
      return redactPerformanceResult(result);
    case 'browser_bookmarks_list':
    case 'browser_history_list': {
      if (args?.redact === false) return result;
      return name === 'browser_bookmarks_list'
        ? redactArrayField(result, 'bookmarks', redactTabRecord)
        : redactArrayField(result, 'history', redactTabRecord);
    }
    default:
      return result;
  }
}
