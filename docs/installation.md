# Installation

Hermes Browser has two supported paths: install the Hermes plugin (recommended for normal use) or run it from a source checkout (when you want the CLI scripts directly). Both load the same unpacked extension and use the same local bridge/pairing model.

## Requirements
- Chrome stable on Ubuntu/macOS is the CI target. The manifest floor is 116; it is not evidence of support. Historical live evidence is limited to Chromium 159.0.8154.112. Other Chrome/Chromium versions and OS combinations are unproven. Set `CHROME_PATH` if the executable is not auto-detected.
- Node.js 20+ for the MCP server and setup/capture scripts. External REA run/report additionally requires Node.js `^22.23.4 || ^24.22.1 || >=26.12.1` and the exact locked `rea-agents@7.2.0` production dependency.
- Hermes Agent with MCP support, or another MCP client that can speak the plugin's MCP server.
- A local browser profile on an explicitly validated combination; extension loading on other browsers, versions, and OS combinations is unproven.

The repository ships `server/standalone.cjs`, so the MCP server can start without `npm install` in a normal checkout or installed plugin.

## Option A: install the Hermes plugin

Replace `<owner>/<repo>` with the authorized repository. The repository is private; use appropriate GitHub/Hermes authentication and authenticated `gh` for release assets.

```bash
hermes plugins install --enable <owner>/<repo>
```

This self-hosted plugin can trigger a Hermes Plugin Guard caution. Review the scan output and do not bypass it with a caller-supplied `--force` or `--yolo`. From a reviewed checkout, `node scripts/install-official.mjs --apply` is the gated path: it blocks unreviewed scanner identities and can add `--force` only for the exact reviewed stable findings.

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
If `hermes-browser-setup` is on PATH, that bin runs the same interactive wizard. It checks Chrome/Chromium, asks before installing the bundled extension, copies the extension folder path, opens Extension options, and waits for the connection. The token is not displayed or copied by default: clipboard copy requires explicit approval, and `--show-token` is a separate explicit reveal. The manual Chrome steps are **Load unpacked** (select `extension/`), paste an explicitly revealed token, and **Save pairing**. Clear the clipboard after pairing if you approved a copy.

Find the plugin directory with `hermes plugins show hermes-browser` or:
```bash
find ~/.hermes/plugins -maxdepth 3 -name setup-bridge.mjs
```
The script self-locates its plugin root and `extension/` directory, so it works from any current directory. A Hermes plugin install does not provide npm scripts such as `npm run setup`; in Hermes use `browser_setup` (read-only `action:"status"` by default; confirmed state recovery is destructive; never returns the token or local token path), `browser_pair` (returns the token; treat it as a one-time secret), and `browser_rotate_token` (destructive, no token, restart/re-pair). For non-interactive checks, run the script by path with `--check`, `--json`, or `--help`.

After an update:
```bash
hermes plugins update hermes-browser
```
Open a new session, reload the unpacked extension in `chrome://extensions`, and re-run setup/status.

### Releases and versioned updates
Latest release: [GitHub Releases](https://github.com/<owner>/<repo>/releases/latest). From a checkout, the installer installs/updates the plugin, skills, and extension with checksum verification:

```bash
node scripts/install-release.mjs --apply
```

For a specific version, pass `--version <version>`; for pinned commits and rollback, see [Releases](releases.md).

Without `--apply` it only prints the plan and never executes the plugin, extension, or npm installation steps; a remote dry-run still downloads the assets required for checksum verification. It fetches `release.json`/assets/checksums (preferring authenticated `gh` when access requires it), verifies SHA-256, and installs the plugin pinned to the release commit. With `--apply`, after plugin/root/lock validation it runs `npm ci --omit=dev --ignore-scripts --no-audit --no-fund` with an argv array and `shell:false` in the validated plugin root, then re-pins the skills tap, validates/extracts the extension zip, and verifies the installed names. Use `--release-dir <dir>` for a downloaded release, or `--skip-plugin`/`--skip-skills`/`--skip-extension` to limit steps. `--skip-dependencies` deliberately selects a core-only install; external REA actions then fail before execution with structured `REA_DEPENDENCIES_MISSING` until the reviewed installer is rerun without that flag.

Pinned manual equivalents:
```bash
# commit/release.json ref:
hermes plugins install --ref <commit> --enable <owner>/<repo>
hermes skills tap remove <owner>/<repo> || true
hermes skills tap remove <owner>/<repo>@<previous-commit> || true
hermes skills tap add <owner>/<repo>@<commit>
hermes skills install <owner>/<repo>/hermes-browser --yes
hermes skills install <owner>/<repo>/hermes-browser-setup --yes
```
These commands remain subject to Plugin Guard review; do not add an ungated `--force` or `--yolo`. Download the release assets, verify them with the Node checksum verifier, extract the extension with the reviewed in-memory installer, and load the new folder; remove/reload the old unpacked copy if Chrome complains about the pinned extension ID. Rollback uses the previous release/commit and has no automatic downgrade. See [Releases and versioned installs](releases.md) for the full procedure, asset list, troubleshooting, and maintainer release steps.

## Option B: source checkout
```bash
git clone https://github.com/<owner>/<repo>.git
cd <repo>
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
In Hermes, ask the agent to run `browser_setup` with its default read-only `action:"status"` and then `browser_status`/`browser_tabs`. `browser_setup` reports whether the extension is registered in a browser profile, whether the bridge sees it connected, and what to do next; it never returns the token or local token path. Confirmed `action:"recover_state"` is a separate destructive recovery flow that requires restart.

From a checkout or installed plugin:
```bash
node /path/to/hermes-browser/scripts/setup-bridge.mjs --check
```
Add `--json` for machine-readable output. Add `--show-token` only when you deliberately need to display the pairing token; it is a secret. See [Setup and pairing](setup-and-pairing.md) for token recovery, rotation, and re-pairing.

## Next
- [Setup and pairing](setup-and-pairing.md) — token lifecycle, recovery, re-pairing.
- [Usage](usage.md) — everyday control and workflows.
- [MCP tools](tools.md) — full tool reference.
