export const expectedTools = [
  'browser_status', 'browser_setup', 'browser_rotate_token', 'browser_pair', 'browser_tabs', 'browser_select_tab', 'browser_tabs_detach', 'browser_activate_tab',
  'browser_tabs_open', 'browser_tabs_focus', 'browser_tabs_close', 'browser_tabs_pin', 'browser_tabs_unpin',
  'browser_tabs_duplicate', 'browser_tabs_move', 'browser_tabs_close_many', 'browser_tabs_group', 'browser_tabs_ungroup',
  'browser_tabs_discard', 'browser_tabs_restore', 'browser_tabs_search',
  'browser_snapshot', 'browser_navigate', 'browser_back', 'browser_forward', 'browser_reload', 'browser_stop',
  'browser_frames', 'browser_find', 'browser_evaluate', 'browser_accessibility_snapshot', 'browser_accessibility_audit',
  'browser_click', 'browser_hover', 'browser_drag', 'browser_fill', 'browser_fill_form', 'browser_upload', 'browser_select', 'browser_check',
  'browser_type', 'browser_press', 'browser_scroll', 'browser_scroll_to', 'browser_wait', 'browser_screenshot', 'browser_visual_diff', 'browser_dialog',
  'browser_requests', 'browser_network_list', 'browser_network_get', 'browser_clear_requests', 'browser_console', 'browser_capture_case', 'browser_downloads', 'browser_downloads_wait', 'browser_downloads_pause', 'browser_downloads_resume', 'browser_batch',
  'browser_watch_start', 'browser_watch_stop', 'browser_watch_events', 'browser_watch_status', 'browser_workflow',
  'browser_set_permission', 'browser_clear_permissions', 'browser_emulate', 'browser_clear_emulation',
  'browser_network_conditions', 'browser_clear_network_conditions', 'browser_trace', 'browser_performance', 'browser_network_intercept', 'browser_storage', 'browser_cookies_list', 'browser_cookies_set', 'browser_cookies_clear',
  'browser_windows_list', 'browser_windows_open', 'browser_windows_focus', 'browser_windows_close',
  'browser_windows_set_bounds',
  'browser_bookmarks_list', 'browser_bookmarks_create', 'browser_bookmarks_remove',
  'browser_history_list', 'browser_history_delete', 'browser_sessions', 'browser_bookmarks_export', 'browser_bookmarks_import', 'browser_history_export', 'browser_history_import',
  'browser_pdf', 'browser_pdf_merge', 'browser_pdf_split', 'browser_pdf_bookmarks', 'browser_pdf_attachments', 'browser_downloads_cancel', 'browser_downloads_show', 'browser_downloads_clear',
  'browser_launch', 'browser_record', 'browser_schedule', 'browser_tab_groups', 'browser_extension', 'browser_rea', 'browser_audit_log',
];

export const osGuiExceptionTools = new Set(['browser_downloads_show']);

const toolCallPattern = /callTool\('(browser_[a-z0-9_]+)'/g;

export function liveToolNames(liveSource = '') {
  return new Set([...liveSource.matchAll(toolCallPattern)].map((match) => match[1]));
}

export function coverageSummary(liveSource = '') {
  const live = liveToolNames(liveSource);
  const covered = expectedTools.filter((name) => live.has(name));
  const exceptions = expectedTools.filter((name) => !live.has(name) && osGuiExceptionTools.has(name));
  const uncovered = expectedTools.filter((name) => !live.has(name) && !osGuiExceptionTools.has(name));
  return { covered, uncovered, exceptions, referenced: covered.length };
}