# Hermes Browser

![Hermes Browser community plugin connecting Chrome to Hermes Agent](assets/hermes-browser-banner.png)

**A local Chrome extension and MCP server that give Hermes Agent and other MCP clients direct control of your open browser.** The agent can find and select a tab itself, attach it for control, inspect page context, interact with controls, and use the browser's network, console, accessibility, and screenshot capabilities.

Hermes Browser exposes **86 MCP tools** for tabs, pages, forms, evidence capture, polling/watch/workflow automation, permissions/emulation/network/cookies, network interception/mocking, runtime tracing, storage quotas/caches, action recording/replay, workflow scheduling, saved tab groups, extension update management, native REA handoff tools, windows/bookmarks/history, PDF export, download actions, and isolated Chrome launch control.

## Documentation

- [Installation](docs/installation.md) — Hermes plugin install vs. source checkout, loading the extension, headless, verification.
- [Setup, pairing, and token recovery](docs/setup-and-pairing.md) — the setup command in a checkout and inside Hermes, token creation/reuse, rotation, recovery, and re-pairing.
- [Usage](docs/usage.md) — tabs/actions, sensitive fields, headless/non-visual use, organization, permissions, PDF/downloads, watcher/workflow, and limits.
- [Capture and REA](docs/capture-and-rea.md) — evidence bundles, the REA index/runner/report, real-site captures, and safety.
- [Security and privacy](docs/security-and-privacy.md) — permissions, token storage, redaction, untrusted content, and approval boundaries.
- [Troubleshooting](docs/troubleshooting.md) — bridge/port issues, extension detection, pairing/token recovery, missing tools, headless, and updates.
- [Contributing](CONTRIBUTING.md) — development setup, tests, live checks, and repository conventions.
- [Security policy](SECURITY.md) — private vulnerability reporting and security scope.
- [Changelog](CHANGELOG.md) — release history.

## What it does

- Lists regular Chrome tabs and lets the agent select and attach the requested tab without requiring a toolbar click for every tab.
- Opens, focuses, closes, moves, pins/unpins, duplicates, groups, and ungroups tabs; supports colored groups and close-many.
- Reads page text, visible controls, accessibility trees, and embedded frames.
- Navigates, clicks, hovers, drags, fills forms, selects dropdowns, checks boxes, types keyboard chords, scrolls, and waits for page conditions.
- Runs bounded page JavaScript, takes viewport/full-page/element screenshots, handles JavaScript dialogs, and uploads local files.
- Inspects bounded console and network history, with sensitive URL parameters and headers redacted. Request/response bodies are opt-in, bounded, and redacted.
- Captures bounded evidence bundles (network/console/DOM/frames/scripts/screenshots) with opt-in bodies/source maps, and indexes/runs/reports them for REA.
- Polls bounded watchers (with an optional bounded CDP event-stream mode) for DOM/network/console/screenshots and runs bounded one-shot workflows; separate tools record/replay action steps and schedule bounded workflow jobs.
- Manages windows, bookmarks/folders, and browsing history; exports local PDFs; and lists/cancels/shows/clears downloads.
- Controls browser permissions, device emulation, network conditions, and cookies through browser-level CDP where supported.

![Browser control: tabs, navigation, interactions, accessibility and screenshots](assets/readme/browser-control.webp)

The extension grants broad host access to ordinary web pages so actions are not limited to the currently active tab or localhost. Chrome internal pages and other privileged browser surfaces cannot be controlled by an extension. `file://` access also requires enabling Chrome's **Allow access to file URLs** setting for this extension.

The extension toolbar icon is the Hermes logo shipped in `extension/icons/` (16–128 px).

## Requirements

- Google Chrome 116 or newer.
- Node.js 20 or newer.
- Hermes Agent with MCP support, or another MCP client.
- A local Chrome/Chromium profile where the extension can be loaded.

The repository includes `server/standalone.cjs`, so starting the MCP server does not require `npm install` in a normal checkout/installed plugin.

## Install

### Option A: install the Hermes plugin (recommended)

```bash
hermes plugins install benoitpetit/hermes-browser --enable
```

