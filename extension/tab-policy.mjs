// SEC-09 explicit tab-attach policy and operation matrix.
//
// The Lot 3 policy decision (docs/correction-plan.md SEC-09, docs/migration-v3.md)
// requires an explicit attached/approved tab for arbitrary tab operations and
// forbids attach-on-demand outside a narrowly scoped, confirmed select/attach
// flow. This module is the single authoritative enforcement reference: it names,
// for every extension bridge method, the enforcement kind, the enforcement
// point, the required confirmation, and the regression test that covers it.
//
// Enforcement kinds:
//   'attached' — the operation targets a tab and requires that tab to already be
//                attached/approved. Unattached, ambiguous, stale, or duplicate
//                tab IDs fail closed; the operation never attaches on demand.
//   'consent'  — the narrow select/attach path. These are the ONLY bridge
//                methods allowed to attach a tab on demand, and they are explicit
//                user/agent consent actions (browser_select_tab, browser_tabs_open).
//   'browser'  — browser-level operation that does not target a controllable page
//                tab; no tab attach is required or performed.
//   'detach'   — the detach path. It must never attach; an unattached tab returns
//                attached:false before any resolver runs.
//
// The matrix is consumed by extension/background.js (resolveOperationTabId) and
// asserted behaviorally by tests/tab-policy.test.mjs and
// tests/extension-sec09-attach.test.mjs. Keep it in sync with handleRequest.

import { resolveAttachedTabId } from './helpers.mjs';

export const ENFORCEMENT_ATTACHED = 'attached';
export const ENFORCEMENT_CONSENT = 'consent';
export const ENFORCEMENT_BROWSER = 'browser';
export const ENFORCEMENT_DETACH = 'detach';

// Each row: [enforcement, enforcementPoint, requiredConfirmation, regressionTest]
// The tuple shape keeps the matrix compact while naming the correction-plan
// fields (enforcement point, required confirmation, regression test) per row.
// Confirmation metadata includes SEC-13: "none" is used only for an
// explicit transient/read-only/automation exception or a read-only action of
// a mixed tool, never as a blanket statement that a write is safe.
const ROW = (enforcement, point, confirmation, test) => ({ enforcement, point, confirmation, test });

