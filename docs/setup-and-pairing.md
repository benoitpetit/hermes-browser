# Setup, pairing, and token recovery

Setup checks the local bridge, generates or reuses the pairing token, and scans standard Chrome/Chromium profiles for the pinned Hermes Browser extension. The non-interactive setup command never shares a token unless `--show-token` is passed explicitly; the interactive `hermes-browser-setup` wizard copies the token to the clipboard, displays it once for pasting, and waits for the extension to connect.

There are two ways to run the same setup logic:

- **In Hermes**: the MCP tools `browser_setup`, `browser_pair`, and `browser_rotate_token`.
- **In a shell/CLI**: `scripts/setup-bridge.mjs` directly, `hermes-browser-setup` (or `node scripts/setup-launch.mjs`) for the interactive wizard, or `npm run setup` in a source checkout. A Hermes plugin installation does not install npm scripts, so use the MCP tools, the wizard script by path, or the direct Node script there.

## The setup command

### Interactive setup with hermes-browser-setup

If the package exposes the `hermes-browser-setup` bin, run it in an interactive terminal. The wizard:

1. detects Chrome or Chromium and, if neither is installed, proposes installation (it runs an installer only after confirmation; `--no-install` proposes only);
2. detects the extension in the browser profiles. If it is missing, it asks whether to install the bundled extension, opens `chrome://extensions`, copies the extension folder path to the clipboard, and re-checks after you load it;
3. creates or reuses the private token, copies it to the clipboard, and opens `chrome-extension://<id>/options.html`;
4. waits until the extension connects to the bridge and confirms success (or reports what to check on timeout).

The only manual Chrome steps are selecting the `extension/` folder via **Load unpacked** and clicking **Save pairing** with the copied token. Use `--no-install` to propose without running installers and `--no-open` to skip opening Extension options. The wizard requires a TTY; for automation, JSON, or read-only checks use `scripts/setup-bridge.mjs` (or the MCP tools). The bin may not be exposed after a Hermes plugin install; in that case run `node ~/.hermes/plugins/hermes-browser/scripts/setup-launch.mjs` or use the MCP tools/direct script.

### CLI in a source checkout

From the repository root:

```bash
npm run setup
```

Equivalent direct command (no npm required):

```bash
node scripts/setup-bridge.mjs
```

Useful flags:

```bash
node scripts/setup-bridge.mjs --check
node scripts/setup-bridge.mjs --json
node scripts/setup-bridge.mjs --show-token
node scripts/setup-bridge.mjs --rotate-token --show-token
node scripts/setup-bridge.mjs --port 8766
node scripts/setup-bridge.mjs --extension-id fljmlgmegdhccacggimenpjgpghifmoh
node scripts/setup-bridge.mjs --help
```

- Default: checks the bridge, scans profiles, creates the token if missing, and prints the token path (not the token).
- `--show-token`: prints the token. The token is a secret; use only when you need to paste it.
- `--check`: read-only; does not create/rotate. It exits `1` when the token is not configured or the bridge/extension is not ready.
- `--json`: prints a JSON report. The token is included only when `--show-token` is also used.
- `--rotate-token`: replaces the token with a new one and invalidates the old pairing. Combine with `--show-token` to display the new token. Restart Hermes/MCP and re-pair afterward.
- `--port` and `--extension-id`: override the bridge port/extension ID for the check.

The script locates its own plugin root and `extension/` directory, so it works from any current directory. In a checkout, `npm run setup` is convenient; in an installed plugin, run the script by path instead of assuming npm scripts exist:

```bash
node /path/to/hermes-browser/scripts/setup-bridge.mjs --check
```

Find the installed plugin with `hermes plugins show hermes-browser` or:

```bash
find ~/.hermes/plugins -maxdepth 3 -name setup-bridge.mjs
```

If the plugin/npm install exposes the `hermes-browser-setup` bin, that is the interactive wizard described above. The bin is not guaranteed after a Hermes plugin install; in that case run `node ~/.hermes/plugins/hermes-browser/scripts/setup-launch.mjs`, use the MCP tools, or use the direct script.

### In Hermes

Ask Hermes to set up Hermes Browser. The agent can use:

- `browser_setup` — read-only. Checks the bridge, extension registration, token configuration, and returns next steps plus the token path. It never returns the token.
- `browser_pair` — creates/returns the local token so the user can paste it into Extension options. It is approval-gated and returns a secret.
- `browser_rotate_token` — destructive. Rotates the token without returning it; restart Hermes/MCP, then call `browser_pair` for the new token.

The setup skill (`hermes-browser-setup`) encodes this flow. A typical sequence:

