# MCP tools

Hermes Browser exposes **86 MCP tools**. This file is the complete tool reference; [Usage](usage.md) explains behavior, limits, and recommended workflows, and the main [README](../README.md) is the product overview.

Descriptions are summaries. Parameter schemas, defaults, and return shapes live in the tool definitions/types. Tool names are stable; aliases such as `browser_type` (for `browser_fill`) and `browser_requests` (recent network metadata) are noted in their rows.

Destructive or state-changing tools say so in their descriptions. Confirm with the user before destructive actions; the MCP client approval policy still applies.

## Setup and pairing

| Tool | Purpose |
|---|---|
| `browser_status` | Check bridge connectivity and tabs currently attached to the extension; use `browser_tabs` to list all open tabs. |
| `browser_setup` | Check bridge/extension/token state and return setup next steps plus the token path/recovery guidance. Read-only; never returns the token. |
| `browser_rotate_token` | Rotate the local pairing token (destructive; invalidates the old pairing), then restart Hermes/MCP and call `browser_pair` for the new token. Does not return the token. |
| `browser_pair` | Generate/return the local pairing token so Hermes can guide the user to paste it into Extension options. Treat the token as a secret; never share it. |

## Tabs

| Tool | Purpose |
|---|---|
| `browser_tabs` | List open controllable tabs and the selected default. |
| `browser_select_tab` | Select and attach a tab without changing the visible tab. |
| `browser_activate_tab` | Bring a tab to the foreground. |
| `browser_tabs_open` | Open and select a new tab after its URL is ready. |
| `browser_tabs_focus` | Focus a tab and its Chrome window. |
| `browser_tabs_close` | Close a tab. |
| `browser_tabs_pin` | Pin a tab to its window. |
| `browser_tabs_unpin` | Unpin a tab. |
| `browser_tabs_duplicate` | Duplicate a tab and attach the copy. |
| `browser_tabs_move` | Move a tab to another window and/or index (`-1` appends). |
| `browser_tabs_close_many` | Close up to 100 existing tabs. |
| `browser_tabs_group` | Group tabs; by default only Hermes-created tabs in this session, with auto emoji/color from `task` and a collapsed group. Use `agent_only:false` for explicit existing tabs. |
| `browser_tabs_ungroup` | Remove tabs from their groups. |

## Reading the page

| Tool | Purpose |
|---|---|
| `browser_snapshot` | Read bounded page text and interactive controls (`elements` with `ref`s); `frame_id` scopes control references. |
| `browser_frames` | List the main document and embedded frames. |
| `browser_find` | Find literal text and return matching context excerpts. |
| `browser_evaluate` | Run bounded JavaScript in the page. |
| `browser_accessibility_snapshot` | Read a bounded Chrome accessibility tree. |

## Page actions

| Tool | Purpose |
|---|---|
| `browser_navigate` | Navigate to HTTP(S), permitted `file://`, or `about:blank`. |
| `browser_back` | Navigate back. |
| `browser_forward` | Navigate forward. |
| `browser_reload` | Reload, optionally bypassing cache. |
| `browser_stop` | Stop a page load. |
| `browser_click` | Click a current-snapshot control. |
| `browser_hover` | Move the pointer over a control. |
| `browser_drag` | Drag between current-snapshot controls. |
| `browser_fill` | Fill a writable input. |
| `browser_fill_form` | Fill text, select, or check controls in order. |
| `browser_upload` | Set local files on a file input (Chrome and MCP server on the same machine). |
| `browser_select` | Select one or more dropdown options. |
| `browser_check` | Set a checkbox or radio control. |
| `browser_type` | Compatibility alias for `browser_fill`. |
| `browser_press` | Send a key or keyboard chord. |
| `browser_scroll` | Scroll by a bounded number of pixels. |
| `browser_scroll_to` | Scroll a referenced control into view. |
| `browser_wait` | Wait for load, text, element, URL, or delay. |
| `browser_screenshot` | Capture viewport, full-page, or element screenshots; returns image content. Prefer viewport for visual checks; full-page can be slow/large. |
| `browser_dialog` | Inspect, accept, or dismiss JavaScript dialogs. |

## Network, console, and evidence

| Tool | Purpose |
|---|---|
| `browser_requests` | Compatibility alias for recent network metadata. |
| `browser_network_list` | Filter and list captured request metadata. |
| `browser_network_get` | Inspect a request and optionally its redacted body preview. |
| `browser_clear_requests` | Clear in-memory network history for a tab. |
| `browser_console` | Read bounded console messages and uncaught errors. |
| `browser_capture_case` | Capture a bounded, redacted evidence bundle (network/console/DOM/frames/scripts/screenshots) into a new directory; bodies/source maps opt-in. |

