# MCP tools

Hermes Browser exposes **107 MCP tools**. This file is the complete tool reference; [Usage](usage.md) explains behavior, limits, and recommended workflows, and the main [README](../README.md) is the product overview.

The machine-readable JSON Schema (draft 2020-12) for all tools is [schemas/tools.schema.json](schemas/tools.schema.json), contract `hermes-browser-tools/1`. Regenerate it with `npm run export:schemas`; `npm run check:schemas` (part of `npm test`) fails on drift. The tool contract is additive: within a contract version fields are added, never renamed or removed; a breaking change opens a new contract version with a documented deprecation period of at least one minor release.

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
| `browser_tabs_detach` | Detach a tab from Hermes control and remove its overlay/animations. |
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
| `browser_tabs_discard` | Discard up to 100 tabs (memory), keeping them for later restore. |
| `browser_tabs_restore` | Activate and reattach up to 100 discarded tabs. |
| `browser_tabs_search` | Search open tabs by title/URL, optionally scoped to a window/incognito (read-only). |

## Reading the page

| Tool | Purpose |
|---|---|
| `browser_snapshot` | Read bounded page text and interactive controls (`elements` with `ref`s); `frame_id` scopes control references. |
| `browser_frames` | List the main document and embedded frames. |
| `browser_find` | Find literal text and return matching context excerpts. |
| `browser_evaluate` | Run bounded JavaScript in the page. |
| `browser_accessibility_snapshot` | Read a bounded Chrome accessibility tree. |
| `browser_accessibility_audit` | Run axe-core 4.14.1 with controlled injection/cleanup; return redacted rule/impact/target violations, counts and optional nodes. |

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
| `browser_scroll_to` | Scroll a referenced control into the viewport and refresh its post-scroll metrics; errors if it remains off-screen. Nested scroll containers may move instead of the document. |
| `browser_wait` | Wait for load, text, element, URL, or delay. |
| `browser_screenshot` | Capture viewport, full-page, or element screenshots; returns image content. Element (`ref`) captures clip to the element's document region (including scrolled sections); viewport `max_width` captures keep the current scroll offset. Prefer viewport for visual checks; full-page can be slow/large. By default the Hermes overlay is hidden for the capture; set `include_overlay: true` to keep it visible (dev/verification mode). |
| `browser_visual_diff` | Compare a 0600 baseline PNG with the current page (viewport/full-page/element via ref) or another PNG; tolerance and changed-pixel ratio, severity, optional annotated diff, 0600 outputs and temp capture cleanup. |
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
| `browser_batch` | Run up to 20 ordered page actions on one tab. `dry_run: true` plans the step actions/refs (no text/values/keys) without executing. |
| `browser_watch_start` | Start a bounded watcher on one tab: polling mode (DOM/network/console/screenshots) or bounded CDP event-stream mode. |
| `browser_watch_stop` | Stop a watcher and return its final summary. |
| `browser_watch_events` | Read recent watcher events, including DOM changes, network metadata, console entries, and screenshot paths. |
| `browser_watch_status` | Read watcher state, counters, elapsed time, and errors. |
| `browser_workflow` | Run a bounded workflow across one or more tabs: per-step retries, optional continue-on-error, delay, per-step `timeout_ms`, and opt-in concurrency (1-8, default 1). Steps on the same tab serialize; parallel steps may interfere with page state; results stay in step order. `dry_run` returns the planned steps without executing the browser or echoing step params. A step timeout or MCP cancellation stops the workflow; an in-flight browser call is not forcibly interrupted at CDP level, and its tab lock stays held until it settles. |
| `browser_record` | Record replayable action-tool calls on one tab and replay them through `browser_workflow`; recordings are persisted in the encrypted server state store by default and restored as stopped after restart. They may contain filled text, so treat them as sensitive. `replay dry_run: true` returns the plan without executing the recorded steps. |
| `browser_schedule` | Schedule bounded one-shot or recurring workflow jobs on one tab; jobs are persisted by default (use `persist: false` for an in-memory job), and cancel/delete to stop them. An interrupted running job or missed one-shot is marked failed after restart. |