1. Call `browser_setup`.
2. If the token is missing or the extension is not connected, call `browser_pair` and ask the user to paste the token into **Extension options → Details → Extension options → Save pairing**.
3. If the token is invalid or the store is not private, call `browser_rotate_token`, tell the user to restart Hermes/MCP, then call `browser_pair` and re-pair.
4. Verify with `browser_setup`/`browser_status` and `browser_tabs`.

If you prefer the guided flow, run `hermes-browser-setup` or `node scripts/setup-launch.mjs` from a checkout.

Do not ask the agent to print a token unless the user needs it for the paste. `browser_setup` must never return the token; `browser_pair` is the pairing tool that does.

## Token lifecycle and recovery

The default token file is:

```text
~/.hermes/hermes-browser/bridge-token
```

It is created with mode `0600` in a `0700` directory. Environment overrides:

- `HERMES_BROWSER_TOKEN` — token supplied directly (no file). It must be exactly 64 lowercase hexadecimal characters.
- `HERMES_BROWSER_TOKEN_FILE` — path to a token file.
- `HERMES_BROWSER_PORT` / `HERMES_BROWSER_EXTENSION_ID` — bridge/extension overrides.

Recovery by symptom:

| Symptom | Action |
|---|---|
| No token / token file missing | Run setup or `browser_pair`; it creates a new private token. Pair the extension. |
| Token exists and works | Run setup/`browser_setup` to verify; no rotation needed. |
| Token is invalid/malformed | Run `setup --rotate-token --show-token` (CLI) or `browser_rotate_token` (Hermes), restart Hermes/MCP, then `browser_pair`/re-pair. |
| Token file/directory is not private | Rotate; rotation replaces the file with `0600` and normalizes the directory to `0700` when it can. If the path is a symlink/directory or permissions cannot be changed, fix the path/permissions and rotate again. |
| `HERMES_BROWSER_TOKEN` is set | Rotation refuses because the environment overrides the file. Unset it or use a token file; restart the MCP server so it picks up the change. |
| Token leaked | Rotate immediately, restart Hermes/MCP, re-pair the extension, and treat any other secret that was exposed with the same process as compromised. |
| Extension still paired with the old token after rotation | The old pairing stops working once the bridge uses the new token. Restart Hermes/MCP, then paste the new token into Extension options and save. |

Important: the MCP server/bridge loads the token at startup. Rotating the file does not change a running server's in-memory token. Restart Hermes or the hermes-browser MCP server after rotation (and after changing `HERMES_BROWSER_TOKEN`/`HERMES_BROWSER_TOKEN_FILE`), then pair with the new token. The setup command cannot restart the server for you.

The token is a local secret. Do not share it, commit it, put it in logs/screenshots, or paste it into prompts/tools other than the extension pairing flow. `--show-token` is explicit; normal non-interactive setup output masks it and prints the private path. The interactive wizard copies the token to the clipboard and displays it once for pasting; JSON output omits it unless `--show-token` is used. The extension stores its copy in Chrome extension storage; the bridge stores the authoritative local copy.

If you change the token file, port, or environment, restart the MCP client/server so it reloads the configuration; for a port change also update **Local bridge port** in the extension Options page. Then verify with `browser_setup`/`browser_status`. If the extension is not connected, reload it in `chrome://extensions` and confirm the bridge is listening on the configured `127.0.0.1:<port>` (default 8766).

## Re-pairing

1. Make sure Hermes/MCP is running and the bridge listens on `127.0.0.1:8766`.
2. Make sure the extension is installed/enabled and has site access.
3. Get the current token: `browser_pair` (Hermes) or `setup --show-token` (CLI).
4. Open the extension options: `chrome://extensions` → Hermes Browser → **Details** → **Extension options**.
5. Paste the 64-character token, select **Save pairing**.
6. Confirm the bridge/options page reconnects; run `browser_status`/`browser_tabs`.

If the extension was loaded unpacked from a different path and Chrome assigned a different extension ID, the pinned ID/allowlist will not match. Reload the correct `extension/` folder or set `HERMES_BROWSER_EXTENSION_ID` consistently.

## Safety

- Keep the token private. It authorizes local browser control for the pinned extension ID.
- The bridge listens only on `127.0.0.1` and authenticates the extension origin/ID plus the token; an `Origin` header alone is not authentication.
- Rotate immediately if the token may have leaked. Rotation invalidates the old token and requires a server restart/re-pair.
- Do not commit token files or paste them into issues/discussions. The setup script and MCP tools are designed to keep the token out of normal output.