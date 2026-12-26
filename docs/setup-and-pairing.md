# Setup, pairing, and token recovery

Setup checks the local bridge, generates or reuses the pairing token, and scans standard Chrome/Chromium profiles for the pinned Hermes Browser extension. The non-interactive command never shares a token unless `--show-token` is passed. The interactive wizard does not display or copy the token by default; clipboard copy requires an explicit default-no prompt response, and it then waits for the extension to connect.

There are two runtimes for the same setup logic:
- **In Hermes:** `browser_setup` (read-only `action:"status"` by default; confirmed `action:"recover_state"` is destructive and requires restart), `browser_pair` (returns the token; treat it as a one-time secret; the approval layer may prompt for the secret), and `browser_rotate_token` (destructive, does not return it).
- **In a shell:** `scripts/setup-bridge.mjs` directly, `hermes-browser-setup` (or `node scripts/setup-launch.mjs`) for the interactive wizard, or `npm run setup` in a source checkout. A Hermes plugin install does not install npm scripts.

## Interactive setup
If the `hermes-browser-setup` bin is available, run it in a terminal. The wizard:
1. detects Chrome/Chromium and, if neither is installed, proposes installation only after confirmation (`--no-install` proposes only);
2. detects the extension in browser profiles; if missing, asks whether to install the bundled extension, opens `chrome://extensions`, copies the extension folder path, and re-checks after you load it;
3. creates/reuses the private token, asks before any clipboard copy (default no), and opens `chrome-extension://<id>/options.html`; `--show-token` remains a separate explicit reveal path;
4. waits until the extension connects and confirms success (or reports what to check on timeout), clearing transient token state on hide/error.

The manual Chrome steps are selecting the `extension/` folder with **Load unpacked**, pasting an explicitly revealed or approved-clipboard token, and clicking **Save pairing**. Clear the clipboard after pairing if you approved a copy. Use `--no-install`/`--no-open` to restrict the wizard; it requires a TTY. For automation/JSON/read-only checks, use `scripts/setup-bridge.mjs` or the MCP tools. The bin may not be exposed after a Hermes plugin install; then run `node ~/.hermes/plugins/hermes-browser/scripts/setup-launch.mjs`, use the MCP tools, or run the direct script by path.

## CLI in a source checkout
From the repository root:
```bash
npm run setup
```
Equivalent direct command (no npm required):
```bash
node scripts/setup-bridge.mjs
```

Useful flags:
| Flag | Behavior |
|---|---|
| `--check` | Read-only; exits 1 when the token is not configured or the bridge/extension is not ready. |
| `--json` | Machine-readable report; the token is included only with `--show-token`. |
| `--show-token` | Prints the token (a secret); use only when you need to paste it. |
| `--rotate-token` | Replaces the token and invalidates the old pairing; combine with `--show-token` to display the new one. Restart Hermes/MCP and re-pair. |
| `--port` / `--extension-id` | Override the bridge port/extension ID for the check. |
| `--help` | Show usage. |

Default: checks the bridge, scans profiles, creates the token if missing, and prints the token path (not the token). The script self-locates its plugin root and `extension/` directory, so it works from any current directory. In an installed plugin, run it by path instead of assuming npm scripts exist:
```bash
node /path/to/hermes-browser/scripts/setup-bridge.mjs --check
```
Find the plugin with `hermes plugins show hermes-browser` or `find ~/.hermes/plugins -maxdepth 3 -name setup-bridge.mjs`.

## In Hermes
Ask Hermes to set up Hermes Browser:
1. `browser_setup` with `action:"status"` (the default) — read-only; checks bridge, extension registration, token configuration, and returns next steps with a local-token-path placeholder. It never returns the token or absolute token path.
2. If the token is missing or the extension is not connected, `browser_pair` and ask the user to paste the token into **Extension options → Details → Extension options → Save pairing**. It returns a secret; treat it as a one-time pairing secret (the approval layer may prompt for the secret).
3. If the token is invalid/malformed or the store is not private, `browser_rotate_token`, tell the user to restart Hermes/MCP, then `browser_pair` and re-pair.
4. Verify with `browser_setup`/`browser_status` and `browser_tabs`.

For corrupted encrypted state, inspect `browser_status.state`, `browser_status.consumers`, and the aggregate `browser_status.artifacts` health. After an independent backup, `browser_setup` with `action:"recover_state"`, one `collection` (`jobs`, `recordings`, `watchers`, or `artifacts`), and `confirm:true` preserves the original bytes in a 0600 `*.corrupt-*` backup, clears only that collection, disposes the old managers, and returns `restart_required:true`. Restart Hermes/MCP before further automation. For artifact-registry capacity latch only, `action:"prune_artifact_registry"` with `confirm:true` can prune empty records whose files were already confirmed removed/absent; it never evicts live provenance and stays latched if surviving records still exceed capacity. See [Migration to v2](migration-v2.md) and [Migration to v3](migration-v3.md).

The `hermes-browser-setup` skill encodes this flow. Do not ask the agent to print a token unless the user needs it for the paste; `browser_setup` must never return it, and `browser_pair` is the pairing tool that does.

## Token lifecycle and recovery
Default token file:
```text
~/.hermes/hermes-browser/bridge-token
```
It is created with mode `0600` in a `0700` directory. Environment overrides:
- `HERMES_BROWSER_TOKEN` — token supplied directly (no file); it must be exactly 64 lowercase hexadecimal characters.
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
| Token leaked | Rotate immediately, restart Hermes/MCP, re-pair the extension, and treat any other secret exposed in the same context as compromised. |
| Extension still paired with the old token after rotation | The old pairing stops working once the bridge uses the new token. Restart Hermes/MCP, then paste the new token into Extension options and save. |

The MCP server/bridge loads the token at startup. Rotating the file does not change a running server's in-memory token. Restart Hermes or the hermes-browser MCP server after rotation (and after changing `HERMES_BROWSER_TOKEN`/`HERMES_BROWSER_TOKEN_FILE`), then pair with the new token. The setup command cannot restart the server for you.

The token is a local secret. Do not share it, commit it, put it in logs/screenshots, or paste it into prompts/tools other than the extension pairing flow. `--show-token` is explicit; normal non-interactive setup output masks it and prints the private path. The interactive wizard neither displays nor copies the token by default; clipboard copy requires explicit approval and JSON output omits the token unless `--show-token` is used. The extension stores its copy in Chrome extension storage; the bridge stores the authoritative local copy.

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
- Keep the token private; it authorizes local browser control for the pinned extension ID.
- The bridge listens only on `127.0.0.1` and requires a nonce-bound HMAC-SHA256 proof derived from the pairing token before any broker command; the raw token is not placed in the WebSocket subprotocol or a reusable first frame. An `Origin` header alone is not authentication.
- Automated Chrome pairing uses static token-free evaluation for focus/submit/clear and `Input.insertText` for the token, failing closed to manual pairing if safe input is unavailable. The raw token still transits that local CDP input command and a transient options password value; this accepted residual is reduced, not eliminated. See [Accepted risks](accepted-risks.md#sec-13-pairing-dom-01--transient-pairing-token-in-local-cdp-input-and-options-dom).
- Rotate immediately if the token may have leaked; rotation replaces the token file, while a running server keeps its existing handshake identity until restart. Restart the server before using the new token and re-pair.
- Do not commit token files or paste them into issues/discussions. The setup script and MCP tools are designed to keep the token out of normal output.
