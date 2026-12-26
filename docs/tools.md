# MCP tools

Hermes Browser exposes **107 MCP tools**. This file is the complete tool reference; [Usage](usage.md) explains behavior, limits, and recommended workflows, and the main [README](../README.md) is the product overview.

The machine-readable JSON Schema (draft 2020-12) for all tools is [schemas/tools.schema.json](schemas/tools.schema.json), contract `hermes-browser-tools/3`. Regenerate it with `npm run export:schemas`; `npm run check:schemas` (part of `npm test`) fails on drift. V3 covers the ratified authenticated-CDP, explicit-attach, pinned-REA, URL/cookie, local destructive-confirmation, and watcher-output changes; see [Migration to v3](migration-v3.md). Rollout is deferred until at least one minor release containing the deprecation notice has been published and the migration window has elapsed. Earlier v2 exceptions remain separate in [Migration to v2](migration-v2.md).

Descriptions are summaries. Parameter schemas, defaults, and return shapes live in the tool definitions/types. Tool names are stable; aliases such as `browser_type` (for `browser_fill`) and `browser_requests` (recent network metadata) are noted in their rows.

Destructive or state-changing tools say so in their descriptions. Every write not explicitly excepted by the [SEC-13 local operation matrix](sec13-operation-matrix.md) requires `confirm:true` and supports `dry_run`, including applicable direct, nested, restored, recording, and scheduled paths. This local enforcement does not prove external Hermes client approval semantics; the MCP client approval policy still applies.

## Setup and pairing

| Tool | Purpose |
|---|---|
| `browser_status` | Check bridge connectivity, attached tabs, encrypted state health, and scheduler/recorder/watcher/artifact-registry recovery status; use `browser_tabs` to list all open tabs. Artifact health exposes aggregate counts and safe status codes, never artifact paths. |
| `browser_setup` | Default `action:"status"` checks bridge/extension/token state read-only. `action:"recover_state"` with `collection:"jobs"`, `"recordings"`, `"watchers"`, or `"artifacts"` and `confirm:true` destructively clears corrupted state, preserves a private backup, and requires restart. `action:"prune_artifact_registry"` with `confirm:true` prunes only empty registry records whose files were already confirmed removed/absent; it never evicts live provenance and remains latched if surviving records still exceed capacity. Never returns the token, local token path, or artifact paths. |
| `browser_rotate_token` | Rotate the local pairing token file with `confirm:true` (destructive). The running server keeps its existing handshake identity until restart; restart Hermes/MCP before using the new token. `browser_pair` reads the current token file. Does not return the token. |
| `browser_pair` | With `confirm:true`, generate/return the local pairing token so Hermes can guide the user to paste it into Extension options. Supports side-effect-free `dry_run`. Treat the token as a secret; never share it. |

## Tabs

| Tool | Purpose |
|---|---|
| `browser_tabs` | List open controllable tabs and the selected default. |
| `browser_select_tab` | With `confirm:true`, explicitly select and attach a tab without changing the visible tab. This is the only attach-on-demand flow; other operations on unattached tabs fail with `TAB_ATTACH_REQUIRED`. |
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
| `browser_tabs_restore` | Activate up to 100 discarded tabs with `confirm:true`; restored tabs remain unattached until a fresh confirmed `browser_select_tab`. |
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
| `browser_upload` | Set confirmed local files on a file input. Requires `confirm:true` and regular non-symlink files under `HERMES_BROWSER_INPUT_ROOT`; max 20 files, 50 MiB/file, 200 MiB/batch. Local paths are not recorded or returned. |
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
| `browser_schedule` | Schedule confirmed one-shot or recurring workflows. Creation and `resume` require `confirm:true`; `dry_run` returns `normalized_steps`. Persisted jobs restore as `paused` and never fire at startup until fresh reapproval; `approved_at`/`approved_by` record approval. |

## Browser-level controls

