// SEC-13 local destructive-operation policy (contract v3).
//
// Pure shared policy for src/browser-tools.mjs and extension/background.js.
// The inventories below mirror docs/sec13-operation-matrix.md exactly. Every
// tool outside the three explicit exception inventories is managed: individual
// read-only actions of mixed tools are ungated, while every other action
// requires confirm:true and supports side-effect-free dry-run planning.

export const SEC13_TRANSIENT_TOOLS = Object.freeze([
  'browser_navigate', 'browser_back', 'browser_forward', 'browser_reload', 'browser_stop',
  'browser_click', 'browser_hover', 'browser_drag', 'browser_fill', 'browser_fill_form',
  'browser_select', 'browser_check', 'browser_type', 'browser_press', 'browser_scroll',
  'browser_scroll_to', 'browser_wait', 'browser_dialog', 'browser_tabs_focus',
  'browser_activate_tab', 'browser_tabs_pin', 'browser_tabs_unpin', 'browser_tabs_move',
  'browser_emulate', 'browser_clear_emulation', 'browser_network_conditions',
  'browser_clear_network_conditions', 'browser_trace', 'browser_windows_open',
  'browser_windows_focus', 'browser_windows_set_bounds',
]);

export const SEC13_READ_ONLY_TOOLS = Object.freeze([
  'browser_status', 'browser_tabs', 'browser_tabs_search', 'browser_snapshot', 'browser_frames',
  'browser_find', 'browser_accessibility_snapshot', 'browser_accessibility_audit',
  'browser_screenshot', 'browser_requests', 'browser_network_list', 'browser_network_get',
  'browser_console', 'browser_downloads', 'browser_downloads_wait', 'browser_watch_events',
  'browser_watch_status', 'browser_windows_list', 'browser_bookmarks_list',
  'browser_history_list', 'browser_cookies_list', 'browser_performance',
]);

export const SEC13_AUTOMATION_EXCEPTIONS = Object.freeze([
  'browser_evaluate', 'browser_batch', 'browser_workflow',
]);

const TRANSIENT = new Set(SEC13_TRANSIENT_TOOLS);
const READ_ONLY = new Set(SEC13_READ_ONLY_TOOLS);
const AUTOMATION = new Set(SEC13_AUTOMATION_EXCEPTIONS);

const DEFAULT_ACTIONS = Object.freeze({
  browser_setup: 'status',
  browser_launch: 'status',
  browser_record: 'status',
  browser_schedule: 'status',
  browser_sessions: 'list',
  browser_network_intercept: 'status',
  browser_tab_groups: 'list',
  browser_extension: 'status',
  browser_storage: 'quota',
  browser_audit_log: 'status',
  browser_rea: 'index',
});

const READ_ONLY_ACTIONS = Object.freeze({
  browser_setup: new Set(['status']),
  browser_launch: new Set(['status']),
  browser_record: new Set(['status', 'list', 'get']),
  browser_schedule: new Set(['list', 'status', 'get']),
  browser_sessions: new Set(['list', 'status', 'get']),
  browser_network_intercept: new Set(['list', 'status', 'events', 'get']),
  browser_tab_groups: new Set(['list', 'status', 'get']),
  browser_extension: new Set(['status']),
  browser_audit_log: new Set(['status', 'list', 'verify', 'export', 'stream', 'get']),
});

function actionFor(name, args) {
  if (name === 'browser_visual_diff') return 'compare';
  return args?.action ?? DEFAULT_ACTIONS[name] ?? null;
}

/**
 * Classify one public tool call. `baselineExists` is supplied by the server
 * for browser_visual_diff because a missing baseline is itself a write. The
 * pure default is fail-closed for that mixed tool; read-only comparisons pass
 * baselineExists:true explicitly.
 */
export function sec13ToolPolicy(name, args = {}, options = {}) {
  const action = actionFor(name, args);
  if (TRANSIENT.has(name)) {
    return { managed: false, exception: 'transient', tool: name, action, actionReadOnly: false, confirmationRequired: false };
  }
  if (READ_ONLY.has(name)) {
    return { managed: false, exception: 'read-only', tool: name, action, actionReadOnly: true, confirmationRequired: false };
  }
  if (AUTOMATION.has(name)) {
    return { managed: false, exception: 'automation', tool: name, action, actionReadOnly: false, confirmationRequired: false };
  }

  let actionReadOnly = READ_ONLY_ACTIONS[name]?.has(action) === true;
  if (name === 'browser_storage') {
    actionReadOnly = action === 'quota' || action === 'keys' || action === 'get'
      || (action === 'caches' && args?.evict !== true)
      || (action === 'service_workers' && (args?.sw_action ?? 'list') === 'list');
  } else if (name === 'browser_visual_diff') {
    const writes = args?.update_baseline === true || args?.annotations === true
      || options.baselineExists === false || options.baselineExists === undefined;
    actionReadOnly = !writes;
  }

  return {
    managed: true,
    exception: null,
    tool: name,
    action: name === 'browser_visual_diff' && !actionReadOnly ? 'write' : action,
    actionReadOnly,
    confirmationRequired: !actionReadOnly,
  };
}

