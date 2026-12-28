# Usage

This page covers everyday browser control. The complete 107-tool reference is [MCP tools](tools.md); use those tool names when calling Hermes directly.

## Configuration and environment
- `CHROME_PATH` overrides the Chrome/Chromium executable used by `browser_launch`, the launcher CLI, real-site capture, and live tests; otherwise it is auto-detected.
- Browser-level CDP for permissions, emulation, cookies, tracing, and related tools is available through Chrome started by `browser_launch`: the launcher owns a native `remote-debugging-pipe` and an ephemeral loopback authenticating broker with a random per-launch credential. Fixed DevTools ports and native unauthenticated endpoints are not supported; `HERMES_BROWSER_REMOTE_DEBUG_URL` is only a legacy embedding override and is not used by the server-managed launcher.
- `HERMES_BROWSER_PORT`, `HERMES_BROWSER_EXTENSION_ID`, `HERMES_BROWSER_TOKEN`, `HERMES_BROWSER_TOKEN_FILE`, and `HERMES_BROWSER_AUDIT_DIR` are documented in the main [README configuration table](../README.md#configuration). Legacy `REA_CLI` is ignored and stripped.
- `HERMES_BROWSER_INPUT_ROOT` explicitly grants path-delimited roots for confirmed upload/PDF inputs. It is independent from `HERMES_BROWSER_OUTPUT_ROOT`; without an input root, local source files are rejected.

## Default runtime and approval
This setup enables `hermes-browser` in the CLI platform toolsets (`platform_toolsets.cli`), so a default Hermes session exposes `mcp__hermes_browser__*` without needing `-t hermes-browser`. Verify with `hermes tools list` and a default chat. The plugin manifest uses the schema-valid `full` trust value. This does not override the MCP client's configured approval policy or terminal/shell approvals. The bridge is owned by the Hermes host gateway and runs in background on 127.0.0.1:8766; it persists across chat sessions. Do not start a second standalone/bridge on 8766. If the bridge/extension is unavailable, check `browser_status`/`browser_tabs`, then the gateway/extension pairing; do not launch a competing bridge or fall back to Chromium/Puppeteer.

## Choose and control a tab
1. Ask the agent to call `browser_status` (bridge/attached tabs) and `browser_tabs` (all controllable tabs).
2. Match the requested tab by title/URL. If several are plausible, ask the user rather than guessing.
3. Call `browser_select_tab` with `confirm:true` to explicitly select/attach the target without changing the visible tab. This is the only attach-on-demand flow; arbitrary operations on an unattached tab fail with `TAB_ATTACH_REQUIRED`. Use `browser_activate_tab` only when the user wants it shown/focused.
4. Read a fresh `browser_snapshot` before using `ref` values; refs are scoped to the latest snapshot and can expire when the page/DOM changes. For embedded frames, use `browser_frames` and pass `frame_id`.
5. Pass `tab_id` explicitly only when working in another tab; otherwise the selected tab is used.

Actions that send input (`click`, `fill`, `type`, `press`, `scroll`, `hover`, `drag`, `check`) activate the tab when needed and report `activated: true`. Read-only actions can work on a background tab. `browser_fill` verifies the value was retained; `browser_check` uses native clicks and a bounded DOM fallback for checkbox/radio state (radio unchecks are not forced). `browser_fill_form` fills text/select/check controls in order. `browser_snapshot` returns interactive controls in `elements` (each with a `ref`), not `controls`. `browser_tabs_open` waits for the new tab to reach its URL before attaching it and rejects privileged pages. `browser_tabs_close_many` takes 1–100 IDs; `browser_tabs_duplicate` attaches the copy; `browser_tabs_move` supports `window_id`/`index` and `-1` appends.

## Visual overlay and screenshots
When Hermes controls a tab, the extension shows a page-local viewport frame, ambient particles, and a cursor that remains visible while idle; action movement and click effects are transient, and target focus is highlighted for relevant controls. The overlay is `pointer-events: none` and does not change page layout. `browser_screenshot` hides the overlay for the CDP capture and restores it in a `finally` path, including when capture fails, so the returned image does not contain Hermes' visual layer. This guarantee applies to captures routed through Hermes Browser; screenshots produced by OS tools or other browser automation are outside that path and may include the in-page overlay. Pass `include_overlay: true` on `browser_screenshot` to keep the overlay visible in the capture (dev/verification mode); the default hide/restore behavior is unchanged.

For short ordered interactions on one tab, `browser_batch` runs up to 20 actions and stops on failure. `browser_workflow` runs up to 50 steps with per-step retries, optional continue-on-error, and delay; it is a manual one-shot runner and does not run in the background. Use `browser_record` for recording/replay and `browser_schedule` for scheduled jobs.

After an MCP server restart, the extension may take up to ~30 s (minimum Chrome alarms) to reconnect; `browser_status` can temporarily stay `connected: false`. After changing extension files, reload it from `chrome://extensions`. If no MCP server is listening on the configured loopback endpoint (default `127.0.0.1:8766`), the extension shows an offline state and recovers automatically; the Options page shows bridge state and a Reconnect button and updates every 5 s.

## Sensitive fields
Password, one-time-code, and financial-data fields are disabled by default. The user can enable them per Chrome profile in **Extension options → Allow the agent to fill sensitive fields**. This is a browser-side setting; it does not bypass the MCP client's approval policy.

## Browser-level controls
### Permissions, emulation, network conditions, and cookies
- `browser_set_permission` / `browser_clear_permissions` grant/deny/prompt or reset browser permissions for an explicit origin through the launcher-owned authenticated browser-level CDP broker. Start the browser with `browser_launch`; do not open a fixed native DevTools port.
- `browser_emulate` / `browser_clear_emulation` override viewport, device scale, mobile/touch, and screen metrics.
- `browser_network_conditions` / `browser_clear_network_conditions` emulate offline, latency, and download/upload throughput.
- `browser_cookies_list` / `browser_cookies_set` / `browser_cookies_clear` manage cookies; clearing all profile cookies requires `all: true`, or target an explicit `origin`/`domain`.

### Tracing, interception, and storage
- `browser_trace` starts/stops/reports bounded per-tab CPU profiler or CDP tracing summaries via the attached target and launcher-owned authenticated broker.
- `browser_network_intercept` manages bounded per-tab CDP Fetch rules (`mock`, `block`, `redirect`, `continue`, `set`, `remove`, `clear`, `list`/`status`); mock bodies are capped at 200 KB and rules vanish on detach/close.
- `browser_storage` reports origin quota, service-worker targets, and Cache Storage names; clears origin storage only with `confirm: true` (`storage_types` defaults to `all`).

### Recording, scheduling, tab groups, extension, and REA
- `browser_record` starts/stops/inspects/replays/deletes an action recorder for a tab (`start`, `stop`, `status`, `list`, `replay`, `delete`), captures replayable action-tool calls up to 50 steps, and replays them through the bounded workflow runner. Recordings are persisted in the encrypted server state store by default and restored as stopped after restart. They include filled text; treat them as sensitive and delete them when finished.
- `browser_schedule` creates bounded one-shot or recurring workflow jobs (`create`, `list`, `status`, `cancel`, `delete`, `resume`) executed through the workflow runner. Creation and resume require `confirm:true`; use `dry_run` to review `normalized_steps`. Jobs are persisted by default (`persist:false` keeps them in memory), recurring intervals are at least 1 second, and restored jobs stay `paused` until fresh reapproval. Missed or interrupted jobs never fire automatically at startup.
- `browser_tab_groups` saves/lists/restores/deletes named Chrome tab groups in extension storage (up to 50 groups, 100 tabs per group); restored tabs open in a new group.
- `browser_extension` reports the loaded extension identity/version and offers confirmed `open_page` and `reload` actions (`confirm: true` required); reload resets extension state and briefly drops the bridge. No silent Chrome Web Store installation/update is attempted.
- `browser_rea` runs the local REA handoff (`index`, `plan`, `run`, `report`) for a local capture directory. Every action requires `confirm:true` and supports `dry_run`; execution uses only pinned local `rea-agents@7.2.0`, never runtime `npx`, network-fetched code, or `REA_CLI`.

`browser_workflow` steps may set `tab_id` to run across multiple attached tabs. Stale `hermes-*` temporary capture/test directories older than 24 hours are removed when the bridge starts, subject to the ownership/age/activity bounds. Browser-level permission changes require a browser started by `browser_launch`; without its ephemeral authenticated broker the tools return a clear CDP-unavailable error.

## Windows, bookmarks, history, PDF, and downloads
- Windows: `browser_windows_list` / `open` / `focus` / `close` (close is destructive).
- Bookmarks: `browser_bookmarks_list` (query or flattened tree with parent IDs) / `create` (bookmark or folder) / `remove` (`recursive` removes a folder and children; destructive).
- History: `browser_history_list` (text/time range, `maxResults` 1–1000) / `delete` (one URL or a time range; destructive).
- Upload and local PDF inputs: `browser_upload`, `browser_pdf_merge`, `browser_pdf_split`, `browser_pdf_bookmarks`, and `browser_pdf_attachments` require `confirm:true` and regular non-symlink files under `HERMES_BROWSER_INPUT_ROOT`. Limits are 20 upload files, 50 MiB/input, 200 MiB/upload batch, 500 PDF pages, 100 attachments, and 100 MiB PDF output. See [Migration to v2](migration-v2.md).
- PDF: `browser_pdf` renders an attached tab with `Page.printToPDF` and writes a local PDF to `output_dir` (default temp), returning path/bytes. Output is limited to 100 MiB and written 0600; use a sensible output directory.
- Downloads: `browser_downloads` lists metadata; `browser_downloads_cancel` cancels an active download; `browser_downloads_show` reveals it in the OS file manager; `browser_downloads_clear` clears all download history (`all: true`, destructive). Completed downloads cannot be cancelled.

These tools require the `bookmarks`/`history` permissions and, for PDF/downloads, the existing downloads/debugger capabilities. Window closing, recursive bookmark removal, history deletion, download-history clearing, and PDF writes are state/file changes; confirm with the user when the action is destructive or writes sensitive data.

## Headless / non-visual use
The plugin controls an existing Chrome instance and can launch an isolated headless Chrome through `browser_launch` (start/status/stop, temporary profile, optional pairing) or the launcher CLI `node scripts/launch-chrome.mjs --headless --profile <dir> --url <url>` (`--help` lists `--extension`, `--timeout`, `--json`, and `--pair-token-file`; the process stays alive to own Chrome and cleans a temporary profile on SIGINT/SIGTERM; `npm run launch:chrome -- ...` is an alias). `node scripts/capture-real-site.mjs --headless --url <url> --out <dir>` captures a real site headlessly. Headless window focus may be a no-op; verify with readbacks, not just a screenshot. Do not use `--no-sandbox`; if a leftover Chrome process was started with it, kill it and relaunch normally.

Launcher stop is cooperative and bounded. Every collected spawn/final handle generation is cleaned before profile marker removal or recursive temporary-profile deletion; incomplete cleanup returns an honest failure and retains marked state for retry. Repeated SIGINT/SIGTERM shares the same cleanup rather than forcing a second-signal exit. If Chrome or its broker is lost after readiness, the standalone launcher cleans up and exits nonzero with a fixed message instead of remaining idle. A non-cooperative start that never settles and operator intervention for any remaining live process remain explicit residuals; do not interpret a timeout as proof that cleanup completed.

## Watchers and workflows
- `browser_watch_start` takes an attached tab, optional mode (`polling` by default or `events` for bounded CDP events), interval (250–10000 ms), optional duration (0 = until stop), DOM/network/console flags, optional screenshots, optional `output_dir`, and a max event count. Starting/stopping requires `confirm:true` and supports `dry_run`. With `output_dir`, events append to `watch.jsonl` and screenshots to `screenshots/`; without it, events live in the server process. `persist:false` is memory-only and rejects `output_dir` with `EPHEMERAL_OUTPUT_DIR_FORBIDDEN` before inventory or side effects. `browser_watch_stop`/`events`/`status` control/read it. Polling may miss events between polls; events mode is bounded to the selected CDP event set.
- `browser_workflow` runs a bounded one-shot sequence of supported browser tools on one tab, with retries/continue-on-error/delay. Use `browser_record` for recording/replay and `browser_schedule` for one-shot or recurring workflow jobs; `browser_workflow` itself does not run in the background.
- `browser_batch` runs up to 20 ordered page actions on one tab and stops on failure.

## Capture and REA
`browser_capture_case` writes a bounded, redacted evidence bundle (manifest, network metadata/HAR, console, DOM, frames, scripts, screenshots) into a new directory. Bodies and source maps are opt-in; source maps can contain original source and are not redacted. The bundle is point-in-time, not a replayable HAR/full archive; screenshots are unredacted and may contain sensitive data.

Then use the REA scripts:
```bash
node scripts/capture-rea.mjs <capture-dir> --out rea-index.json
node scripts/capture-rea-run.mjs <capture-dir> --out-dir <rea-dir> --run --confirm
node scripts/capture-rea-report.mjs <rea-dir> --out report.json
```
See [Capture and REA](capture-and-rea.md) for artifacts, limits, dry runs, and sensitivity. A real-site capture can be started with `node scripts/capture-real-site.mjs --url <url> --out <dir>` (add `--headless` for non-visual).

## Limits
Capture is point-in-time; watchers support bounded polling or bounded CDP event-stream mode; `browser_workflow` is a manual one-shot runner, while `browser_record` and `browser_schedule` provide recording/replay and scheduled jobs. Web Store installation/auto-update is not automated, but the unpacked/local extension is supported via Load unpacked or the launcher's `--load-extension`, and updates apply with confirmed reload (`confirm:true`) or the `chrome://extensions` Reload button. Action recording records action-tool calls made through this server, not raw DOM events. Recordings, scheduled jobs, and watcher state are encrypted with AES-256-GCM and persisted by default in `~/.hermes/hermes-browser/state` (or `HERMES_BROWSER_STATE_DIR`), with a generated `state.key` or `HERMES_BROWSER_STATE_KEY`; set `persist: false` for a non-persistent schedule or watcher. Interrupted, missed, and scheduled jobs restore as `paused` and require explicit `resume` with fresh `confirm:true`; recordings and watchers are restored as stopped. Saved tab groups live in extension storage, capped at 50 groups/100 tabs each, and store URLs that may be sensitive. Extension open/reload actions require `confirm: true`; no silent Web Store installation/update is attempted. `browser_rea` executes only the exact local `rea-agents@7.2.0` dependency offline; runtime `npx`, network-fetched code, and `REA_CLI` are not used. External run/report requires Node.js `^22.23.4 || ^24.22.1 || >=26.12.1` and installed locked production dependencies; treat capture directories as sensitive. Runtime tracing is per-tab in-memory summaries, not persistent profiling output. Network interception is per-tab in-memory rules, not a persistent proxy. Storage clearing requires explicit `confirm: true` and affects only the named origin/storage types. Chrome internal/privileged pages, `chrome://` pages, the Web Store, and extension pages cannot be controlled. `file://` requires Chrome's **Allow access to file URLs** grant.

## MCP resources and prompts

Besides tools, the server exposes read-only MCP resources:

- `hermes-browser://status` — bridge connection state, extension identity and counters (`browser_status`).
- `hermes-browser://tabs` — open tabs known to the extension (`browser_tabs`).
- `hermes-browser://snapshot` — bounded snapshot of the selected tab (`browser_snapshot`).
- `hermes-browser://tabs/{tab_id}/snapshot` — bounded snapshot of a specific tab id.

Two prompts help clients plan tool use: `browser_investigate_page` (read-only investigation with a URL and goal) and `browser_workflow` (draft a bounded `browser_workflow`, with an optional starting URL). Resources and prompts return the same redacted/default-shaped JSON as the corresponding tools and never expose the bridge token.
