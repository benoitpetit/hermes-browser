---
name: hermes-browser-setup
description: Set up and pair the Hermes Browser Chrome extension; use the interactive wizard, MCP tools, or direct script.
---

# Hermes Browser setup and pairing

Use this workflow when installing, pairing, or verifying the local Chrome extension behind the Hermes Browser MCP plugin, or when recovering/rotating the pairing token.

## Default runtime and approval

This setup enables `hermes-browser` in the CLI platform toolsets (`platform_toolsets.cli`), so a default Hermes session exposes `mcp__hermes_browser__*` without needing `-t hermes-browser`. Verify with `hermes tools list` and a default chat. Historical plugin/changelog statements about schema-valid `full` trust and no-per-call approval are not proof of current external Hermes client enforcement, which remains unverified. The MCP client's configured approval policy and local `confirm:true` gates still apply. Terminal/shell approvals remain. The bridge is owned by the Hermes host gateway and runs in background; do not start a second standalone/bridge on 8766. If the bridge/extension is unavailable, check `browser_status`/`browser_tabs`, then the gateway/extension pairing; do not launch a competing bridge or fall back to Chromium/Puppeteer. See the `hermes-browser` skill's "Bridge unavailable and approvals" flow.

Before a live check, ensure no orphaned `standalone.cjs` is holding 8766; the isolated live suite binds port `0` and discovers its actual endpoint, so a stale fixed test port does not block it. Check `ss -ltnp | grep ':8766'` and stop only the known hermes-browser process.

## Hermes commands (preferred after plugin install)

A Hermes plugin installation does not provide npm scripts such as `npm run setup`. Use the MCP tools:

1. `mcp__hermes_browser__browser_setup` — read-only. Checks the bridge, extension registration, token configuration, and returns next steps plus the token path/recovery guidance. It never returns the token.
2. If a token is missing or the extension is not connected, call `mcp__hermes_browser__browser_pair` with `confirm:true` — it creates/returns the local token so the user can paste it into **Extension options → Details → Extension options → Save pairing**. It returns a secret; treat it as a one-time pairing secret. If the approval layer prompts, approve it; do not disable approvals globally.
3. If the token is invalid/malformed or the token store is not private, call `mcp__hermes_browser__browser_rotate_token` — destructive; it rotates the token without returning it. Tell the user to restart Hermes/MCP, then call `mcp__hermes_browser__browser_pair` and re-pair.
4. Verify with `mcp__hermes_browser__browser_setup`/`mcp__hermes_browser__browser_status` and `mcp__hermes_browser__browser_tabs`.

The setup skill is available as `hermes-browser-setup`. When the `hermes-browser-setup` bin is available, it runs an interactive wizard: detect Chrome/Chromium (offering installation only after confirmation), ask before installing the bundled extension, check/load the extension, create or reuse the token, copy the extension folder path, open Extension options, and wait for the connection. It copies the pairing token to the clipboard only after explicit approval; `--show-token` is a separate explicit reveal. Use `--no-install`/`--no-open` to restrict it; it requires a TTY. If the bin is not exposed after a plugin install, run `node ~/.hermes/plugins/hermes-browser/scripts/setup-launch.mjs`, use the MCP tools, or use the direct script. The agent should still not print a token unless the user needs it for the paste, and must not put it in logs/shared messages/commits.

## CLI fallback (no npm after plugin install)

The interactive `hermes-browser-setup` bin (or `node scripts/setup-launch.mjs`) is the guided setup path; `scripts/setup-bridge.mjs` remains the non-interactive/JSON/automation path. The setup script is self-locating and can run from any current directory without `npm install`:

```bash
node /path/to/hermes-browser/scripts/setup-bridge.mjs --check
node /path/to/hermes-browser/scripts/setup-bridge.mjs
node /path/to/hermes-browser/scripts/setup-bridge.mjs --show-token
node /path/to/hermes-browser/scripts/setup-bridge.mjs --rotate-token --show-token
```

Find the plugin directory with `hermes plugins show hermes-browser` or:

```bash
find ~/.hermes/plugins -maxdepth 3 -name setup-bridge.mjs
```

In a source checkout, `npm run setup` / `npm run pair` are available because npm scripts are installed. After a Hermes plugin install, do not assume they exist. If the package was npm-linked/global and the `hermes-browser-setup` bin is available, that bin is the interactive wizard described above; the direct script remains for flags/JSON.

