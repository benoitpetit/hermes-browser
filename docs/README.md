# Hermes Browser documentation

User-facing documentation for the local Chrome extension and MCP server that give Hermes Agent and other MCP clients control of a Chrome browser.

The plugin exposes **86 MCP tools**. The complete tool table is in the main [README](../README.md); this folder explains installation, setup, pairing, token recovery, everyday use, capture/REA, security, and troubleshooting.

## Start here

- [Installation](installation.md) — install with Hermes or from a source checkout, load the extension, and verify the bridge.
- [Setup and pairing](setup-and-pairing.md) — the setup command in a checkout and inside Hermes, token creation/reuse, rotation, recovery, and re-pairing.
- [Usage](usage.md) — tabs, actions, sensitive fields, headless/non-visual use, windows/bookmarks/history, PDF/downloads, watcher/workflow, and limits.
- [Capture and REA](capture-and-rea.md) — bounded evidence bundles, the REA index/runner/report, and real-site captures.
- [Security and privacy](security-and-privacy.md) — permissions, token storage, redaction, untrusted content, and approval boundaries.
- [Troubleshooting](troubleshooting.md) — bridge/port issues, extension detection, pairing/token recovery, missing tools, headless, and updates.
- [Contributing](../CONTRIBUTING.md) — development setup, checks, test environment variables, and conventions.
- [Security policy](../SECURITY.md) — private vulnerability reporting and security scope.
- [Changelog](../CHANGELOG.md) — release history.

## Quick start

1. Install the plugin in Hermes: `hermes plugins install benoitpetit/hermes-browser --enable`.
2. Run the one-command setup: `hermes-browser-setup` (or `node ~/.hermes/plugins/hermes-browser/scripts/setup-launch.mjs` if the bin is not on your path). It checks Chrome/Chromium, asks whether to install the bundled extension, and handles token creation, options opening, and connection checking.
3. In Chrome, confirm **Load unpacked** for the `extension/` folder and click **Save pairing** with the token copied to your clipboard.
4. Ask the agent to use the browser. It can list/select/attach a tab and use the browser tools.

After an update, run `hermes plugins update hermes-browser`, open a new Hermes session, reload the unpacked extension in `chrome://extensions`, and re-check with `browser_setup`/`browser_status`.