export function sec13ConfirmationError(policy, args = {}) {
  const action = policy?.action ? ` action ${String(policy.action)}` : '';
  const tool = policy?.tool ?? 'browser tool';
  const error = new Error(`${tool}${action} requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.`);
  error.name = 'Sec13ConfirmationError';
  error.code = 'CONFIRM_REQUIRED';
  error.category = 'tool';
  error.tool = tool;
  error.confirmRequired = true;
  error.dryRun = args?.dry_run === true;
  return error;
}

export function assertSec13PolicyConfirmed(policy, args = {}) {
  if (policy?.confirmationRequired === true && args?.confirm !== true) {
    throw sec13ConfirmationError(policy, args);
  }
  return policy;
}

export function assertSec13Confirmed(name, args = {}, options = {}) {
  const policy = sec13ToolPolicy(name, args, options);
  return assertSec13PolicyConfirmed(policy, args);
}

// Extension bridge methods are mapped explicitly so a new write surface fails
// closed instead of inheriting an automation/read-only exception by accident.
const BRIDGE_TOOLS = Object.freeze({
  'browser.watch.events_start': 'browser_watch_start',
  'browser.watch.events_stop': 'browser_watch_stop',
  'browser.trace': 'browser_trace',
  'browser.extension': 'browser_extension',
  'browser.tab_groups': 'browser_tab_groups',
  'browser.network_intercept': 'browser_network_intercept',
  'browser.tabs': 'browser_tabs',
  'browser.tabs.open': 'browser_tabs_open',
  'browser.tabs.group': 'browser_tabs_group',
  'browser.tabs.ungroup': 'browser_tabs_ungroup',
  'browser.tabs.close': 'browser_tabs_close',
  'browser.tabs.pin': 'browser_tabs_pin',
  'browser.tabs.unpin': 'browser_tabs_unpin',
  'browser.tabs.duplicate': 'browser_tabs_duplicate',
  'browser.tabs.move': 'browser_tabs_move',
  'browser.tabs.close_many': 'browser_tabs_close_many',
  'browser.tabs.discard': 'browser_tabs_discard',
  'browser.tabs.restore': 'browser_tabs_restore',
  'browser.tabs.search': 'browser_tabs_search',
  'browser.downloads': 'browser_downloads',
  'browser.downloads_cancel': 'browser_downloads_cancel',
  'browser.downloads_show': 'browser_downloads_show',
  'browser.downloads_clear': 'browser_downloads_clear',
  'browser.downloads.file': 'browser_downloads_wait',
  'browser.downloads_pause': 'browser_downloads_pause',
  'browser.downloads_resume': 'browser_downloads_resume',
  'browser.detach': 'browser_tabs_detach',
  'browser.activate': 'browser_activate_tab',
  'browser.tabs.focus': 'browser_tabs_focus',
  'browser.pdf': 'browser_pdf',
  'browser.snapshot': 'browser_snapshot',
  'browser.frames': 'browser_frames',
  'browser.find': 'browser_find',
  'browser.evaluate': 'browser_evaluate',
  'browser.accessibility_snapshot': 'browser_accessibility_snapshot',
  'browser.navigate': 'browser_navigate',
  'browser.back': 'browser_back',
  'browser.forward': 'browser_forward',
  'browser.reload': 'browser_reload',
  'browser.stop': 'browser_stop',
  'browser.click': 'browser_click',
  'browser.hover': 'browser_hover',
  'browser.drag': 'browser_drag',
  'browser.fill': 'browser_fill',
  'browser.type': 'browser_type',
  'browser.upload': 'browser_upload',
  'browser.fill_form': 'browser_fill_form',
  'browser.check': 'browser_check',
  'browser.press': 'browser_press',
  'browser.scroll': 'browser_scroll',
  'browser.scroll_to': 'browser_scroll_to',
  'browser.wait': 'browser_wait',
  'browser.screenshot': 'browser_screenshot',
  'browser.dialog': 'browser_dialog',
  'browser.requests': 'browser_requests',
  'browser.network.list': 'browser_network_list',
  'browser.network.get': 'browser_network_get',
  'browser.clear_requests': 'browser_clear_requests',
  'browser.console': 'browser_console',
  'browser.batch': 'browser_batch',
  'browser.emulate': 'browser_emulate',
  'browser.clear_emulation': 'browser_clear_emulation',
  'browser.network_conditions': 'browser_network_conditions',
  'browser.clear_network_conditions': 'browser_clear_network_conditions',
  'browser.cookies_list': 'browser_cookies_list',
  'browser.cookies_set': 'browser_cookies_set',
  'browser.cookies_clear': 'browser_cookies_clear',
  'browser.storage_kv': 'browser_storage',
  'browser.windows_list': 'browser_windows_list',
  'browser.windows_open': 'browser_windows_open',
  'browser.windows_focus': 'browser_windows_focus',
  'browser.windows_close': 'browser_windows_close',
  'browser.windows_set_bounds': 'browser_windows_set_bounds',
  'browser.sessions': 'browser_sessions',
  'browser.bookmarks_list': 'browser_bookmarks_list',
  'browser.bookmarks_create': 'browser_bookmarks_create',
  'browser.bookmarks_remove': 'browser_bookmarks_remove',
  'browser.history_list': 'browser_history_list',
  'browser.history_add': 'browser_history_import',
  'browser.history_delete': 'browser_history_delete',
});

