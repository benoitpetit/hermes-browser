# Installation

Hermes Browser has two supported paths: install the plugin in Hermes (recommended for normal use) or run it from a source checkout (when you want the CLI scripts directly).

## Requirements

- Google Chrome 116 or newer (Chromium-based browsers with the same extension APIs may work, but Chrome is the tested target). Set `CHROME_PATH` if the Chrome/Chromium executable is not auto-detected by the launcher scripts.
- Node.js 20 or newer for the MCP server and setup/capture scripts.
- Hermes Agent with MCP support, or another MCP client that can speak the plugin's MCP server.
- A local Chrome/Chromium profile where the extension can be loaded.

The repository ships `server/standalone.cjs`, so the MCP server can start without `npm install` in a normal checkout/installed plugin.

## Option A: install the Hermes plugin

```bash
hermes plugins install benoitpetit/hermes-browser --enable
```

Open a new Hermes session so the MCP server and tools are discovered. If MCP support is missing, install it with `hermes pm install --extra mcp`.

The plugin starts its local bridge on `127.0.0.1:8766` and serves the browser tools to Hermes. After installation or an update:

```bash
hermes plugins update hermes-browser
```

Then open a new Hermes session and run the one-command setup from the installed plugin (no npm install required):

```bash
node ~/.hermes/plugins/hermes-browser/scripts/setup-launch.mjs
```

If `hermes-browser-setup` is on your path, that bin runs the same interactive wizard. It checks Chrome/Chromium, asks before installing the bundled extension, copies the extension folder path and pairing token, opens Extension options, and waits for the extension to connect. After an update, reload the unpacked extension in `chrome://extensions` and rerun the wizard or `setup-launch.mjs`.

A Hermes plugin installation does **not** provide npm scripts such as `npm run setup`. In Hermes, use the plugin's MCP tools:

- `browser_setup` — read-only bridge/extension/token status and next steps. It never returns the token.
- `browser_pair` — creates/returns the local pairing token for pasting into Extension options. It is approval-gated and returns a secret.
- `browser_rotate_token` — destructive token rotation; it does not return the token. Restart Hermes/MCP, then call `browser_pair`.

For non-interactive setup checks from the command line inside Hermes or a shell, use the plugin's Node script directly (no npm install):

```bash
node /path/to/hermes-browser/scripts/setup-bridge.mjs --help
```

Find the installed plugin directory with `hermes plugins show hermes-browser` or:

```bash
find ~/.hermes/plugins -maxdepth 3 -name setup-bridge.mjs
```

The script locates its own plugin root and `extension/` directory, so it can be run from any current directory. If the plugin was installed with npm/global tools and the `hermes-browser-setup` bin is available, that bin launches the interactive wizard described above; otherwise use `node ~/.hermes/plugins/hermes-browser/scripts/setup-launch.mjs` (for guided setup) or the direct script.

## Option B: source checkout

```bash
git clone https://github.com/benoitpetit/hermes-browser.git
cd hermes-browser
```

Load the extension:

1. Open `chrome://extensions` and enable **Developer mode**.
2. Choose **Load unpacked** and select the `extension/` directory.
3. Enable **Allow access to all sites**. Enable **Allow access to file URLs** only if you need to control local files.
4. Pin **Hermes Browser** if you use the toolbar.

From a source checkout, the npm commands are:

```bash
npm ci
npm run setup
```

`npm run setup` is the same non-interactive setup command as the direct script; for the guided wizard in a checkout run `node scripts/setup-launch.mjs`. These npm scripts are available in a checkout because the npm scripts are installed there. For a normal user install through Hermes, prefer the MCP tools or the direct Node script; do not assume npm scripts exist after a plugin install.

Other checkout scripts: `npm run pair` (store/validate the token; add `-- --show-token` to display it), `npm run launch:chrome` (alias for `scripts/launch-chrome.mjs`), `npm run capture-rea` / `capture-rea-run` / `capture-rea-report`, `npm test`, `npm run check`, `npm run check:capabilities`, `npm run check:bundle`, `npm run validate:manifest`, `npm run test:live`, `npm run test:live:headless`, and `npm run check:full`. See [Contributing](../CONTRIBUTING.md) for development and live-test details.

The extension ID is pinned to `fljmlgmegdhccacggimenpjgpghifmoh`. When you change unpacked extension files, use **Reload** on its `chrome://extensions` card. After an update, restart/redeploy the plugin or MCP client.

## Headless / non-visual use

The plugin normally controls an existing Chrome instance and can also launch an isolated headless Chrome with `browser_launch`. For a manual launch, start Chrome with the extension and a paired profile/bridge, for example:

```bash
CHROME_PATH=/path/to/chromium node scripts/launch-chrome.mjs --headless --extension=/path/to/hermes-browser/extension
```

Or start Chrome directly:

```bash
google-chrome --headless=new --load-extension=/path/to/hermes-browser/extension
```

Then use the same MCP tools. `node scripts/capture-real-site.mjs --headless --url <url> --out <dir>` captures a real site headlessly. Do not use `--no-sandbox`; if a leftover Chrome process was started with it, kill that process and relaunch normally. Headless window focus may be a no-op; verify actions with readbacks.

## Verify the installation

In Hermes, ask the agent to run `browser_setup` (read-only) and then `browser_status`/`browser_tabs`. `browser_setup` reports whether the extension is registered in a browser profile, whether the bridge sees it connected, and what to do next. It never returns the token.

From a checkout or an installed plugin, the CLI check is:

```bash
node /path/to/hermes-browser/scripts/setup-bridge.mjs --check
```

Add `--json` for machine-readable output. Add `--show-token` only when you deliberately need to display the pairing token; it is a secret. See [Setup and pairing](setup-and-pairing.md) for token recovery, rotation, and re-pairing.