| Tool | Purpose |
|---|---|
| `browser_set_permission` | Grant/deny/prompt a browser permission for an explicit origin through the ephemeral authenticated broker of a browser started by `browser_launch`; fixed native DevTools ports are rejected. |
| `browser_clear_permissions` | Reset all permissions, or reset one permission to prompt, for an origin. |
| `browser_emulate` | Override viewport/device metrics, touch, UA/platform/accept-language, locale, timezone, geolocation, script execution, idle state and feature warnings; `preset` expands `iphone_13`, `pixel_7`, `ipad_mini` or `desktop_1080p` before explicit overrides. |
| `browser_clear_emulation` | Clear viewport/device/touch overrides for a tab. |
| `browser_network_conditions` | Emulate offline, latency, and download/upload throughput for a tab. |
| `browser_clear_network_conditions` | Clear offline/latency/throughput emulation for a tab. |
| `browser_trace` | Start, stop, or report a bounded per-tab CPU profile or CDP tracing event summary (50,000 events, 64 MiB, 45 s stop, 15 min TTL). The extension `browser.trace` method is a deprecated alias; MCP `browser_trace` is canonical. |
| `browser_performance` | Measure Long Tasks, Resource Timing, memory, optional CPU profile/trace, and additive `core_web_vitals`. Legacy `vitals.lcp/cls/inp` are deprecated estimates retained with their original meanings; use `core_web_vitals` instead. |
| `browser_network_intercept` | Manage per-tab interception for HTTP (CDP Fetch) and WebSocket/WebTransport (in-page wrapping): mock, block, redirect, continue, or modify frames; read redacted events. WS mock supports scripted messages; WS handshake headers cannot be set by page-script wrapping. |
| `browser_storage` | Inspect or edit storage: quota, caches, service workers, clear, or keys/get/set/delete for local/session storage and IndexedDB. `service_workers` supports `sw_action` list/update/unregister with `scope_url` via the page Registration API, and `skip_waiting` by posting SKIP_WAITING to the waiting worker; `caches` lists/evicts via the page CacheStorage API with `cache_name` or `all: true`. KV set/delete require `confirm: true`; sensitive values are redacted by default (`redact:false` returns them). Quota/clear require the launcher-owned authenticated CDP broker; KV, caches, and service-worker controls work via the attached extension/page and enforce origin/attach policy. |
| `browser_cookies_list` | List cookies for the tab, optionally filtered by domain/path/name; values are redacted by default (`redact:false` returns them as secrets). |
| `browser_cookies_set` | Set one cookie for the attached tab origin or an explicitly confirmed cross-origin target. Every set requires `confirm:true` and supports `dry_run`. |
| `browser_cookies_clear` | Clear cookies for the attached origin/domain, a confirmed cross-origin scope, or the profile (`all: true`). Every clear requires `confirm:true` and supports `dry_run`. |

`browser_performance` reduces CLS with 1 s/5 s session windows and recent-input exclusion, selects the final LCP candidate (including null-element and cross-origin `renderTime:0` candidates), and groups INP by `interactionId` with a p98 nearest-rank reduction. `lcp_final` applies only to LCP first-hide finalization; CLS and INP retain lifetime activity after re-show. These values cover buffered history plus the live measurement wait, not a complete page-lifetime/CrUX dataset. `duration_ms` does not bound buffered history.

The existing 100,000-character page-result cap is enforced with explicit `result_truncated` omission counts. Summary `long_tasks` and `resources` values are collected counts; JSON returns arrays that may be shortened to fit the cap, and each JSON omission count equals the collected count minus the returned array length. If bounded omissions still cannot fit an internal `maxResultChars`, the call fails explicitly with `PERFORMANCE_RESULT_TOO_LARGE` instead of returning a silent partial result; that internal option is not exposed by the public schema. The generated page script has a regression assertion against the existing 20,000-character `browser_evaluate` schema limit, without introducing a second divergent extension threshold.

### Interception HTTP and WebSocket/WebTransport