export function sec13BridgePolicy(method, params = {}, options = {}) {
  let tool = BRIDGE_TOOLS[method] ?? null;
  let args = params;
  if (method === 'browser.select') {
    tool = typeof params?.ref === 'string' ? 'browser_select' : 'browser_select_tab';
  }
  if (method === 'browser.history_add') args = { ...params, action: 'import' };
  if (!tool) {
    return {
      managed: true,
      exception: null,
      unknown: true,
      tool: method,
      method,
      args,
      action: params?.action ?? null,
      actionReadOnly: false,
      confirmationRequired: true,
    };
  }
  return { ...sec13ToolPolicy(tool, args, options), tool, method, args };
}

export const SEC13_BATCH_ACTION_TOOLS = Object.freeze({
  navigate: 'browser_navigate',
  click: 'browser_click',
  fill: 'browser_fill',
  press: 'browser_press',
  scroll: 'browser_scroll',
  scroll_to: 'browser_scroll_to',
  hover: 'browser_hover',
  drag: 'browser_drag',
  select: 'browser_select',
  check: 'browser_check',
  back: 'browser_back',
  forward: 'browser_forward',
  reload: 'browser_reload',
  downloads_clear: 'browser_downloads_clear',
});

export function sec13BatchStepPolicy(step, tabId = undefined) {
  const tool = SEC13_BATCH_ACTION_TOOLS[step?.action] ?? null;
  if (!tool) {
    return { known: false, tool: null, action: step?.action ?? null, actionReadOnly: false, confirmationRequired: false };
  }
  const args = { ...step, ...(tabId === undefined ? {} : { tab_id: tabId }) };
  return { known: true, ...sec13ToolPolicy(tool, args), tool, stepAction: step.action, args };
}

export function assertSec13BatchConfirmed(steps, tabId = undefined) {
  for (const step of Array.isArray(steps) ? steps : []) {
    const policy = sec13BatchStepPolicy(step, tabId);
    if (policy.known) assertSec13PolicyConfirmed(policy, step);
  }
}

export function sec13DryRunPlan(policy, params = {}) {
  const target = {};
  for (const key of ['tab_id', 'tab_ids', 'window_id', 'download_id', 'watcher_id', 'recording_id', 'job_id', 'saved_id', 'group_id', 'rule_id', 'session_id', 'origin', 'domain', 'store', 'key', 'all', 'action', 'sw_action', 'evict', 'cache_name']) {
    if (params?.[key] !== undefined) target[key] = params[key];
  }
  return {
    ok: true,
    dry_run: true,
    tool: policy?.tool ?? null,
    action: policy?.action ?? null,
    target,
    confirm: params?.confirm ?? null,
    confirm_required: policy?.confirmationRequired === true,
    effects: 'Planned browser/extension write not executed.',
    planned: true,
    note: 'No browser, extension, filesystem, process, token, or state change was made.',
  };
}