Open a new Hermes session so the MCP server/tools are discovered. If MCP support is missing (`mcp` absent), install it with `hermes pm install --extra mcp`. The plugin starts its local bridge on `127.0.0.1:8766` by default; set `HERMES_BROWSER_PORT` for the server and the matching **Local bridge port** in the extension Options page to use another loopback port.

Then run the one-command onboarding (usually `hermes-browser-setup`; from a checkout use `node scripts/setup-launch.mjs`):

```bash
hermes-browser-setup
```

It checks Chrome/Chromium, asks whether to install the bundled extension (opens `chrome://extensions` and copies the extension folder path), creates/reuses the private pairing token, copies the token to the clipboard, opens Extension options, and waits for the extension to connect. The only manual steps are Chrome's own **Load unpacked** folder selection and clicking **Save pairing** with the copied token.

After an update:

```bash
hermes plugins update hermes-browser
```

Reload the unpacked extension in `chrome://extensions`, then set up/pair using the Hermes MCP tools or the direct Node script. **A Hermes plugin installation does not provide npm scripts such as `npm run setup`.** Use `browser_setup`, `browser_pair`, and `browser_rotate_token` in Hermes, or run the plugin's script directly:

```bash
node /path/to/hermes-browser/scripts/setup-bridge.mjs --check
```

Find the installed plugin with `hermes plugins show hermes-browser` or `find ~/.hermes/plugins -maxdepth 3 -name setup-bridge.mjs`. The script self-locates its plugin root and `extension/` directory, so it works from any current directory. If the package was npm-linked/global and the `hermes-browser-setup` bin is available, that bin is the interactive setup wizard: it detects Chrome/Chromium, asks before installing the bundled unpacked extension, copies the extension path/token, opens Extension options, and waits for the extension to connect. In a checkout run `node scripts/setup-launch.mjs`. The direct `setup-bridge.mjs` remains for `--check`, `--json`, `--show-token`, and automation.

### Option B: source checkout

```bash
git clone https://github.com/benoitpetit/hermes-browser.git
cd hermes-browser
```

In Chrome:

1. Open `chrome://extensions` and enable **Developer mode**.
2. Select **Load unpacked** and choose this repository's `extension/` directory.
3. Enable **Allow access to all sites**. Enable **Allow access to file URLs** only if local files need to be controlled.
4. Pin **Hermes Browser** to the toolbar if desired.

The extension ID is pinned to `fljmlgmegdhccacggimenpjgpghifmoh`. When updating the unpacked extension, use **Reload** on its `chrome://extensions` card.

From a source checkout:

```bash
npm ci
npm run setup
```

`npm run setup` runs the same non-interactive setup logic as the direct script; it exists because npm scripts are installed in a checkout. For a guided setup, use the `hermes-browser-setup` bin when available (or `node scripts/setup-launch.mjs` in a checkout). After a normal Hermes plugin install, prefer the MCP tools, the interactive bin, or the direct Node script; do not assume npm scripts exist.

## Setup, pairing, and token recovery

Setup checks the bridge, generates/reuses the local pairing token, and scans standard Chrome/Chromium profiles for the pinned extension ID. The interactive `hermes-browser-setup` wizard automates browser/extension checks, asks before installing the bundled extension, copies the extension folder/token, opens Extension options, and waits for the connection. Chrome's **Load unpacked** folder selection and **Save pairing** click remain manual.

### In Hermes

Ask Hermes to set up Hermes Browser. The agent can use:

- `browser_setup` — read-only bridge/extension/token status and next steps, including the token path and recovery guidance. It never returns the token.
- `browser_pair` — creates/returns the local token for pasting into Extension options. It is approval-gated and returns a secret.
- `browser_rotate_token` — destructive token rotation; it does not return the token. Restart Hermes/MCP, then call `browser_pair` for the new token.

Typical recovery flow: `browser_setup` → if the token is missing/not connected, `browser_pair` and paste → if invalid/non-private, `browser_rotate_token`, restart Hermes/MCP, then `browser_pair` and re-pair → verify with `browser_setup`/`browser_status`. The `hermes-browser-setup` skill encodes this flow. `browser_setup` must never return the token; `browser_pair` is the pairing tool that does.

