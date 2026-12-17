# Hermes Browser documentation

User-facing documentation for the local Chrome extension and MCP server that give Hermes Agent and other MCP clients control of an existing Chrome browser.

The plugin exposes **77 MCP tools**. The authoritative tool table is in the main [README](../README.md); this folder explains installation, setup, pairing, token recovery, everyday use, capture/REA, security, and troubleshooting.

## Start here

- [Installation](installation.md) — install with Hermes or from a source checkout, load the extension, and verify the bridge.
- [Setup and pairing](setup-and-pairing.md) — the setup command in a checkout and inside Hermes, token creation/reuse, rotation, recovery, and re-pairing.
- [Usage](usage.md) — tabs, actions, sensitive fields, headless/non-visual use, windows/bookmarks/history, PDF/downloads, watcher/workflow, and limits.
- [Capture and REA](capture-and-rea.md) — bounded evidence bundles, the REA index/runner/report, and real-site captures.
- [Security and privacy](security-and-privacy.md) — permissions, token storage, redaction, untrusted content, and approval boundaries.
- [Troubleshooting](troubleshooting.md) — bridge/port issues, extension detection, pairing/token recovery, missing tools, headless, and updates.

## Quick start

1. Install the plugin in Hermes: `hermes plugins install benoitpetit/hermes-browser --enable`.
2. Load the unpacked extension from the plugin/repo `extension/` folder in Chrome, enable site access, and pin it if desired.
3. Ask Hermes to set up Hermes Browser. It can call `browser_setup` (read-only), `browser_pair` (creates/returns the token), and, only when needed, `browser_rotate_token` (destructive). Paste the token into Extension options.
4. Ask the agent to use the browser. It can list/select/attach a tab and use the browser tools.

After an update, run `hermes plugins update hermes-browser`, open a new Hermes session, reload the unpacked extension in `chrome://extensions`, and re-check with `browser_setup`/`browser_status`.

This folder contains end-user documentation only. It does not contain design notes, specifications, or internal planning documents.