## Browser-level controls

| Tool | Purpose |
|---|---|
| `browser_set_permission` | Grant/deny/prompt a browser permission for an explicit origin (requires the remote-debugging port). |
| `browser_clear_permissions` | Reset all permissions, or reset one permission to prompt, for an origin. |
| `browser_emulate` | Override viewport/device metrics, touch, UA/platform/accept-language, locale, timezone, geolocation, script execution, idle state and feature warnings; `preset` expands `iphone_13`, `pixel_7`, `ipad_mini` or `desktop_1080p` before explicit overrides. |
| `browser_clear_emulation` | Clear viewport/device/touch overrides for a tab. |
| `browser_network_conditions` | Emulate offline, latency, and download/upload throughput for a tab. |
| `browser_clear_network_conditions` | Clear offline/latency/throughput emulation for a tab. |
| `browser_trace` | Start, stop, or report a bounded per-tab CPU profile or CDP tracing event summary. |
| `browser_performance` | Measures Long Tasks, Resource Timing, Core Web Vitals (LCP/CLS/INP estimate) and memory, with optional bounded CPU profile/trace (flame, call tree, event export). |
| `browser_network_intercept` | Manage per-tab interception for HTTP (CDP Fetch) and WebSocket/WebTransport (in-page wrapping): mock, block, redirect, continue, or modify frames; read redacted events. WS mock supports scripted messages; WS handshake headers cannot be set by page-script wrapping. |
| `browser_storage` | Inspect or edit storage: quota, caches, service workers, clear, or keys/get/set/delete for local/session storage and IndexedDB. `service_workers` supports `sw_action` list/update/unregister with `scope_url` via the page Registration API, and `skip_waiting` by posting SKIP_WAITING to the waiting worker; `caches` lists/evicts via the page CacheStorage API with `cache_name` or `all: true`. KV set/delete require `confirm: true`; sensitive values are redacted by default (`redact:false` returns them). Quota/clear require remote debugging; KV, caches, and service-worker controls work via the extension/page. |
| `browser_cookies_list` | List cookies for the tab, optionally filtered by domain/path/name; values are redacted by default (`redact:false` returns them as secrets). |
| `browser_cookies_set` | Set one cookie for the tab origin. |
| `browser_cookies_clear` | Clear cookies for the profile (`all: true`) or an explicit origin/domain. |

### Interception HTTP and WebSocket/WebTransport

`browser_network_intercept` supports HTTP through CDP `Fetch` and WebSocket/WebTransport through an in-page wrapper injected with CDP. HTTP rules keep `mock`/`block`/`redirect`/`continue` with status, headers, body, and `redirect_url`. WS/WebTransport rules add `protocol` (`websocket`, `webtransport`, `both`, or `auto`), `messages` for mocked frames, `close_after_ms`, and `modify` (`data` rewrites outgoing/incoming text frames, `drop_incoming` drops inbound frames). `events` returns the recent per-tab log (capped at 500); it is redacted by default, and `redact:false` exposes raw data as a secret. WS handshake headers are not modifiable by page-script wrapping; use HTTP rules for header work. `clear` or removing all WS rules uninstalls the injector and its binding.

## Windows, bookmarks, history, PDF, downloads

