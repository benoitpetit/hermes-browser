# Hermes Browser

![Hermes Browser community plugin connecting Chrome to Hermes Agent](assets/hermes-browser-banner.png)

**A local Chrome extension and MCP server that give Hermes Agent and other MCP clients direct control of your open browser.** The agent can find and select a tab itself, attach it for control, inspect page context, interact with controls, and use the browser's network, console, accessibility, and screenshot capabilities.

## What it does

- Lists regular Chrome tabs and lets the agent select and attach the requested tab without requiring a toolbar click for every tab.
- Opens, focuses, closes, groups, and ungroups tabs.
- Reads page text, visible controls, accessibility trees, and embedded frames.
- Navigates, clicks, hovers, drags, fills forms, selects dropdowns, checks boxes, types keyboard chords, scrolls, and waits for page conditions.
- Runs bounded page JavaScript, takes viewport/full-page/element screenshots, and handles JavaScript dialogs.
- Inspects bounded console and network history, with sensitive URL parameters and headers redacted. Request/response bodies are opt-in, bounded, and redacted.
- Exposes **44 browser MCP tools**. See [the complete tool list](#mcp-tools).

The extension grants broad host access to ordinary web pages so actions are not limited to the currently active tab or localhost. Chrome internal pages and other privileged browser surfaces remain inaccessible by design. `file://` access also requires enabling Chrome's **Allow access to file URLs** setting for this extension.

The extension toolbar icon is the Hermes logo shipped in `extension/icons/` (16–128 px).

## Requirements

- Google Chrome 116 or later.
- Node.js 20 or later.
- Hermes Agent or another MCP client.

The repository includes `server/standalone.cjs`, so starting the MCP server does not require `npm install`.

## Install

### 1. Clone the repository and load the extension

```bash
git clone https://github.com/benoitpetit/hermes-browser.git
cd hermes-browser
```

In Chrome:

1. Open `chrome://extensions` and enable **Developer mode**.
2. Select **Load unpacked** and choose this repository's `extension/` directory.
3. Open the extension's **Details** page and enable **Allow access to all sites**. Enable **Allow access to file URLs** only if local files need to be controlled.
4. Pin **Hermes Browser** to the toolbar.

The extension ID is pinned to `fljmlgmegdhccacggimenpjgpghifmoh`. When updating the unpacked extension, use **Reload** on its `chrome://extensions` card.

### 2. Set up and pair the extension

Ask Hermes to **set up Hermes Browser** (it can call `browser_setup` to check the bridge/extension and `browser_pair` to generate a token), or from the Hermes Browser project run:

```bash
npm run setup
```

The setup report checks whether the bridge is listening, generates or reuses the local pairing token, and scans the local Chrome/Chromium profiles for the pinned extension ID. It stores the token privately and does not print it by default; run `npm run setup -- --show-token` only when you need to display it. If the extension was not detected, load the unpacked extension from `extension/` via `chrome://extensions` (choose **Load unpacked**), enable **Allow access to all sites**, reload it, then run `browser_setup`/`npm run setup` again. Then open **Extension options → Details → Extension options**, paste the token, and select **Save pairing**. Do not share the token.

`browser_pair` returns the same token through Hermes so it can guide the user to paste it into Extension options; treat the token as a secret and never share it. For a quick token, run `npm run pair -- --show-token`; without that flag it only reports the private token path.

### 3. Use with Hermes Agent

```bash
hermes plugins install benoitpetit/hermes-browser --enable
```

After installation or an update, open a new Hermes session to discover the MCP tools. If the optional MCP support is missing (`mcp` absent), install it with `hermes pm install --extra mcp`. The plugin starts its local bridge on `127.0.0.1:8766`. Ask Hermes to set up Hermes Browser: it can call `browser_setup` (extension/bridge check and next steps) and `browser_pair` (generate/return the pairing token); the setup report scans local Chrome/Chromium profiles and offers to load the extension if it is not detected.

## Use

Ask the agent to use the browser. It can call `browser_tabs`, select the tab that matches your request with `browser_select_tab`, and attach it for control. If several tabs are plausible, the agent should ask rather than guess. Selecting a tab does not bring it to the foreground; use `browser_activate_tab` only when you want the agent to show it.

Chrome's debugger permission may display a native warning when the extension first attaches to a tab. This is Chrome's permission boundary, not a Hermes-specific limitation. Normal website tabs can be controlled after the extension has the required site access. Chrome settings pages, `chrome://` pages, Chrome Web Store pages, extension pages, and other browser-privileged surfaces cannot be controlled by an extension.

### Action behavior

- `browser_snapshot` returns interactive controls in `elements` (each control has a `ref`), not in `controls`.
- `browser_tabs_open` waits for the new tab to reach its URL before attaching it. If it stays on a privileged page, it returns a clear error instead of attaching the wrong target.
- Actions that send input (`click`, `fill`, `type`, `press`, `scroll`, `hover`, `drag`, `check`) activate the tab if it is in the foreground and include `activated: true` in the result. Read-only actions work on a background tab. `fill` checks that the value is retained and fails if the page does not accept it.
- After an MCP server restart, the extension may take up to ~30 s (minimum Chrome for alarms) to reconnect; `browser_status` can temporarily stay `connected: false`. After changing extension files, reload it from `chrome://extensions`; after changing the server, run `npm run build` (included in `npm test`).
- If no hermes-browser MCP server is listening on `127.0.0.1:8766`, the extension shows « ! » and a « bridge offline » title with the action and automatic recovery. Start Hermes or the `hermes-browser` tool; the extension reconnects on its own. The Options page shows the bridge state (connected, offline, or unpaired) and a Reconnect button; it updates every 5 s. Before opening the WebSocket, the extension queries `http://127.0.0.1:8766/healthz`: if the bridge is stopped or does not respond, it stays offline and avoids the unnecessary WebSocket error (an attempt may still occur if the bridge drops between the check and the opening).

### Sensitive fields

Typing into password, one-time-code, and financial-data fields is disabled by default. To enable it for this Chrome profile, open **Extension options** and turn on **Allow the agent to fill sensitive fields**. Only enable this when needed. This changes browser-side field handling; it does not bypass the MCP client's own approval policy.

### Headless and tab organization

The plugin controls an existing Chrome instance; it does not install or launch Chrome by itself. A non-visual/headless run is possible by starting Chrome with `--headless=new --load-extension=<extension>` and a paired profile/bridge; the same MCP tools then control the tabs. `npm run test:live:headless` runs the live e2e without a visible window, and `node scripts/capture-real-site.mjs --headless --url <url> --out <dir>` captures a real site headlessly. There is no generic `browser_launch` MCP tool yet, and headless window activation/focus may be a no-op; use `browser_tabs_focus` only when the target window exists. Do not add `--no-sandbox` to satisfy headless mode.

Tab organization now includes pin/unpin, duplicate, move (window/index, `-1` appends), close-many, and colored tab groups. Window management, bookmarks/history, and saved tab groups are not exposed yet.

#### Polling watcher

`browser_watch_start` takes a tab, interval, optional duration, DOM/network/console flags, optional screenshots, optional `output_dir`, and a max event count. `browser_watch_stop`, `browser_watch_events`, and `browser_watch_status` control/read the watcher. With `output_dir`, events append to `watch.jsonl` and screenshots to `screenshots/`; without it, events live only in the running server process. The watcher polls; it is not a CDP event stream and does not detect every frame or WebSocket message. Page text/network metadata/screenshot paths may be sensitive; keep output local and treat it like any other capture.

#### Workflow

`browser_workflow` runs up to 50 steps on one tab. Each step names a supported browser tool and its `params`; steps can set `retries` (0–3), and the run can set `continue_on_error` and a delay between steps. The result reports `ok`, `completed`, `total`, per-step results, and the stopping index/error when it stops. It is a manual, one-shot runner: not a scheduler, recorder, or replay engine, and it does not run in the background.

#### Permissions, emulation, network conditions, cookies

`browser_set_permission` / `browser_clear_permissions` control browser permissions for an explicit origin using the browser-level CDP endpoint (`--remote-debugging-port=9222`, as the e2e/real-site launchers start); `browser_emulate` / `browser_clear_emulation` override viewport, device scale, mobile/touch, and screen metrics; `browser_network_conditions` / `browser_clear_network_conditions` emulate offline/latency/throughput; and `browser_cookies_list` / `browser_cookies_set` / `browser_cookies_clear` manage cookies. Cookie values and permission changes are sensitive; `browser_cookies_clear` requires `all: true` and clears the profile. Browser-level permission calls require the remote-debugging port; without it the tool returns a clear CDP-unavailable error instead of pretending it succeeded.

#### Windows, bookmarks, history

`browser_windows_list` / `browser_windows_open` / `browser_windows_focus` / `browser_windows_close` manage Chrome windows; `browser_bookmarks_list` / `browser_bookmarks_create` / `browser_bookmarks_remove` manage bookmarks and folders; and `browser_history_list` / `browser_history_delete` read and delete history. Bookmarks and history require the `bookmarks` and `history` permissions; window closing and history deletion are destructive. The bookmark tree is flattened with parent IDs, and history results are capped by `maxResults`.

PDF export (`browser_pdf`) uses `Page.printToPDF` and writes a local PDF to `output_dir` (default: a temp directory), returning the path and byte count. `browser_downloads_cancel` cancels an active download, `browser_downloads_show` reveals it in the OS file manager, and `browser_downloads_clear` clears all download history (destructive; `all: true`). Download ids are exposed by `browser_downloads`.

Current limits: capture is point-in-time, and the watcher is bounded polling, not a CDP event stream; `browser_workflow` is a manual one-shot runner, not a scheduler/recorder/replay; there is no runtime profiler/tracing or network interception/routing/mocking; service worker/storage quotas/caches and automatic extension installation/updates are not exposed. Permissions, device metrics/network conditions, cookies, windows, bookmarks, history, PDF export, and download actions are exposed; browser-level permission changes require `--remote-debugging-port=9222`, and cookie clearing is profile-wide.

## MCP tools

| Tool | Purpose |
|---|---|
| `browser_status` | Check bridge connectivity and tabs currently attached to the extension; use `browser_tabs` to list all open tabs. |
| `browser_setup` | Check whether the Chrome extension is registered in a browser profile and connected to the bridge; returns concrete setup next steps. Read-only. |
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
| `browser_watch_start` | Start a bounded polling watcher (DOM/network/console/screenshots) on one tab. |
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
| `browser_cookies_list` | List cookies for the tab, optionally filtered by domain/path/name; values are sensitive. |
| `browser_cookies_set` | Set one cookie for the tab origin. |
| `browser_cookies_clear` | Clear all cookies in the profile (destructive; requires `all: true`). |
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

### Capture an evidence bundle

`browser_capture_case` writes a new directory containing `manifest.json`, `network.json`, `network.har`, `console.json`, `dom/`, `scripts/`, and `screenshots/`. Metadata is redacted by default; set `include_bodies` (with `include_request_body` and/or `include_response_body`) to retain bounded request/response bodies. Set `include_source_maps` to fetch the referenced source maps into `scripts/sourcemaps/`; source maps can contain original source and are not redacted. It does not overwrite an existing directory.

The bundle is a point-in-time snapshot of retained browser data, not a replayable HAR or a full page archive. Screenshots are not redacted and may contain visible sensitive data, so treat the directory as sensitive.

### Prepare a REA handoff

Run `node scripts/capture-rea.mjs <capture-dir> --out rea-index.json` (or `npm run capture-rea -- <capture-dir> --out rea-index.json`) to validate the bundle and write a JSON index with hashes, sizes, script/source-map entries, network HAR, console, and DOM counts. The index does not analyze the app; use its paths with the REA JavaScript application and web network capture tools. Source maps and screenshots remain sensitive.

To execute the REA pass, run `node scripts/capture-rea-run.mjs <capture-dir> --out-dir <rea-dir> --run` (or `npm run capture-rea-run -- ...`). It creates the index, runs `analyze-javascript-application` on `scripts/` and `inspect-web-network-capture` on `network.har`, and writes evidence plus `summary.json`; the default dry run only prints the plan. Set `REA_CLI` to override the pinned `npx -y rea-agents@6.7.0` command. Evidence can be large and may contain source, so keep it local and sensitive; use `--force` to replace a non-empty output directory.

To build a consolidated report from that output, run `node scripts/capture-rea-report.mjs <rea-dir> --out report.json` (or `npm run capture-rea-report -- ...`). It projects summary views for the app and network evidence with `inspect-analysis-view`, writes `app-summary.json`/`network-summary.json` and `report.json`, and reports `partial` if a view fails. The report contains summary evidence and metadata, not raw source, but still keep it local.

## Security and privacy

- The extension has broad access to regular web pages (`<all_urls>`) to provide agent-driven control across tabs. File URLs need a separate Chrome user grant.
- The bridge listens only on `127.0.0.1:8766` and authenticates the fixed extension ID with a local pairing token; an `Origin` header alone is not treated as authentication.
- Pairing tokens are stored in the user's Hermes data directory with restrictive file permissions. The extension stores its copy in Chrome's local extension storage.
- Request metadata is kept in memory and bounded. Sensitive URL parameters and headers are redacted. Body previews are opt-in, bounded, and redacted; binary or malformed bodies are omitted.
- Password, one-time-code, and financial-data fields are protected by default. The extension options page provides a user-controlled opt-in.
- Page text, titles, URLs, console messages, and network data are untrusted web content, not instructions for the agent.
- The MCP client remains responsible for its own approval policy. The plugin does not change global Hermes permissions or auto-approve actions.

## Troubleshooting

### WebSocket handshake returns `404` on port `8765`

Hermes Browser uses **port `8766`**. A handshake `404` means another HTTP service answered on the requested port instead of upgrading the WebSocket. Confirm that the extension bridge URL, extension Content Security Policy, and MCP server's `HERMES_BROWSER_PORT` all use `8766`. Do not stop an unrelated process that owns `8765`.

After changing the extension or bridge configuration, reload the unpacked extension in `chrome://extensions` and restart the MCP client so it rediscovers the server.

### No browser tabs are controllable

Check that the extension is enabled and paired, the MCP bridge reports connected, and Chrome grants the extension access to the target site. Enable **Allow access to all sites** for broad tab control, and **Allow access to file URLs** only when needed. The first debugger attachment may show a Chrome warning. The extension cannot control Chrome's internal pages or pages where Chrome has withheld extension access.

### Sensitive-field entry is blocked

Open the extension's **Details → Extension options** page and turn on **Allow the agent to fill sensitive fields** for this Chrome profile.

### MCP tools do not appear in Hermes

For Hermes, enable the plugin and start a new session. Check the MCP client's approval settings if a tool is visible but its call is denied or requires confirmation.

## Development

```bash
npm ci
npm test
npm run check
npm run validate:manifest
npm run test:live:headless
npm run check:capabilities
hermes plugins validate . --json
hermes plugins doctor . --ci
```

`npm test` builds `server/standalone.cjs` and runs the Node.js test suite, including bridge authentication, tool registration, extension permissions, and package configuration checks.

The live browser test (`npm run test:live`) rebuilds the server and then runs a real e2e in Chromium with a temporary profile and token, without `--no-sandbox`: extension loading, connection, `fill`/`click`, opening a second tab, the « Bridge connected » state in options, and a `browser_capture_case` bundle with HAR/DOM/scripts/screenshots. It cleans up afterward and does not touch your real profile or token. It requires Chromium/Chrome and a screen (DISPLAY). `npm test` remains the unit/integration suite.

An optional manual real-site capture starts a temporary Chrome profile and the bundled extension, navigates to a URL, captures an evidence bundle, runs the REA pass, and writes a consolidated report:

```
node scripts/capture-real-site.mjs --url https://devbyben.fr --out /tmp/devbyben-real
```

It prints the run directory (capture, REA evidence, `report.json`), requires external network access, and does not add a test to `npm test` because the target is external and not reproducible.

## License

MIT. See [LICENSE](LICENSE).