### CLI (checkout or installed plugin)

From a source checkout:

```bash
npm run setup
# or, no npm required:
node scripts/setup-bridge.mjs
```

From an installed plugin (no npm scripts):

```bash
node /path/to/hermes-browser/scripts/setup-bridge.mjs --check
node /path/to/hermes-browser/scripts/setup-bridge.mjs --show-token
node /path/to/hermes-browser/scripts/setup-bridge.mjs --rotate-token --show-token
```

The interactive `hermes-browser-setup` bin (when available) runs a guided wizard; it requires a terminal and supports `--no-install`/`--no-open`. For automation, JSON, or read-only checks use the direct script flags: `--check` (exits 1 when not ready), `--json` (token included only with `--show-token`), `--show-token` (explicit secret display), `--rotate-token` (replace/invalidate the old token; restart and re-pair), `--port`, `--extension-id`, and `--help`. The script self-locates; run it from any directory. The default token file is `~/.hermes/hermes-browser/bridge-token` (`0600` in a `0700` directory); `HERMES_BROWSER_TOKEN_FILE` and `HERMES_BROWSER_TOKEN` override it. Rotation refuses when `HERMES_BROWSER_TOKEN` is set; unset it or use a token file.

Rotation requires a restart of Hermes/MCP because the bridge loads the token at startup, then re-pairing with the new token. If a token may have leaked, rotate immediately and review other exposed secrets. See [Setup and pairing](docs/setup-and-pairing.md) for the full recovery table and commands.

## Configuration and environment

| Variable | Default | Purpose |
|---|---|---|
| `HERMES_BROWSER_PORT` | `8766` | Loopback bridge port for the MCP server. Match it with **Local bridge port** in Extension options. |
| `HERMES_BROWSER_EXTENSION_ID` | `fljmlgmegdhccacggimenpjgpghifmoh` | Pinned extension ID expected by the bridge/launcher. |
| `HERMES_BROWSER_TOKEN` | unset | Pairing token supplied via the environment; overrides the token file and blocks rotation until unset. |
| `HERMES_BROWSER_TOKEN_FILE` | `~/.hermes/hermes-browser/bridge-token` | Private token file (`0600`) used when `HERMES_BROWSER_TOKEN` is unset. |
| `CHROME_PATH` | auto-detected | Chrome/Chromium executable used by `browser_launch`, `launch-chrome.mjs`, `capture-real-site.mjs`, and live tests. |
| `HERMES_BROWSER_REMOTE_DEBUG_URL` | `http://127.0.0.1:9222` | Browser-level CDP endpoint for permissions, emulation, cookies, tracing, and other CDP-backed tools. |
| `REA_CLI` | `npx -y rea-agents@6.7.0` | Overrides the REA CLI command for `browser_rea run` and the capture-REA scripts. |

The extension Options page stores the pairing token, **Local bridge port** (default `8766`), and the sensitive-field opt-in in Chrome's extension storage for that profile. Never commit or share the token.

## Use

Ask the agent to use the browser. It can call `browser_tabs`, select the tab that matches your request with `browser_select_tab`, and attach it for control. If several tabs are plausible, the agent should ask rather than guess. Selecting a tab does not bring it to the foreground; use `browser_activate_tab` only when you want the agent to show it.

Chrome's debugger permission may display a native warning when the extension first attaches to a tab. This is Chrome's permission boundary, not a Hermes-specific limitation. Normal website tabs can be controlled after the extension has the required site access. Chrome settings pages, `chrome://` pages, Chrome Web Store pages, extension pages, and other browser-privileged surfaces cannot be controlled by an extension. `file://` requires Chrome's **Allow access to file URLs** grant.

### Action behavior

