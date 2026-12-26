# Troubleshooting

Start with the current state: `browser_setup` with its default read-only `action:"status"` and `browser_status`/`browser_tabs` in Hermes, or `node /path/to/hermes-browser/scripts/setup-bridge.mjs --check` from a shell. Use `--json` for machine-readable output. Do not paste tokens into logs/tickets.

## Quick diagnosis
| Symptom | Likely cause | Check/fix |
|---|---|---|
| Bridge offline / connection refused | MCP/bridge not running, or port mismatch | Start Hermes/the hermes-browser MCP server; confirm the extension **Local bridge port**, `HERMES_BROWSER_PORT`, and the bridge all use the same loopback port (default 8766). Do not kill an unrelated process that owns 8766. |
| Extension not detected | Not installed/enabled, wrong profile/path/ID, or profile scan misses portable/snap/flatpak | Open `chrome://extensions`, load the plugin `extension/` with **Load unpacked**, allow all sites (and file URLs only if needed), reload, and confirm the pinned ID. Check portable/snap/flatpak profiles manually. |
| Connected but no tabs | Target is a privileged page, or the bridge/extension is not seeing a tab | Use a normal website tab; run `browser_tabs`; select/attach with `browser_select_tab`; input actions activate the tab and report `activated: true`. |
| MCP tools missing | Old session, plugin not enabled, platform toolsets not configured, or update not applied | Open a new Hermes session, check the plugin is enabled, verify `hermes tools list` exposes `mcp__hermes_browser__*`, and use a default session or `-t hermes-browser` as appropriate. Update/redeploy the plugin. |
| Tool fails after restart | Extension reconnect delay (~30 s, Chrome alarm minimum) or stale bridge/extension pair | Poll `browser_status`; reload the unpacked extension; ensure the bridge is healthy; re-pair if the token changed. |
| State is degraded or mutations report recovery required | Corrupt/undecryptable jobs, recordings, watchers, or artifact registry; old consumers remain latched | Preserve evidence and make an independent backup. Inspect `browser_status.state/consumers`; use confirmed `browser_setup action:"recover_state"` only when data loss is accepted, retain the 0600 `*.corrupt-*` backup, then restart Hermes/MCP. Do not delete a lock or state file to force startup. |
| PDF/download fails | Output directory/permissions, no attached tab, missing downloads/debugger capabilities, or an active/completed download | Use a writable `output_dir` and an attached tab; `browser_downloads_cancel` only affects active downloads; `browser_downloads_clear` is destructive and requires `all: true`; verify afterward. |
| Headless focus/no visible effect | Headless window focus may be a no-op, or Chrome exited | Verify with readbacks; keep the launcher process alive; use `browser_launch`/the launcher CLI with a profile and its ephemeral authenticated pipe broker; do not use `--no-sandbox`. |
| Update/extension out of date | Installed plugin copy, source checkout, or extension ID/port/token mismatch | Update the plugin, open a new session, reload the unpacked extension, and re-run setup/status. Keep the installed copy separate from the source repo. |
| Setup command not found | Hermes plugin install has no npm scripts | Use `browser_setup`/`browser_pair`/`browser_rotate_token` in Hermes, run the direct script by path, or `npm run setup` in a checkout. Find the plugin with `hermes plugins show hermes-browser` or `find ~/.hermes/plugins -maxdepth 3 -name setup-bridge.mjs`. |
| Token missing/invalid/not private | Token file missing, malformed, or permissions too open | See the token table below; rotate, restart Hermes/MCP, and re-pair. `HERMES_BROWSER_TOKEN` overrides the file and blocks rotation until unset. |
| Live E2E/stale bridge | An orphaned normal bridge can confuse manual checks; the isolated live suite does not need a fixed port | The live suite binds port `0` and discovers the server's actual loopback endpoint, with a 30-minute watchdog (exit 3). The normal bridge still uses 8766. For manual normal-bridge diagnosis check `ss -ltnp | grep ':8766'` and stop only a known hermes-browser standalone, never an unrelated service. |

## Bridge/port
- The bridge uses **127.0.0.1:8766** by default. A WebSocket `404` on `8766` means another HTTP service answered there; confirm the extension **Local bridge port**, the extension CSP, and `HERMES_BROWSER_PORT` all use the same loopback port (default 8766). Do not kill an unrelated process that owns 8766.
- If the extension shows an offline badge (`!`), start Hermes or the hermes-browser MCP server. After an MCP server restart, the extension may take up to ~30 s (Chrome alarm minimum) to reconnect; poll before declaring failure. The options page shows bridge state and a Reconnect button.
- If the MCP server cannot bind 8766 (EADDRINUSE), another server/process owns it. Identify the owner before stopping it; a second standalone server can conflict with Hermes' server.
- After changing extension files, reload the unpacked extension in `chrome://extensions`. An old server/extension pair can cause confusing errors.

## Extension not detected / not connected
- Open `chrome://extensions`, use the extension's advanced/loading controls, choose **Load unpacked** from the plugin/repo `extension/` folder, grant it access to all sites (and file URLs only if needed), and reload it.
- Confirm the extension ID is the pinned `fljmlgmegdhccacggimenpjgpghifmoh`. A different unpacked path/ID will not match the bridge allowlist. Set `HERMES_BROWSER_EXTENSION_ID` consistently if you intentionally use another ID.
- The extension may be registered but not connected: enable/reload it, confirm the bridge is listening, and re-pair if needed. Standard profile scans may not cover portable/snap/flatpak installs; check those manually.
- Chrome's first debugger attachment may show a native warning; that is Chrome's permission boundary, not a Hermes failure.