export const TAB_OPERATION_MATRIX = Object.freeze({
  // --- Consent paths (the only attach-on-demand surface) -------------------
  'browser.select': ROW(ENFORCEMENT_CONSENT, 'handleRequest browser.select tab branch', 'confirm: true for tab attach; ref-select remains a transient exception', 'extension-sec09-attach: select attaches an unattached tab'),
  'browser.tabs.open': ROW(ENFORCEMENT_CONSENT, 'handleRequest browser.tabs.open', 'confirm: true (SEC-13 open write)', 'extension-sec09-attach: open attaches the new tab'),

  // --- Detach path (never attaches) ----------------------------------------
  'browser.detach': ROW(ENFORCEMENT_DETACH, 'handleRequest browser.detach early branch', 'confirm: true (SEC-13 detach write)', 'detach-routing: detach returns before any resolver'),

  // --- Browser-level operations (no controllable page tab) -----------------
  'browser.tabs': ROW(ENFORCEMENT_BROWSER, 'handleRequest browser.tabs', 'none (read-only list)', 'extension-sec09-attach: list needs no attach'),
  'browser.tabs.search': ROW(ENFORCEMENT_BROWSER, 'handleRequest browser.tabs.search', 'none (read-only)', 'tab-policy matrix'),
  'browser.tabs.restore': ROW(ENFORCEMENT_BROWSER, 'handleRequest browser.tabs.restore', 'confirm: true (SEC-13 restore write); fresh confirmed select before control', 'extension-sec09-matrix: detached discard/restore stays unattached'),
  'browser.windows_list': ROW(ENFORCEMENT_BROWSER, 'handleRequest switch', 'none (read-only)', 'tab-policy matrix'),
  'browser.windows_open': ROW(ENFORCEMENT_BROWSER, 'handleRequest switch', 'none (creates a window)', 'extension-sec11-url: scheme allowlist'),
  'browser.windows_focus': ROW(ENFORCEMENT_BROWSER, 'handleRequest switch', 'none', 'tab-policy matrix'),
  'browser.windows_close': ROW(ENFORCEMENT_BROWSER, 'handleRequest switch', 'confirm: true (SEC-13 close write)', 'tab-policy matrix'),
  'browser.windows_set_bounds': ROW(ENFORCEMENT_BROWSER, 'handleRequest switch', 'none', 'tab-policy matrix'),
  'browser.bookmarks_list': ROW(ENFORCEMENT_BROWSER, 'handleRequest switch', 'none (read-only)', 'tab-policy matrix'),
  'browser.bookmarks_create': ROW(ENFORCEMENT_BROWSER, 'handleRequest switch', 'confirm: true (SEC-13 create write)', 'extension-sec11-url: scheme allowlist'),
  'browser.bookmarks_remove': ROW(ENFORCEMENT_BROWSER, 'handleRequest switch', 'confirm: true (SEC-13 remove write)', 'tab-policy matrix'),
  'browser.history_list': ROW(ENFORCEMENT_BROWSER, 'handleRequest switch', 'none (read-only)', 'tab-policy matrix'),
  'browser.history_add': ROW(ENFORCEMENT_BROWSER, 'handleRequest switch', 'confirm: true (SEC-13 import write)', 'extension-sec11-url: scheme allowlist'),
  'browser.history_delete': ROW(ENFORCEMENT_BROWSER, 'handleRequest switch', 'confirm: true (SEC-13 delete write)', 'extension-sec11-url: scheme allowlist'),
  'browser.downloads': ROW(ENFORCEMENT_BROWSER, 'handleRequest browser.downloads', 'none (read-only)', 'tab-policy matrix'),
  'browser.downloads_cancel': ROW(ENFORCEMENT_BROWSER, 'handleRequest', 'confirm: true (SEC-13 cancel write)', 'tab-policy matrix'),
  'browser.downloads_show': ROW(ENFORCEMENT_BROWSER, 'handleRequest', 'confirm: true (SEC-13 show write)', 'tab-policy matrix'),
  'browser.downloads_clear': ROW(ENFORCEMENT_BROWSER, 'handleRequest', 'all: true + confirm: true (SEC-13 clear write)', 'tab-policy matrix'),
  'browser.downloads.file': ROW(ENFORCEMENT_BROWSER, 'handleRequest', 'none (read-only)', 'tab-policy matrix'),
  'browser.downloads_pause': ROW(ENFORCEMENT_BROWSER, 'handleRequest', 'confirm: true (SEC-13 pause write)', 'tab-policy matrix'),
  'browser.downloads_resume': ROW(ENFORCEMENT_BROWSER, 'handleRequest', 'confirm: true (SEC-13 resume write)', 'tab-policy matrix'),
  'browser.sessions': ROW(ENFORCEMENT_BROWSER, 'handleRequest switch', 'list: none (read-only); restore: confirm: true', 'tab-policy matrix'),
  'browser.extension': ROW(ENFORCEMENT_BROWSER, 'handleRequest browser.extension', 'status: none (read-only); open_page/reload: confirm: true', 'tab-policy matrix'),
  'browser.tab_groups': ROW(ENFORCEMENT_BROWSER, 'handleRequest browser.tab_groups', 'list: none (read-only); save/restore/delete/update/reorder: confirm: true', 'tab-policy matrix'),

  // --- Arbitrary tab operations (require an attached/approved tab) ---------
  'browser.activate': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none', 'extension-sec09-attach: unattached rejected'),
  'browser.tabs.focus': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none', 'extension-sec09-attach: unattached rejected'),
  'browser.tabs.pin': ROW(ENFORCEMENT_ATTACHED, 'handleRequest browser.tabs.pin', 'none', 'extension-sec09-attach: unattached rejected'),
  'browser.tabs.unpin': ROW(ENFORCEMENT_ATTACHED, 'handleRequest browser.tabs.unpin', 'none', 'extension-sec09-attach: unattached rejected'),
  'browser.tabs.duplicate': ROW(ENFORCEMENT_ATTACHED, 'handleRequest browser.tabs.duplicate', 'confirm: true (SEC-13 duplicate write)', 'extension-sec09-attach: unattached rejected'),
  'browser.tabs.move': ROW(ENFORCEMENT_ATTACHED, 'handleRequest browser.tabs.move', 'none', 'extension-sec09-attach: unattached rejected'),
  'browser.tabs.close': ROW(ENFORCEMENT_ATTACHED, 'handleRequest browser.tabs.close', 'confirm: true (SEC-13 close write)', 'extension-sec09-attach: unattached rejected'),
  'browser.tabs.close_many': ROW(ENFORCEMENT_ATTACHED, 'handleRequest browser.tabs.close_many', 'confirm: true (SEC-13 close-many write)', 'extension-sec09-attach: unattached rejected'),
  'browser.tabs.group': ROW(ENFORCEMENT_ATTACHED, 'handleRequest browser.tabs.group', 'confirm: true (SEC-13 group write)', 'extension-sec09-attach: unattached rejected'),
  'browser.tabs.ungroup': ROW(ENFORCEMENT_ATTACHED, 'handleRequest browser.tabs.ungroup', 'confirm: true (SEC-13 ungroup write)', 'extension-sec09-attach: unattached rejected'),
  'browser.tabs.discard': ROW(ENFORCEMENT_ATTACHED, 'handleRequest browser.tabs.discard', 'confirm: true (SEC-13 discard write)', 'extension-sec09-attach: unattached rejected'),
  'browser.pdf': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'confirm: true (SEC-13 PDF write)', 'extension-sec09-attach: unattached rejected'),
  'browser.snapshot': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none (read-only)', 'extension-sec09-attach: unattached rejected'),
  'browser.frames': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none (read-only)', 'extension-sec09-attach: unattached rejected'),
  'browser.find': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none (read-only)', 'extension-sec09-attach: unattached rejected'),
  'browser.evaluate': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none (outer automation exception)', 'extension-sec09-attach: unattached rejected'),
  'browser.accessibility_snapshot': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none (read-only)', 'extension-sec09-attach: unattached rejected'),
  'browser.navigate': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none', 'extension-sec09-attach: unattached rejected'),
  'browser.back': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none', 'extension-sec09-attach: unattached rejected'),
  'browser.forward': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none', 'extension-sec09-attach: unattached rejected'),
  'browser.reload': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none', 'extension-sec09-attach: unattached rejected'),
  'browser.stop': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none', 'extension-sec09-attach: unattached rejected'),
  'browser.click': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none', 'extension-sec09-attach: unattached rejected'),
  'browser.hover': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none', 'extension-sec09-attach: unattached rejected'),
  'browser.drag': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none', 'extension-sec09-attach: unattached rejected'),
  'browser.fill': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none', 'extension-sec09-attach: unattached rejected'),
  'browser.type': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none', 'extension-sec09-attach: unattached rejected'),
  'browser.upload': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'confirm: true + input_roots (upload-policy)', 'extension-sec09-attach: unattached rejected'),
  'browser.fill_form': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none', 'extension-sec09-attach: unattached rejected'),
  'browser.check': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none', 'extension-sec09-attach: unattached rejected'),
  'browser.press': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none', 'extension-sec09-attach: unattached rejected'),
  'browser.scroll': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none', 'extension-sec09-attach: unattached rejected'),
  'browser.scroll_to': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none', 'extension-sec09-attach: unattached rejected'),
  'browser.wait': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none', 'extension-sec09-attach: unattached rejected'),
  'browser.screenshot': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none (read-only)', 'extension-sec09-attach: unattached rejected'),
  'browser.dialog': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none', 'extension-sec09-attach: unattached rejected'),
  'browser.requests': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none (read-only)', 'extension-sec09-attach: unattached rejected'),
  'browser.network.list': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none (read-only)', 'extension-sec09-attach: unattached rejected'),
  'browser.network.get': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none (read-only)', 'extension-sec09-attach: unattached rejected'),
  'browser.clear_requests': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'confirm: true (SEC-13 clear write)', 'extension-sec09-attach: unattached rejected'),
  'browser.console': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none (read-only)', 'extension-sec09-attach: unattached rejected'),
  'browser.batch': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'outer: none (automation exception); nested writes: target confirm: true', 'extension-sec09-attach: unattached + detach-during-action'),
  'browser.emulate': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none', 'extension-sec09-attach: unattached rejected'),
  'browser.clear_emulation': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none', 'extension-sec09-attach: unattached rejected'),
  'browser.network_conditions': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none', 'extension-sec09-attach: unattached rejected'),
  'browser.clear_network_conditions': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none', 'extension-sec09-attach: unattached rejected'),
  'browser.cookies_list': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'none (read-only)', 'extension-sec09-attach: unattached rejected'),
  'browser.cookies_set': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'confirm: true for every set (same-origin and cross-origin)', 'extension-sec11-cookie: origin binding'),
  'browser.cookies_clear': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'confirm: true for every clear (same-origin/cross-origin/profile-wide)', 'extension-sec11-cookie: origin binding'),
  'browser.storage_kv': ROW(ENFORCEMENT_ATTACHED, 'handleRequest switch resolver', 'keys/get: none (read-only); set/delete: confirm: true', 'extension-sec09-attach + extension-sec12-isolated'),
  'browser.watch.events_start': ROW(ENFORCEMENT_ATTACHED, 'handleRequest browser.watch.events_start', 'confirm: true (SEC-13 watcher start)', 'extension-sec09-attach: unattached rejected'),
  'browser.watch.events_stop': ROW(ENFORCEMENT_ATTACHED, 'handleRequest browser.watch.events_stop', 'confirm: true (SEC-13 watcher stop)', 'extension-sec09-attach: unattached rejected'),
  'browser.trace': ROW(ENFORCEMENT_ATTACHED, 'handleRequest browser.trace', 'none', 'extension-sec09-attach: unattached rejected'),
  'browser.network_intercept': ROW(ENFORCEMENT_ATTACHED, 'handleRequest browser.network_intercept', 'list/status/events: none (read-only); set/clear/remove: confirm: true', 'extension-sec09-attach: unattached rejected'),
});