| Tool | Purpose |
|---|---|
| `browser_downloads` | Read download metadata without local file contents. |
| `browser_downloads_wait` | Waits for a download to reach a terminal state by polling metadata; optional byte/state/SHA-256 verification (hash computed locally, no path or content exposed); metadata only. |
| `browser_downloads_pause` | Request pausing an in-progress download; returns observed paused/state metadata (errors are reported, not thrown). |
| `browser_downloads_resume` | Resume a paused download; returns observed paused/state metadata (errors are reported, not thrown). |
| `browser_windows_list` | List Chrome windows with focus, incognito, state, and geometry. |
| `browser_windows_open` | Open a new Chrome window with optional URL, size, position, incognito, or state. |
| `browser_windows_focus` | Focus an existing Chrome window. |
| `browser_windows_close` | Close a window and its tabs (destructive). |
| `browser_windows_set_bounds` | Move/resize a window and set its state at runtime (normal/minimized/maximized/fullscreen). |
| `browser_bookmarks_list` | List bookmarks or the flattened bookmark tree, optionally filtered by query; URLs are redacted by default (`redact:false` returns exact URLs). |
| `browser_bookmarks_create` | Create a bookmark or folder, optionally under a parent folder. |
| `browser_bookmarks_remove` | Remove a bookmark or folder; `recursive` removes a folder and children (destructive). |
| `browser_history_list` | List browsing history, optionally filtered by text/time range and bounded by `max_results`; URLs are redacted by default (`redact:false` returns exact URLs). |
| `browser_sessions` | List or restore recently closed tabs/windows (session restore); URLs are redacted in list, `restore` takes a `session_id`. |
| `browser_history_delete` | Delete visits for one URL or a time range (destructive). |
| `browser_bookmarks_export` | Export bookmarks with a URL to a JSON file inside allowed output roots; URLs redacted by default (`redact:false` exports exact URLs), optional `query` filter. |
| `browser_bookmarks_import` | Import bookmarks from a JSON file inside allowed output roots (http/https/file URLs only, bounded by `max_items`, `dry_run` plan with redacted URLs, no execution). |
| `browser_history_export` | Export history to a JSON file inside allowed output roots; URLs redacted by default (`redact:false` exact), optional `query` and `max_results`. |
| `browser_history_import` | Import history from a JSON file inside allowed output roots (http/https URLs only, bounded by `max_items`, `dry_run` plan with redacted URLs, no execution). |
| `browser_pdf` | Render an attached tab to a local PDF and write it to `output_dir` (default temp) inside allowed output roots (cwd, temp, or `HERMES_BROWSER_OUTPUT_ROOT`); returns path and bytes. |
| `browser_pdf_merge` | Merge up to 50 existing PDFs into a new PDF and write it to the allowed output root; returns path, bytes, pages, source count. |
| `browser_pdf_bookmarks` | Add/replace the PDF outline (nested title/page/children entries, 1-based pages, max 1000 entries) and write the updated file. |
| `browser_pdf_split` | Split an existing PDF by page ranges (`1-3,5` or `all`) into output PDFs in a directory; returns directory, files, pages. |
| `browser_pdf_attachments` | Embed file attachments into an existing PDF and write the updated file; returns path, bytes, pages, attachment count. |
| `browser_downloads_cancel` | Cancel an active download by id; completed downloads cannot be cancelled. |
| `browser_downloads_show` | Show a download in the operating system file manager. |
| `browser_downloads_clear` | Clear all download history (destructive; requires `all: true`). |

Destructive tools accept `dry_run: true`: `browser_tabs_close`, `browser_tabs_close_many`, `browser_windows_close`, `browser_cookies_clear`, `browser_downloads_clear`, `browser_history_delete`, `browser_bookmarks_remove`, `browser_clear_permissions`, `browser_clear_requests`, `browser_launch` (stop), `browser_record` (delete), `browser_schedule` (cancel/delete/purge), and `browser_storage` (clear/set/delete, cache evict, SW update/unregister/skip_waiting) return a plan with action, target, and effects without calling the browser, extension, or storage. Unsupported combinations (read-only storage actions, record start) return an error instead of silently executing. The audit log records the plan and the dry-run flag.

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
| `browser_audit_log` | Read, export, stream, rotate, or verify the append-only audit hash-chain: status, recent entries (newest first), JSONL, integrity, and file permissions. Entries store redacted/bounded params and result previews; secrets are replaced, and page content can still appear in a bounded preview and is sensitive. Rotate archives the current file and continues the chain. This tool is not audited itself. |

## Tool count

107 tools: 4 setup/pairing, 17 tabs, 6 reading, 21 page actions, 6 network/console/evidence, 8 automation, 13 browser-level controls, 27 windows/bookmarks/history/PDF/downloads, 1 saved tab groups, 4 launch/extension/REA and audit.