Flags: `--show-token` (explicit secret display), `--rotate-token` (replace/invalidate the old token; restart and re-pair), `--check` (read-only; exits 1 when not ready), `--json` (machine-readable; token only with `--show-token`), `--port`, `--extension-id`, `--help`.

## Token lifecycle and recovery

Default token file: `~/.hermes/hermes-browser/bridge-token` (`0600` in a `0700` directory). Overrides: `HERMES_BROWSER_TOKEN`, `HERMES_BROWSER_TOKEN_FILE`, `HERMES_BROWSER_PORT`, `HERMES_BROWSER_EXTENSION_ID`.

- Missing token: setup/`mcp__hermes_browser__browser_pair` creates a private token; pair the extension.
- Invalid/malformed token: rotate, restart Hermes/MCP, then `mcp__hermes_browser__browser_pair`/re-pair.
- Non-private token file/directory: rotation replaces the file with `0600` and normalizes the directory to `0700` when possible. If the path is a symlink/directory or permissions cannot change, fix it and rotate again.
- `HERMES_BROWSER_TOKEN` set: rotation refuses because the environment overrides the file. Unset it or use a token file; restart the MCP server.
- Token leaked: rotate immediately, restart, re-pair, and review other exposed secrets.
- After rotation/env changes, restart the MCP server/Hermes: the bridge loads the token at startup. The old pairing stops working with the new token; paste the new token and save.

The setup script cannot restart the server for you. `mcp__hermes_browser__browser_rotate_token` also does not return the token; call `mcp__hermes_browser__browser_pair` afterward.

## Verify and re-pair

1. Ensure Hermes/MCP is running and the bridge listens on `127.0.0.1:8766`.
2. Ensure the extension is enabled and has site access; the pinned ID is `fljmlgmegdhccacggimenpjgpghifmoh`.
3. Get the current token with `mcp__hermes_browser__browser_pair` (Hermes) or `setup --show-token` (CLI).
4. Open the extension options and paste the 64-character token; select **Save pairing**.
5. Confirm reconnection with `mcp__hermes_browser__browser_setup`/`mcp__hermes_browser__browser_status`/`mcp__hermes_browser__browser_tabs`.

If the extension is loaded from a different path and Chrome assigned a different ID, the allowlist will not match. Reload the correct `extension/` folder or set `HERMES_BROWSER_EXTENSION_ID` consistently.

## Default target and reuse

For normal control, use the user's existing default Chrome/profile with the pinned extension enabled/paired; do not launch a neutral/temp profile or a new window per task. Preflight `browser_status`/`browser_tabs`/`browser_windows_list`: if a controllable user browser is already running, use it; if the bridge is disconnected but that browser has the extension, reconnect/pair/reload it there. If no browser with the extension is running, start the user's default Chrome/profile once. Reuse one browser/window and one collapsed workspace tab group per control session; open control tabs in the background and keep them there by default (do not select/activate/focus them). Action tools default to `foreground:false` and run in the background; use `foreground:true` only for explicit foreground control. If a tool reports activated:true or the active tab changes, restore the user's tab/window immediately and report; ask if the action cannot work without activation. The bridge is loopback-only and authenticated by pairing token/extension ID/protocol; `/healthz` CORS is limited to the extension origin. CORS is not authorization and must not be used to expose the bridge. Group only agent/control tabs, and close only agent-owned tabs/groups at the end (never close a window containing user tabs). `browser_launch`/temp profiles are only for explicit isolated tests, labeled temporary.

## Build/test/packaging checks

After changing `server/` or `src/`, run `npm test`: it checks bundle freshness before and after the build, rebuilds the standalone/worker bundles, and runs bundle, capability, coverage, tool-docs, Markdown-link, schema, and unit-test gates, including setup/token rotation tests. `npm run build` alone only rebuilds artifacts. After changing README/extension options/install text or the plugin, run `npm run check` (listed syntax, version-sync, Markdown-link, bundle, and capability checks), `npm run validate:manifest`, and `hermes plugins validate . --json`; keep the security scan safe. For the full release gate, `npm run verify` runs bundle freshness, `npm run check`, manifest validation, `npm audit --audit-level=high`, `npm test`, and blocking headless live E2E, stopping at the first failure. If the scanner flags a `jailbreak_dev_mode` pattern for a “Developer mode → Load unpacked” instruction, rephrase it accurately (for example, “via chrome://extensions, choose Load unpacked”) and revalidate.

Rebuild/redeploy the plugin or restart the MCP client before claiming a server change is live; the installed plugin copy is separate from the repo. For live proof after a server/extension change, use the `browser-extension-live-verification` skill.