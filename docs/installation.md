# Installation

Hermes Browser has two supported paths: install the Hermes plugin (recommended for normal use) or run it from a source checkout (when you want the CLI scripts directly). Both load the same unpacked extension and use the same local bridge/pairing model.

## Requirements
- Google Chrome 116+ (Chromium-based browsers with the same extension APIs may work; Chrome is the tested target). Set `CHROME_PATH` if the executable is not auto-detected.
- Node.js 20+ for the MCP server and setup/capture scripts.
- Hermes Agent with MCP support, or another MCP client that can speak the plugin's MCP server.
- A local Chrome/Chromium profile where the extension can be loaded.

The repository ships `server/standalone.cjs`, so the MCP server can start without `npm install` in a normal checkout or installed plugin.

## Option A: install the Hermes plugin
```bash
hermes plugins install --force --enable benoitpetit/hermes-browser
```

This self-hosted plugin triggers a caution from Hermes' security scan; `--force` is required for it. Review the scan output.

Open a new Hermes session so the MCP server and tools are discovered. If MCP support is missing, install it with `hermes pm install --extra mcp`.

### Native Hermes application (CLI and Desktop)

Hermes Browser is a portable Agent Plugins v1 MCP plugin, not a Desktop UI plugin. `plugin.json` declares the `com.nousresearch.hermes` integration, while `mcp.json` launches the same bundled server for Hermes' native MCP client. Tool names use the Hermes namespace `mcp__hermes_browser__` (for example `mcp__hermes_browser__browser_status`).

Install and enable the plugin in the Hermes profile used by the active gateway. If the Desktop app connects to a remote gateway, install the plugin on that gateway host and in its active profile; installing it in the local CLI profile does not add tools to the remote agent. After installation or an update, start a new Hermes session to rediscover MCP tools.

To diagnose missing tools, run `hermes plugins show hermes-browser` and `hermes mcp list` on the same host and in the same profile as the active gateway. A native `mcp_servers.hermes-browser` entry with the same name takes precedence over the portable plugin entry: verify that it points to the up-to-date installed `server/standalone.cjs` and uses the same local port as the extension.

The plugin starts its local bridge on `127.0.0.1:8766` by default and serves the browser tools to Hermes. Set `HERMES_BROWSER_PORT` and the extension's **Local bridge port** together to use another loopback port.

Run the one-command setup from the installed plugin (no npm install required):
```bash
node ~/.hermes/plugins/hermes-browser/scripts/setup-launch.mjs
```
If `hermes-browser-setup` is on PATH, that bin runs the same interactive wizard. It checks Chrome/Chromium, asks before installing the bundled extension, copies the extension folder path and pairing token, opens Extension options, and waits for the connection. The manual Chrome steps are **Load unpacked** (select `extension/`) and **Save pairing** with the copied token.

Find the plugin directory with `hermes plugins show hermes-browser` or:
```bash
find ~/.hermes/plugins -maxdepth 3 -name setup-bridge.mjs
```
The script self-locates its plugin root and `extension/` directory, so it works from any current directory. A Hermes plugin install does not provide npm scripts such as `npm run setup`; in Hermes use `browser_setup` (read-only, never returns the token), `browser_pair` (returns the token; treat it as a one-time secret), and `browser_rotate_token` (destructive, no token, restart/re-pair). For non-interactive checks, run the script by path with `--check`, `--json`, or `--help`.

After an update:
```bash
hermes plugins update hermes-browser
```
Open a new session, reload the unpacked extension in `chrome://extensions`, and re-run setup/status.

### Releases and versioned updates
Latest release: [GitHub Releases](https://github.com/benoitpetit/hermes-browser/releases/latest). From a checkout, the installer installs/updates the plugin, skills, and extension with checksum verification:

```bash
node scripts/install-release.mjs --apply
```

For a specific version, pass `--version <version>`; for pinned commits and rollback, see [Releases](releases.md).

Without `--apply` it only prints the plan. It fetches `release.json`/assets/checksums (preferring authenticated `gh` for this private repo), verifies SHA-256, installs the plugin pinned to the release commit, re-pins the skills tap, extracts the extension zip, and verifies the installed names. Use `--release-dir <dir>` for a downloaded release, or `--skip-plugin`/`--skip-skills`/`--skip-extension` to limit steps.

Pinned manual equivalents:
```bash
# commit/release.json ref:
hermes plugins install --ref <commit> --force --enable benoitpetit/hermes-browser
hermes skills tap remove benoitpetit/hermes-browser || true
hermes skills tap remove benoitpetit/hermes-browser@<previous-commit> || true
hermes skills tap add benoitpetit/hermes-browser@<commit>
hermes skills install benoitpetit/hermes-browser/hermes-browser --yes
hermes skills install benoitpetit/hermes-browser/hermes-browser-setup --yes
```
Download the extension zip, verify it, unzip, and load the new folder; remove/reload the old unpacked copy if Chrome complains about the pinned extension ID. Rollback uses the previous release/commit and has no automatic downgrade. See [Releases and versioned installs](releases.md) for the full procedure, asset list, troubleshooting, and maintainer release steps.

## Option B: source checkout
```bash
git clone https://github.com/benoitpetit/hermes-browser.git
cd hermes-browser
```
Load the extension:
1. Open `chrome://extensions` and enable **Developer mode**.
2. Choose **Load unpacked** and select the `extension/` directory.
3. Enable **Allow access to all sites**; enable **Allow access to file URLs** only if needed.
4. Pin **Hermes Browser** if you use the toolbar.

The extension ID is pinned to `fljmlgmegdhccacggimenpjgpghifmoh`; reload it after changes.

From a checkout, npm scripts are available:
```bash
npm ci
npm run setup
```
`npm run setup` is the same non-interactive setup logic as the direct script; for the guided wizard run `node scripts/setup-launch.mjs`. Other development commands are in [Contributing](../CONTRIBUTING.md); the user-facing setup/pairing flow is in [Setup and pairing](setup-and-pairing.md).

## Headless / non-visual use
The plugin normally controls an existing Chrome instance and can launch an isolated headless Chrome with `browser_launch`. For a manual launch:
```bash
CHROME_PATH=/path/to/chromium node scripts/launch-chrome.mjs --headless --extension=/path/to/hermes-browser/extension
```
Or start Chrome directly:
```bash
google-chrome --headless=new --load-extension=/path/to/hermes-browser/extension
```
Then use the same MCP tools. `node scripts/capture-real-site.mjs --headless --url <url> --out <dir>` captures a real site headlessly. Do not use `--no-sandbox`; if a leftover Chrome process was started with it, kill it and relaunch normally. Headless window focus may be a no-op; verify actions with readbacks.

## Verify the installation
In Hermes, ask the agent to run `browser_setup` (read-only) and then `browser_status`/`browser_tabs`. `browser_setup` reports whether the extension is registered in a browser profile, whether the bridge sees it connected, and what to do next; it never returns the token.

From a checkout or installed plugin:
```bash
node /path/to/hermes-browser/scripts/setup-bridge.mjs --check
```
Add `--json` for machine-readable output. Add `--show-token` only when you deliberately need to display the pairing token; it is a secret. See [Setup and pairing](setup-and-pairing.md) for token recovery, rotation, and re-pairing.

## Next
- [Setup and pairing](setup-and-pairing.md) — token lifecycle, recovery, re-pairing.
- [Usage](usage.md) — everyday control and workflows.
- [MCP tools](tools.md) — full tool reference.