- `browser_snapshot` returns interactive controls in `elements` (each control has a `ref`), not in `controls`.
- `browser_tabs_open` waits for the new tab to reach its URL before attaching it. If it stays on a privileged page, it returns a clear error instead of attaching the wrong target.
- Actions that send input (`click`, `fill`, `type`, `press`, `scroll`, `hover`, `drag`, `check`) activate the tab if it is in the foreground and include `activated: true` in the result. Read-only actions work on a background tab. `fill` checks that the value is retained and fails if the page does not accept it. `check` uses native clicks and a bounded DOM fallback for checkbox/radio state; impossible radio unchecks are not forced.
- After an MCP server restart, the extension may take up to ~30 s (minimum Chrome alarms) to reconnect; `browser_status` can temporarily stay `connected: false`. After changing extension files, reload it from `chrome://extensions`. After an update, restart/redeploy the plugin and reload the extension.
- If no hermes-browser MCP server is listening on the configured loopback endpoint (default `127.0.0.1:8766`), the extension shows `!` and a "bridge offline" title with the action and automatic recovery. Start Hermes or the `hermes-browser` tool; the extension reconnects on its own. The Options page shows the bridge state, the configured port, and a Reconnect button; it updates every 5 s. Before opening the WebSocket, the extension queries `http://127.0.0.1:<port>/healthz`; if the bridge is stopped, it stays offline and avoids the unnecessary WebSocket error (an attempt may still occur if the bridge drops between the check and the opening).

### Sensitive fields

Typing into password, one-time-code, and financial-data fields is disabled by default. To enable it for this Chrome profile, open **Extension options** and turn on **Allow the agent to fill sensitive fields**. Only enable this when needed. This changes browser-side field handling; it does not bypass the MCP client's own approval policy.

### Headless and tab organization

The plugin controls an existing Chrome instance and can also launch an isolated headless Chrome through the `browser_launch` MCP tool (start/status/stop, temporary profile, optional extension pairing, no `--no-sandbox`) or the `node scripts/launch-chrome.mjs --headless --profile <dir> --debug-port 9222 --url <url>` CLI. `node scripts/capture-real-site.mjs --headless --url <url> --out <dir>` captures a real site headlessly. Headless window activation/focus may be a no-op; use `browser_tabs_focus` only when the target window exists. Do not add `--no-sandbox` to satisfy headless mode.

Tab organization includes pin/unpin, duplicate, move (window/index, `-1` appends), close-many, and colored tab groups. Name, save, restore, and delete tab-group layouts with `browser_tab_groups`.

![Inspection and workflows: network and console, bounded polling, one-shot workflows and evidence capture](assets/readme/inspection-workflows.webp)

### Polling watcher

`browser_watch_start` takes a tab, optional mode (`polling` by default or `events` for bounded CDP events from the extension), interval, optional duration, DOM/network/console flags, optional screenshots, optional `output_dir`, and a max event count. `browser_watch_stop`, `browser_watch_events`, and `browser_watch_status` control/read the watcher. With `output_dir`, events append to `watch.jsonl` and screenshots to `screenshots/`; without it, events live only in the running server process. Polling may miss events between intervals; events mode is bounded and covers the selected CDP event set, not every frame or WebSocket message. Page text/network metadata/screenshot paths may be sensitive; keep output local and treat it like any other capture.

### Workflow

`browser_workflow` runs up to 50 steps on one tab. Each step names a supported browser tool and its `params`; steps can set `retries` (0–3), and the run can set `continue_on_error` and a delay between steps. The result reports `ok`, `completed`, `total`, per-step results, and the stopping index/error when it stops. It is a manual, one-shot runner and does not run in the background; use `browser_record` for recording/replay and `browser_schedule` for scheduled jobs.

### Permissions, emulation, network conditions, cookies

