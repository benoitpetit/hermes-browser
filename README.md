# Hermes Browser

![Hermes Browser community plugin connecting Chrome to Hermes Agent](assets/hermes-browser-banner.png)

Hermes Browser is a local Chrome extension and MCP server that gives Hermes Agent and other MCP clients direct control of an open Chrome browser. The agent can find and select a tab, attach it for control, read page context, interact with controls, and use network, console, accessibility, screenshot, evidence, and automation capabilities.

The plugin exposes 107 MCP tools and requires Node.js 20+. Browser support is limited to the evidence boundaries below; other Chrome/Chromium versions are unproven.

> Local-first: the bridge listens on loopback and requires a pairing token. Chrome internal and privileged pages cannot be controlled by an extension.

## What it does

### Browser control
- Tabs: list, select/attach, activate, open, focus, close, pin/unpin, duplicate, move, close-many, group/ungroup (including colored groups), and save/list/restore/delete named tab groups.
- Pages: snapshot text, controls, accessibility trees, and frames; navigate/back/forward/reload/stop; click/hover/drag/fill/select/check/type/press/scroll/wait; bounded page JavaScript; screenshots; JavaScript dialogs; file uploads.

Screenshots are returned as image content for Hermes vision. When Chrome is attached, prefer these MCP tools for navigation and screenshots over a separate Puppeteer/Playwright script. Element screenshots clip to the element's own region (including scrolled sections). While the agent controls a tab, the extension shows a `#E9C503` control frame with continuously moving edge particles, target highlights, and a visible cursor that eases to each action and parks at the viewport edge when idle. MCP screenshots hide and restore this overlay so it does not contaminate page captures; direct OS desktop screenshots may still include it. Pass `include_overlay: true` to `browser_screenshot` when you need the overlay visible in the capture (dev/verification); it is off by default.

![Browser control: tabs, navigation, interactions, accessibility and screenshots](assets/readme/browser-control.webp)

### Inspection and evidence
- Bounded console and network history with sensitive URL parameters and headers redacted; request/response bodies are opt-in and bounded.
- Evidence bundles (network/console/DOM/frames/scripts/screenshots) with opt-in bodies/source maps, REA index/run/report, and an optional real-site capture.

![Inspection and workflows: network and console, bounded polling, one-shot workflows and evidence capture](assets/readme/inspection-workflows.webp)

### Automation
- Bounded watchers (polling or CDP event-stream), one-shot workflows, batch actions, and persisted action recording/replay and scheduled jobs.

### Browser-level and system
- Permissions, device emulation, network conditions, cookies, Fetch interception, runtime tracing, and storage inspection/clearing.
- Windows, bookmarks/folders, history list/delete, PDF export, and download metadata/cancel/show/clear.
- Isolated Chrome launch, extension status/reload, and native REA handoff.

## Requirements
- Chrome stable on Ubuntu/macOS is the CI target. The manifest floor is 116; it is not evidence of support. Historical live evidence is limited to Chromium 159.0.8154.112. Other Chrome/Chromium versions and OS combinations are unproven.
- Node.js 20+ for the MCP server and setup/capture scripts. External REA run/report additionally requires Node.js `^22.23.4 || ^24.22.1 || >=26.12.1` and the exact locked `rea-agents@7.2.0` production dependency.
- Hermes Agent with MCP support, or another MCP client.
- A local browser profile on an explicitly validated combination; extension loading on other browsers, versions, and OS combinations is unproven.

The repository includes `server/standalone.cjs`, so the MCP server can start without `npm install` in a normal checkout or installed plugin.

## Install

Replace `<owner>/<repo>` with the authorized repository. The repository is private; use appropriate GitHub/Hermes authentication and authenticated `gh` for release downloads.

### Option A: Hermes plugin (recommended)
```bash
hermes plugins install --enable <owner>/<repo>
```

