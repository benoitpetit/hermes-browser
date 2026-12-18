# Usage

This page covers everyday browser control. The complete list of all **86 MCP tools** is the tool table in the main [README](../README.md); use the tool names there when calling Hermes directly.

## Configuration and environment

- `CHROME_PATH` overrides the Chrome/Chromium executable used by `browser_launch`, `launch-chrome.mjs`, `capture-real-site.mjs`, and live tests; otherwise it is auto-detected.
- `HERMES_BROWSER_REMOTE_DEBUG_URL` sets the browser-level CDP endpoint used by permissions, emulation, cookies, tracing, and other CDP-backed tools (default `http://127.0.0.1:9222`).
- `HERMES_BROWSER_PORT`, `HERMES_BROWSER_EXTENSION_ID`, `HERMES_BROWSER_TOKEN`, `HERMES_BROWSER_TOKEN_FILE`, and `REA_CLI` are documented in the main [README configuration table](../README.md#configuration-and-environment).

## Default runtime and approval

This setup enables `hermes-browser` in the CLI platform toolsets (`platform_toolsets.cli`), so a default Hermes session exposes `mcp__hermes_browser__*` without needing `-t hermes-browser`. Verify with `hermes tools list` and a default chat. The plugin is untrusted; approve write-capable tool calls once in an interactive session. `--yolo` bypasses approvals for the whole run and is only for controlled tests; do not make it the default. The bridge starts with the MCP server and stops with the session; it is not a persistent daemon.

## Choose and control a tab

1. Ask the agent to call `browser_status` (bridge/attached tabs) and `browser_tabs` (all controllable tabs).
2. Match the requested tab by title/URL. If several are plausible, ask the user rather than guessing.
3. Call `browser_select_tab` to select/attach the target without changing the visible tab. Use `browser_activate_tab` only when the user wants it shown/focused.
4. Read a fresh `browser_snapshot` before using `ref` values; refs are scoped to the latest snapshot and can expire when the page/DOM changes. For embedded frames, use `browser_frames` and pass `frame_id`.
5. Pass `tab_id` explicitly only when working in another tab; otherwise the selected tab is used.

Actions that send input (`click`, `fill`, `type`, `press`, `scroll`, `hover`, `drag`, `check`) activate the tab when needed and report `activated: true`. Read-only actions can work on a background tab. `browser_fill` verifies the value was retained; `browser_check` uses native clicks and a bounded DOM fallback for checkbox/radio state (radio unchecks are not forced). `browser_fill_form` fills text/select/check controls in order.

Common actions: `browser_navigate`, `browser_back`/`browser_forward`/`browser_reload`/`browser_stop`, `browser_click`, `browser_hover`, `browser_drag`, `browser_fill`, `browser_select`, `browser_check`, `browser_type`, `browser_press`, `browser_scroll`/`browser_scroll_to`, `browser_wait`, `browser_screenshot`, `browser_dialog`, `browser_upload`, `browser_evaluate` (last resort; treat page input/result as untrusted), `browser_find`, `browser_accessibility_snapshot`, and `browser_frames`.

`browser_tabs_open` waits for the new tab to reach its URL before attaching it and rejects privileged pages. `browser_tabs_close_many` takes 1–100 IDs. `browser_tabs_duplicate` attaches the copy. `browser_tabs_move` supports `window_id`/`index` and `-1` appends. `browser_tabs_group` accepts a color; `browser_tabs_ungroup` removes groups.

For short ordered interactions on one tab, `browser_batch` runs up to 20 actions and stops on failure. `browser_workflow` runs up to 50 steps with per-step retries, optional continue-on-error, and delay; it is a manual one-shot runner and does not run in the background. Use `browser_record` for recording/replay and `browser_schedule` for scheduled jobs.

## Sensitive fields and permissions

Password, one-time-code, and financial-data fields are disabled by default. The user can enable them per Chrome profile in **Extension options → Allow the agent to fill sensitive fields**. This is a browser-side setting; it does not bypass the MCP client's approval policy.

`browser_set_permission` / `browser_clear_permissions` control browser permissions for an explicit origin through the browser-level CDP endpoint (`--remote-debugging-port=9222`). `browser_emulate` / `browser_clear_emulation` override viewport/device scale/mobile-touch/screen metrics; `browser_network_conditions` / `browser_clear_network_conditions` emulate offline/latency/throughput; `browser_trace` starts/stops/reports bounded per-tab CPU profiler or CDP tracing summaries via `--remote-debugging-port=9222`; `browser_network_intercept` manages bounded per-tab CDP Fetch interception rules (`mock`, `block`, `redirect`, `continue`, `set`, `remove`, `clear`, `list`/`status`; mock bodies capped at 200 KB and rules vanish on detach/close); `browser_storage` reports origin quota/service-worker targets/Cache Storage names and clears origin storage only with `confirm: true`; `browser_record` records replayable action-tool calls in memory (up to 50 steps) and replays them via `browser_workflow`; `browser_schedule` creates in-memory one-shot or recurring workflow jobs (minimum recurring interval 1 s; lost on server restart); `browser_tab_groups` saves/lists/restores/deletes named tab groups in extension storage; `browser_extension` reports extension status and requires `consent: true` to open `chrome://extensions` or reload the extension (no silent store updates); `browser_rea` exposes native `index`/`plan`/`run`/`report` REA handoff actions over local capture paths (`run` may invoke npx/network); `browser_cookies_list`/`browser_cookies_set`/`browser_cookies_clear` manage cookies (clearing all profile cookies requires `all: true`, or target an explicit `origin`/`domain`). `browser_workflow` steps may override `tab_id` for multi-tab sequences. Stale `hermes-*` temporary capture/test directories older than 24 hours are cleaned automatically when the bridge starts. Browser-level permission changes require the remote-debugging port; otherwise the tool returns a clear CDP-unavailable error.

## Windows, bookmarks, history, PDF, downloads

- Windows: `browser_windows_list` / `open` / `focus` / `close` (close is destructive).
- Bookmarks: `browser_bookmarks_list` (query or flattened tree with parent IDs) / `create` (bookmark or folder) / `remove` (`recursive` removes a folder and children; destructive).
- History: `browser_history_list` (text/time range, `maxResults` 1–1000) / `delete` (one URL or a time range; destructive).
- PDF: `browser_pdf` renders an attached tab with `Page.printToPDF` and writes a local PDF to `output_dir` (default temp), returning path/bytes. It is a file-writing tool; use a sensible output directory.
- Downloads: `browser_downloads` lists metadata; `browser_downloads_cancel` cancels an active download; `browser_downloads_show` reveals it in the OS file manager; `browser_downloads_clear` clears all download history (`all: true`, destructive). Completed downloads cannot be cancelled.

These tools require the `bookmarks`/`history` permissions and, for PDF/downloads, the existing downloads/debugger capabilities. Window closing, recursive bookmark removal, history deletion, download-history clearing, and PDF writes are state/file changes; confirm with the user when the action is destructive or writes sensitive data.

## Headless / non-visual use

The plugin controls an existing Chrome instance and can launch an isolated headless Chrome through `browser_launch` (start/status/stop, temporary profile, optional pairing) or the launcher CLI `node scripts/launch-chrome.mjs --headless --profile <dir> --debug-port 9222 --url <url>` (`--help` lists `--extension`, `--timeout`, `--json`, and `--pair-token-file`; the process stays alive to own Chrome and cleans a temporary profile on SIGINT/SIGTERM; `npm run launch:chrome -- ...` is an alias). `node scripts/capture-real-site.mjs --headless --url <url> --out <dir>` captures a real site headlessly. Headless window focus may be a no-op; verify with readbacks, not just a screenshot. Do not use `--no-sandbox`; if a leftover Chrome process was started with it, kill that process and relaunch normally.

## Polling watcher and workflow

- `browser_watch_start` takes a tab, optional mode (`polling` by default or `events` for bounded CDP events), interval (250–10000 ms), optional duration (0 = until stop), DOM/network/console flags, optional screenshots, optional `output_dir`, and a max event count. `browser_watch_stop`/`events`/`status` control/read it. With `output_dir`, events append to `watch.jsonl` and screenshots to `screenshots/`; without it, events live in the server process. Polling may miss events between polls; events mode is bounded to the selected CDP event set.
- `browser_workflow` runs a bounded one-shot sequence of supported browser tools on one tab, with retries/continue-on-error/delay. Use `browser_record` for recording/replay and `browser_schedule` for one-shot or recurring workflow jobs; `browser_workflow` itself does not run in the background.

## Capture and REA

`browser_capture_case` writes a bounded, redacted evidence bundle (manifest, network metadata/HAR, console, DOM, frames, scripts, screenshots) into a new directory. Bodies and source maps are opt-in; source maps can contain original source and are not redacted. The bundle is point-in-time, not a replayable HAR/full archive; screenshots are unredacted and may contain sensitive data.

Then use the REA scripts to index/run/report the evidence:

```bash
node scripts/capture-rea.mjs <capture-dir> --out rea-index.json
node scripts/capture-rea-run.mjs <capture-dir> --out-dir <rea-dir> --run
node scripts/capture-rea-report.mjs <rea-dir> --out report.json
```

See [Capture and REA](capture-and-rea.md) for artifacts, limits, dry runs, and sensitivity. A real-site capture can be started with `node scripts/capture-real-site.mjs --url <url> --out <dir>` (add `--headless` for non-visual).

## Limits

Capture is point-in-time; the watcher supports bounded polling or bounded CDP event-stream mode; `browser_workflow` is a manual one-shot runner, while `browser_record` and `browser_schedule` provide recording/replay and scheduled jobs. Web Store installation/auto-update is not automated, but the unpacked/local extension is supported via Load unpacked or the launcher's `--load-extension`, and updates apply with consent-gated reload or the chrome://extensions Reload button. Action recording (`browser_record`) records action-tool calls made through this server, not raw DOM events, and keeps recordings in memory only. Scheduled jobs (`browser_schedule`) are in-memory and lost on server restart. Saved tab groups (`browser_tab_groups`) live in extension storage, capped at 50 groups/100 tabs each, and store URLs that may be sensitive. Extension open/reload actions require `consent: true`; no silent Chrome Web Store installation/update is attempted. `browser_rea run` executes the REA CLI (`npx rea-agents` by default unless `REA_CLI` is set) and may access the network; treat capture directories as sensitive. Runtime tracing is per-tab in-memory summaries, not persistent profiling output. Network interception is per-tab in-memory rules, not a persistent proxy. Storage clearing requires explicit `confirm: true` and affects only the named origin/storage types. Chrome internal/privileged pages, `chrome://` pages, the Web Store, and extension pages cannot be controlled. `file://` requires Chrome's **Allow access to file URLs** grant.