`browser_status` exposes the extension identity/version, last heartbeat, disconnect reason, and bridge counters. `browser_workflow` steps may set `tab_id` to run across multiple tabs. Stale `hermes-*` temporary capture/test directories older than 24 hours are removed when the bridge starts. `browser_emulate` / `browser_clear_emulation` override viewport, device scale, mobile/touch, and screen metrics; `browser_network_conditions` / `browser_clear_network_conditions` emulate offline/latency/throughput; `browser_trace` starts/stops/reports bounded per-tab CPU profiler or CDP tracing summaries via the Chrome remote-debugging endpoint (`--remote-debugging-port=9222`); `browser_network_intercept` manages bounded per-tab CDP Fetch rules (`mock`, `block`, `redirect`, `continue`, `set`, `remove`, `clear`, `list`/`status`) with bodies up to 200 KB; `browser_storage` reports origin usage/quota, lists service-worker targets and Cache Storage names, and clears origin storage only with `confirm: true` (`storage_types` defaults to `all`); and `browser_cookies_list` / `browser_cookies_set` / `browser_cookies_clear` manage cookies. `browser_record` starts/stops an in-memory action recorder for a tab (`start`, `stop`, `status`, `list`, `replay`, `delete`), captures replayable action-tool calls up to 50 steps, and replays them through the bounded workflow runner. Recordings include filled text; treat them as sensitive and delete them when finished. `browser_schedule` creates bounded in-memory one-shot or recurring workflow jobs (`create`, `list`, `status`, `cancel`, `delete`) executed through the workflow runner; jobs disappear when the server process restarts, and recurring intervals must be at least 1 second. `browser_tab_groups` saves/lists/restores/deletes named Chrome tab groups in extension storage (up to 50 groups, 100 tabs per group); restored tabs open in a new group. `browser_extension` reports the loaded extension identity/version and offers consent-gated `open_page` and `reload` actions (`consent: true` required); reload resets extension state and briefly drops the bridge, and no silent Chrome Web Store installation/update is attempted. `browser_rea` runs the REA handoff workflow natively (`index`, `plan`, `run`, `report`) for a local capture directory; `run` invokes the REA CLI and may use npx/network, and capture paths may contain sensitive data. Tracing sessions are in-memory and auto-deleted on stop/detach; stop them after use. Interception rules live in extension memory for that tab and vanish on detach/close; always clear them after testing. Cookie values and permission changes are sensitive; `browser_cookies_clear` clears all profile cookies with `all: true`, or cookies for an explicit `origin`/`domain`. Browser-level permission calls require the remote-debugging port (`--remote-debugging-port=9222`); without it the tool returns a clear CDP-unavailable error.

### Windows, bookmarks, history, PDF, downloads

`browser_windows_list` / `browser_windows_open` / `browser_windows_focus` / `browser_windows_close` manage Chrome windows; `browser_bookmarks_list` / `browser_bookmarks_create` / `browser_bookmarks_remove` manage bookmarks and folders; and `browser_history_list` / `browser_history_delete` read and delete history. Bookmarks/history require the `bookmarks`/`history` permissions; window closing and history deletion are destructive. The bookmark tree is flattened with parent IDs, and history results are capped by `maxResults`.

`browser_pdf` uses `Page.printToPDF` and writes a local PDF to `output_dir` (default temp), returning path/bytes. `browser_downloads_cancel` cancels an active download, `browser_downloads_show` reveals it in the OS file manager, and `browser_downloads_clear` clears all download history (destructive; `all: true`). Download ids are exposed by `browser_downloads`.

Limits: capture is point-in-time. Watchers, recordings, scheduled jobs, tab groups, tracing sessions, and interception rules have explicit bounds and stay in memory unless they live in extension storage; scheduled jobs and recordings do not survive a server restart. Web Store installation/auto-update is not automated, but unpacked/local extensions are supported via `chrome://extensions` → Load unpacked or `--load-extension` through `browser_launch`/`launch-chrome.mjs`; apply updates with consent-gated `browser_extension reload` or the `chrome://extensions` Reload button. Recordings can contain filled text; saved tab groups store URLs that may contain sensitive query strings. Browser-level permission changes require `--remote-debugging-port=9222`. Chrome internal/privileged pages cannot be controlled, and `file://` needs Chrome's **Allow access to file URLs** grant.

## MCP tools