// Methods that are overloaded and need action-level disambiguation in
// background.js. browser.select with a string `ref` is a select-control
// operation on an attached tab (ENFORCEMENT_ATTACHED); without `ref` it is the
// tab select/attach consent path (ENFORCEMENT_CONSENT). browser.tab_groups
// action `save` reads the current tab's group and therefore requires an
// attached tab; the other actions are browser-level saved-group management.
export const ACTION_ENFORCEMENT = Object.freeze({
  'browser.select': { ref: ENFORCEMENT_ATTACHED, default: ENFORCEMENT_CONSENT },
  'browser.tab_groups': { save: ENFORCEMENT_ATTACHED, default: ENFORCEMENT_BROWSER },
});

/**
 * Return the enforcement kind for a bridge method (and optional action/ref
 * disambiguation). Unknown methods fail closed to ENFORCEMENT_ATTACHED so a new
 * tab-targeted method cannot silently bypass the attach policy.
 */
export function operationEnforcement(method, params = {}) {
  const actionRow = ACTION_ENFORCEMENT[method];
  if (actionRow) {
    if (method === 'browser.select') {
      return typeof params.ref === 'string' ? actionRow.ref : actionRow.default;
    }
    if (method === 'browser.tab_groups') {
      return (params.action ?? 'list') === 'save' ? actionRow.save : actionRow.default;
    }
  }
  const row = TAB_OPERATION_MATRIX[method];
  return row ? row.enforcement : ENFORCEMENT_ATTACHED;
}