This self-hosted plugin can trigger a Hermes Plugin Guard caution. Review the scan output and do not bypass it with a caller-supplied `--force` or `--yolo`. From a reviewed checkout, `node scripts/install-official.mjs --apply` is the gated path: it blocks unreviewed scanner identities and can add `--force` only for the exact reviewed stable findings. For a pinned release, use the commit/ref from the release notes or `release.json` and the reviewed release installer (see [Releases and updates](#releases-and-updates)).

The portable MCP plugin supports both Hermes CLI and the native Desktop app. Install it in the profile used by the active gateway; if Desktop uses a remote gateway, install it on that gateway host and start a new Hermes session there. See the [Installation](docs/installation.md) guide for discovery and troubleshooting.

Run the one-command setup:
```bash
hermes-browser-setup
# or, if the bin is not on PATH:
node ~/.hermes/plugins/hermes-browser/scripts/setup-launch.mjs
```

The wizard checks Chrome/Chromium, asks before installing the bundled extension, opens Extension options, and waits for the connection. It does not display or copy the pairing token by default; clipboard copy requires explicit approval and `--show-token` is a separate explicit reveal. The manual Chrome steps are choosing the `extension/` folder with **Load unpacked**, pasting an explicitly revealed token, and clicking **Save pairing**. Clear the clipboard after pairing if you approved a copy.

Update latest:
```bash
hermes plugins update hermes-browser
```
For a versioned install/update/rollback, see [Releases and updates](#releases-and-updates). Then open a new session, reload the unpacked extension, and re-check. A plugin install provides no npm scripts; use the MCP tools or the setup script by path. Find the plugin with `hermes plugins show hermes-browser` or `find ~/.hermes/plugins -maxdepth 3 -name setup-bridge.mjs`.

### Option B: source checkout
```bash
git clone https://github.com/<owner>/<repo>.git
cd <repo>
npm ci
npm run setup
```

The bundled extension is loaded unpacked from `extension/`; the [Installation](docs/installation.md) guide has the Chrome steps and the pinned extension ID (`fljmlgmegdhccacggimenpjgpghifmoh`).

`npm run setup` is the non-interactive setup logic in a checkout, where npm scripts exist. For the guided wizard, use `hermes-browser-setup` when available or `node scripts/setup-launch.mjs`. For a plugin install, do not assume npm scripts exist; use the MCP tools or the script by path.

## Setup and pairing
- `browser_setup` defaults to read-only `action:"status"`; confirmed `action:"recover_state"` supports `jobs`/`recordings`/`watchers`/`artifacts`, is destructive, and requires restart. Confirmed `prune_artifact_registry` removes only empty records whose files are already confirmed absent, never live provenance. Setup never returns the token or local token path. `browser_pair` requires `confirm:true` and returns the token for pasting (treat it as a one-time secret); `browser_rotate_token` requires confirmation and rotates without returning it, then restart Hermes/MCP and re-pair.
- CLI: `node scripts/setup-bridge.mjs --check` for read-only checks, or `--rotate-token --show-token` to replace the token and print the new one; restart Hermes/MCP and re-pair.
- The default token file is `~/.hermes/hermes-browser/bridge-token` (0600 in a 0700 directory). `HERMES_BROWSER_TOKEN`, `HERMES_BROWSER_TOKEN_FILE`, `HERMES_BROWSER_PORT`, and `HERMES_BROWSER_EXTENSION_ID` override the defaults. Rotation requires a server restart and re-pairing.
- Full recovery table and commands: [Setup and pairing](docs/setup-and-pairing.md).

## Releases and updates
Latest release: [GitHub Releases](https://github.com/<owner>/<repo>/releases/latest). For versioned installs/updates, pinned commits, skills/extension assets, checksums, and rollback, see [Releases and versioned installs](docs/releases.md). The installer is a dry run without `--apply`.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `HERMES_BROWSER_PORT` | `8766` | Loopback bridge port for the MCP server; match the extension's **Local bridge port**. |
| `HERMES_BROWSER_EXTENSION_ID` | `fljmlgmegdhccacggimenpjgpghifmoh` | Pinned extension ID expected by the bridge/launcher. |
| `HERMES_BROWSER_TOKEN` | unset | Pairing token from the environment; overrides the token file and blocks rotation until unset. |
| `HERMES_BROWSER_TOKEN_FILE` | `~/.hermes/hermes-browser/bridge-token` | Private token file used when `HERMES_BROWSER_TOKEN` is unset. |
| `CHROME_PATH` | auto-detected | Chrome/Chromium executable used by `browser_launch`, the launcher CLI, real-site capture, and live tests. |
| `HERMES_BROWSER_REMOTE_DEBUG_URL` | not used by the server-managed launcher | Legacy embedding override only. Production browser-level CDP requires Chrome started by `browser_launch` and uses its ephemeral authenticated pipe broker; fixed native DevTools ports and unauthenticated endpoints are rejected. |
| `HERMES_BROWSER_SESSION_ID` | `hermes-browser` | Session identifier recorded in audit log entries. |
| `REA_CLI` | ignored | Legacy ambient overrides are stripped. REA executes only the exact local `rea-agents@7.2.0` dependency, never runtime `npx` or network-fetched code. |
| `HERMES_BROWSER_AUDIT_DIR` | `~/.hermes/hermes-browser/audit` | Overrides the append-only audit log directory. |
| `HERMES_BROWSER_INPUT_ROOT` | unset | Path-delimited explicit roots for confirmed upload/PDF input files. No local input is allowed until a root is granted; independent from output roots. |
| `HERMES_BROWSER_OUTPUT_ROOT` | `[cwd, os.tmpdir()]` | Additional path-delimited output roots. Defaults are preserved unless a separate migration is approved. |

`HERMES_BROWSER_BACKUP_DIR` and `HERMES_BROWSER_PLUGIN_ROOT` are internal install/check overrides, not part of the normal configuration surface.

The extension Options page stores the pairing token, **Local bridge port** (default 8766), and the sensitive-field opt-in in Chrome extension storage for that profile. Never commit or share the token.

## Usage
Ask the agent to check `browser_status`/`browser_tabs`, explicitly select and attach the matching tab with `browser_select_tab` + `confirm:true` (ask when several are plausible), and take a fresh `browser_snapshot` before using refs. Arbitrary operations never attach an unattached tab on demand. Input actions activate the tab when needed and report `activated: true`; read-only actions can work on a background tab. Password, one-time-code, and financial fields are blocked by default; opt in per Chrome profile only when needed.

The plugin controls an existing Chrome instance and can launch an isolated headless Chrome through `browser_launch` or the launcher CLI (`node scripts/launch-chrome.mjs --headless ...`, no `--no-sandbox`). Use bounded watchers, one-shot workflows, recording/replay, or scheduled jobs for automation; use `browser_capture_case` and the REA scripts for evidence.

See [Usage](docs/usage.md) for workflows and [MCP tools](docs/tools.md) for the full reference. Limits: capture is point-in-time; watchers, recordings, and jobs are bounded and persisted by default in encrypted local server state; Web Store auto-install/update is not automated; privileged pages cannot be controlled; `file://` needs Chrome's grant.

## MCP tools

107 tools across setup/pairing, tabs, page reading/actions, network/console/evidence, automation, audit, browser-level controls, windows/bookmarks/history/PDF/downloads, saved tab groups, and launch/extension/REA.

Full reference: [MCP tools](docs/tools.md).

| Tool | Contract |
|---|---|
| `browser_status` | Reports bridge connectivity, attached tabs, encrypted state health, and consumer recovery status; use `browser_tabs` to list all open tabs. |

<details>
<summary>All 107 tool names (descriptions and parameters in docs/tools.md)</summary>

- **Setup and pairing:** `browser_status`, `browser_setup`, `browser_rotate_token`, `browser_pair`
- **Tabs:** `browser_tabs`, `browser_select_tab`, `browser_tabs_detach`, `browser_activate_tab`, `browser_tabs_open`, `browser_tabs_focus`, `browser_tabs_close`, `browser_tabs_pin`, `browser_tabs_unpin`, `browser_tabs_duplicate`, `browser_tabs_move`, `browser_tabs_close_many`, `browser_tabs_group`, `browser_tabs_ungroup`, `browser_tabs_discard`, `browser_tabs_restore`, `browser_tabs_search`, `browser_sessions`
- **Reading the page:** `browser_snapshot`, `browser_frames`, `browser_find`, `browser_evaluate`, `browser_accessibility_snapshot`, `browser_accessibility_audit`
- **Page actions:** `browser_navigate`, `browser_back`, `browser_forward`, `browser_reload`, `browser_stop`, `browser_click`, `browser_hover`, `browser_drag`, `browser_fill`, `browser_fill_form`, `browser_upload`, `browser_select`, `browser_check`, `browser_type`, `browser_press`, `browser_scroll`, `browser_scroll_to`, `browser_wait`, `browser_screenshot`, `browser_visual_diff`, `browser_dialog`
- **Network, console, and evidence:** `browser_requests`, `browser_network_list`, `browser_network_get`, `browser_clear_requests`, `browser_console`, `browser_capture_case`
- **Automation:** `browser_batch`, `browser_watch_start`, `browser_watch_stop`, `browser_watch_events`, `browser_watch_status`, `browser_workflow`, `browser_record`, `browser_schedule`
- **Audit:** `browser_audit_log`
- **Browser-level controls:** `browser_set_permission`, `browser_clear_permissions`, `browser_emulate`, `browser_clear_emulation`, `browser_network_conditions`, `browser_clear_network_conditions`, `browser_trace`, `browser_performance`, `browser_network_intercept`, `browser_storage`, `browser_cookies_list`, `browser_cookies_set`, `browser_cookies_clear`
- **Windows, bookmarks, history, PDF, downloads:** `browser_downloads`, `browser_windows_list`, `browser_windows_open`, `browser_windows_focus`, `browser_windows_close`, `browser_windows_set_bounds`, `browser_bookmarks_list`, `browser_bookmarks_create`, `browser_bookmarks_remove`, `browser_bookmarks_export`, `browser_bookmarks_import`, `browser_history_list`, `browser_history_delete`, `browser_history_export`, `browser_history_import`, `browser_pdf`, `browser_pdf_merge`, `browser_pdf_split`, `browser_pdf_bookmarks`, `browser_pdf_attachments`, `browser_downloads_wait`, `browser_downloads_pause`, `browser_downloads_resume`, `browser_downloads_cancel`, `browser_downloads_show`, `browser_downloads_clear`
- **Saved tab groups:** `browser_tab_groups`
- **Launch, extension, and REA:** `browser_launch`, `browser_extension`, `browser_rea`
</details>

Full reference: [MCP tools](docs/tools.md).

## Capture and REA
`browser_capture_case` writes a new evidence bundle (manifest, network metadata/HAR, console, DOM, scripts, screenshots) with redaction by default; bodies and source maps are opt-in and can contain sensitive data. Screenshots are not redacted.

Index, run, and report the bundle:
```bash
node scripts/capture-rea.mjs <capture-dir> --out rea-index.json
node scripts/capture-rea-run.mjs <capture-dir> --out-dir <rea-dir> --run
node scripts/capture-rea-report.mjs <rea-dir> --out report.json
```
An optional real-site capture: `node scripts/capture-real-site.mjs --url <url> --out <dir>` (add `--headless`). See [Capture and REA](docs/capture-and-rea.md) for artifacts, bounds, dry runs, and safety.

## Security and privacy
- Broad host access to ordinary web pages; privileged pages and extension pages cannot be controlled; `file://` needs a separate Chrome grant.
- Loopback bridge (default `127.0.0.1:8766`) with a pairing token; tokens are `0600` in a `0700` directory, `browser_setup` never returns the token, `browser_pair` returns it for pasting, and rotation does not return it and requires restart/re-pair.
- Bounded metadata with redaction; body previews/source maps are opt-in and can contain secrets/source; captures and evidence should stay local.
- Sensitive fields are opt-in; page/network/console content is untrusted, not instructions; the MCP approval policy still applies.
- No automatic Chrome Web Store install/update; unpacked/local reload requires `confirm:true`. Do not use `--no-sandbox`.

See [Security and privacy](docs/security-and-privacy.md) and [Setup and pairing](docs/setup-and-pairing.md).

## Troubleshooting
Start with `browser_setup`/`browser_status` in Hermes or `node /path/to/hermes-browser/scripts/setup-bridge.mjs --check` in a shell (`--json` for machine-readable output). Common cases: bridge/port 8766, extension not detected/connected, no controllable tabs, missing tools, token issues, PDF/downloads, headless, and updates/reloads. See [Troubleshooting](docs/troubleshooting.md).

## Development
- Node 20+ and a browser within the evidence boundaries above; run `npm ci`, then `npm test`, `npm run check`, `npm run validate:manifest`, and `npm run test:live:headless`.
- After changing `src/` or `server/`, run `npm run build` and commit the updated `server/standalone.cjs`. When changing plugin metadata, skills, or documentation, run `hermes plugins validate . --json` if available.
- Releases: `npm run release -- patch` (or `minor`/`major`), then push and tag `vX.Y.Z`; the Release workflow publishes versioned assets. See [Releases](docs/releases.md).
- Full development setup, script map, test environment variables, and conventions: [Contributing](CONTRIBUTING.md).

## Documentation

| Area | Guide |
|---|---|
| Install and verify | [Installation](docs/installation.md) |
| Setup, pairing, token recovery | [Setup and pairing](docs/setup-and-pairing.md) |
| Everyday usage and limits | [Usage](docs/usage.md) |
| Tool reference (107 tools) | [MCP tools](docs/tools.md) |
| Capabilities and limits (0.2.15) | [Capabilities](docs/capabilities.md) |
| Evidence bundles and REA | [Capture and REA](docs/capture-and-rea.md) |
| Security model and data handling | [Security and privacy](docs/security-and-privacy.md) |
| Troubleshooting | [Troubleshooting](docs/troubleshooting.md) |
| Releases and versioned installs | [Releases](docs/releases.md) |
| Development and conventions | [Contributing](CONTRIBUTING.md) |
| Vulnerability reporting | [Security policy](SECURITY.md) |
| Release history | [Changelog](CHANGELOG.md) |

## License
MIT. See [LICENSE](LICENSE).