## Automation

| Tool | Purpose |
|---|---|
| `browser_batch` | Run up to 20 ordered page actions on one tab. |
| `browser_watch_start` | Start a bounded watcher on one tab: polling mode (DOM/network/console/screenshots) or bounded CDP event-stream mode. |
| `browser_watch_stop` | Stop a watcher and return its final summary. |
| `browser_watch_events` | Read recent watcher events, including DOM changes, network metadata, console entries, and screenshot paths. |
| `browser_watch_status` | Read watcher state, counters, elapsed time, and errors. |
| `browser_workflow` | Run a bounded one-shot sequence of supported browser tools on one tab, with per-step retries, optional continue-on-error, and delay. |
| `browser_record` | Record replayable action-tool calls on one tab and replay them through `browser_workflow`; recordings are in-memory and may contain filled text. |
| `browser_schedule` | Schedule bounded in-memory one-shot or recurring workflow jobs on one tab; cancel/delete to stop them. |

## Browser-level controls

| Tool | Purpose |
|---|---|
| `browser_set_permission` | Grant/deny/prompt a browser permission for an explicit origin (requires the remote-debugging port). |
| `browser_clear_permissions` | Reset all permissions, or reset one permission to prompt, for an origin. |
| `browser_emulate` | Override viewport, device scale, mobile/touch, and screen metrics for a tab. |
| `browser_clear_emulation` | Clear viewport/device/touch overrides for a tab. |
| `browser_network_conditions` | Emulate offline, latency, and download/upload throughput for a tab. |
| `browser_clear_network_conditions` | Clear offline/latency/throughput emulation for a tab. |
| `browser_trace` | Start, stop, or report a bounded per-tab CPU profile or CDP tracing event summary. |
| `browser_network_intercept` | Manage bounded per-tab CDP Fetch interception rules: mock, block, redirect, or continue matching requests. |
| `browser_storage` | Inspect origin quota, service workers, and Cache Storage names; clear origin storage only with `confirm: true`. |
| `browser_cookies_list` | List cookies for the tab, optionally filtered by domain/path/name; values are sensitive. |
| `browser_cookies_set` | Set one cookie for the tab origin. |
| `browser_cookies_clear` | Clear cookies for the profile (`all: true`) or an explicit origin/domain. |

## Windows, bookmarks, history, PDF, downloads

| Tool | Purpose |
|---|---|
| `browser_downloads` | Read download metadata without local file contents. |
| `browser_windows_list` | List Chrome windows with focus, incognito, state, and geometry. |
| `browser_windows_open` | Open a new Chrome window with optional URL, size, position, incognito, or state. |
| `browser_windows_focus` | Focus an existing Chrome window. |
| `browser_windows_close` | Close a window and its tabs (destructive). |
| `browser_bookmarks_list` | List bookmarks or the flattened bookmark tree, optionally filtered by query. |
| `browser_bookmarks_create` | Create a bookmark or folder, optionally under a parent folder. |
| `browser_bookmarks_remove` | Remove a bookmark or folder; `recursive` removes a folder and children (destructive). |
| `browser_history_list` | List browsing history, optionally filtered by text/time range and bounded by `max_results`. |
| `browser_history_delete` | Delete visits for one URL or a time range (destructive). |
| `browser_pdf` | Render an attached tab to a local PDF and write it to `output_dir` (default temp); returns path and bytes. |
| `browser_downloads_cancel` | Cancel an active download by id; completed downloads cannot be cancelled. |
| `browser_downloads_show` | Show a download in the operating system file manager. |
| `browser_downloads_clear` | Clear all download history (destructive; requires `all: true`). |

## Saved tab groups

| Tool | Purpose |
|---|---|
| `browser_tab_groups` | Save, list, restore, or delete named Chrome tab groups (title/color/URLs) in extension storage. |

## Launch, extension, and REA

| Tool | Purpose |
|---|---|
| `browser_launch` | Start, report, or stop an isolated MCP-managed Chrome instance (headless by default, optional extension pairing, no `--no-sandbox`). |
| `browser_extension` | Report extension identity/version; consent-gated `open_page`/`reload` update actions. |
| `browser_rea` | Build/plan/run/report the REA handoff for a local capture directory (`index`, `plan`, `run`, `report`). |

## Tool count

86 tools: 4 setup/pairing, 13 tabs, 5 reading, 20 page actions, 6 network/console/evidence, 8 automation, 12 browser-level controls, 14 windows/bookmarks/history/PDF/downloads, 1 saved tab groups, 3 launch/extension/REA.