## No tabs / actions fail
- Check `browser_tabs`; if the target is a privileged page, it will not be controllable. Use a normal website tab.
- Ensure the extension is enabled/paired and the bridge sees it connected. Select/attach the tab with `browser_select_tab`; input actions activate it and report `activated: true`.
- Refs expire after DOM changes; take a fresh `browser_snapshot` and reuse frame-scoped refs. Do not blind-retry a generic click; check the exact tool error/state.
- File uploads require Chrome and the MCP server on the same machine; `file://` requires the file-url grant.

## Sensitive fields / permissions
- Password/one-time-code/financial fields are blocked by default. Enable **Allow the agent to fill sensitive fields** in the extension options for the profile only when needed. This does not bypass the MCP approval policy.
- Browser-level permission/network/emulation/cookie/tracing tools require a browser started by `browser_launch` and its launcher-owned ephemeral authenticated pipe broker. Without that broker they return a clear CDP-unavailable error. Fixed DevTools ports and native unauthenticated CDP endpoints are rejected. `browser_cookies_clear` requires `all: true`, `origin`, or `domain` and the applicable `confirm:true`.
- If the launcher or headless checks cannot find Chrome, set `CHROME_PATH` to the Chrome stable executable used on Ubuntu/macOS CI; other Chrome/Chromium versions are unproven. For REA, install the exact locked production dependencies with the reviewed installer (or `npm ci` in a source checkout). `REA_DEPENDENCIES_MISSING` means the installation is core-only/invalid; `REA_NODE_UNSUPPORTED` means the external REA Node.js range `^22.23.4 || ^24.22.1 || >=26.12.1` is not met. Do not work around either with runtime `npx` or `REA_CLI`, which are not used.

## Tools missing / setup command not found
- Open a new Hermes session after installing/updating the plugin; check the MCP client/approval settings.
- A Hermes plugin installation does not provide npm scripts. In Hermes, use `browser_setup`/`browser_pair`/`browser_rotate_token`. From a shell, use the direct Node script (no npm required) or `npm run setup` in a source checkout. For guided setup, run `hermes-browser-setup` if that bin is on your path, or `node ~/.hermes/plugins/hermes-browser/scripts/setup-launch.mjs`.
- Find the installed plugin script with `hermes plugins show hermes-browser` or `find ~/.hermes/plugins -maxdepth 3 -name setup-bridge.mjs`; run `node /path/to/scripts/setup-bridge.mjs --help`.
- If the plugin or setup looks out of date, update/redeploy the plugin and reload the extension.

## Token missing/invalid/not private
See [Setup and pairing](setup-and-pairing.md) for the full table. Quick summary:

- Missing token: run setup or `browser_pair`; it creates a private token.
- Invalid token / non-private store: `browser_rotate_token` (Hermes) or `node scripts/setup-bridge.mjs --rotate-token --show-token` (CLI), restart Hermes/MCP, then `browser_pair`/re-pair. Rotation refuses if `HERMES_BROWSER_TOKEN` is set; unset it or use `HERMES_BROWSER_TOKEN_FILE`. Rotation normalizes the token directory to `0700` and replaces the file with `0600` when possible; if the path is a symlink/directory or permissions cannot change, fix that first.
- The running MCP server loads the token at startup; restart it after rotation/env changes, then pair with the new token. The old pairing stops working once the new token is active.
- If the token leaked, rotate immediately, restart, re-pair, and review other exposed secrets.

## PDF/downloads
- `browser_pdf` writes a local file; check `output_dir`/permissions and read the returned path/bytes. It uses the attached tab and `Page.printToPDF`; a privileged/non-attached tab will fail.
- `browser_downloads_cancel` only affects active downloads; completed downloads cannot be cancelled. `browser_downloads_clear` is destructive and requires `all: true`; verify with `browser_downloads` afterward. `browser_downloads_show` opens the OS file manager, so it is not a reliable headless assertion; the live E2E avoids that call and verifies listing/cancel/clear instead.

## Headless
Use `browser_launch` (`action: "start"`, `"status"`, `"stop"`) to control an isolated headless Chrome, or start Chrome manually with `--headless=new --load-extension=<extension>` and a paired profile/bridge (the launcher CLI is `node scripts/launch-chrome.mjs --headless --profile <dir>`). Fixed DevTools ports are rejected; the launcher uses native `remote-debugging-pipe` with a proof-first authenticated broker endpoint instead. Window focus may be a no-op; verify with readbacks. Do not use `--no-sandbox`; if a leftover Chrome process was started with it, kill that process and relaunch normally. `capture-real-site --headless` is optional for a real-site capture.

## Updates/reloads
After a plugin update: `hermes plugins update hermes-browser`, open a new Hermes session, reload the unpacked extension, and re-run setup/status. The installed plugin copy is separate from the source repo. Keep the extension ID/bridge port/token configuration consistent across profiles.

## Live E2E / stale bridge
The isolated live suite binds `127.0.0.1` port `0` and reads the actual endpoint from the spawned server, so a stale fixed-port test bridge does not block it. Site/WebSocket fixtures also retain their own ephemeral loopback listeners, and the global watchdog exits with code 3 after 30 minutes. The normal bridge still uses 8766. If a standalone server is orphaned after a Hermes session, it can hold 8766 and confuse manual port/pairing checks; check `ss -ltnp | grep ':8766'` and stop only the known hermes-browser standalone, not an unrelated service.

The Checks workflow also retains the Linux setuid `chrome-sandbox` helper beside the resolved Chrome/Chromium binary and requires active sandbox proof from behavioral evidence; argument absence alone is insufficient. It never forces `--disable-namespace-sandbox`. A missing helper or missing/failed active sandbox proof fails the run (see [Contributing](../CONTRIBUTING.md)).