/**
 * Assert that a list of tab records contains no duplicate tab IDs. Duplicate
 * IDs (for example a stale ID reused across a discard/restore or across
 * profiles) must never be resolved by URL/title heuristics; they fail closed.
 */
export function assertUniqueTabIds(tabs) {
  const seen = new Set();
  for (const tab of Array.isArray(tabs) ? tabs : []) {
    const id = tab?.id;
    if (!Number.isInteger(id)) continue;
    if (seen.has(id)) {
      throw new Error(`Duplicate tab id ${id} detected. Re-list tabs with browser_tabs and select the intended attached tab; duplicate IDs are not resolved by URL or title.`);
    }
    seen.add(id);
  }
  return true;
}

/**
 * Validate a caller-provided tab_ids array, failing closed on ANY malformed or
 * duplicate entry instead of silently filtering it out (partial tab_ids must
 * never be partially applied). Returns the validated id list.
 */
export function requireValidTabIds(value, { method = 'operation', max = 100 } = {}) {
  if (!Array.isArray(value)) throw new Error(`${method} requires tab_ids as an array of positive integers.`);
  if (value.length < 1 || value.length > max) throw new Error(`${method} requires between 1 and ${max} tab IDs.`);
  const seen = new Set();
  const ids = [];
  for (const id of value) {
    if (!Number.isInteger(id) || id < 1) {
      throw new Error(`${method} tab_ids must all be positive integers; got ${JSON.stringify(id)}.`);
    }
    if (seen.has(id)) throw new Error(`${method} tab_ids must not contain duplicate id ${id}.`);
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/**
 * Resolve the tab for an operation according to the matrix.
 *
 * For ENFORCEMENT_ATTACHED this requires an already-attached/approved tab and
 * never attaches on demand: an unattached requested tab, an ambiguous
 * no-selection multi-attach state, or a duplicate-ID tab list all throw. For
 * ENFORCEMENT_BROWSER / ENFORCEMENT_CONSENT / ENFORCEMENT_DETACH no attach is
 * performed here (consent attach happens only in the explicit select/open
 * branches of handleRequest).
 *
 * Returns { enforcement, tabId } where tabId may be null for browser-level rows.
 */
export function resolveOperationTab({ method, params = {}, attachedTabIds, selectedTabId = null, tabs = [] }) {
  const enforcement = operationEnforcement(method, params);
  if (enforcement === ENFORCEMENT_BROWSER || enforcement === ENFORCEMENT_CONSENT || enforcement === ENFORCEMENT_DETACH) {
    return { enforcement, tabId: Number.isInteger(params.tab_id) ? params.tab_id : null };
  }
  assertUniqueTabIds(tabs);
  const tabId = resolveAttachedTabId(params.tab_id, attachedTabIds, selectedTabId);
  return { enforcement, tabId };
}

/**
 * Create a guard for an in-flight operation on an attached tab. `assertActive`
 * re-validates that the tab is STILL attached immediately before a privileged
 * step, so a detach that lands mid-action (toolbar detach, debugger.onDetach,
 * tab close) fails the operation closed instead of letting it complete on a
 * tab that is no longer approved.
 */
export function createAttachedTabGuard({ method, tabId, attachedTabIds }) {
  const assertActive = () => {
    if (!Number.isInteger(tabId) || !attachedTabIds.has(tabId)) {
      throw new Error(`The tab was detached during ${method}. Re-attach it with browser_select_tab and retry the operation.`);
    }
    return tabId;
  };
  assertActive();
  return { method, tabId, assertActive };
}

/**
 * Additive `target_id` for tab metadata (SEC-08 stable target identity). The
 * field is added only when a stable CDP target id is known for the tab, so
 * existing consumers that ignore unknown fields are unaffected.
 */
export function withTargetId(tabMetadata, targetId) {
  if (!tabMetadata || typeof tabMetadata !== 'object') return tabMetadata;
  if (typeof targetId !== 'string' || !targetId) return tabMetadata;
  return { ...tabMetadata, target_id: targetId };
}