| Tool | Purpose |
|---|---|
| `browser_status` | Check bridge connectivity and tabs currently attached to the extension; use `browser_tabs` to list all open tabs. |
| `browser_setup` | Check bridge/extension/token state and return setup next steps plus the token path/recovery guidance. Read-only; never returns the token. |
| `browser_rotate_token` | Rotate the local pairing token (destructive; invalidates the old pairing), then restart Hermes/MCP and call `browser_pair` for the new token. Does not return the token. |
| `browser_pair` | Generate/return the local pairing token so Hermes can guide the user to paste it into Extension options. Treat the token as a secret; never share it. |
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
| `browser_tabs_group` | Group tabs, optionally naming and coloring the group. |
| `browser_tabs_ungroup` | Remove tabs from their groups. |
| `browser_snapshot` | Read bounded page text and interactive controls (`elements` with `ref`s); `frame_id` scopes control references. |
| `browser_navigate` | Navigate to HTTP(S), permitted `file://`, or `about:blank`. |
| `browser_back` | Navigate back. |
| `browser_forward` | Navigate forward. |
| `browser_reload` | Reload, optionally bypassing cache. |
| `browser_stop` | Stop a page load. |
| `browser_frames` | List the main document and embedded frames. |
| `browser_find` | Find literal text and return matching context excerpts. |
| `browser_evaluate` | Run bounded JavaScript in the page. |
| `browser_accessibility_snapshot` | Read a bounded Chrome accessibility tree. |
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
| `browser_screenshot` | Capture viewport, full-page, or element screenshots. |
| `browser_dialog` | Inspect, accept, or dismiss JavaScript dialogs. |
| `browser_requests` | Compatibility alias for recent network metadata. |
| `browser_network_list` | Filter and list captured request metadata. |
| `browser_network_get` | Inspect a request and optionally its redacted body preview. |
| `browser_clear_requests` | Clear in-memory network history for a tab. |
| `browser_console` | Read bounded console messages and uncaught errors. |
| `browser_capture_case` | Capture a bounded, redacted evidence bundle (network/console/DOM/frames/scripts/screenshots) into a new directory; bodies/source maps opt-in. |
| `browser_downloads` | Read download metadata without local file contents. |
| `browser_batch` | Run up to 20 ordered page actions on one tab. |
| `browser_watch_start` | Start a bounded watcher on one tab: polling mode (DOM/network/console/screenshots) or bounded CDP event-stream mode. |
| `browser_watch_stop` | Stop a watcher and return its final summary. |
| `browser_watch_events` | Read recent watcher events, including DOM changes, network metadata, console entries, and screenshot paths. |
| `browser_watch_status` | Read watcher state, counters, elapsed time, and errors. |
| `browser_workflow` | Run a bounded one-shot sequence of supported browser tools on one tab, with per-step retries, optional continue-on-error, and delay. |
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
| `browser_launch` | Start, report, or stop an isolated MCP-managed Chrome instance (headless by default, optional extension pairing, no `--no-sandbox`). |
| `browser_record` | Record replayable action-tool calls on one tab and replay them through `browser_workflow`; recordings are in-memory and may contain filled text. |
| `browser_schedule` | Schedule bounded in-memory one-shot or recurring workflow jobs on one tab; cancel/delete to stop them. |
| `browser_tab_groups` | Save, list, restore, or delete named Chrome tab groups (title/color/URLs) in extension storage. |
| `browser_extension` | Report extension identity/version; consent-gated `open_page`/`reload` update actions. |
| `browser_rea` | Build/plan/run/report the REA handoff for a local capture directory (`index`, `plan`, `run`, `report`). |

## Capture an evidence bundle

`browser_capture_case` writes a new directory containing `manifest.json`, `network.json`, `network.har`, `console.json`, `dom/`, `scripts/`, and `screenshots/`. Metadata is redacted by default; set `include_bodies` (with `include_request_body` and/or `include_response_body`) to retain bounded request/response bodies. Set `include_source_maps` to fetch referenced source maps into `scripts/sourcemaps/`; source maps can contain original source and are not redacted. It does not overwrite an existing directory. A partial bundle records failed sections/warnings in the manifest.

The bundle is a point-in-time snapshot of retained browser data, not a replayable HAR or a full page archive. Screenshots are not redacted and may contain visible sensitive data, so treat the directory as sensitive. See [Capture and REA](docs/capture-and-rea.md) for bounds/options and the REA workflow.

## Prepare a REA handoff