`browser_network_intercept` supports HTTP through CDP `Fetch` and WebSocket/WebTransport through an in-page wrapper injected with CDP. HTTP rules keep `mock`/`block`/`redirect`/`continue` with status, headers, body, and `redirect_url`. WS/WebTransport rules add `protocol` (`websocket`, `webtransport`, `both`, or `auto`), `messages` for mocked frames, `close_after_ms`, and `modify` (`data` rewrites outgoing/incoming text frames, `drop_incoming` drops inbound frames). `events` returns the recent per-tab log (capped at 500); it is redacted by default, and `redact:false` exposes raw data as a secret. WS handshake headers are not modifiable by page-script wrapping; use HTTP rules for header work. `clear` or removing all WS rules uninstalls the injector and its binding.

## Windows, bookmarks, history, PDF, downloads

| Tool | Purpose |
|---|---|
| `browser_downloads` | Read download metadata without local file contents. |
| `browser_downloads_wait` | Waits for a download to reach a terminal state by polling metadata; optional byte/state/SHA-256 verification (hash computed locally, no path or content exposed); metadata only. |
| `browser_downloads_pause` | Request pausing an in-progress download with `confirm:true`; returns observed paused/state metadata (errors are reported, not thrown) and supports `dry_run`. |
| `browser_downloads_resume` | Resume a paused download with `confirm:true`; returns observed paused/state metadata (errors are reported, not thrown) and supports `dry_run`. |
| `browser_windows_list` | List Chrome windows with focus, incognito, state, and geometry. |
| `browser_windows_open` | Open a new Chrome window with optional URL, size, position, incognito, or state. |
| `browser_windows_focus` | Focus an existing Chrome window. |
| `browser_windows_close` | Close a window and its tabs (destructive). |
| `browser_windows_set_bounds` | Move/resize a window and set its state at runtime (normal/minimized/maximized/fullscreen). |
| `browser_bookmarks_list` | List bookmarks or the flattened bookmark tree, optionally filtered by query; URLs are redacted by default (`redact:false` returns exact URLs). |
| `browser_bookmarks_create` | Create an HTTP(S) bookmark or folder, optionally under a parent folder; requires `confirm:true` and supports `dry_run`. |
| `browser_bookmarks_remove` | Remove a bookmark or folder with `confirm:true`; `recursive` removes a folder and children (destructive) and supports `dry_run`. |
| `browser_history_list` | List browsing history, optionally filtered by text/time range and bounded by `max_results`; URLs are redacted by default (`redact:false` returns exact URLs). |
| `browser_sessions` | List recently closed tabs/windows read-only, or restore the tab/window identified by `session_id` with `confirm:true`; restored tabs remain unattached until a fresh confirmed `browser_select_tab`. URLs are redacted in list. |
| `browser_history_delete` | Delete visits for one URL or a time range with `confirm:true` (destructive; supports `dry_run`). |
| `browser_bookmarks_export` | Export up to 10,000 bookmark entries/8 MiB to JSON inside allowed output roots with `confirm:true`; URLs redacted by default (`redact:false` exports exact URLs), optional `query` filter and side-effect-free `dry_run`. |
| `browser_bookmarks_import` | Import HTTP(S) bookmarks from JSON inside allowed roots with `confirm:true` (bounded by `max_items`; `dry_run` plan with redacted URLs, no execution). |
| `browser_history_export` | Export history to JSON inside allowed output roots with `confirm:true`; URLs redacted by default (`redact:false` exact), optional `query`/`max_results`, and `dry_run`. |
| `browser_history_import` | Import HTTP(S) history from JSON inside allowed output roots with `confirm:true` (bounded by `max_items`; `dry_run` plan with redacted URLs, no execution). |
| `browser_pdf` | Render an attached tab to a local PDF inside allowed output roots; enforces the 100 MiB output limit and 0600 file mode. |
| `browser_pdf_merge` | Merge 1–50 confirmed local PDFs under `HERMES_BROWSER_INPUT_ROOT`; requires `confirm:true`, 50 MiB/input, 500 merged pages, and 100 MiB output. |
| `browser_pdf_bookmarks` | Add/replace a nested outline (max 1000 entries) in a confirmed local PDF; requires `confirm:true`, 50 MiB/500-page input, and 100 MiB output. |
| `browser_pdf_split` | Split a confirmed local PDF by page ranges; requires `confirm:true`, 50 MiB/500-page input, and 100 MiB aggregate output. |
| `browser_pdf_attachments` | Embed 1–100 confirmed local attachments; requires `confirm:true`, 50 MiB/input, 500 pages, 100 MiB aggregate attachments, and 100 MiB output. |
| `browser_downloads_cancel` | Cancel an active download by id with `confirm:true`; completed downloads cannot be cancelled. Supports `dry_run`. |
| `browser_downloads_show` | Show a download in the operating system file manager with `confirm:true`; supports `dry_run`. This is the documented OS-GUI live-E2E exception. |
| `browser_downloads_clear` | Clear all download history with `confirm:true` (destructive; requires `all: true`) and supports `dry_run`. |