Run `node scripts/capture-rea.mjs <capture-dir> --out rea-index.json` (or `npm run capture-rea -- <capture-dir> --out rea-index.json`) to validate the bundle and write a JSON index with hashes, sizes, script/source-map entries, network HAR, console, and DOM counts. The index does not analyze the app; use its paths with the REA JavaScript application and web network capture tools. Source maps and screenshots remain sensitive.

To execute the REA pass, run `node scripts/capture-rea-run.mjs <capture-dir> --out-dir <rea-dir> --run` (or `npm run capture-rea-run -- ...`). It creates the index, runs `analyze-javascript-application` on `scripts/` and `inspect-web-network-capture` on `network.har`, and writes evidence plus `summary.json`; the default dry run only prints the steps. Set `REA_CLI` to override the pinned `npx -y rea-agents@6.7.0` command. Evidence can be large and may contain source, so keep it local and sensitive; use `--force` to replace a non-empty output directory.

To build a consolidated report from that output, run `node scripts/capture-rea-report.mjs <rea-dir> --out report.json` (or `npm run capture-rea-report -- ...`). It projects summary views for the app and network evidence with `inspect-analysis-view`, writes `app-summary.json`/`network-summary.json` and `report.json`, and reports `partial` if a view fails. The report contains summary evidence and metadata, not raw source, but still keep it local.

An optional real-site capture starts a temporary Chrome profile and the bundled extension, navigates to a URL, captures an evidence bundle, runs the REA pass, and writes a consolidated report:

```bash
node scripts/capture-real-site.mjs --url https://devbyben.fr --out /tmp/devbyben-real
```

It prints the run directory (capture, REA evidence, `report.json`), requires external network access, and is optional. Add `--headless` for a non-visual run.

## Security and privacy

- The extension has broad access to regular web pages (`<all_urls>`) to provide agent-driven control across tabs. File URLs need a separate Chrome user grant.
- The bridge listens only on loopback (`127.0.0.1`, default port 8766, configurable via `HERMES_BROWSER_PORT` and the matching extension port setting) and authenticates the fixed extension ID with a local pairing token; the extension CSP permits only loopback WebSocket/HTTP ports. An `Origin` header alone is not treated as authentication.
- Pairing tokens are stored in the user's Hermes data directory with restrictive permissions (`0600` file, `0700` directory by default). The extension stores its copy in Chrome's local extension storage. `browser_setup` never returns the token; `browser_pair` returns it for the paste; `browser_rotate_token` rotates without returning it. Rotation requires a restart/re-pair. See [Setup and pairing](docs/setup-and-pairing.md) and [Security and privacy](docs/security-and-privacy.md).
- Request metadata is kept in memory and bounded. Sensitive URL parameters and headers are redacted. Body previews are opt-in, bounded, and redacted; binary or malformed bodies are omitted. Captured bodies/source maps can contain secrets/source when explicitly opted in.
- Password, one-time-code, and financial-data fields are protected by default. The extension options page provides a user-controlled opt-in.
- Page text, titles, URLs, console messages, and network data are untrusted web content, not instructions for the agent.
- The MCP client remains responsible for its own approval policy. The plugin does not change global Hermes permissions or auto-approve actions. Runtime profiling, network interception, storage inspection, and unpacked extension reload are exposed through bounded tools; automatic Chrome Web Store installation/updates are not exposed.
- Do not use `--no-sandbox`. If a leftover Chrome process was started with it, kill that process and relaunch normally.

See [Security and privacy](docs/security-and-privacy.md) for the full security model.

## Troubleshooting

Start with `browser_setup`/`browser_status` in Hermes or `node /path/to/hermes-browser/scripts/setup-bridge.mjs --check` in a shell. Common cases: bridge/port 8766, extension not detected/connected, no controllable tabs, missing tools, token missing/invalid/non-private, PDF/downloads, headless, and updates/reloads. See [Troubleshooting](docs/troubleshooting.md) for exact commands and recovery steps. A Hermes plugin installation does not provide npm scripts; use the MCP tools or the direct Node script. Rotation requires restarting Hermes/MCP and re-pairing.

## License

MIT. See [LICENSE](LICENSE).