Destructive tools accept `dry_run: true`: `browser_tabs_close`, `browser_tabs_close_many`, `browser_windows_close`, `browser_cookies_clear`, `browser_downloads_clear`, `browser_history_delete`, `browser_bookmarks_remove`, `browser_clear_permissions`, `browser_clear_requests`, `browser_launch` (stop), `browser_record` (delete), `browser_schedule` (create/resume/cancel/delete/purge; creation plans include `normalized_steps`), and `browser_storage` (clear/set/delete, cache evict, SW update/unregister/skip_waiting) return a plan with action, target, and effects without calling the browser, extension, or storage. Unsupported combinations (read-only storage actions, record start) return an error instead of silently executing. The audit log records the plan and the dry-run flag.

## Saved tab groups

| Tool | Purpose |
|---|---|
| `browser_tab_groups` | Save, list, restore, delete, update, or reorder named Chrome tab groups (title/color/URLs) in extension storage. List is read-only; every write requires `confirm:true` and supports `dry_run`. Restoring opens tabs in a new group without lending attach approval. |

## Launch, extension, and REA

| Tool | Purpose |
|---|---|
| `browser_launch` | Start, report, or stop an isolated MCP-managed Chrome instance (headless by default, optional extension pairing, no `--no-sandbox`). Status is read-only; start/stop require `confirm:true` and support `dry_run`. Chrome uses a native pipe and ephemeral authenticated loopback broker; fixed debug ports are rejected. |
| `browser_extension` | Report extension identity/version read-only; `open_page`/`reload` update actions require `confirm:true`. |
| `browser_rea` | Build/plan/run/report the REA handoff for a local capture directory (`index`, `plan`, `run`, `report`). Every action requires `confirm:true` and supports `dry_run`; execution uses only local pinned `rea-agents@7.2.0` offline, with structured `REA_NODE_UNSUPPORTED`/`REA_DEPENDENCIES_MISSING` errors. |
| `browser_audit_log` | Read, export, stream, rotate, or verify the append-only audit hash-chain: status, recent entries (newest first), JSONL, integrity, and file permissions. Verification covers hashes, sequence continuity/order, archive continuity, and the `audit-head.json` prefix/head anchor; startup and writes fail closed on mismatch. Entries store redacted/bounded params and result previews, but page content can still be sensitive. The unkeyed chain detects accidental corruption and casual tampering, not a determined writer able to recompute JSONL and anchor. Rotate archives the current file and continues the chain. This tool is not audited itself. |

## Tool count

107 tools: 4 setup/pairing, 17 tabs, 6 reading, 21 page actions, 6 network/console/evidence, 8 automation, 13 browser-level controls, 27 windows/bookmarks/history/PDF/downloads, 1 saved tab groups, 4 launch/extension/REA and audit.
